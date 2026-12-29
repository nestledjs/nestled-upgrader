import test from 'node:test';
import { publishFeed } from '../lib/feed.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  addDiscoveredProjects,
  affectedPathMatches,
  applyUpgrade,
  createDraftUpgrade,
  downstreamProjects,
  findUpgrade,
  initializeAllLogs,
  loadConfig,
  loadUpgrades,
  collectExcludedFileDrift,
  convergenceStatus,
  enforcementDrift,
  enforcementVersion,
  inlineCommentRisks,
  normalizeUpgradeLog,
  retireUpgradeRecords,
  retireAllUpgradeRecords,
  initializeUpgradeLog,
  RETIRED_LOG_NAME,
  expectedPorts,
  portConformance,
  exceptionInventory,
  mirrorTemplateFromSource,
  normalizeUpgradeLogs,
  planAll,
  promoteTemplate,
  readUpgradeLog,
  reportForProject,
  runWorkflow,
  summarizeProject,
  syncPackagesFromPromotion,
  syncTemplate,
  inspectPlan,
  upgradeAll,
  writeExtractionRecommendations,
  writeUpgradeLog
} from '../lib/upgrader.js';
import { parseYaml } from '../lib/yaml.js';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'downstream', 'project-a', '.nestled'), { recursive: true });
  fs.mkdirSync(path.join(root, 'downstream', 'project-a', 'apps/api/src/auth'), { recursive: true });
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: project-a
    path: downstream/project-a
    defaultBranch: main
    forkedAreas:
      - auth
    verification:
      - pnpm lint
`);
  fs.writeFileSync(path.join(root, 'legacy-upgrade-aliases.yaml'), `
aliases:
  2026-05-13-auth-session-hardening:
    - 2026-05-13-auth-hardening-old
`);
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-13-auth-session-hardening.yaml'), `
id: 2026-05-13-auth-session-hardening
title: Auth session hardening
priority: high
area: auth
type: security
delivery: code-patch
intent: >
  Ensure expired sessions are rejected consistently.
affectedPaths:
  - apps/api/src/auth/**
patch:
  path: patches/2026-05-13-auth-session-hardening.diff
verification:
  - pnpm lint
`);
  return root;
}

test('loads config and upgrade records', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrades = loadUpgrades(root);
  assert.equal(config.projects[0].name, 'project-a');
  assert.equal(upgrades[0].id, '2026-05-13-auth-session-hardening');
});

test('does not rewrite config when project discovery finds no new projects', () => {
  // Discovery scans the root's siblings, so give the root an empty parent of its own; directly
  // under os.tmpdir() it would pick up whatever other runs left there.
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-')), 'root');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), [
    'template:',
    '  name: nestled-template',
    '  path: ../nestled-template',
    '# Keep this operator note intact.',
    'projects: []',
    ''
  ].join('\n'));
  const before = fs.readFileSync(path.join(root, 'upgrader.config.yaml'), 'utf8');

  const config = loadConfig(root);
  const discovered = addDiscoveredProjects(config, root);

  assert.deepEqual(discovered, []);
  assert.equal(fs.readFileSync(path.join(root, 'upgrader.config.yaml'), 'utf8'), before);
});

test('summarizes project statuses from downstream log', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrades = loadUpgrades(root);
  writeUpgradeLog(config.projects[0], {
    template: { repo: 'nestled-template' },
    upgrades: {
      '2026-05-13-auth-session-hardening': { status: 'skipped', reason: 'Custom auth.' }
    }
  }, root);

  const log = readUpgradeLog(config.projects[0], root);
  assert.equal(log.upgrades['2026-05-13-auth-session-hardening'].status, 'skipped');
  assert.equal(summarizeProject(config.projects[0], upgrades, root).counts.skipped, 1);
});

test('recognizes declared legacy ids as completed upgrade log entries', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrades = loadUpgrades(root);
  writeUpgradeLog(config.projects[0], {
    template: { repo: 'nestled-template' },
    upgrades: {
      '2026-05-13-auth-hardening-old': { status: 'adapted', notes: 'Historical hand-written id.' }
    }
  }, root);

  const summary = summarizeProject(config.projects[0], upgrades, root);
  assert.equal(summary.counts.adapted, 1);
  assert.deepEqual(summary.orphans, []);
  assert.equal(inspectPlan(config.projects[0], upgrades[0], root).recommendation, 'no-op');
  assert.equal(upgradeAll(config, upgrades, root)[0].recommendation, 'no-op');
  assert.match(reportForProject(config.projects[0], upgrades, root), /2026-05-13-auth-session-hardening: adapted/);
});

test('findUpgrade prefers the downstream record when a legacy id matches both pipelines', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-13-auth-session-hardening.nestled-dev-template.yaml'), `
id: 2026-05-13-auth-session-hardening
title: Auth session hardening promotion
priority: high
area: auth
type: security
delivery: code-patch
sourceRepo: nestled-dev-template
intent: Promotion source record.
affectedPaths: []
verification: []
`);

  const upgrade = findUpgrade(loadUpgrades(root), '2026-05-13-auth-hardening-old');
  assert.equal(upgrade.id, '2026-05-13-auth-session-hardening');
  assert.equal(upgrade.sourceRepo || 'nestled-template', 'nestled-template');
  assert.equal(path.basename(upgrade.recordPath), '2026-05-13-auth-session-hardening.yaml');
});

test('does not report source-scoped catalog records as orphaned log entries', () => {
  const root = fixture();
  const config = loadConfig(root);
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-17-promotion-only.nestled-dev-template.yaml'), `
id: 2026-05-17-promotion-only
title: Promotion only
priority: normal
area: auth
type: security
delivery: code-patch
sourceRepo: nestled-dev-template
intent: Promotion source record.
affectedPaths: []
verification: []
`);
  const catalog = loadUpgrades(root);
  const downstream = catalog.filter((upgrade) => !upgrade.sourceRepo || upgrade.sourceRepo === 'nestled-template');
  writeUpgradeLog(config.projects[0], {
    template: { repo: 'nestled-template' },
    upgrades: {
      '2026-05-17-promotion-only': { status: 'applied' }
    }
  }, root);

  const summary = summarizeProject(config.projects[0], downstream, root, catalog);
  assert.equal(summary.counts.pending, 1);
  assert.deepEqual(summary.orphans, []);
});

test('plans forked areas as adapt or review', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrade = loadUpgrades(root)[0];
  const plan = inspectPlan(config.projects[0], upgrade, root);
  assert.equal(plan.recommendation, 'adapt-or-review');
  assert.equal(plan.affectedPaths[0].exists, true);
});

test('plans package delivery as a dependency bump instead of direct patching', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrade = {
    id: '2026-05-13-shared-auth',
    area: 'auth',
    delivery: 'package-release',
    packageReleases: [{
      name: '@nestledjs/auth',
      sourcePath: 'libs/auth',
      targetVersion: '1.1.0',
      versionRange: '^1.1.0'
    }],
    affectedPaths: ['apps/api/src/auth/**']
  };
  const plan = inspectPlan(config.projects[0], upgrade, root);
  assert.equal(plan.recommendation, 'package-release');
  assert.match(plan.reason, /@nestledjs\/auth/);
});

test('blocks package delivery while release version is unresolved', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrade = {
    id: '2026-05-13-shared-components',
    area: 'ui',
    delivery: 'package-release',
    packageReleases: [{
      name: '@nestledjs/shared-components',
      sourcePath: 'libs/shared-components'
    }]
  };
  const plan = inspectPlan(config.projects[0], upgrade, root);
  assert.equal(plan.recommendation, 'pending-release');
});

test('discovers sibling projects and initializes local logs', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const project = path.join(parent, 'project-b');
  const unrelated = path.join(parent, 'unrelated-tool');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"project-b-nestled","scripts":{"test":"node --version"}}');
  fs.writeFileSync(path.join(unrelated, 'package.json'), '{"name":"unrelated-tool"}');
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);

  const config = loadConfig(root);
  const discovered = addDiscoveredProjects(config, root);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].name, 'project-b');
  assert.ok(fs.existsSync(path.join(project, '.nestled', 'upgrade-log.yaml')));
});

test('bulk log initialization skips template promotion targets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  const template = path.join(root, 'nestled-template');
  const project = path.join(root, 'project-a');
  fs.mkdirSync(path.join(template, '.nestled'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: nestled-template
    defaultBranch: main
    role: template-promotion
  - name: project-a
    path: project-a
    defaultBranch: main
`);
  const templateLogPath = path.join(template, '.nestled', 'upgrade-log.yaml');
  const originalTemplateLog = [
    'template:',
    '  repo: nestled-template',
    'upgrades:',
    '  old-template-decision:',
    '    status: blocked',
    "    reviewedAt: '2026-07-31T00:00:00.000Z'",
    ''
  ].join('\n');
  fs.writeFileSync(templateLogPath, originalTemplateLog);

  const config = loadConfig(root);
  const initialized = initializeAllLogs(config, root);

  assert.deepEqual(downstreamProjects(config).map((item) => item.name), ['project-a']);
  assert.deepEqual(initialized.map((item) => item.project), ['project-a']);
  assert.equal(fs.readFileSync(templateLogPath, 'utf8'), originalTemplateLog);
  assert.ok(fs.existsSync(path.join(project, '.nestled', 'upgrade-log.yaml')));
});

test('initializing a downstream ledger keeps the update feed settings', () => {
  const root = fixture();
  const config = loadConfig(root);
  const project = config.projects[0];
  writeUpgradeLog(project, {
    template: {
      repo: 'nestled-template',
      originCommit: 'aaaaaaa',
      lastReviewedCommit: 'bbbbbbb',
      channel: 'canary',
      baselineRelease: '2026.09.1',
      remote: 'https://example.com/nestled-template.git',
      ref: 'develop'
    },
    upgrades: {}
  }, root);

  initializeUpgradeLog(project, config, root);

  const template = readUpgradeLog(project, root).template;
  assert.equal(template.channel, 'canary');
  assert.equal(template.baselineRelease, '2026.09.1');
  assert.equal(template.remote, 'https://example.com/nestled-template.git');
  assert.equal(template.ref, 'develop');
  assert.equal(template.lastReviewedCommit, 'bbbbbbb');
});

test('initializing a downstream ledger keeps the stack record and stack exceptions', () => {
  const root = fixture();
  const config = loadConfig(root);
  const project = config.projects[0];
  const stack = { release: '2026.12.1', syncedAt: '2026-12-27T00:00:00.000Z', changed: ['react@^19.0.0→19.3.0'] };
  const stackExceptions = { '@types/react': { version: '19.1.0', paths: ['apps/mobile'], reason: 'Kept for now.' } };
  writeUpgradeLog(project, { template: { originCommit: 'aaaaaaa' }, upgrades: {}, stack, stackExceptions }, root);

  initializeUpgradeLog(project, config, root);

  const log = readUpgradeLog(project, root);
  assert.deepEqual(log.stack, stack);
  assert.deepEqual(log.stackExceptions, stackExceptions);
});

test('normalizes downstream upgrade logs without touching template promotion ledgers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  const template = path.join(root, 'nestled-template');
  const project = path.join(root, 'project-a');
  fs.mkdirSync(path.join(template, '.nestled'), { recursive: true });
  fs.mkdirSync(path.join(project, '.nestled'), { recursive: true });
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: nestled-template
    defaultBranch: main
    role: template-promotion
  - name: project-a
    path: project-a
    defaultBranch: main
`);
  const templateLogPath = path.join(template, '.nestled', 'upgrade-log.yaml');
  const projectLogPath = path.join(project, '.nestled', 'upgrade-log.yaml');
  const templateLog = [
    'template:',
    '  repo: nestled-template',
    'upgrades:',
    '  old-template-decision:',
    '    status: blocked',
    "    reviewedAt: '2026-07-31T00:00:00.000Z'",
    ''
  ].join('\n');
  const nonCanonicalProjectLog = [
    'template:',
    '  repo: nestled-template',
    'upgrades:',
    '  2026-07-31-backlog:',
    '    status: adapted',
    "    reviewedAt: '2026-07-31T00:00:00.000Z'",
    '    notes: "Already implemented here; no change made."',
    ''
  ].join('\n');
  fs.writeFileSync(templateLogPath, templateLog);
  fs.writeFileSync(projectLogPath, nonCanonicalProjectLog);

  const config = loadConfig(root);
  const check = normalizeUpgradeLogs(config, root, { check: true });
  assert.deepEqual(check.map((item) => [item.project, item.changed, item.skipped || false]), [
    ['project-a', true, false]
  ]);
  assert.equal(fs.readFileSync(projectLogPath, 'utf8'), nonCanonicalProjectLog);

  const result = normalizeUpgradeLogs(config, root);
  assert.deepEqual(result.map((item) => [item.project, item.changed, item.skipped || false]), [
    ['project-a', true, false]
  ]);
  assert.equal(fs.readFileSync(templateLogPath, 'utf8'), templateLog);
  assert.equal(fs.readFileSync(projectLogPath, 'utf8'), [
    'template:',
    '  repo: nestled-template',
    'upgrades:',
    '  2026-07-31-backlog:',
    '    status: adapted',
    '    reviewedAt: "2026-07-31T00:00:00.000Z"',
    '    notes: Already implemented here; no change made.',
    ''
  ].join('\n'));

  const secondCheck = normalizeUpgradeLogs(config, root, { check: true });
  assert.equal(secondCheck[0].changed, false);
});

test('plans every project and upgrade in one dry-run', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrades = loadUpgrades(root);
  initializeAllLogs(config, root);
  const plans = planAll(config, upgrades, root);
  assert.equal(plans.length, 1);
  assert.ok(fs.existsSync(path.join(root, 'reports', 'upgrade-rollup.md')));
});

test('dry-run planning preserves existing reports for already recorded upgrades', () => {
  const root = fixture();
  const config = loadConfig(root);
  const upgrades = loadUpgrades(root);
  writeUpgradeLog(config.projects[0], {
    template: { repo: 'nestled-template' },
    upgrades: {
      '2026-05-13-auth-session-hardening': { status: 'adapted', notes: 'Completed with local changes.' }
    }
  }, root);
  const reportPath = path.join(root, 'reports', 'project-a', '2026-05-13-auth-session-hardening.md');
  const report = [
    '# Auth session hardening',
    '',
    'Mode: apply',
    'Outcome: adapted',
    'Detailed adaptation notes that should not be replaced by a no-op dry-run report.',
    ''
  ].join('\n');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, report);

  const plans = planAll(config, upgrades, root);

  assert.equal(plans[0].recommendation, 'no-op');
  assert.equal(fs.readFileSync(reportPath, 'utf8'), report);
});

test('applies a clean patch on an upgrade branch and records history', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  const project = path.join(root, 'project-a');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'hello.txt'), 'hello\n');
  git(project, ['init']);
  git(project, ['config', 'user.email', 'test@example.com']);
  git(project, ['config', 'user.name', 'Test User']);
  git(project, ['config', 'commit.gpgsign', 'false']);
  git(project, ['add', 'hello.txt']);
  git(project, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: project-a
    path: project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
`);
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-13-hello.yaml'), `
id: 2026-05-13-hello
title: Hello
priority: normal
area: docs
type: cleanup
delivery: code-patch
intent: Change hello text.
affectedPaths:
  - hello.txt
patch:
  path: patches/2026-05-13-hello.diff
verification: []
`);
  fs.writeFileSync(path.join(root, 'patches', '2026-05-13-hello.diff'), `diff --git a/hello.txt b/hello.txt
index ce01362..94954ab 100644
--- a/hello.txt
+++ b/hello.txt
@@ -1 +1 @@
-hello
+hello upgraded
`);

  const config = loadConfig(root);
  const upgrade = loadUpgrades(root)[0];
  const result = applyUpgrade(config.projects[0], upgrade, config, root);
  const log = readUpgradeLog(config.projects[0], root);
  assert.equal(result.patch.applied, true);
  assert.equal(fs.readFileSync(path.join(project, 'hello.txt'), 'utf8'), 'hello upgraded\n');
  assert.equal(log.upgrades['2026-05-13-hello'].status, 'applied');
  assert.equal(gitOutput(project, ['branch', '--show-current']), 'nestled-upgrade/2026-05-13-hello');
  assert.equal(gitOutput(project, ['status', '--porcelain']), '');
});

test('template promotion excludes package manifests and package source from raw patches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  const project = path.join(root, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(project, 'libs', 'data-browser', 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'app.txt'), 'app one\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"nestled-template","scripts":{"test":"old"}}\n');
  fs.writeFileSync(path.join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  fs.writeFileSync(path.join(project, 'libs', 'data-browser', 'src', 'index.ts'), 'export const value = 1;\n');
  git(project, ['init']);
  git(project, ['config', 'user.email', 'test@example.com']);
  git(project, ['config', 'user.name', 'Test User']);
  git(project, ['config', 'commit.gpgsign', 'false']);
  git(project, ['add', 'app.txt', 'package.json', 'pnpm-lock.yaml', 'libs/data-browser/src/index.ts']);
  git(project, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-dev-template
  path: ../nestled-dev-template
  mainBranch: main
projects:
  - name: nestled-template
    path: nestled-template
    defaultBranch: main
    role: template-promotion
    promotion:
      rawPatchExcludes:
        - package.json
        - pnpm-lock.yaml
        - libs/data-browser/**
    forkedAreas: []
    verification: []
`);
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-15-promote.yaml'), `
id: 2026-05-15-promote
title: Promote template
priority: normal
area: web
type: cleanup
delivery: code-patch
intent: Bring allowed template app code forward.
affectedPaths:
  - app.txt
  - package.json
  - pnpm-lock.yaml
  - libs/data-browser/**
patch:
  path: patches/2026-05-15-promote.diff
verification: []
`);
  fs.writeFileSync(path.join(root, 'patches', '2026-05-15-promote.diff'), `diff --git a/app.txt b/app.txt
index 8128ed5..e376fb9 100644
--- a/app.txt
+++ b/app.txt
@@ -1 +1 @@
-app one
+app two
diff --git a/package.json b/package.json
index ce02f7c..a1f7f08 100644
--- a/package.json
+++ b/package.json
@@ -1 +1 @@
-{"name":"nestled-template","scripts":{"test":"old"}}
+{"name":"nestled-template","scripts":{"test":"new"}}
diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
index 85f38f9..b2b3d13 100644
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -1 +1 @@
-lockfileVersion: 9.0
+lockfileVersion: 10.0
diff --git a/libs/data-browser/src/index.ts b/libs/data-browser/src/index.ts
index de213b3..328931a 100644
--- a/libs/data-browser/src/index.ts
+++ b/libs/data-browser/src/index.ts
@@ -1 +1 @@
-export const value = 1;
+export const value = 2;
`);

  const config = loadConfig(root);
  const upgrade = loadUpgrades(root)[0];
  const result = applyUpgrade(config.projects[0], upgrade, config, root);
  assert.equal(result.patch.applied, true);
  assert.equal(fs.readFileSync(path.join(project, 'app.txt'), 'utf8'), 'app two\n');
  assert.equal(fs.readFileSync(path.join(project, 'package.json'), 'utf8'), '{"name":"nestled-template","scripts":{"test":"old"}}\n');
  assert.equal(fs.readFileSync(path.join(project, 'pnpm-lock.yaml'), 'utf8'), 'lockfileVersion: 9.0\n');
  assert.equal(fs.readFileSync(path.join(project, 'libs', 'data-browser', 'src', 'index.ts'), 'utf8'), 'export const value = 1;\n');
  assert.ok(result.patch.excludedPaths.includes('package.json'));
  assert.ok(result.patch.excludedPaths.includes('libs/data-browser/**'));
});

test('template promotion blocks code patches that only touch excluded paths', () => {
  const root = fixture();
  const project = {
    name: 'nestled-template',
    path: 'downstream/project-a',
    role: 'template-promotion',
    rawPatchExcludes: ['package.json'],
    forkedAreas: [],
    verification: []
  };
  const upgrade = {
    id: '2026-05-15-package-json-only',
    area: 'infra',
    delivery: 'code-patch',
    affectedPaths: ['package.json']
  };

  const plan = inspectPlan(project, upgrade, root);
  assert.equal(plan.recommendation, 'blocked');
  assert.match(plan.reason, /excluded from raw promotion/);
});

test('sync-template baselines first run and creates an upgrade after template moves', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  const project = path.join(parent, 'project-a');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', 'README.md']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: project-a
    path: ../project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
`);

  const config = loadConfig(root);
  const baseline = syncTemplate(config, root);
  assert.equal(baseline.created, false);
  fs.writeFileSync(path.join(template, 'README.md'), 'two\n');
  git(template, ['add', 'README.md']);
  git(template, ['commit', '-m', 'update readme']);
  const created = syncTemplate(config, root);
  assert.equal(created.created, true);
  assert.equal(loadUpgrades(root).length, 1);
});

test('sync-template skips metadata-only .nestled changes', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);

  const config = loadConfig(root);
  syncTemplate(config, root);
  fs.writeFileSync(path.join(template, '.nestled', 'upgrade-log.yaml'), 'upgrades: {}\n');
  git(template, ['add', '.nestled/upgrade-log.yaml']);
  git(template, ['commit', '-m', 'add template ledger']);

  const result = syncTemplate(config, root);

  assert.equal(result.created, false);
  assert.match(result.reason, /\.nestled metadata/);
  assert.equal(loadUpgrades(root).length, 0);
});

test('sync-template skips update-feed-only changes', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled-upgrades'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'channels:\n  canary: 2026.10.1\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);

  const config = loadConfig(root);
  syncTemplate(config, root);
  // Promoting a release to stable commits only the feed manifest.
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'channels:\n  canary: 2026.10.1\n  stable: 2026.10.1\n');
  git(template, ['add', '.nestled-upgrades/manifest.yaml']);
  git(template, ['commit', '-m', 'feed: promote 2026.10.1 to stable']);

  const result = syncTemplate(config, root);

  assert.equal(result.created, false);
  assert.match(result.reason, /update feed/);
  assert.equal(loadUpgrades(root).length, 0);
});

test('a note patch leaves out feed publications and per-clone metadata in its range', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled-upgrades'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled-updates', 'upgrade-notes'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'channels:\n  canary: 2026.10.1\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);
  const config = loadConfig(root);
  syncTemplate(config, root);

  // The previous release is published to the feed, then the next fix lands, in one sync range.
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'channels:\n  canary: 2026.10.2\n');
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'previous.diff'), 'old patch\n');
  fs.mkdirSync(path.join(template, '.nestled'), { recursive: true });
  fs.writeFileSync(path.join(template, '.nestled', 'upgrade-log.yaml'), 'template:\n  baselineRelease: 2026.10.2\n');
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'feed: publish 2026.10.2']);
  fs.writeFileSync(path.join(template, 'README.md'), 'two\n');
  fs.writeFileSync(path.join(template, '.nestled-updates', 'upgrade-notes', '2026-10-04-fix.yaml'), `
id: 2026-10-04-fix
title: A fix
priority: normal
area: api
type: bugfix
delivery: code-patch
intent: Fix it.
why: It was broken.
`);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'fix']);

  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  const patch = fs.readFileSync(path.join(root, 'patches', '2026-10-04-fix.diff'), 'utf8');
  assert.match(patch, /README\.md/);
  assert.doesNotMatch(patch, /\.nestled-upgrades\//);
  assert.doesNotMatch(patch, /\.nestled\//);
});

test('template.patchExcludes keeps configured template-only paths out of note patches', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled-updates', 'upgrade-notes'), { recursive: true });
  fs.mkdirSync(path.join(template, 'automation'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  fs.writeFileSync(path.join(template, 'automation', 'agent.config'), '{}\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
  patchExcludes:
    - automation/
projects: []
`);
  const config = loadConfig(root);
  syncTemplate(config, root);

  // A commit to the excluded path alone is not a template change for downstream projects.
  fs.writeFileSync(path.join(template, 'automation', 'agent.config'), '{"memory": "2G"}\n');
  git(template, ['commit', '-am', 'automation: raise memory']);
  const automationOnly = syncTemplate(config, root);
  assert.equal(automationOnly.created, false);
  assert.match(automationOnly.reason, /patchExcludes/);

  // In a range shared with a note's change, the note patch still leaves the excluded path out.
  fs.writeFileSync(path.join(template, 'automation', 'agent.config'), '{"memory": "3G"}\n');
  git(template, ['commit', '-am', 'automation: raise memory again']);
  fs.writeFileSync(path.join(template, 'README.md'), 'two\n');
  fs.writeFileSync(path.join(template, '.nestled-updates', 'upgrade-notes', '2026-10-04-fix.yaml'), `
id: 2026-10-04-fix
title: A fix
priority: normal
area: api
type: bugfix
delivery: code-patch
intent: Fix it.
why: It was broken.
`);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'fix']);
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  const patch = fs.readFileSync(path.join(root, 'patches', '2026-10-04-fix.diff'), 'utf8');
  assert.match(patch, /README\.md/);
  assert.doesNotMatch(patch, /automation\//);
});

test('create-upgrade normalizes patchExcludes before filtering affected paths', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(template, 'automation'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  fs.writeFileSync(path.join(template, 'automation', 'agent.config'), '{}\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  const from = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: template, encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(template, 'README.md'), 'two\n');
  fs.writeFileSync(path.join(template, 'automation', 'agent.config'), '{"memory": "2G"}\n');
  git(template, ['commit', '-am', 'change']);
  const to = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: template, encoding: 'utf8' }).stdout.trim();

  const draft = createDraftUpgrade({ from, to, templatePath: '../nestled-template', patchExcludes: ['./automation/'] }, root);
  const record = parseYaml(fs.readFileSync(draft.upgradePath, 'utf8'));
  assert.deepEqual(record.affectedPaths, ['README.md']);
  assert.doesNotMatch(fs.readFileSync(draft.patchPath, 'utf8'), /automation\//);
  assert.throws(
    () => createDraftUpgrade({ from: to, to: from, templatePath: '../nestled-template', patchExcludes: 'automation' }, root),
    /patchExcludes must be a list/,
  );
});

test('template.patchExcludes must be a list of paths', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
  patchExcludes: automation
projects: []
`);
  const config = loadConfig(root);
  syncTemplate(config, root);
  fs.writeFileSync(path.join(template, 'README.md'), 'two\n');
  git(template, ['commit', '-am', 'change']);
  assert.throws(() => syncTemplate(config, root), /patchExcludes must be a list/);
});

// --- sync: archived notes, edited notes, and per-note patches ------------------------------

function syncFixture(files = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  writeTemplateFiles(template, { 'README.md': 'one\n', ...files });
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', '.']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);
  const config = loadConfig(root);
  syncTemplate(config, root);
  return { root, template, config };
}

function writeTemplateFiles(template, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(template, rel)), { recursive: true });
    fs.writeFileSync(path.join(template, rel), content);
  }
}

function commitTemplate(template, files, message) {
  writeTemplateFiles(template, files);
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', message]);
}

function noteYaml(id, affectedPaths = [], extra = '') {
  const paths = affectedPaths.length ? `affectedPaths:\n${affectedPaths.map((entry) => `  - "${entry}"`).join('\n')}\n` : '';
  return `id: ${id}\ntitle: Note ${id}\npriority: normal\narea: api\ntype: bugfix\ndelivery: code-patch\nintent: Do ${id}.\nwhy: Because.\n${paths}${extra}`;
}

const NOTES = '.nestled-updates/upgrade-notes';

test('sync-template never creates a record for an archived upgrade note', () => {
  const { root, template, config } = syncFixture({
    [`${NOTES}/archive/2026-01-01-retired.yaml`]: noteYaml('2026-01-01-retired', ['README.md']),
    [`${NOTES}/2026-02-01-active.yaml`]: noteYaml('2026-02-01-active', ['README.md']),
  });

  // A formatting-only change to an archived note is not an upgrade, and creates nothing at all.
  commitTemplate(template, {
    [`${NOTES}/archive/2026-01-01-retired.yaml`]: `${noteYaml('2026-01-01-retired', ['README.md'])}\n`,
  }, 'format archived note');
  const reformat = syncTemplate(config, root);
  assert.equal(reformat.created, false);
  assert.match(reformat.reason, /archived or retired upgrade notes/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'upgrades')), []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'patches')), []);

  // Retiring a note in the same range as a new one records only the new one.
  git(template, ['mv', `${NOTES}/2026-02-01-active.yaml`, `${NOTES}/archive/2026-02-01-active.yaml`]);
  commitTemplate(template, {
    'README.md': 'two\n',
    [`${NOTES}/2026-03-01-new.yaml`]: noteYaml('2026-03-01-new', ['README.md']),
  }, 'retire one note, add another');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  assert.deepEqual(loadUpgrades(root).map((upgrade) => upgrade.id), ['2026-03-01-new']);
});

test('retiring a note creates nothing even when Git reports the move as a delete plus an add', () => {
  const { root, template, config } = syncFixture({
    [`${NOTES}/2026-02-01-active.yaml`]: noteYaml('2026-02-01-active', ['README.md']),
  });
  git(template, ['config', 'diff.renames', 'false']);
  fs.mkdirSync(path.join(template, NOTES, 'archive'), { recursive: true });
  git(template, ['mv', `${NOTES}/2026-02-01-active.yaml`, `${NOTES}/archive/2026-02-01-active.yaml`]);
  git(template, ['commit', '-m', 'retire note']);
  const result = syncTemplate(config, root);
  assert.equal(result.created, false);
  assert.match(result.reason, /retired upgrade notes/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'upgrades')), []);
});

test('a change only an already-recorded note claims is reported, not hidden', () => {
  const { root, template, config } = syncFixture({ 'apps/api/main.ts': 'a\n', 'tools/script.sh': 'a\n' });
  commitTemplate(template, {
    'apps/api/main.ts': 'b\n',
    [`${NOTES}/2026-08-01-api.yaml`]: noteYaml('2026-08-01-api', ['apps/api/**']),
  }, 'api');
  assert.equal(syncTemplate(config, root).created, true);

  // The recorded API note is edited alongside its code and a new docs note arrives.
  commitTemplate(template, {
    'README.md': 'two\n',
    'apps/api/main.ts': 'c\n',
    [`${NOTES}/2026-08-01-api.yaml`]: noteYaml('2026-08-01-api', ['apps/api/**'], 'review: Follow-up.\n'),
    [`${NOTES}/2026-08-02-docs.yaml`]: noteYaml('2026-08-02-docs', ['README.md']),
  }, 'follow-up and docs');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  assert.deepEqual(result.changedNotes, ['2026-08-01-api']);
  assert.deepEqual(result.unclaimedPaths, ['apps/api/main.ts']);
  const docs = fs.readFileSync(path.join(root, 'patches', '2026-08-02-docs.diff'), 'utf8');
  assert.doesNotMatch(docs, /apps\/api/);

  // Two recorded notes edited next to an unrelated change: nothing is created, the change is named.
  commitTemplate(template, {
    'tools/script.sh': 'b\n',
    [`${NOTES}/2026-08-01-api.yaml`]: noteYaml('2026-08-01-api', ['apps/api/**'], 'review: Again.\n'),
    [`${NOTES}/2026-08-02-docs.yaml`]: noteYaml('2026-08-02-docs', ['README.md'], 'review: Again.\n'),
  }, 'edit both notes');
  const edited = syncTemplate(config, root);
  assert.equal(edited.created, false);
  assert.deepEqual(edited.changedNotes.sort(), ['2026-08-01-api', '2026-08-02-docs']);
  assert.deepEqual(edited.unclaimedPaths, ['tools/script.sh']);
});

test('an edited note keeps its existing record and patch, and is reported', () => {
  const { root, template, config } = syncFixture();
  commitTemplate(template, {
    'README.md': 'two\n',
    [`${NOTES}/2026-04-01-fix.yaml`]: noteYaml('2026-04-01-fix', ['README.md']),
  }, 'fix');
  assert.equal(syncTemplate(config, root).created, true);
  const recordPath = path.join(root, 'upgrades', '2026-04-01-fix.yaml');
  const patchPath = path.join(root, 'patches', '2026-04-01-fix.diff');
  const record = fs.readFileSync(recordPath, 'utf8');
  const patch = fs.readFileSync(patchPath, 'utf8');

  commitTemplate(template, {
    'README.md': 'three\n',
    [`${NOTES}/2026-04-01-fix.yaml`]: noteYaml('2026-04-01-fix', ['README.md'], 'review: Reworded.\n'),
  }, 'reword the note');
  const result = syncTemplate(config, root);
  assert.equal(result.created, false);
  assert.deepEqual(result.changedNotes, ['2026-04-01-fix']);
  assert.match(result.reason, /kept unchanged.*2026-04-01-fix/);
  assert.equal(fs.readFileSync(recordPath, 'utf8'), record);
  assert.equal(fs.readFileSync(patchPath, 'utf8'), patch);
});

test('a single note in a range keeps the whole range as its patch', () => {
  const { root, template, config } = syncFixture({ 'apps/api/main.ts': 'a\n' });
  commitTemplate(template, {
    'README.md': 'two\n',
    'apps/api/main.ts': 'b\n',
    [`${NOTES}/2026-05-01-docs.yaml`]: noteYaml('2026-05-01-docs', ['README.md']),
  }, 'docs');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  assert.deepEqual(result.unclaimedPaths, []);
  const patch = fs.readFileSync(path.join(root, 'patches', '2026-05-01-docs.diff'), 'utf8');
  assert.match(patch, /README\.md/);
  assert.match(patch, /apps\/api\/main\.ts/);
});

test('notes sharing a range each get only the paths their affectedPaths declare', () => {
  const { root, template, config } = syncFixture({
    'CONTRIBUTING.md': 'one\n',
    'apps/api/src/auth/session.ts': 'a\n',
    'libs/forms/src/index.ts': 'a\n',
    'libs/forms/src/deep/other.ts': 'a\n',
    'apps/web/old-name.ts': 'unchanged content that is long enough to be detected as a rename\n',
    'tools/script.sh': 'a\n',
  });
  git(template, ['mv', 'apps/web/old-name.ts', 'apps/web/new-name.ts']);
  commitTemplate(template, {
    'CONTRIBUTING.md': 'two\n',
    'apps/api/src/auth/session.ts': 'b\n',
    'libs/forms/src/index.ts': 'b\n',
    'libs/forms/src/deep/other.ts': 'b\n',
    'tools/script.sh': 'b\n',
    [`${NOTES}/2026-06-01-big.yaml`]: noteYaml('2026-06-01-big', ['apps/api/**', 'libs/*/src/index.ts', 'apps/web/new-name.ts']),
    [`${NOTES}/2026-06-01-small.yaml`]: noteYaml('2026-06-01-small', ['./CONTRIBUTING.md']),
  }, 'release');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);

  const big = fs.readFileSync(path.join(root, 'patches', '2026-06-01-big.diff'), 'utf8');
  assert.match(big, /apps\/api\/src\/auth\/session\.ts/);
  assert.match(big, /libs\/forms\/src\/index\.ts/);
  // `*` stays within one segment, so the deeper file is not claimed by `libs/*/src/index.ts`.
  assert.doesNotMatch(big, /libs\/forms\/src\/deep/);
  // A rename travels whole when the note claims either side.
  assert.match(big, /rename from apps\/web\/old-name\.ts/);
  assert.match(big, /rename to apps\/web\/new-name\.ts/);
  assert.doesNotMatch(big, /CONTRIBUTING\.md/);
  assert.doesNotMatch(big, /upgrade-notes/);

  const small = fs.readFileSync(path.join(root, 'patches', '2026-06-01-small.diff'), 'utf8');
  assert.match(small, /CONTRIBUTING\.md/);
  assert.doesNotMatch(small, /apps\//);
  assert.doesNotMatch(small, /libs\//);

  // Changes no note claims are named, not silently dropped. The notes themselves are bookkeeping.
  assert.deepEqual(result.unclaimedPaths.sort(), ['libs/forms/src/deep/other.ts', 'tools/script.sh']);

  // The patch applies cleanly to a copy of the template at the range start.
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-clone-'));
  git(clone, ['clone', '--quiet', template, '.']);
  git(clone, ['checkout', '--quiet', result.from]);
  git(clone, ['apply', '--check', path.join(root, 'patches', '2026-06-01-big.diff')]);
  git(clone, ['apply', '--check', path.join(root, 'patches', '2026-06-01-small.diff')]);
});

test('a note whose share of a multi-note range is empty is recorded without a patch', () => {
  const { root, template, config } = syncFixture({ 'CONTRIBUTING.md': 'one\n' });
  commitTemplate(template, {
    'CONTRIBUTING.md': 'two\n',
    [`${NOTES}/2026-07-01-docs.yaml`]: noteYaml('2026-07-01-docs', ['CONTRIBUTING.md']),
    [`${NOTES}/2026-07-01-stale.yaml`]: noteYaml('2026-07-01-stale', ['apps/api/**']),
  }, 'two notes');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  const stale = result.drafts.find((draft) => draft.id === '2026-07-01-stale');
  assert.equal(stale.patchOmitted, true);
  assert.equal(fs.existsSync(path.join(root, 'patches', '2026-07-01-stale.diff')), false);
  const record = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-07-01-stale');
  assert.equal(record.patch, undefined);
  assert.match(record.patchOmitted, /affectedPaths/);
});

test('affectedPathMatches follows plain-path and glob semantics', () => {
  assert.equal(affectedPathMatches('apps/api', 'apps/api/src/x.ts'), true);
  assert.equal(affectedPathMatches('apps/api/', 'apps/api'), true);
  assert.equal(affectedPathMatches('./README.md', 'README.md'), true);
  assert.equal(affectedPathMatches('apps/api', 'apps/apiary/x.ts'), false);
  assert.equal(affectedPathMatches('apps/api/**', 'apps/api/src/deep/x.ts'), true);
  assert.equal(affectedPathMatches('apps/api/**', 'apps/web/x.ts'), false);
  assert.equal(affectedPathMatches('**/schema.prisma', 'schema.prisma'), true);
  assert.equal(affectedPathMatches('**/schema.prisma', 'libs/db/prisma/schema.prisma'), true);
  assert.equal(affectedPathMatches('libs/*/src/index.ts', 'libs/forms/src/index.ts'), true);
  assert.equal(affectedPathMatches('libs/*/src/index.ts', 'libs/a/b/src/index.ts'), false);
  assert.equal(affectedPathMatches('libs/*', 'libs/forms/src/index.ts'), true);
  assert.equal(affectedPathMatches('apps/*.ts', 'apps/main.ts'), true);
  assert.equal(affectedPathMatches('apps/*.ts', 'apps/mainxts'), false);
  assert.equal(affectedPathMatches('file?.md', 'file1.md'), true);
  assert.equal(affectedPathMatches('', 'README.md'), false);
});

test('sync-template copies upgrade notes from dev template contract', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-dev-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(template, '.nestled-updates', 'upgrade-notes'), { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'one\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', 'README.md']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-dev-template
  path: ../nestled-dev-template
  mainBranch: main
projects: []
`);
  const config = loadConfig(root);
  syncTemplate(config, root);
  fs.writeFileSync(path.join(template, '.nestled-updates', 'upgrade-notes', '2026-05-13-data-browser.yaml'), `
id: 2026-05-13-data-browser
title: Data browser release
priority: normal
area: data-browser
type: deps
delivery: package-release
packageReleases:
  - name: '@nestledjs/data-browser'
    sourcePath: libs/data-browser
    targetVersion: 1.1.0
    versionRange: ^1.1.0
intent: Use the package.
why: Package contains the implementation.
`);
  git(template, ['add', '.nestled-updates/upgrade-notes/2026-05-13-data-browser.yaml']);
  git(template, ['commit', '-m', 'add data browser upgrade note']);

  const result = syncTemplate(config, root);
  const upgrade = loadUpgrades(root)[0];
  assert.equal(result.created, true);
  assert.equal(upgrade.id, '2026-05-13-data-browser');
  assert.equal(upgrade.delivery, 'package-release');
  assert.equal(upgrade.packageReleases[0].name, '@nestledjs/data-browser');
  assert.equal(upgrade.sourceRepo, 'nestled-dev-template');
});

test('promotion uses dev-template while downstream sync uses nestled-template', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  const project = path.join(parent, 'project-a');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'README.md'), 'dev one\n');
  fs.writeFileSync(path.join(template, 'README.md'), 'template one\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
  - name: project-a
    path: ../project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  promoteTemplate(config, root, { dryRun: true });
  syncTemplate(config, root);
  fs.writeFileSync(path.join(devTemplate, 'README.md'), 'dev two\n');
  git(devTemplate, ['add', 'README.md']);
  git(devTemplate, ['commit', '-m', 'update dev']);
  fs.writeFileSync(path.join(template, 'README.md'), 'template two\n');
  git(template, ['add', 'README.md']);
  git(template, ['commit', '-m', 'update template']);

  const promotion = promoteTemplate(config, root, { dryRun: true });
  const downstream = syncTemplate(config, root);
  const upgrades = loadUpgrades(root);
  const downstreamPlans = planAll(config, upgrades, root);

  assert.equal(promotion.sync.created, true);
  assert.equal(downstream.created, true);
  assert.ok(upgrades.some((upgrade) => upgrade.sourceRepo === 'nestled-dev-template'));
  assert.ok(upgrades.some((upgrade) => upgrade.sourceRepo === 'nestled-template'));
  assert.equal(downstreamPlans.length, 1);
  assert.equal(downstreamPlans[0].project, 'project-a');
  assert.equal(upgrades.find((upgrade) => upgrade.id === downstreamPlans[0].upgrade).sourceRepo, 'nestled-template');
});

test('a note id promoted to the template still yields a downstream-eligible record', () => {
  // Regression: promotion used to grab the unscoped upgrades/<id>.yaml slot, so
  // downstream sync skipped creating its own nestled-template-sourced record and
  // the fix never reached product projects. Promotion records are now source-scoped.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-collision-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  const project = path.join(parent, 'project-a');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  for (const repo of [devTemplate, template]) {
    fs.mkdirSync(path.join(repo, '.nestled-updates', 'upgrade-notes'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), 'one\n');
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
  - name: project-a
    path: ../project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  // Baseline both pipelines at the initial commit.
  promoteTemplate(config, root, { dryRun: true });
  syncTemplate(config, root);

  // The identical upgrade note lands in BOTH the dev template and the template.
  const note = [
    'id: 2026-06-21-shared-fix',
    'title: Shared fix',
    'priority: normal',
    'area: web',
    'type: correctness',
    'delivery: code-patch',
    'intent: Apply the shared fix.',
    'affectedPaths:',
    '  - README.md',
    'verification: []',
    ''
  ].join('\n');
  for (const repo of [devTemplate, template]) {
    fs.writeFileSync(path.join(repo, '.nestled-updates', 'upgrade-notes', '2026-06-21-shared-fix.yaml'), note);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'add shared-fix note']);
  }
  publishDevTemplate(devTemplate);

  // Promotion runs first (as in the real workflow), then downstream sync.
  promoteTemplate(config, root, { dryRun: true });
  syncTemplate(config, root);
  const upgrades = loadUpgrades(root);

  const promotionRecord = upgrades.find(
    (u) => u.id === '2026-06-21-shared-fix' && u.sourceRepo === 'nestled-dev-template'
  );
  const downstreamRecord = upgrades.find(
    (u) => u.id === '2026-06-21-shared-fix' && u.sourceRepo === 'nestled-template'
  );
  assert.ok(promotionRecord, 'promotion record should exist');
  assert.ok(downstreamRecord, 'downstream-eligible record must exist for the shared note id');

  const plans = planAll(config, upgrades, root);
  assert.ok(
    plans.some((p) => p.project === 'project-a' && p.upgrade === '2026-06-21-shared-fix'),
    'product project must be planned against the shared note upgrade'
  );
});

test('run workflow is safe on first run with no template delta', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-parent-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  git(template, ['init']);
  git(template, ['config', 'user.email', 'test@example.com']);
  git(template, ['config', 'user.name', 'Test User']);
  git(template, ['config', 'commit.gpgsign', 'false']);
  git(template, ['add', 'README.md']);
  git(template, ['commit', '-m', 'initial']);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects: []
`);

  const config = loadConfig(root);
  const result = runWorkflow(config, root, { dryRunOnly: true });
  assert.equal(result.sync.created, false);
  assert.equal(result.dryRun.length, 0);
  assert.ok(fs.existsSync(path.join(root, 'reports', 'upgrade-rollup.md')));
});

test('writes advisory extraction recommendation after broad repeated application', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-upgrader-'));
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  const projects = ['project-a', 'project-b', 'project-c'];
  for (const name of projects) fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-dev-template
  path: ../nestled-dev-template
  mainBranch: main
projects:
  - name: project-a
    path: project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
  - name: project-b
    path: project-b
    defaultBranch: main
    forkedAreas: []
    verification: []
  - name: project-c
    path: project-c
    defaultBranch: main
    forkedAreas: []
    verification: []
`);
  fs.writeFileSync(path.join(root, 'upgrades', '2026-05-13-auth.yaml'), `
id: 2026-05-13-auth
title: Auth hardening
priority: high
area: auth
type: security
delivery: code-patch
intent: Harden auth.
affectedPaths:
  - apps/api/src/auth/**
verification: []
`);
  const config = loadConfig(root);
  const upgrade = loadUpgrades(root)[0];
  for (const project of config.projects) {
    writeUpgradeLog(project, {
      template: { repo: 'nestled-dev-template' },
      upgrades: {
        [upgrade.id]: { status: 'applied' }
      }
    }, root);
  }

  const recommendations = writeExtractionRecommendations(config, [upgrade], root);
  const filePath = path.join(root, 'reports', 'recommendations', '2026-05-13-auth-extract-library.yaml');
  assert.equal(recommendations.length, 1);
  assert.ok(fs.existsSync(filePath));
  assert.match(fs.readFileSync(filePath, 'utf8'), /@nestledjs\/auth/);
});

test('syncPackagesFromPromotion detects outdated external packages in dry-run', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-sync-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: { react: '19.0.0', typescript: '5.8.0' }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: { react: '18.3.0', typescript: '5.8.0' }
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root, { dryRun: true });
  assert.equal(result.status, 'dry-run');
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].name, 'react');
  assert.equal(result.updates[0].from, '18.3.0');
  assert.equal(result.updates[0].to, '19.0.0');
  assert.equal(result.updates[0].type, 'external');
});

test('syncPackagesFromPromotion reports source dependencies the template does not declare', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-missing-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: { react: '19.0.0', '@example/embedded': 'workspace:*' },
    devDependencies: { '@types/pg': '8.16.0' }
  }));
  const templatePackage = JSON.stringify({ dependencies: { react: '19.0.0' } });
  fs.writeFileSync(path.join(template, 'package.json'), templatePackage);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root);
  assert.equal(result.status, 'up-to-date');
  assert.deepEqual(result.missing, [{ field: 'devDependencies', name: '@types/pg', version: '8.16.0' }]);
  // Reported only: the template manifest is not changed.
  assert.equal(fs.readFileSync(path.join(template, 'package.json'), 'utf8'), templatePackage);
});

test('syncPackagesFromPromotion reads the source at the promoted commit, not its working tree', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-sha-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: { react: '19.0.0' } }));
  git(devTemplate, ['init']);
  git(devTemplate, ['config', 'user.email', 'test@example.com']);
  git(devTemplate, ['config', 'user.name', 'Test User']);
  git(devTemplate, ['config', 'commit.gpgsign', 'false']);
  git(devTemplate, ['add', '.']);
  git(devTemplate, ['commit', '-m', 'initial']);
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: devTemplate, encoding: 'utf8' }).stdout.trim();
  // Uncommitted work in the source checkout was never promoted.
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: { react: '20.0.0' },
    devDependencies: { '@types/pg': '8.16.0' }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: { react: '18.0.0' } }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root, { dryRun: true, sourceSha: sha });
  assert.deepEqual(result.updates.map((u) => [u.name, u.to]), [['react', '19.0.0']]);
  assert.deepEqual(result.missing, []);
});

test('syncPackagesFromPromotion skips workspace refs', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-ws-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: { '@nestledjs/data-browser': 'workspace:*', prisma: '6.0.0' }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: { '@nestledjs/data-browser': '^1.0.0', prisma: '5.0.0' }
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root, { dryRun: true });
  assert.equal(result.status, 'dry-run');
  assert.ok(result.updates.every((u) => u.name !== '@nestledjs/data-browser'), 'workspace ref should be skipped');
  assert.equal(result.updates.find((u) => u.name === 'prisma')?.to, '6.0.0');
});

test('syncPackagesFromPromotion detects internal lib version bumps from lib source', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-lib-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(devTemplate, 'libs', 'data-browser'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(devTemplate, 'libs', 'data-browser', 'package.json'), JSON.stringify({
    name: '@nestledjs/data-browser', version: '2.1.0'
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: { '@nestledjs/data-browser': '^1.9.0' }
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    rawPatchExcludes:
      - libs/data-browser/**
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root, { dryRun: true });
  assert.equal(result.status, 'dry-run');
  const libUpdate = result.updates.find((u) => u.name === '@nestledjs/data-browser');
  assert.ok(libUpdate, 'should detect internal lib version bump');
  assert.equal(libUpdate.type, 'internal');
  assert.equal(libUpdate.from, '^1.9.0');
  assert.equal(libUpdate.to, '^2.1.0');
});

test('syncPackagesFromPromotion installs an excluded internal package in an app manifest', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-app-lib-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(devTemplate, 'libs', 'access-control'), { recursive: true });
  fs.mkdirSync(path.join(devTemplate, 'apps', 'web'), { recursive: true });
  fs.mkdirSync(path.join(devTemplate, 'apps', 'web', 'build'), { recursive: true });
  fs.mkdirSync(path.join(template, 'apps', 'web'), { recursive: true });
  fs.mkdirSync(path.join(template, 'apps', 'web', 'build'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(devTemplate, 'libs', 'access-control', 'package.json'), JSON.stringify({
    name: '@nestledjs/access-control', version: '0.0.1'
  }));
  fs.writeFileSync(path.join(devTemplate, 'apps', 'web', 'package.json'), JSON.stringify({
    dependencies: { '@nestledjs/access-control': 'workspace:*' }
  }));
  fs.writeFileSync(path.join(devTemplate, 'apps', 'web', 'build', 'package.json'), JSON.stringify({
    dependencies: { '@nestledjs/access-control': 'workspace:*' }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(template, 'apps', 'web', 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(template, 'apps', 'web', 'build', 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);

  const config = loadConfig(root);
  const dryRun = syncPackagesFromPromotion(config, root, { dryRun: true });
  const update = dryRun.updates.find((item) => item.name === '@nestledjs/access-control');
  assert.equal(dryRun.updates.filter((item) => item.name === '@nestledjs/access-control').length, 1);
  assert.deepEqual(update, {
    type: 'internal',
    manifest: 'apps/web/package.json',
    field: 'dependencies',
    name: '@nestledjs/access-control',
    from: undefined,
    to: '^0.0.1'
  });

  const applied = syncPackagesFromPromotion(config, root, { dryRun: false });
  assert.equal(applied.status, 'applied');
  const written = JSON.parse(fs.readFileSync(path.join(template, 'apps', 'web', 'package.json'), 'utf8'));
  assert.equal(written.dependencies['@nestledjs/access-control'], '^0.0.1');
});

test('syncPackagesFromPromotion writes updated package.json when not dry-run', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-apply-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: { next: '15.0.0' }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: { next: '14.2.0' }
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  syncPackagesFromPromotion(config, root, { dryRun: false });
  const written = JSON.parse(fs.readFileSync(path.join(template, 'package.json'), 'utf8'));
  assert.equal(written.dependencies.next, '15.0.0');
});

test('syncPackagesFromPromotion syncs pnpm.overrides entries from dev-template', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-overrides-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: {},
    pnpm: { overrides: { 'baseline-browser-mapping': '0.0.1', 'some-vuln-pkg': '^1.2.0' } }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: {},
    pnpm: { overrides: { 'some-vuln-pkg': '^1.0.0' } }
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = syncPackagesFromPromotion(config, root, { dryRun: true });
  assert.equal(result.status, 'dry-run');
  const overrideUpdates = result.updates.filter((u) => u.type === 'override');
  assert.equal(overrideUpdates.length, 2);
  const newEntry = overrideUpdates.find((u) => u.name === 'baseline-browser-mapping');
  assert.ok(newEntry, 'should add new pnpm.overrides entry from dev-template');
  assert.equal(newEntry.from, null);
  assert.equal(newEntry.to, '0.0.1');
  assert.equal(newEntry.field, 'pnpm.overrides');
  const updatedEntry = overrideUpdates.find((u) => u.name === 'some-vuln-pkg');
  assert.ok(updatedEntry, 'should update existing pnpm.overrides entry');
  assert.equal(updatedEntry.from, '^1.0.0');
  assert.equal(updatedEntry.to, '^1.2.0');
});

test('syncPackagesFromPromotion writes pnpm.overrides into template package.json', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-overrides-apply-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({
    dependencies: {},
    pnpm: { overrides: { 'baseline-browser-mapping': '0.0.1' } }
  }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({
    dependencies: {}
  }));
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  syncPackagesFromPromotion(config, root, { dryRun: false });
  const written = JSON.parse(fs.readFileSync(path.join(template, 'package.json'), 'utf8'));
  assert.equal(written.pnpm?.overrides?.['baseline-browser-mapping'], '0.0.1');
});

test('promoteTemplate includes packageSync result', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-promote-pkgsync-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'README.md'), 'dev\n');
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: { prisma: '6.0.0' } }));
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: { prisma: '5.0.0' } }));
  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = promoteTemplate(config, root, { dryRun: true });
  assert.ok(result.packageSync, 'promoteTemplate should include packageSync');
  assert.ok(['dry-run', 'up-to-date', 'applied', 'blocked', 'skipped'].includes(result.packageSync.status));
  assert.ok(Array.isArray(result.packageSync.updates));
});

test('promoteTemplate leaves its changes uncommitted', () => {
  // Regression: syncPackageVersions() called commitPackageSync(), which ran `git add -A` and
  // committed the entire working tree under a message naming only the package bumps. One promotion
  // produced a single commit carrying the whole mirror plus any unrelated work in progress,
  // labelled as a version bump, on whatever branch happened to be checked out. Promotion writes
  // and reports; the reviewer commits.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-promote-nocommit-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'README.md'), 'dev\n');
  fs.writeFileSync(path.join(devTemplate, 'app.txt'), 'mirrored product file\n');
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: { prisma: '6.0.0' } }));
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: { prisma: '5.0.0' } }));
  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const before = gitOutput(template, ['rev-parse', 'HEAD']);

  promoteTemplate(config, root, {});

  const after = gitOutput(template, ['rev-parse', 'HEAD']);
  assert.equal(after, before, 'promotion must not create a commit in the template');

  const status = gitOutput(template, ['status', '--porcelain']);
  assert.ok(status.length > 0, 'mirrored changes must be left in the working tree for review');
  assert.ok(fs.existsSync(path.join(template, 'app.txt')), 'the mirror should still have written its files');
});

test('template-promotion patch applies upgrade note; downstream patch excludes it', () => {
  const notePath = '.nestled-updates/upgrade-notes/2026-05-17-auth-delay.yaml';
  const patch = `diff --git a/auth.service.ts b/auth.service.ts
index 1111111..2222222 100644
--- a/auth.service.ts
+++ b/auth.service.ts
@@ -1 +1 @@
-const delay = Math.random() * 100;
+const delay = randomInt(100, 201);
diff --git a/${notePath} b/${notePath}
new file mode 100644
index 0000000..aaaaaaa
--- /dev/null
+++ b/${notePath}
@@ -0,0 +1,3 @@
+id: 2026-05-17-auth-delay
+title: Use CSPRNG for auth delay
+delivery: code-patch
`;
  const downstreamPatch = `${patch}diff --git a/.nestled/upgrade-log.yaml b/.nestled/upgrade-log.yaml
index 3333333..4444444 100644
--- a/.nestled/upgrade-log.yaml
+++ b/.nestled/upgrade-log.yaml
@@ -1 +1 @@
-local-log: true
+template-log: true
`;
  const upgradeYaml = `
id: 2026-05-17-auth-delay
title: Use CSPRNG for auth delay
priority: high
area: auth
type: security
delivery: code-patch
affectedPaths:
  - auth.service.ts
patch:
  path: patches/2026-05-17-auth-delay.diff
verification: []
`;

  function makeRepo(dir) {
    fs.mkdirSync(path.join(dir, '.nestled-updates', 'upgrade-notes'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.nestled'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth.service.ts'), 'const delay = Math.random() * 100;\n');
    fs.writeFileSync(path.join(dir, '.nestled', 'upgrade-log.yaml'), 'local-log: true\n');
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'initial']);
  }

  // Template-promotion: upgrade note should be applied
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-promo-note-'));
    const project = path.join(root, 'nestled-template');
    fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
    fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
    makeRepo(project);
    fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: nestled-template
projects:
  - name: nestled-template
    path: nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
    fs.writeFileSync(path.join(root, 'upgrades', '2026-05-17-auth-delay.yaml'), upgradeYaml);
    fs.writeFileSync(path.join(root, 'patches', '2026-05-17-auth-delay.diff'), patch);
    const config = loadConfig(root);
    const upgrade = loadUpgrades(root)[0];
    const result = applyUpgrade(config.projects[0], upgrade, config, root);
    assert.equal(result.patch.applied, true, 'patch should apply to template-promotion project');
    assert.ok(fs.existsSync(path.join(project, notePath)), 'upgrade note should be present in template-promotion project');
  }

  // Downstream: upgrade note should be excluded
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-downstream-note-'));
    const project = path.join(root, 'project-a');
    fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
    fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
    makeRepo(project);
    fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: project-a
    path: project-a
    defaultBranch: main
    forkedAreas: []
    verification: []
`);
    fs.writeFileSync(path.join(root, 'upgrades', '2026-05-17-auth-delay.yaml'), upgradeYaml);
    fs.writeFileSync(path.join(root, 'patches', '2026-05-17-auth-delay.diff'), downstreamPatch);
    const config = loadConfig(root);
    const upgrade = loadUpgrades(root)[0];
    const result = applyUpgrade(config.projects[0], upgrade, config, root);
    assert.equal(result.patch.applied, true, 'patch should apply to downstream project');
    assert.ok(!fs.existsSync(path.join(project, notePath)), 'upgrade note should NOT be present in downstream project');
    assert.ok(!fs.readFileSync(path.join(project, '.nestled', 'upgrade-log.yaml'), 'utf8').includes('template-log: true'));
  }
});

test('mirrorTemplateFromSource copies product files, applies seam substitutions, excludes wiring/tooling, keeps template-only', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-mirror-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(devTemplate, { recursive: true });
  fs.mkdirSync(template, { recursive: true });

  const write = (repo, rel, content) => {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  // dev-template: product files (two carry the imported-vs-embedded seam) + excluded wiring/tooling
  write(devTemplate, 'apps/api/src/service.ts', 'export const svc = 1\n');
  write(devTemplate, 'apps/web/routes/data.tsx', "import { X } from '@nestled-template/data-browser'\n");
  write(devTemplate, '.dev/docker-compose.yml', 'name: nestled-dev-template\nservices: {}\n');
  write(devTemplate, 'nx.json', '{ "release": {} }\n');
  write(devTemplate, 'libs/data-browser/src/index.ts', 'export const v = 1\n');
  write(devTemplate, 'libs/access-control/src/index.ts', 'export const access = 1\n');
  write(devTemplate, 'libs/mcp/src/index.ts', 'export const mcp = 1\n');
  write(devTemplate, '.github/workflows/public-content-guard.yml', 'name: guard\n');
  write(devTemplate, '.cursor/skills/foo.md', 'authoring\n');
  write(devTemplate, '.nestled-updates/upgrade-notes/n.yaml', 'id: n\n');
  write(devTemplate, '.github/pull_request_template.md', '## Downstream Upgrade\n');
  write(devTemplate, 'scripts/create-upgrade-note.ts', 'export {}\n');
  write(devTemplate, 'scripts/validate-upgrade-notes.ts', 'export {}\n');

  // template: a stale copy of a product file, plus files unique to the template that must survive
  write(template, 'apps/api/src/service.ts', 'export const svc = 0\n');
  write(template, 'apps/web/routes/only-here.tsx', 'export default 1\n');
  write(template, '.nestled/upgrade-log.yaml', 'upgrades: {}\n');
  write(template, '.github/pull_request_template.md', '## Summary\n');

  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);

  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = mirrorTemplateFromSource(config, root, { dryRun: false });
  const read = (rel) => fs.readFileSync(path.join(template, rel), 'utf8');

  // plain product file mirrored; note mirrored
  assert.equal(read('apps/api/src/service.ts'), 'export const svc = 1\n');
  assert.ok(fs.existsSync(path.join(template, '.nestled-updates/upgrade-notes/n.yaml')));
  // seam substitutions applied on the way in
  assert.equal(read('apps/web/routes/data.tsx'), "import { X } from '@nestledjs/data-browser'\n");
  assert.equal(read('.dev/docker-compose.yml'), 'name: nestled-template\nservices: {}\n');
  // excluded wiring / embedded lib / dev tooling NOT mirrored
  assert.ok(!fs.existsSync(path.join(template, 'nx.json')));
  assert.ok(!fs.existsSync(path.join(template, 'libs/data-browser/src/index.ts')));
  assert.ok(!fs.existsSync(path.join(template, 'libs/access-control/src/index.ts')));
  assert.ok(!fs.existsSync(path.join(template, 'libs/mcp/src/index.ts')));
  // template-only files still keep the two templates in step
  assert.equal(read('.github/workflows/public-content-guard.yml'), 'name: guard\n');
  assert.ok(!fs.existsSync(path.join(template, '.cursor/skills/foo.md')));
  // note authoring stays upstream: the template keeps its own PR template, never gets the create
  // script, and still receives the validator its CI runs on inbound notes
  assert.equal(read('.github/pull_request_template.md'), '## Summary\n');
  assert.ok(!fs.existsSync(path.join(template, 'scripts/create-upgrade-note.ts')));
  assert.equal(read('scripts/validate-upgrade-notes.ts'), 'export {}\n');
  // template-only files preserved (never deleted); product one is reported, excluded log is not
  assert.equal(read('apps/web/routes/only-here.tsx'), 'export default 1\n');
  assert.equal(read('.nestled/upgrade-log.yaml'), 'upgrades: {}\n');
  assert.ok(result.templateOnly.includes('apps/web/routes/only-here.tsx'));
  assert.ok(!result.templateOnly.includes('.nestled/upgrade-log.yaml'));
  // change kinds recorded
  assert.ok(result.changes.some((c) => c.path === 'apps/api/src/service.ts' && c.kind === 'modified'));
  assert.ok(result.changes.some((c) => c.path === '.nestled-updates/upgrade-notes/n.yaml' && c.kind === 'new'));
});

// A promotion now reads `origin/develop`, never the working tree, so any dev-template fixture must
// look like a real checkout: a develop branch published to an origin it can fetch. Uses a bare repo
// beside the checkout rather than a network remote.
function publishDevTemplate(devTemplate, { branch = 'develop' } = {}) {
  const origin = `${devTemplate}-origin.git`;
  git(devTemplate, ['branch', '-M', branch]);
  // Idempotent: fixtures that commit in several rounds call this after each one, and the second
  // call only needs to push.
  if (!fs.existsSync(origin)) {
    // via git() so a failed setup step asserts here rather than surfacing as a confusing
    // fetch failure several lines later
    git(path.dirname(origin), ['init', '--bare', '-b', branch, path.basename(origin)]);
    git(devTemplate, ['remote', 'add', 'origin', origin]);
  }
  git(devTemplate, ['push', '-u', 'origin', branch]);
  return origin;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function gitOutput(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

// --- promotion reads committed state only -------------------------------------------------
// These cover the defect where the mirror listed files with `git ls-files` and read them with
// `fs.readFileSync`, so it copied the operator's working tree while reporting a commit sha that
// did not contain those bytes. The report was not merely incomplete, it was wrong.

function promotionFixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-committed-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  for (const d of [root, devTemplate, template]) fs.mkdirSync(d, { recursive: true });

  const write = (repo, rel, content) => {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  write(devTemplate, 'apps/api/src/service.ts', 'committed\n');
  write(devTemplate, 'apps/api/src/keep.ts', 'keep\n');
  write(template, 'apps/api/src/service.ts', 'stale\n');

  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);

  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  return { root, devTemplate, template, write, config: loadConfig(root) };
}

test('promotion ignores tracked uncommitted edits in the source working tree', () => {
  const { root, devTemplate, template, config } = promotionFixture();
  fs.writeFileSync(path.join(devTemplate, 'apps/api/src/service.ts'), 'UNCOMMITTED EDIT\n');

  mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'committed\n');
});

test('promotion ignores uncommitted additions and deletions in the source', () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  // staged-but-uncommitted addition: `git ls-files` would have reported it
  write(devTemplate, 'apps/api/src/added.ts', 'not committed yet\n');
  git(devTemplate, ['add', 'apps/api/src/added.ts']);
  // uncommitted deletion: reading from disk would have skipped a file that is still committed
  fs.rmSync(path.join(devTemplate, 'apps/api/src/keep.ts'));

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.existsSync(path.join(template, 'apps/api/src/added.ts')), false);
  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/keep.ts'), 'utf8'), 'keep\n');
  assert.ok(!result.changes.some((c) => c.path === 'apps/api/src/added.ts'));
});

test('promotion reads origin/develop even when a feature branch is checked out', () => {
  const { root, devTemplate, template, config } = promotionFixture();
  git(devTemplate, ['checkout', '-b', 'feat/in-progress']);
  fs.writeFileSync(path.join(devTemplate, 'apps/api/src/service.ts'), 'FEATURE BRANCH WORK\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'in progress']);

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'committed\n');
  assert.equal(result.sourceRef, 'origin/develop');
});

test('promotion prefers newer origin/develop over a stale local develop', () => {
  const { root, devTemplate, template, config } = promotionFixture();
  const origin = `${devTemplate}-origin.git`;
  // Advance origin/develop through a second clone, leaving this checkout behind.
  const other = `${devTemplate}-other`;
  git(path.dirname(other), ['clone', origin, path.basename(other)]);
  git(other, ['config', 'user.email', 'test@example.com']);
  git(other, ['config', 'user.name', 'Test User']);
  git(other, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(other, 'apps/api/src/service.ts'), 'newer on origin\n');
  git(other, ['add', '-A']);
  git(other, ['commit', '-m', 'newer']);
  git(other, ['push', 'origin', 'develop']);

  const localBefore = gitOutput(devTemplate, ['rev-parse', 'develop']);
  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'newer on origin\n');
  assert.notEqual(result.sourceSha, localBefore);
  assert.equal(result.sourceSha, gitOutput(other, ['rev-parse', 'HEAD']));
});

test('promotion stops with a clear error when the source ref cannot be fetched', () => {
  const { root, devTemplate, config } = promotionFixture();
  git(devTemplate, ['remote', 'set-url', 'origin', path.join(devTemplate, 'no-such-origin.git')]);

  assert.throws(
    () => mirrorTemplateFromSource(config, root, { dryRun: true }),
    (err) => /Fetching develop for the promotion source failed/.test(err.message)
  );
});

test('the promotion report records the resolved ref and full sha', () => {
  const { root, devTemplate, config } = promotionFixture();
  const head = gitOutput(devTemplate, ['rev-parse', 'develop']);

  const result = mirrorTemplateFromSource(config, root, { dryRun: true });

  assert.equal(result.sourceRef, 'origin/develop');
  assert.equal(result.sourceSha, head);
  assert.equal(result.sourceCommit, head.slice(0, 7));
});

// --- promotion preserves the executable bit ---------------------------------------------
// Regression: the mirror compared and wrote bytes only. A script committed 100755 in the source
// arrived in the template as 0644, and a template file whose bytes already matched but whose mode
// did not was never reported, so the drift persisted until something ran the script and failed
// with "Permission denied".

const modesSupported = process.platform !== 'win32';
const isExecutable = (abs) => (fs.statSync(abs).mode & 0o111) !== 0;

// Commit `rel` in the source with the given Git mode and publish it to origin/develop. The mode is
// set in the index, so the test does not depend on the fixture's filesystem permissions.
function commitSourceFile(devTemplate, write, rel, content, { executable }) {
  write(devTemplate, rel, content);
  git(devTemplate, ['add', rel]);
  git(devTemplate, ['update-index', `--chmod=${executable ? '+x' : '-x'}`, rel]);
  git(devTemplate, ['commit', '-m', `add ${rel}`]);
  publishDevTemplate(devTemplate);
}

test('promotion writes a new executable source file as executable', { skip: !modesSupported }, () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  commitSourceFile(devTemplate, write, 'tools/dev/run.sh', '#!/bin/sh\necho ok\n', { executable: true });

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.ok(isExecutable(path.join(template, 'tools/dev/run.sh')));
  const change = result.changes.find((c) => c.path === 'tools/dev/run.sh');
  assert.equal(change.kind, 'new');
  assert.equal(change.mode, '100755');
});

test('promotion takes the executable bit from the committed tree, not the source working tree', { skip: !modesSupported }, () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  commitSourceFile(devTemplate, write, 'tools/dev/run.sh', '#!/bin/sh\n', { executable: true });
  fs.chmodSync(path.join(devTemplate, 'tools/dev/run.sh'), 0o644);

  mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.ok(isExecutable(path.join(template, 'tools/dev/run.sh')));
});

test('promotion keeps a non-executable source file non-executable', { skip: !modesSupported }, () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  commitSourceFile(devTemplate, write, 'apps/api/src/plain.ts', 'export {};\n', { executable: false });
  // An existing target that is wrongly executable is drift in the other direction.
  fs.chmodSync(path.join(template, 'apps/api/src/service.ts'), 0o755);

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(isExecutable(path.join(template, 'apps/api/src/plain.ts')), false);
  assert.equal(isExecutable(path.join(template, 'apps/api/src/service.ts')), false);
  assert.equal(result.changes.find((c) => c.path === 'apps/api/src/plain.ts').mode, '100644');
  assert.deepEqual(
    result.changes.find((c) => c.path === 'apps/api/src/service.ts').modeChange,
    { from: '100755', to: '100644' }
  );
});

// Template already carries the script with identical bytes but committed non-executable.
function modeDriftFixture() {
  const fixture = promotionFixture();
  const { devTemplate, template, write } = fixture;
  commitSourceFile(devTemplate, write, 'tools/dev/run.sh', '#!/bin/sh\necho ok\n', { executable: true });
  write(template, 'tools/dev/run.sh', '#!/bin/sh\necho ok\n');
  fs.chmodSync(path.join(template, 'tools/dev/run.sh'), 0o644);
  git(template, ['add', 'tools/dev/run.sh']);
  git(template, ['commit', '-m', 'add run.sh without the executable bit']);
  return fixture;
}

test('promotion detects, fixes and reports a mode-only difference', { skip: !modesSupported }, () => {
  const { root, template, config } = modeDriftFixture();

  const result = promoteTemplate(config, root, {});

  const scriptPath = path.join(template, 'tools/dev/run.sh');
  assert.ok(isExecutable(scriptPath));
  assert.equal(fs.readFileSync(scriptPath, 'utf8'), '#!/bin/sh\necho ok\n');
  const change = result.mirror.changes.find((c) => c.path === 'tools/dev/run.sh');
  assert.equal(change.kind, 'mode');
  assert.deepEqual(change.modeChange, { from: '100644', to: '100755' });
  // Git sees the fix as a mode change only, which is what the reviewer commits.
  assert.match(gitOutput(template, ['diff', '--summary']), /mode change 100644 => 100755 tools\/dev\/run\.sh/);

  const report = fs.readFileSync(path.join(root, 'reports', 'promotion-mirror.md'), 'utf8');
  assert.match(report, /1 mode-only/);
  assert.match(report, /- tools\/dev\/run\.sh: mode changed: 100644 → 100755 \(content unchanged\)/);

  // Converged: a second run finds nothing left to change.
  const again = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(!again.changes.some((c) => c.path === 'tools/dev/run.sh'));
});

test('promotion dry-run reports a mode-only difference without changing the file', { skip: !modesSupported }, () => {
  const { root, template, config } = modeDriftFixture();

  const result = promoteTemplate(config, root, { dryRun: true });

  assert.equal(isExecutable(path.join(template, 'tools/dev/run.sh')), false);
  assert.equal(gitOutput(template, ['status', '--porcelain']), '');
  const change = result.mirror.changes.find((c) => c.path === 'tools/dev/run.sh');
  assert.deepEqual(change.modeChange, { from: '100644', to: '100755' });
  const report = fs.readFileSync(path.join(root, 'reports', 'promotion-mirror.md'), 'utf8');
  assert.match(report, /dry-run/);
  assert.match(report, /- tools\/dev\/run\.sh: mode changed: 100644 → 100755/);
});

test('promotion treats only the owner execute bit as executable, like Git', { skip: !modesSupported }, () => {
  const { root, template, config } = modeDriftFixture();
  // group/other execute only: Git records this as 100644, so it is still drift from a 100755 source
  fs.chmodSync(path.join(template, 'tools/dev/run.sh'), 0o645);

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.deepEqual(
    result.changes.find((c) => c.path === 'tools/dev/run.sh').modeChange,
    { from: '100644', to: '100755' }
  );
  assert.ok(fs.statSync(path.join(template, 'tools/dev/run.sh')).mode & 0o100);
});

test('promotion never changes permissions through a destination symlink', { skip: !modesSupported }, () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  commitSourceFile(devTemplate, write, 'tools/dev/run.sh', '#!/bin/sh\n', { executable: false });
  // The template's copy is a symlink to a byte-identical executable file outside the checkout.
  const outside = path.join(path.dirname(template), 'outside-run.sh');
  fs.writeFileSync(outside, '#!/bin/sh\n');
  fs.chmodSync(outside, 0o755);
  fs.mkdirSync(path.join(template, 'tools/dev'), { recursive: true });
  fs.symlinkSync(outside, path.join(template, 'tools/dev/run.sh'));

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.statSync(outside).mode & 0o777, 0o755);
  assert.ok(!result.changes.some((c) => c.path === 'tools/dev/run.sh'));
});

test('promotion neither compares nor applies modes on Windows', () => {
  const { root, template, config } = modeDriftFixture();

  const result = mirrorTemplateFromSource(config, root, { dryRun: false, platform: 'win32' });

  assert.ok(!result.changes.some((c) => c.path === 'tools/dev/run.sh'));
  assert.ok(result.changes.every((c) => c.modeChange === undefined && c.mode === undefined));
  if (modesSupported) assert.equal(isExecutable(path.join(template, 'tools/dev/run.sh')), false);
});

// The file mirror must recognize the app-level workspace→published seam so a
// correct clone-template mirrors clean, while still surfacing genuine (non-seam) manifest drift.
function seamFixture(templateWebDeps, devAcRef = 'workspace:*', devStack = null) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-seam-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  for (const d of [root, devTemplate, template]) fs.mkdirSync(d, { recursive: true });

  const write = (repo, rel, content) => {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  // dev-template consumes the lib via a workspace ref; the clone-template pins the published range.
  write(devTemplate, 'libs/access-control/package.json',
    `${JSON.stringify({ name: '@nestledjs/access-control', version: '0.0.3' }, null, 2)}\n`);
  write(devTemplate, 'apps/web/package.json',
    `${JSON.stringify({ name: 'web', dependencies: { '@nestledjs/access-control': devAcRef, clsx: '^2.1.1' } }, null, 2)}\n`);
  write(template, 'apps/web/package.json',
    `${JSON.stringify({ name: 'web', dependencies: templateWebDeps }, null, 2)}\n`);
  if (devStack) write(devTemplate, '.nestled-updates/stack.yaml', devStack);

  for (const repo of [devTemplate, template]) {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'initial']);
  }
  publishDevTemplate(devTemplate);

  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
  mainBranch: main
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  return { root, config: loadConfig(root), devTemplate };
}

test('promotion recognizes the app-level workspace→published seam and reports no drift', () => {
  // Template correctly pins the published range; the seam is the only difference from dev-template.
  const { root, config } = seamFixture({ '@nestledjs/access-control': '^0.0.3', clsx: '^2.1.1' });
  const result = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(
    !result.changes.some((c) => c.path === 'apps/web/package.json'),
    'the workspace→published seam alone must not be reported as drift'
  );
});

test('promotion still reports a genuine (non-seam) app-manifest change', () => {
  // Same seam, but the template also lags a real dependency — that must still surface.
  const { root, config } = seamFixture({ '@nestledjs/access-control': '^0.0.3', clsx: '^2.0.0' });
  const result = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(
    result.changes.some((c) => c.path === 'apps/web/package.json'),
    'a real dependency difference must still be reported as drift'
  );
});

test('the seam substitution reads lib versions from the committed ref, not the working tree', () => {
  // The mirror copies files from origin/develop, so the workspace→published version must come from
  // the same committed state — a dirty or branched dev-template checkout must not skew it.
  const { root, config, devTemplate } = seamFixture({ '@nestledjs/access-control': '^0.0.3', clsx: '^2.1.1' });
  // Dirty the working tree with a version that does NOT match the template. If the substitution read
  // the working tree, apps/web would translate to ^9.9.9 and report as drift against the template's ^0.0.3.
  fs.writeFileSync(
    path.join(devTemplate, 'libs/access-control/package.json'),
    `${JSON.stringify({ name: '@nestledjs/access-control', version: '9.9.9' }, null, 2)}\n`
  );
  const result = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(
    !result.changes.some((c) => c.path === 'apps/web/package.json'),
    'the committed 0.0.3 must win over the dirty 9.9.9 working-tree version'
  );
});

test('the seam substitution neutralizes non-star workspace protocols', () => {
  // The old literal `"name": "workspace:*"` match missed `workspace:^`/`workspace:~` and minified
  // spacing; the regex form must translate any workspace protocol to the published range.
  const { root, config } = seamFixture({ '@nestledjs/access-control': '^0.0.3', clsx: '^2.1.1' }, 'workspace:^');
  const result = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(
    !result.changes.some((c) => c.path === 'apps/web/package.json'),
    'a `workspace:^` ref must be neutralized to the published ^0.0.3 the same as `workspace:*`'
  );
});

test('the seam substitution uses the source stack pin for an internal lib the stack lists', () => {
  // The template pins the lib exactly, as its stack check requires; the mirror must agree, not
  // translate the workspace ref to a caret range and report the exact pin as drift.
  const stack = 'schemaVersion: 1\npackages:\n  "@nestledjs/access-control": 0.0.3\n';
  const { root, config } = seamFixture({ '@nestledjs/access-control': '0.0.3', clsx: '^2.1.1' }, 'workspace:*', stack);
  const result = mirrorTemplateFromSource(config, root, { dryRun: true });
  assert.ok(
    !result.changes.some((c) => c.path === 'apps/web/package.json'),
    'an exact stack pin in the template must read as the seam, not as drift'
  );
});

test('promoteTemplate writes an exact pin, never a caret range, for a stack-listed internal lib', () => {
  // The package sync plans against the template before the mirror writes, so a caret from the mirror's
  // substitution used to land last and win: apps/web ended up with ^0.0.3 although the stack pins 0.0.3.
  const stack = 'schemaVersion: 1\npackages:\n  "@nestledjs/access-control": 0.0.3\n';
  const { root, config } = seamFixture({ '@nestledjs/access-control': '0.0.3', clsx: '^2.0.0' }, 'workspace:*', stack);
  const result = promoteTemplate(config, root, { env: {} });
  assert.equal(result.refused, false);
  const web = JSON.parse(fs.readFileSync(path.join(path.dirname(root), 'nestled-template', 'apps/web/package.json'), 'utf8'));
  assert.equal(web.dependencies['@nestledjs/access-control'], '0.0.3');
  assert.equal(web.dependencies.clsx, '^2.1.1', 'the genuine manifest change still flows');
});

test('promoteTemplate replaces a stale caret with the stack pin for an internal lib', () => {
  const stack = 'schemaVersion: 1\npackages:\n  "@nestledjs/access-control": 0.0.3\n';
  const { root, config } = seamFixture({ '@nestledjs/access-control': '^0.0.3', clsx: '^2.1.1' }, 'workspace:*', stack);
  promoteTemplate(config, root, { env: {} });
  const web = JSON.parse(fs.readFileSync(path.join(path.dirname(root), 'nestled-template', 'apps/web/package.json'), 'utf8'));
  assert.equal(web.dependencies['@nestledjs/access-control'], '0.0.3');
});

// --- excluded-file drift ------------------------------------------------------------------
// package.json, tsconfig.base.json and sonar-project.properties are excluded from the mirror
// because they carry the imported-vs-embedded seam. That is correct and silent, and the silence
// cost four separate breakages in one batch: a missing verify:prisma-client script, a missing
// test runner, a missing path alias that broke the build, and a stale Sonar source that failed CI.

test('collectExcludedFileDrift reports scripts, path aliases and sonar sources that never arrive', () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);

  write(devTemplate, 'package.json', JSON.stringify({
    scripts: { build: 'nx build', 'verify:prisma-client': 'tsx scripts/verify.ts', 'pub-release': 'x' }
  }, null, 2));
  write(devTemplate, 'tsconfig.base.json', `{
  // a comment, because these files are JSONC in practice
  "compilerOptions": { "paths": { "@x/admin-custom": ["libs/api/admin-custom/src/index.ts"] } }
}`);
  write(devTemplate, 'sonar-project.properties', 'sonar.sources=\\\n  apps/api/src,\\\n  libs/api/admin-custom/src\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'excluded files']);
  git(devTemplate, ['push', 'origin', 'develop']);
  const newSha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  assert.notEqual(newSha, sha);

  write(template, 'package.json', JSON.stringify({ scripts: { build: 'nx build' } }, null, 2));
  write(template, 'tsconfig.base.json', '{ "compilerOptions": { "paths": {} } }');
  write(template, 'sonar-project.properties', 'sonar.sources=\\\n  apps/api/src,\\\n  libs/api/retired/src\n');

  const drift = collectExcludedFileDrift(devTemplate, newSha, template, { scripts: ['pub-release'] });
  const byFile = Object.fromEntries(drift.map((d) => [d.file, d]));

  assert.deepEqual(byFile['package.json'].missing.map((m) => m.key), ['verify:prisma-client']);
  assert.deepEqual(byFile['tsconfig.base.json'].missing.map((m) => m.key), ['@x/admin-custom']);
  assert.deepEqual(
    byFile['sonar-project.properties'].missing.map((m) => m.key),
    ['libs/api/admin-custom/src']
  );
  // a source the template analyses and the source repo does not — reported, not assumed wrong
  assert.deepEqual(
    byFile['sonar-project.properties'].targetOnly.map((m) => m.key),
    ['libs/api/retired/src']
  );
  // ignored entries never appear
  assert.ok(!byFile['package.json'].missing.some((m) => m.key === 'pub-release'));
});

test('collectExcludedFileDrift reports a changed script rather than only a missing one', () => {
  const { devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'package.json', JSON.stringify({ scripts: { t: 'vitest run scripts/doctor-*.spec.ts' } }));
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'widen']);
  git(devTemplate, ['push', 'origin', 'develop']);
  write(template, 'package.json', JSON.stringify({ scripts: { t: 'vitest run scripts/doctor-auth.spec.ts' } }));

  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  const drift = collectExcludedFileDrift(devTemplate, sha, template, {});
  const scripts = drift.find((d) => d.file === 'package.json');

  assert.equal(scripts.differing.length, 1);
  assert.equal(scripts.differing[0].key, 't');
  assert.match(scripts.differing[0].source, /doctor-\*/);
  assert.match(scripts.differing[0].target, /doctor-auth/);
});

test('collectExcludedFileDrift is silent when the comparable fields agree', () => {
  const { devTemplate, template, write } = promotionFixture();
  const same = JSON.stringify({ scripts: { build: 'nx build' } });
  write(devTemplate, 'package.json', same);
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'same']);
  git(devTemplate, ['push', 'origin', 'develop']);
  write(template, 'package.json', same);

  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  assert.deepEqual(collectExcludedFileDrift(devTemplate, sha, template, {}), []);
});

test('the drift report never writes to the excluded files', () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  write(devTemplate, 'package.json', JSON.stringify({ scripts: { onlyUpstream: 'x' } }));
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'upstream only']);
  git(devTemplate, ['push', 'origin', 'develop']);
  const before = JSON.stringify({ scripts: { build: 'nx build' } });
  write(template, 'package.json', before);

  const result = mirrorTemplateFromSource(config, root, { dryRun: false });

  assert.equal(fs.readFileSync(path.join(template, 'package.json'), 'utf8'), before);
  assert.ok(result.drift.some((d) => d.file === 'package.json'));
});

test('collectExcludedFileDrift tolerates trailing commas and reports files it cannot read', () => {
  const { devTemplate, template, write } = promotionFixture();
  // trailing comma + comment: JSONC in practice, and JSON.parse rejects both
  write(devTemplate, 'tsconfig.base.json', `{
  // paths for the libraries the template consumes as packages
  "compilerOptions": { "paths": { "@x/admin": ["libs/api/admin/src/index.ts"], } },
}`);
  write(devTemplate, 'package.json', '{ "scripts": { "a": "x" } }');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'jsonc']);
  git(devTemplate, ['push', 'origin', 'develop']);
  write(template, 'tsconfig.base.json', '{ "compilerOptions": { "paths": {} } }');
  write(template, 'package.json', '{ not json at all');

  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  const drift = collectExcludedFileDrift(devTemplate, sha, template, {});
  const byFile = Object.fromEntries(drift.map((d) => [d.file, d]));

  // the trailing comma parsed, so real drift is still found
  assert.deepEqual(byFile['tsconfig.base.json'].missing.map((m) => m.key), ['@x/admin']);
  // the unreadable file is reported, never silently treated as "no drift"
  assert.ok(byFile['package.json'].unreadable);
});

test('propertiesList tolerates indentation, spaces around = and trailing whitespace', () => {
  const { devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'sonar-project.properties', '  sonar.sources = \\   \n  apps/api/src,\\\n  libs/api/admin-custom/src  \n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'whitespace']);
  git(devTemplate, ['push', 'origin', 'develop']);
  write(template, 'sonar-project.properties', 'sonar.sources=\\\n  apps/api/src\n');

  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  const drift = collectExcludedFileDrift(devTemplate, sha, template, {});
  const sonar = drift.find((d) => d.file === 'sonar-project.properties');

  assert.deepEqual(sonar.missing.map((m) => m.key), ['libs/api/admin-custom/src']);
});

test('tsconfig path target ORDER is significant and reported, not normalised away', () => {
  const { devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'tsconfig.base.json', '{ "compilerOptions": { "paths": { "@x/a": ["first.ts", "second.ts"] } } }');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'order']);
  git(devTemplate, ['push', 'origin', 'develop']);
  // same targets, reversed: TypeScript takes the first match, so this resolves differently
  write(template, 'tsconfig.base.json', '{ "compilerOptions": { "paths": { "@x/a": ["second.ts", "first.ts"] } } }');

  const sha = gitOutput(devTemplate, ['rev-parse', 'develop']);
  const drift = collectExcludedFileDrift(devTemplate, sha, template, {});
  const ts = drift.find((d) => d.file === 'tsconfig.base.json');

  assert.equal(ts.differing.length, 1);
  assert.equal(ts.differing[0].key, '@x/a');
});

test('convergence-status reports behind/current/never against the template HEAD', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-conv-'));
  const root = path.join(parent, 'nestled-upgrader');
  const template = path.join(parent, 'nestled-template');
  const repos = {
    'behind-repo': path.join(parent, 'behind-repo'),
    'current-repo': path.join(parent, 'current-repo'),
    'never-repo': path.join(parent, 'never-repo'),
    'orphan-repo': path.join(parent, 'orphan-repo')
  };
  for (const d of [root, template, ...Object.values(repos)]) fs.mkdirSync(d, { recursive: true });

  const initRepo = (dir) => {
    git(dir, ['init']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test User']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
  };

  // template: two commits, so a marker at the first is "behind by 1".
  initRepo(template);
  fs.writeFileSync(path.join(template, 'a.txt'), '1\n');
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', 'one']);
  const firstSha = gitOutput(template, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(template, 'a.txt'), '2\n');
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', 'two']);
  const headSha = gitOutput(template, ['rev-parse', 'HEAD']);

  // A commit that exists in the object store but is NOT in HEAD's history — the shape a squash
  // merge leaves behind. A marker pointing here must read as unknown, not as a behind-count.
  git(template, ['checkout', '-b', 'side', firstSha]);
  fs.writeFileSync(path.join(template, 'b.txt'), 'side\n');
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', 'side-only']);
  const sideSha = gitOutput(template, ['rev-parse', 'HEAD']);
  git(template, ['checkout', '-']);

  const writeMarker = (dir, sha) => {
    fs.mkdirSync(path.join(dir, '.nestled'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.nestled', 'converged-at'), `template-sha: ${sha}\ndate: 2026-08-13\n`);
  };
  for (const dir of Object.values(repos)) {
    initRepo(dir);
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-m', 'init']);
  }
  writeMarker(repos['behind-repo'], firstSha);
  writeMarker(repos['current-repo'], headSha);
  writeMarker(repos['orphan-repo'], sideSha);
  // never-repo: intentionally no marker.

  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    role: template-promotion
    forkedAreas: []
    verification: []
  - name: behind-repo
    path: ../behind-repo
    forkedAreas: []
    verification: []
  - name: current-repo
    path: ../current-repo
    forkedAreas: []
    verification: []
  - name: never-repo
    path: ../never-repo
    forkedAreas: []
    verification: []
  - name: orphan-repo
    path: ../orphan-repo
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  const result = convergenceStatus(config, root);

  assert.equal(result.templateHeadShort, headSha.slice(0, 7));
  const byName = Object.fromEntries(result.rows.map((row) => [row.project, row]));
  assert.equal(byName['behind-repo'].state, 'behind');
  assert.equal(byName['behind-repo'].behind, 1);
  assert.equal(byName['current-repo'].state, 'current');
  assert.equal(byName['never-repo'].state, 'never');
  assert.equal(byName['orphan-repo'].state, 'unknown');
  assert.equal(byName['orphan-repo'].sha, sideSha.slice(0, 7));
});

test('enforcementDrift finds edited, missing and extra enforcement files', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-drift-'));
  const template = path.join(parent, 'template');
  const repo = path.join(parent, 'repo');
  for (const base of [template, repo]) {
    fs.mkdirSync(path.join(base, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(base, 'tools'), { recursive: true });
  }

  fs.writeFileSync(path.join(template, 'scripts', 'doctor.ts'), 'same\n');
  fs.writeFileSync(path.join(template, 'scripts', 'doctor-auth-analysis.ts'), 'original\n');
  fs.writeFileSync(path.join(template, 'scripts', 'doctor-module-analysis.ts'), 'present\n');
  fs.writeFileSync(path.join(template, 'tools', 'verify-fragment-coverage.ts'), 'verify\n');
  // Not enforcement: a script that is not a doctor and a tool that is not a verifier.
  fs.writeFileSync(path.join(template, 'scripts', 'seed.ts'), 'ignored\n');
  fs.writeFileSync(path.join(template, 'tools', 'helper.ts'), 'ignored\n');

  fs.writeFileSync(path.join(repo, 'scripts', 'doctor.ts'), 'same\n');
  fs.writeFileSync(path.join(repo, 'scripts', 'doctor-auth-analysis.ts'), 'EDITED LOCALLY\n');
  // doctor-module-analysis.ts deliberately absent — deleting a check is the quietest way to pass it.
  fs.writeFileSync(path.join(repo, 'tools', 'verify-fragment-coverage.ts'), 'verify\n');
  fs.writeFileSync(path.join(repo, 'scripts', 'doctor-local-extra.ts'), 'repo only\n');

  const drift = enforcementDrift(template, repo);

  assert.equal(drift.checked, 4);
  assert.deepEqual(drift.differing, ['scripts/doctor-auth-analysis.ts']);
  assert.deepEqual(drift.missing, ['scripts/doctor-module-analysis.ts']);
  assert.deepEqual(drift.extra, ['scripts/doctor-local-extra.ts']);
});

test('exceptionInventory counts every sanctioned escape hatch a repo holds', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-exceptions-'));
  const security = path.join(repo, '.nestled-updates', 'security');
  fs.mkdirSync(security, { recursive: true });

  // nested: file -> operation -> reason
  fs.writeFileSync(
    path.join(security, 'permission-exemptions.json'),
    JSON.stringify({ 'a.resolver.ts': { one: 'why', two: 'why' }, 'b.resolver.ts': { three: 'why' } })
  );
  // flat: one key per entry
  fs.writeFileSync(
    path.join(repo, '.nestled-updates', 'sdk-contract-baseline.json'),
    JSON.stringify({ 'op-one': {}, 'op-two': {} })
  );
  // posture reports its value, not a count — "authenticated" is the fact worth seeing.
  fs.writeFileSync(
    path.join(security, 'generated-crud-posture.json'),
    JSON.stringify({ posture: 'authenticated', reason: 'rollback' })
  );

  const held = exceptionInventory(repo);
  const byLabel = Object.fromEntries(held.map((entry) => [entry.label, entry]));

  assert.equal(byLabel['permission-exemptions'].entries, 3);
  assert.equal(byLabel['sdk-contract-baseline'].entries, 2);
  assert.equal(byLabel['generated-crud-posture'].detail, 'authenticated');
  // Absent files are not "zero exceptions" rows — they are simply not held.
  assert.equal(byLabel['public-operations'], undefined);
});

test('exceptionInventory reports an unreadable exception file rather than skipping it', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-exceptions-bad-'));
  const security = path.join(repo, '.nestled-updates', 'security');
  fs.mkdirSync(security, { recursive: true });
  fs.writeFileSync(path.join(security, 'public-operations.json'), '{ not json');

  const held = exceptionInventory(repo);

  assert.equal(held.length, 1);
  assert.equal(held[0].label, 'public-operations');
  assert.equal(held[0].unreadable, true);
});

test('expectedPorts follows the block formula — app ports stride 1, infra 10', () => {
  assert.deepEqual(expectedPorts(0), {
    PORT: 3000,
    E2E_API_PORT: 3100,
    WEB_PORT: 4200,
    WEB_PREVIEW_PORT: 4300,
    POSTGRES_PORT: 5432,
    POSTGRES_TEST_PORT: 5433,
    REDIS_PORT: 6379,
    MAILHOG_SMTP_PORT: 1025,
    MAILHOG_UI_PORT: 8025
  });
  // A block's dev/test Postgres pair must not overlap the next block's — that is why infra strides 10.
  assert.equal(expectedPorts(2).POSTGRES_PORT, 5452);
  assert.equal(expectedPorts(2).POSTGRES_TEST_PORT, 5453);
  assert.ok(expectedPorts(2).POSTGRES_TEST_PORT < expectedPorts(3).POSTGRES_PORT);
});

test('portConformance reports a wrong port, and treats unset as claiming block 0', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-ports-'));
  // PORT is wrong; WEB_PORT is right; everything else is unset and therefore defaults to block 0.
  fs.writeFileSync(
    path.join(repo, '.env'),
    ['DATABASE_URL=postgresql://user:secret@localhost:5432/db', 'PORT=3000', 'WEB_PORT=4205'].join('\n')
  );

  const result = portConformance(repo, 5);

  assert.equal(result.state, 'drift');
  assert.deepEqual(result.mismatched, [{ key: 'PORT', declared: 3000, expected: 3005 }]);
  const unsetKeys = result.unset.map((entry) => entry.key);
  assert.ok(!unsetKeys.includes('PORT'));
  assert.ok(!unsetKeys.includes('WEB_PORT'));
  // Silence is not neutral: compose defaults land on the template's ports.
  const postgres = result.unset.find((entry) => entry.key === 'POSTGRES_PORT');
  assert.deepEqual(postgres, { key: 'POSTGRES_PORT', expected: 5482, fallsBackTo: 5432 });
});

test('portConformance passes a fully conformant repo and flags an unassigned one', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-ports-ok-'));
  const lines = Object.entries(expectedPorts(2)).map(([key, value]) => `${key}=${value}`);
  fs.writeFileSync(path.join(repo, '.env'), lines.join('\n'));

  assert.equal(portConformance(repo, 2).state, 'ok');
  assert.equal(portConformance(repo, undefined).state, 'unassigned');
});

// Block 0 IS the default every unset variable lands on, so silence there is conformant. Recording
// it as drift would count a repo as drifted while printing nothing to explain why — the state and
// the output have to agree.
test('portConformance treats unset as conformant for block 0 and as drift elsewhere', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-ports-zero-'));
  fs.writeFileSync(path.join(repo, '.env'), 'PORT=3000\n');

  const atZero = portConformance(repo, 0);
  assert.equal(atZero.state, 'ok');
  assert.deepEqual(atZero.unset, []);

  // The same file against a non-zero block: every unset variable is now claiming block 0's port.
  const atFive = portConformance(repo, 5);
  assert.equal(atFive.state, 'drift');
  assert.ok(atFive.unset.length > 0);
});

test('portConformance reads only port keys, never other .env values', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-ports-secret-'));
  fs.writeFileSync(
    path.join(repo, '.env'),
    ['JWT_SECRET=do-not-read-me', 'PORT=3002', 'SMTP_PASS=also-secret'].join('\n')
  );

  const serialized = JSON.stringify(portConformance(repo, 2));

  assert.ok(!serialized.includes('do-not-read-me'));
  assert.ok(!serialized.includes('also-secret'));
});

test('enforcementVersion reads what the lockfile resolved, not what the manifest asked for', () => {
  const mk = (name, spec, resolved) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nestled-ev-${name}-`));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify(spec ? { devDependencies: { '@nestledjs/doctor': spec } } : { devDependencies: {} })
    );
    if (resolved) {
      fs.writeFileSync(
        path.join(dir, 'pnpm-lock.yaml'),
        [
          'importers:',
          '  .:',
          '    devDependencies:',
          "      '@nestledjs/doctor':",
          `        specifier: ${spec}`,
          `        version: ${resolved}(@prisma/internals@7.9.1(typescript@5.9.3))`
        ].join('\n')
      );
    }
    return dir;
  };

  const template = mk('tpl', '0.1.2', '0.1.2');

  // The case this exists for: identical files, no extra checks, still the wrong build of the checks.
  const stale = mk('stale', '0.1.1', '0.1.1');
  assert.deepEqual(enforcementDrift(template, stale), { checked: 0, differing: [], missing: [], extra: [] });
  assert.deepEqual(enforcementVersion(template, stale), { state: 'drift', expected: '0.1.2', actual: '0.1.1' });

  // A caret satisfies the manifest while resolving to something older -- the manifest string alone
  // would read as a match against a template pinned to an exact version.
  const caretStale = mk('caret-stale', '^0.1.0', '0.1.1');
  assert.equal(enforcementVersion(template, caretStale).state, 'drift');

  // ...and the same caret resolving forward is fine, though the strings still differ.
  const caretOk = mk('caret-ok', '^0.1.0', '0.1.2');
  assert.equal(enforcementVersion(template, caretOk).state, 'ok');

  // Ahead is not drift: taking a fix first is not a defect.
  assert.equal(enforcementVersion(template, mk('ahead', '0.2.0', '0.2.0')).state, 'ahead');
  // Ordering is numeric, not lexical: '0.1.10' must beat '0.1.9'.
  assert.equal(enforcementVersion(template, mk('double-digit', '0.1.10', '0.1.10')).state, 'ahead');

  assert.deepEqual(enforcementVersion(template, mk('none', null, null)), { state: 'absent', expected: '0.1.2' });
  assert.deepEqual(enforcementVersion(template, mk('nolock', '0.1.2', null)), {
    state: 'ok',
    expected: '0.1.2',
    actual: '0.1.2'
  });
  // A template that pins nothing cannot judge anyone -- silence beats a false accusation.
  assert.deepEqual(enforcementVersion(mk('bare', null, null), stale), { state: 'untracked' });
});

test('enforcementVersion tells an unreadable manifest apart from a deliberate non-dependency', () => {
  const withPin = (name, body) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nestled-ev2-${name}-`));
    if (body !== null) fs.writeFileSync(path.join(dir, 'package.json'), body);
    return dir;
  };
  const template = withPin('tpl', JSON.stringify({ devDependencies: { '@nestledjs/doctor': '0.1.2' } }));

  // Truncated mid-write, or merged badly. Reporting this as "declares no dependency" would send the
  // reader to add a dependency that is very likely already there.
  const broken = withPin('broken', '{ "devDependencies": { "@nestledjs/doctor": ');
  assert.deepEqual(enforcementVersion(template, broken), { state: 'unreadable', expected: '0.1.2' });

  assert.deepEqual(enforcementVersion(template, withPin('gone', null)), {
    state: 'no-manifest',
    expected: '0.1.2'
  });
  assert.deepEqual(enforcementVersion(template, withPin('none', JSON.stringify({ devDependencies: {} }))), {
    state: 'absent',
    expected: '0.1.2'
  });
  // An unreadable template cannot accuse a repo of anything.
  assert.deepEqual(enforcementVersion(broken, withPin('fine', JSON.stringify({}))), {
    state: 'template-unreadable'
  });
});

test('inlineCommentRisks finds plain scalars that YAML would truncate at a hash', () => {
  const risks = inlineCommentRisks(
    [
      'upgrades:',
      '  some-id:',
      '    decision: adapted',
      '    reason: Converged in PR #51. DTOs moved to admin-billing.dto.ts.',
      '    quoted: "Converged in PR #51. Safe because it is quoted."',
      "    single: 'Also safe #52.'",
      '    hashless: Converged in PR 51, no hash here.',
      '    fragment: uses#hash-with-no-leading-space',
      '    empty:'
    ].join('\n')
  );

  assert.equal(risks.length, 1);
  assert.equal(risks[0].key, 'reason');
  assert.equal(risks[0].line, 4);
  assert.equal(risks[0].kept, 'Converged in PR');
  assert.match(risks[0].dropped, /^#51\. DTOs moved/);

  // A hash with no leading whitespace is part of the scalar, not a comment -- flagging it would
  // train readers to ignore the warning.
  assert.equal(inlineCommentRisks('    fragment: uses#hash').length, 0);
});

test('inlineCommentRisks leaves block scalars alone, where a hash is text', () => {
  // lib/yaml.js round-trips these bodies intact, so refusing them would be a false alarm -- and a
  // guard that cries wolf gets bypassed, costing more than the bug it prevents.
  const literal = inlineCommentRisks(
    ['upgrades:', '  x:', '    notes: |', '      reason: Converged in PR #51', '      more text'].join('\n')
  );
  assert.deepEqual(literal, []);

  assert.deepEqual(
    inlineCommentRisks(['upgrades:', '  x:', '    notes: >-', '      see PR #9 for detail'].join('\n')),
    []
  );

  // Blank lines belong to the block; content indented no further than the key ends it, and a real
  // risk after that point must still be caught.
  const resumes = inlineCommentRisks(
    [
      'upgrades:',
      '  x:',
      '    notes: |',
      '      body #1',
      '',
      '      still body #2',
      '    reason: Done in PR #51. Detail.'
    ].join('\n')
  );
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].key, 'reason');
});

test('every ledger write path refuses to truncate, not just normalize', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-risk-'));
  const project = { name: 'repo-a', path: 'downstream/repo-a' };
  const dir = path.join(root, 'downstream', 'repo-a', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'upgrade-log.yaml');
  const before = 'upgrades:\n    some-id:\n        decision: adapted\n        reason: Done in PR #51. Details that must survive.\n';
  fs.writeFileSync(file, before);

  const result = normalizeUpgradeLog(project, root);
  assert.equal(result.changed, false);
  assert.equal(result.risks.length, 1);

  // The hole this closes: initializeUpgradeLog does its own read-modify-write, so a guard living
  // only in normalizeUpgradeLog would let `run` truncate the file anyway.
  assert.throws(() => writeUpgradeLog(project, { upgrades: {} }, root), /would lose text/);

  // Whichever path was taken, the sentence is still on disk and recoverable by quoting it.
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.match(fs.readFileSync(file, 'utf8'), /Details that must survive/);
});

test('retireUpgradeRecords keeps the ledger as history and marks why it is stale', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-retire-'));
  const project = { name: 'repo-a', path: 'downstream/repo-a' };
  const dir = path.join(root, 'downstream', 'repo-a', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  const ledger = 'template:\n  lastReviewedCommit: 48b22b1\nupgrades:\n  x:\n    reason: "why we adapted it"\n';
  fs.writeFileSync(path.join(dir, 'upgrade-log.yaml'), ledger);
  fs.writeFileSync(path.join(dir, 'converged-at'), 'template-sha: 66c88ef\ndate: 2026-08-20\n');

  const dry = retireUpgradeRecords(project, root, { dryRun: true });
  assert.equal(dry.state, 'would-retire');
  assert.ok(fs.existsSync(path.join(dir, 'upgrade-log.yaml')), 'dry run must not move anything');

  const result = retireUpgradeRecords(project, root);
  assert.equal(result.state, 'retired');
  assert.ok(!fs.existsSync(path.join(dir, 'upgrade-log.yaml')));

  const retired = fs.readFileSync(path.join(dir, RETIRED_LOG_NAME), 'utf8');
  // The reasons are the whole point of keeping the file.
  assert.match(retired, /why we adapted it/);
  // And the header has to defuse the number that keeps sending agents to reconcile it.
  assert.match(retired, /RETIRED/);
  assert.match(retired, /lastReviewedCommit/);
  assert.match(retired, /converged-at/);

  assert.equal(retireUpgradeRecords(project, root).state, 'already-retired');
});

test('retireUpgradeRecords refuses a repo that never converged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-retire-no-'));
  const project = { name: 'repo-b', path: 'downstream/repo-b' };
  const dir = path.join(root, 'downstream', 'repo-b', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'upgrade-log.yaml'), 'upgrades: {}\n');

  const result = retireUpgradeRecords(project, root);

  // Without a convergence marker this ledger is the repo's only bookkeeping; retiring it would
  // leave nothing through exactly the window where the record matters most.
  assert.equal(result.state, 'not-converged');
  assert.ok(fs.existsSync(path.join(dir, 'upgrade-log.yaml')));
});

test('retireUpgradeRecords reports the edge states it can return', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-retire-edge-'));
  const project = { name: 'repo-c', path: 'downstream/repo-c' };
  const dir = path.join(root, 'downstream', 'repo-c', '.nestled');
  fs.mkdirSync(dir, { recursive: true });

  // Neither file present: nothing to retire, and nothing wrong either.
  assert.equal(retireUpgradeRecords(project, root).state, 'no-ledger');

  fs.writeFileSync(path.join(dir, 'converged-at'), 'template-sha: 66c88ef\ndate: 2026-08-20\n');
  fs.writeFileSync(path.join(dir, 'upgrade-log.yaml'), 'upgrades:\n  x:\n    reason: "live ledger"\n');
  fs.writeFileSync(path.join(dir, RETIRED_LOG_NAME), 'upgrades:\n  y:\n    reason: "older retired ledger"\n');

  // Both present is ambiguous, and guessing would destroy one of two historical records.
  const result = retireUpgradeRecords(project, root);
  assert.equal(result.state, 'conflict');
  assert.match(fs.readFileSync(path.join(dir, RETIRED_LOG_NAME), 'utf8'), /older retired ledger/);
  assert.match(fs.readFileSync(path.join(dir, 'upgrade-log.yaml'), 'utf8'), /live ledger/);
});

test('retireUpgradeRecords will not clobber a retired ledger that appears mid-write', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-retire-race-'));
  const project = { name: 'repo-d', path: 'downstream/repo-d' };
  const dir = path.join(root, 'downstream', 'repo-d', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'converged-at'), 'template-sha: 66c88ef\ndate: 2026-08-20\n');
  fs.writeFileSync(path.join(dir, 'upgrade-log.yaml'), 'upgrades:\n  x:\n    reason: "live ledger"\n');

  // Stand in for another process winning the race after the existence check passed.
  const realReadFileSync = fs.readFileSync;
  fs.readFileSync = (...args) => {
    if (String(args[0]).endsWith('upgrade-log.yaml')) {
      fs.readFileSync = realReadFileSync;
      fs.writeFileSync(path.join(dir, RETIRED_LOG_NAME), 'written by someone else\n');
    }
    return realReadFileSync(...args);
  };

  let result;
  try {
    result = retireUpgradeRecords(project, root);
  } finally {
    fs.readFileSync = realReadFileSync;
  }

  assert.equal(result.state, 'conflict');
  assert.equal(fs.readFileSync(path.join(dir, RETIRED_LOG_NAME), 'utf8'), 'written by someone else\n');
  // The live ledger survives: a losing race must not leave the repo with neither file.
  assert.match(fs.readFileSync(path.join(dir, 'upgrade-log.yaml'), 'utf8'), /live ledger/);
});

test('a retired repo does not get its ledger recreated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-noregen-'));
  const project = { name: 'repo-e', path: 'downstream/repo-e' };
  const dir = path.join(root, 'downstream', 'repo-e', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'converged-at'), 'template-sha: 66c88ef\ndate: 2026-08-20\n');
  fs.writeFileSync(path.join(dir, RETIRED_LOG_NAME), '# RETIRED\nupgrades: {}\n');

  const config = { template: { name: 't', path: '../t' }, projects: [project] };
  const result = initializeUpgradeLog(project, config, root);

  // Renaming the file was never enough: every write path recreated it, which restored the stale
  // pointer the retirement existed to remove.
  assert.equal(result, null);
  assert.ok(!fs.existsSync(path.join(dir, 'upgrade-log.yaml')));
});

test('an unreadable ledger is skipped, not rewritten, and does not abort the caller', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-badledger-'));
  const project = { name: 'repo-f', path: 'downstream/repo-f' };
  const dir = path.join(root, 'downstream', 'repo-f', '.nestled');
  fs.mkdirSync(dir, { recursive: true });
  // What a stash pop leaves behind. One downstream repo carried exactly this, and it aborted every
  // template promotion fleet-wide until it was resolved.
  const conflicted = [
    'upgrades:',
    '  some-id:',
    '    status: applied',
    '<<<<<<< Updated upstream',
    '=======',
    '  other-id:',
    '    status: blocked',
    '>>>>>>> Stashed changes'
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'upgrade-log.yaml'), conflicted);

  const config = { template: { name: 't', path: '../t' }, projects: [project] };
  const result = initializeUpgradeLog(project, config, root);

  // Naming the file is the point: the failure this replaces said "Invalid YAML mapping at line
  // 293" and named nothing, during an operation spanning ten repos.
  assert.ok(result.unreadable.includes(path.join(dir, 'upgrade-log.yaml')), 'names the file');
  assert.match(result.unreadable, /line 4/);
  assert.equal(result.file, path.join(dir, 'upgrade-log.yaml'));
  // Untouched: the conflict is the repo owner's to resolve, and rewriting would destroy one side.
  assert.equal(fs.readFileSync(path.join(dir, 'upgrade-log.yaml'), 'utf8'), conflicted);
});

test('every repo gets its own e2e API port, not a shared 3100', () => {
  // The e2e DATABASE was already per-block (POSTGRES_TEST_PORT); the e2e API was not. Two repos
  // running e2e at once both landed on 3100, and the harness adopts whatever is listening — so one
  // repo's specs ran against another repo's database. Same collision one repo found as another
  // repo's stray test database in its own Postgres, one layer up.
  assert.equal(expectedPorts(0).E2E_API_PORT, 3100);
  assert.equal(expectedPorts(1).E2E_API_PORT, 3101);
  assert.equal(expectedPorts(8).E2E_API_PORT, 3108);

  // It must not collide with the dev API of any other block: dev APIs occupy 3000-3008, e2e 3100+.
  const devPorts = new Set([...Array(9).keys()].map((block) => expectedPorts(block).PORT));
  for (const block of [...Array(9).keys()]) {
    assert.ok(!devPorts.has(expectedPorts(block).E2E_API_PORT), `block ${block} e2e port hits a dev port`);
  }
});

test('portConformance reports a repo that never declared an e2e API port', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-e2eport-'));
  fs.writeFileSync(path.join(repo, '.env'), ['PORT=3005', 'E2E_API_PORT=3105'].join('\n'));
  const declared = portConformance(repo, 5);
  assert.ok(!declared.unset.some((entry) => entry.key === 'E2E_API_PORT'));

  // A digit may follow the first character but not lead: `1FOO=1` is not a name a shell accepts,
  // so the reader should not accept it either.
  const oddly = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-e2eport-odd-'));
  fs.writeFileSync(path.join(oddly, '.env'), ['1FOO=123', 'PORT=3005', 'E2E_API_PORT=3105'].join('\n'));
  const parsed = portConformance(oddly, 5);
  // The two declared keys are read (neither appears as unset), and the malformed line is ignored
  // rather than parsed. Other block-5 ports are absent, so the overall verdict is still drift.
  const unsetKeys = parsed.unset.map((entry) => entry.key);
  assert.ok(!unsetKeys.includes('E2E_API_PORT'));
  assert.ok(!unsetKeys.includes('PORT'));
  assert.ok(!unsetKeys.includes('1FOO'));
  assert.deepEqual(parsed.mismatched, []);

  const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-e2eport-missing-'));
  fs.writeFileSync(path.join(missing, '.env'), 'PORT=3005\n');
  const gap = portConformance(missing, 5);
  // Unset is not neutral here: it falls back to 3100, which is block 0's — every other repo's too.
  const entry = gap.unset.find((item) => item.key === 'E2E_API_PORT');
  assert.deepEqual(entry, { key: 'E2E_API_PORT', expected: 3105, fallsBackTo: 3100 });
});

test('retireAllUpgradeRecords refuses to touch every repo unless asked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-retire-scope-'));
  const config = {
    template: { name: 't', path: '../t' },
    projects: [
      { name: 'repo-a', path: 'downstream/repo-a' },
      { name: 'repo-b', path: 'downstream/repo-b' }
    ]
  };

  // This writes to OTHER repositories' working trees. A downstream agent ran it from its own
  // session and renamed ledgers in two unrelated repos that were mid-branch.
  assert.throws(() => retireAllUpgradeRecords(config, root), /--project|--all/);

  // Naming one is allowed, and so is asking for the fleet explicitly.
  assert.equal(retireAllUpgradeRecords(config, root, { project: 'repo-a' }).length, 1);
  assert.equal(retireAllUpgradeRecords(config, root, { all: true }).length, 2);

  // Both is a contradiction, not a narrowing: letting --project win would retire one repo for a
  // caller that asked for the fleet, and report success.
  assert.throws(
    () => retireAllUpgradeRecords(config, root, { project: 'repo-a', all: true }),
    /not both/
  );
});

// A downstream that matches the template at `from` byte for byte, with its own history (so none of
// the template's blobs), the way a product repo looks to a feed consumer.
function downstreamAt(template, from) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-downstream-'));
  const files = gitOutput(template, ['ls-tree', '-r', '--name-only', from]).split('\n').filter(Boolean);
  for (const file of files) {
    const content = spawnSync('git', ['show', `${from}:${file}`], { cwd: template }).stdout;
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  git(repo, ['init', '--quiet']);
  return repo;
}

test('notes sharing a range never ship the same path twice, so their patches apply in sequence', () => {
  const { root, template, config } = syncFixture({
    'apps/web/route.tsx': 'export const route = 1;\n',
    'apps/web/other.tsx': 'export const other = 1;\n',
    'docs/guide.md': 'guide\n',
  });
  // Both notes declare the route. The follow-up also patches a spec the first note introduces.
  commitTemplate(template, {
    'apps/web/route.tsx': 'export const route = 2;\n',
    'apps/web/route.spec.tsx': 'it("routes", () => {});\n',
    'apps/web/other.tsx': 'export const other = 2;\n',
    'docs/guide.md': 'guide, revised\n',
    [`${NOTES}/2026-09-01-pilot.yaml`]: noteYaml('2026-09-01-pilot', ['apps/web/route.tsx', 'apps/web/route.spec.tsx']),
    [`${NOTES}/2026-09-01-wave.yaml`]: noteYaml('2026-09-01-wave', ['apps/web/**', 'docs/guide.md'], 'applyAfter: 2026-09-01-pilot\n'),
  }, 'pilot and wave');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  const pilot = path.join(root, 'patches', '2026-09-01-pilot.diff');
  const wave = path.join(root, 'patches', '2026-09-01-wave.diff');
  assert.match(fs.readFileSync(pilot, 'utf8'), /route\.tsx/);
  const waveText = fs.readFileSync(wave, 'utf8');
  assert.doesNotMatch(waveText, /route\.tsx|route\.spec\.tsx/, 'the shared path ships once, in the first patch');
  assert.match(waveText, /apps\/web\/other\.tsx/);
  assert.match(waveText, /docs\/guide\.md/);

  // Each file in the downstream is identical to the template at the range start. Before this fix, the
  // second patch carried route.tsx again; once the first had applied, `git apply` refused the whole
  // second patch, other.tsx and guide.md included.
  const downstream = downstreamAt(template, result.from);
  git(downstream, ['apply', '--check', pilot]);
  git(downstream, ['apply', pilot]);
  git(downstream, ['apply', '--check', wave]);
  git(downstream, ['apply', wave]);
  for (const file of ['apps/web/route.tsx', 'apps/web/route.spec.tsx', 'apps/web/other.tsx', 'docs/guide.md']) {
    assert.equal(fs.readFileSync(path.join(downstream, file), 'utf8'), gitOutput(template, ['show', `HEAD:${file}`]) + '\n');
  }
});

test('a note whose every claimed path ships in an earlier note is recorded without a patch, saying where', () => {
  const { root, template, config } = syncFixture({ 'CONTRIBUTING.md': 'one\n' });
  commitTemplate(template, {
    'CONTRIBUTING.md': 'two\n',
    [`${NOTES}/2026-09-02-a.yaml`]: noteYaml('2026-09-02-a', ['CONTRIBUTING.md']),
    [`${NOTES}/2026-09-02-b.yaml`]: noteYaml('2026-09-02-b', ['CONTRIBUTING.md']),
  }, 'two notes, one file');
  syncTemplate(config, root);
  const record = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-09-02-b');
  assert.equal(record.patch, undefined);
  assert.match(record.patchOmitted, /ships in the patch of 2026-09-02-a/);
  assert.deepEqual(record.applyAfter, ['2026-09-02-a']);
});

test('a note that gives up a shared path records the owner as a prerequisite', () => {
  const { root, template, config } = syncFixture({ 'CONTRIBUTING.md': 'one\n', 'docs/guide.md': 'one\n' });
  commitTemplate(template, {
    'CONTRIBUTING.md': 'two\n',
    'docs/guide.md': 'two\n',
    [`${NOTES}/2026-09-04-a.yaml`]: noteYaml('2026-09-04-a', ['CONTRIBUTING.md']),
    [`${NOTES}/2026-09-04-b.yaml`]: noteYaml('2026-09-04-b', ['CONTRIBUTING.md', 'docs/guide.md']),
  }, 'shared file');
  syncTemplate(config, root);
  const record = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-09-04-b');
  assert.deepEqual(record.applyAfter, ['2026-09-04-a']);
  const result = publishFeed({ template: { path: '../nestled-template' } }, { dryRun: true, notes: ['2026-09-04-b'] }, root);
  assert.equal(result.published, false);
  assert.match(result.reason, /2026-09-04-b applies after 2026-09-04-a, which is not published/);
});

test('a note whose patch is never published does not take a shared path from a code-patch note', () => {
  const { root, template, config } = syncFixture({ 'package.json': '{}\n' });
  commitTemplate(template, {
    'package.json': '{ "a": 1 }\n',
    [`${NOTES}/2026-09-05-a-release.yaml`]: noteYaml('2026-09-05-a-release', ['package.json']).replace('delivery: code-patch', 'delivery: package-release'),
    [`${NOTES}/2026-09-05-a-history.yaml`]: noteYaml('2026-09-05-a-history', ['package.json']).replace('priority: normal', 'priority: ignore'),
    [`${NOTES}/2026-09-05-b-code.yaml`]: noteYaml('2026-09-05-b-code', ['package.json']),
  }, 'release and code');
  const result = syncTemplate(config, root);
  assert.deepEqual(result.unclaimedPaths, []);
  assert.match(fs.readFileSync(path.join(root, 'patches', '2026-09-05-b-code.diff'), 'utf8'), /package\.json/);
  assert.equal(loadUpgrades(root).find((upgrade) => upgrade.id === '2026-09-05-b-code').applyAfter, undefined);
});

test('the operator\'s git diff configuration does not change the patch', () => {
  const { root, template, config } = syncFixture({ 'apps/api/main.ts': 'a\n', 'assets/logo.bin': Buffer.from([0, 1, 2, 3]) });
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.diff', 'always'], ['color.ui', 'always']]) {
    git(template, ['config', key, value]);
  }
  commitTemplate(template, {
    'apps/api/main.ts': 'b\n',
    'assets/logo.bin': Buffer.from([0, 1, 2, 4, 0]),
    [`${NOTES}/2026-09-03-api.yaml`]: noteYaml('2026-09-03-api', ['apps/api/**']),
  }, 'api');
  const result = syncTemplate(config, root);
  const patch = path.join(root, 'patches', '2026-09-03-api.diff');
  const text = fs.readFileSync(patch, 'utf8');
  assert.doesNotMatch(text, /\u001b\[/, 'no colour escape codes');
  assert.match(text, /^diff --git a\/apps\/api\/main\.ts b\/apps\/api\/main\.ts$/m);
  assert.match(text, /^GIT binary patch$/m);
  const downstream = downstreamAt(template, result.from);
  git(downstream, ['apply', '--check', patch]);
});
const ROOT_TSX = ['import { a } from "./a";', 'line 2', 'line 3', 'line 4', 'export default function Root() {}', ''].join('\n');

// Applies `patches` in order to a downstream matching the template at `from`, checking each first,
// and asserts every listed file then matches the template's HEAD.
function applyInOrder(template, from, patches, files) {
  const downstream = downstreamAt(template, from);
  for (const patch of patches) {
    git(downstream, ['apply', '--check', patch]);
    git(downstream, ['apply', patch]);
  }
  for (const file of files) {
    assert.equal(fs.readFileSync(path.join(downstream, file), 'utf8'), gitOutput(template, ['show', `HEAD:${file}`]) + '\n', file);
  }
  return downstream;
}

test('notes that edit the same file in separate commits each get only their own hunks', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX });
  // The first commit's note has the later id, so only its commit order puts it first.
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 recovers the session'),
    [`${NOTES}/2026-10-02-session.yaml`]: noteYaml('2026-10-02-session', ['apps/web/root.tsx']),
  }, 'session recovery');
  const first = gitOutput(template, ['rev-parse', '--short', 'HEAD']);
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 recovers the session').replace('line 4', 'import { codes } from "./error-codes";'),
    'apps/web/error-codes.ts': 'export const codes = {};\n',
    [`${NOTES}/2026-10-01-errors.yaml`]: noteYaml('2026-10-01-errors', ['apps/web/root.tsx', 'apps/web/error-codes.ts']),
  }, 'error codes');
  const second = gitOutput(template, ['rev-parse', '--short', 'HEAD']);
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  assert.deepEqual(result.fallbackNotes, []);
  assert.deepEqual(result.unclaimedPaths, []);

  const sessionPatch = path.join(root, 'patches', '2026-10-02-session.diff');
  const errorsPatch = path.join(root, 'patches', '2026-10-01-errors.diff');
  const session = fs.readFileSync(sessionPatch, 'utf8');
  const errors = fs.readFileSync(errorsPatch, 'utf8');
  assert.match(session, /^\+line 2 recovers the session$/m);
  assert.doesNotMatch(session, /error-codes/, "the first note's patch carries none of the second note's change");
  assert.match(errors, /^\+import \{ codes \} from "\.\/error-codes";$/m);
  assert.match(errors, /^diff --git a\/apps\/web\/error-codes\.ts b\/apps\/web\/error-codes\.ts$/m);
  assert.doesNotMatch(errors, /^\+line 2 recovers the session$/m, "the second note's patch carries none of the first note's change");

  const records = new Map(loadUpgrades(root).map((upgrade) => [upgrade.id, upgrade]));
  assert.deepEqual(records.get('2026-10-01-errors').applyAfter, ['2026-10-02-session'], 'commit order becomes apply order');
  assert.equal(records.get('2026-10-02-session').applyAfter, undefined);
  assert.deepEqual(records.get('2026-10-02-session').patchCommits, [first]);
  assert.deepEqual(records.get('2026-10-01-errors').patchCommits, [second]);
  assert.equal(records.get('2026-10-01-errors').patchFallback, undefined);

  // The first patch applies alone, and the two in order reproduce the range.
  git(downstreamAt(template, result.from), ['apply', '--check', sessionPatch]);
  applyInOrder(template, result.from, [sessionPatch, errorsPatch], ['apps/web/root.tsx', 'apps/web/error-codes.ts']);
});

test('a code commit without a note belongs to the one note whose affectedPaths covers it', () => {
  const { root, template, config } = syncFixture({ 'libs/auth/token.ts': 'a\n', 'docs/guide.md': 'a\n' });
  commitTemplate(template, { 'libs/auth/token.ts': 'b\n' }, 'token fix');
  const fix = gitOutput(template, ['rev-parse', '--short', 'HEAD']);
  commitTemplate(template, { [`${NOTES}/2026-10-03-token.yaml`]: noteYaml('2026-10-03-token', ['libs/auth/**']) }, 'token note');
  commitTemplate(template, {
    'docs/guide.md': 'b\n',
    [`${NOTES}/2026-10-03-docs.yaml`]: noteYaml('2026-10-03-docs', ['docs/**']),
  }, 'docs');
  const result = syncTemplate(config, root);
  assert.deepEqual(result.fallbackNotes, []);
  const token = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-10-03-token');
  assert.deepEqual(token.patchCommits, [fix]);
  assert.match(fs.readFileSync(path.join(root, 'patches', '2026-10-03-token.diff'), 'utf8'), /libs\/auth\/token\.ts/);
});

test('a commit that changes several notes falls back to path scoping and says so in the record', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX, 'apps/web/other.tsx': 'a\n', 'docs/guide.md': 'a\n' });
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 changed by a'),
    [`${NOTES}/2026-10-04-a.yaml`]: noteYaml('2026-10-04-a', ['apps/web/root.tsx']),
  }, 'a');
  // One commit carries two notes and changes the file the first note already changed.
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 changed by a').replace('line 4', 'line 4 changed by b'),
    'apps/web/other.tsx': 'b\n',
    'docs/guide.md': 'b\n',
    [`${NOTES}/2026-10-04-b.yaml`]: noteYaml('2026-10-04-b', ['apps/web/**']),
    [`${NOTES}/2026-10-04-c.yaml`]: noteYaml('2026-10-04-c', ['docs/guide.md']),
  }, 'b and c together');
  const mixed = gitOutput(template, ['rev-parse', '--short', 'HEAD']);
  const result = syncTemplate(config, root);

  // The shared file falls back: it ships whole, once, in the first claimer's patch.
  const a = fs.readFileSync(path.join(root, 'patches', '2026-10-04-a.diff'), 'utf8');
  const b = fs.readFileSync(path.join(root, 'patches', '2026-10-04-b.diff'), 'utf8');
  assert.match(a, /^\+line 2 changed by a$/m);
  assert.match(a, /^\+line 4 changed by b$/m);
  assert.doesNotMatch(b, /root\.tsx/);
  assert.match(b, /apps\/web\/other\.tsx/);

  const records = new Map(loadUpgrades(root).map((upgrade) => [upgrade.id, upgrade]));
  assert.deepEqual(records.get('2026-10-04-a').patchFallback, [
    `apps/web/root.tsx: commit ${mixed} changes the notes of 2026-10-04-b and 2026-10-04-c`,
  ]);
  assert.match(records.get('2026-10-04-b').patchFallback.join('\n'), /apps\/web\/other\.tsx: commit .* changes the notes of/);
  assert.deepEqual(records.get('2026-10-04-b').applyAfter, ['2026-10-04-a']);
  assert.deepEqual(
    result.fallbackNotes.map((entry) => entry.id).sort(),
    ['2026-10-04-a', '2026-10-04-b', '2026-10-04-c'],
  );

  applyInOrder(
    template,
    result.from,
    ['2026-10-04-a', '2026-10-04-b', '2026-10-04-c'].map((id) => path.join(root, 'patches', `${id}.diff`)),
    ['apps/web/root.tsx', 'apps/web/other.tsx', 'docs/guide.md'],
  );
});

test('notes whose commits interleave on a file fall back for that file', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX });
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 a'),
    [`${NOTES}/2026-10-05-a.yaml`]: noteYaml('2026-10-05-a', ['apps/web/root.tsx']),
  }, 'a');
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 a').replace('line 3', 'line 3 b'),
    [`${NOTES}/2026-10-05-b.yaml`]: noteYaml('2026-10-05-b', ['apps/web/root.tsx']),
  }, 'b');
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 a').replace('line 3', 'line 3 b').replace('line 4', 'line 4 a'),
    [`${NOTES}/2026-10-05-a.yaml`]: noteYaml('2026-10-05-a', ['apps/web/root.tsx'], 'review: Follow-up.\n'),
  }, 'a again');
  const result = syncTemplate(config, root);
  const records = new Map(loadUpgrades(root).map((upgrade) => [upgrade.id, upgrade]));
  assert.match(records.get('2026-10-05-a').patchFallback[0], /^apps\/web\/root\.tsx: 2026-10-05-a changes it again after another note did$/);
  assert.equal(records.get('2026-10-05-b').patch, undefined);
  applyInOrder(template, result.from, [path.join(root, 'patches', '2026-10-05-a.diff')], ['apps/web/root.tsx']);
});

test('a merged pull request counts as one commit of its note', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX });
  const main = gitOutput(template, ['rev-parse', '--abbrev-ref', 'HEAD']);
  git(template, ['checkout', '--quiet', '-b', 'feature']);
  commitTemplate(template, { 'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 a') }, 'a code');
  commitTemplate(template, { [`${NOTES}/2026-10-06-a.yaml`]: noteYaml('2026-10-06-a', ['apps/web/root.tsx']) }, 'a note');
  git(template, ['checkout', '--quiet', main]);
  git(template, ['merge', '--quiet', '--no-ff', '-m', 'merge a', 'feature']);
  const merge = gitOutput(template, ['rev-parse', '--short', 'HEAD']);
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 a').replace('line 4', 'line 4 b'),
    [`${NOTES}/2026-10-06-b.yaml`]: noteYaml('2026-10-06-b', ['apps/web/root.tsx']),
  }, 'b');
  const result = syncTemplate(config, root);
  assert.deepEqual(result.fallbackNotes, []);
  const a = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-10-06-a');
  assert.deepEqual(a.patchCommits, [merge]);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'patches', '2026-10-06-a.diff'), 'utf8'), /line 4 b/);
  applyInOrder(template, result.from, ['2026-10-06-a', '2026-10-06-b'].map((id) => path.join(root, 'patches', `${id}.diff`)), ['apps/web/root.tsx']);
});

test('upgrade --all applies records in applyAfter order and defers a dependent whose prerequisite did not apply', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX });
  // As in the reverse-id case above: the first commit's note has the later id.
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 z'),
    [`${NOTES}/2026-10-07-z.yaml`]: noteYaml('2026-10-07-z', ['apps/web/root.tsx']),
  }, 'z');
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'line 2 z').replace('line 3', 'line 3 a'),
    [`${NOTES}/2026-10-07-a.yaml`]: noteYaml('2026-10-07-a', ['apps/web/root.tsx']),
  }, 'a');
  const { from } = syncTemplate(config, root);
  const upgrades = loadUpgrades(root);
  assert.deepEqual(upgrades.map((upgrade) => upgrade.id), ['2026-10-07-a', '2026-10-07-z'], 'filename order is the wrong order');

  const project = (downstream) => ({ ...config, projects: [{ name: 'project-a', path: downstream, defaultBranch: 'main', verification: [] }] });
  const committed = (downstream) => {
    git(downstream, ['config', 'user.email', 'test@example.com']);
    git(downstream, ['config', 'user.name', 'Test User']);
    git(downstream, ['add', '-A']);
    git(downstream, ['commit', '--quiet', '--no-gpg-sign', '-m', 'base']);
    return downstream;
  };

  const downstream = committed(downstreamAt(template, from));
  const results = upgradeAll(project(downstream), upgrades, root);
  assert.deepEqual(results.map((result) => result.upgrade), ['2026-10-07-z', '2026-10-07-a']);
  const log = readUpgradeLog(project(downstream).projects[0], root);
  assert.equal(log.upgrades['2026-10-07-z'].status, 'applied');
  assert.equal(log.upgrades['2026-10-07-a'].status, 'applied');
  assert.equal(fs.readFileSync(path.join(downstream, 'apps/web/root.tsx'), 'utf8'), gitOutput(template, ['show', 'HEAD:apps/web/root.tsx']) + '\n');

  // A project where the prerequisite can't apply leaves the dependent pending, not blocked.
  const diverged = downstreamAt(template, from);
  fs.writeFileSync(path.join(diverged, 'apps/web/root.tsx'), 'a local rewrite\n');
  committed(diverged);
  const divergedConfig = project(diverged);
  const second = upgradeAll(divergedConfig, upgrades, root);
  assert.equal(second.find((result) => result.upgrade === '2026-10-07-a').recommendation, 'deferred');
  const divergedLog = readUpgradeLog(divergedConfig.projects[0], root);
  assert.equal(divergedLog.upgrades['2026-10-07-z'].status, 'blocked');
  assert.notEqual(divergedLog.upgrades['2026-10-07-a']?.status, 'blocked');
});

test('a file one note adds and another removes keeps both notes on path scoping', () => {
  const { root, template, config } = syncFixture({ 'apps/web/root.tsx': ROOT_TSX });
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'import { helper } from "./helper";'),
    'apps/web/helper.ts': 'export const helper = 1;\n',
    [`${NOTES}/2026-10-08-a.yaml`]: noteYaml('2026-10-08-a', ['apps/web/**']),
  }, 'a adds a helper');
  git(template, ['rm', '--quiet', 'apps/web/helper.ts']);
  commitTemplate(template, {
    'apps/web/root.tsx': ROOT_TSX.replace('line 2', 'const helper = 1;'),
    [`${NOTES}/2026-10-08-b.yaml`]: noteYaml('2026-10-08-b', ['apps/web/**']),
  }, 'b inlines it');
  const result = syncTemplate(config, root);
  const a = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-10-08-a');
  assert.equal(a.patchCommits, undefined);
  assert.match(a.patchFallback[0], /^apps\/web\/root\.tsx: commit \w+ also changes apps\/web\/helper\.ts, which the range as a whole leaves unchanged$/);
  // The importing change never ships without the helper: the whole-range diff has neither.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'patches', '2026-10-08-a.diff'), 'utf8'), /import \{ helper \}/);
  applyInOrder(template, result.from, [path.join(root, 'patches', '2026-10-08-a.diff')], ['apps/web/root.tsx']);
});

// --- public-content guard: shared exclusions and the mirror scan ---------------------------

test('note patches never carry a path the promotion mirror treats as never public, and sync names those commits', () => {
  const { root, template, config } = syncFixture({
    'agents/pipeline-config.md': 'one\n',
    'agents/pipeline/deploy.md': 'one\n',
    'AGENTS.md': 'one\n',
  });
  // A range that only touches never-public paths creates no upgrade, but is reported per commit.
  commitTemplate(template, { 'agents/pipeline-config.md': 'two\n' }, 'agents only');
  const agentsOnly = syncTemplate(config, root);
  assert.equal(agentsOnly.created, false);
  assert.match(agentsOnly.reason, /never public/);
  assert.deepEqual(agentsOnly.publicExcluded, [{ commit: gitOutput(template, ['rev-parse', '--short', 'HEAD']), paths: ['agents/pipeline-config.md'] }]);

  commitTemplate(template, {
    'agents/pipeline-config.md': 'project_id: 0a1b2c3d-1111-4222-8333-444455556666\n',
    'agents/pipeline/deploy.md': 'three\n',
    'AGENTS.md': 'two\n',
    'README.md': 'two\n',
    [`${NOTES}/2026-11-01-docs.yaml`]: noteYaml('2026-11-01-docs'),
  }, 'docs with agent config alongside');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  assert.deepEqual(result.publicExcluded.map((entry) => entry.paths), [['agents/pipeline-config.md', 'agents/pipeline/deploy.md']]);
  const patch = fs.readFileSync(path.join(root, 'patches', '2026-11-01-docs.diff'), 'utf8');
  assert.match(patch, /README\.md/);
  assert.doesNotMatch(patch, /agents\//);
  // The template's own AGENTS.md is a product file: it still reaches downstream projects.
  assert.match(patch, /diff --git a\/AGENTS\.md b\/AGENTS\.md/);
  const record = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-11-01-docs');
  assert.ok(!(record.affectedPaths || []).some((rel) => rel.startsWith('agents/')));
});

test('note patches never carry the template-only public-content CI or policy to a downstream', () => {
  const { root, template, config } = syncFixture({
    '.github/workflows/public-content-guard.yml': 'one\n',
    'docs/PUBLIC-REPOSITORY-POLICY.md': 'one\n',
  });
  // A range that only touches template-only paths creates no upgrade.
  commitTemplate(template, { '.github/workflows/public-content-guard.yml': 'two\n' }, 'guard only');
  assert.equal(syncTemplate(config, root).created, false);

  commitTemplate(template, {
    '.github/workflows/public-content-guard.yml': 'three\n',
    '.github/workflows/public-content-review-listener.yml': 'new\n',
    'docs/PUBLIC-REPOSITORY-POLICY.md': 'two\n',
    'README.md': 'two\n',
    [`${NOTES}/2026-11-02-docs.yaml`]: noteYaml('2026-11-02-docs', ['README.md', 'docs/PUBLIC-REPOSITORY-POLICY.md']),
  }, 'docs with the guard alongside');
  const result = syncTemplate(config, root);
  assert.equal(result.created, true);
  const patch = fs.readFileSync(path.join(root, 'patches', '2026-11-02-docs.diff'), 'utf8');
  assert.match(patch, /README\.md/);
  assert.doesNotMatch(patch, /^diff --git a\/(\.github\/workflows\/public-content-|docs\/PUBLIC-REPOSITORY-POLICY)/m);
  const record = loadUpgrades(root).find((upgrade) => upgrade.id === '2026-11-02-docs');
  // The author listed the policy as a hint; the record a downstream adapts from leaves it out.
  assert.deepEqual(record.affectedPaths, ['README.md']);
});

test('the mirror still leaves the source AGENTS.md out of the template', () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  write(devTemplate, 'AGENTS.md', 'dev-template agent guide\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'agents guide']);
  publishDevTemplate(devTemplate);
  const result = mirrorTemplateFromSource(config, root, { dryRun: false, env: {} });
  assert.ok(!result.changes.some((change) => change.path === 'AGENTS.md'));
  assert.equal(fs.existsSync(path.join(template, 'AGENTS.md')), false);
});

test('package sync scans the manifests it would write, and writes none on a match', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-pkg-guard-'));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  for (const dir of [root, devTemplate, template]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0' } }));
  const original = JSON.stringify({ description: 'Starter for Example-App', dependencies: { next: '14.2.0' } });
  fs.writeFileSync(path.join(template, 'package.json'), original);
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
publicContent:
  denyTerms:
    - example-app
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    forkedAreas: []
    verification: []
`);
  const config = loadConfig(root);
  for (const dryRun of [true, false]) {
    const result = syncPackagesFromPromotion(config, root, { dryRun, env: {} });
    assert.equal(result.status, 'refused');
    assert.deepEqual(result.guard.findings, [{ path: 'package.json', line: 2, kind: 'deny-term', match: 'Exa…' }]);
  }
  assert.equal(fs.readFileSync(path.join(template, 'package.json'), 'utf8'), original);
});

test('the mirror refuses to write content matching a deny term, and writes nothing', () => {
  const { root, devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'apps/api/src/new.ts', 'export const ok = 1;\n');
  write(devTemplate, 'apps/api/src/service.ts', 'first line\n// built for Example-App\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'leak']);
  publishDevTemplate(devTemplate);
  const config = { ...loadConfig(root), publicContent: { denyTerms: ['example-app'] } };

  const dry = mirrorTemplateFromSource(config, root, { dryRun: true, env: {} });
  assert.equal(dry.refused, true);
  assert.deepEqual(dry.guard.findings, [{ path: 'apps/api/src/service.ts', line: 2, kind: 'deny-term', match: 'Exa…' }]);

  const result = promoteTemplate(config, root, { env: {} });
  assert.equal(result.refused, true);
  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'stale\n');
  assert.equal(fs.existsSync(path.join(template, 'apps/api/src/new.ts')), false, 'a refusal writes no file at all');
  const report = fs.readFileSync(path.join(root, 'reports', 'promotion-mirror.md'), 'utf8');
  assert.match(report, /refused by the public-content guard/);
  assert.match(report, /apps\/api\/src\/service\.ts:2 {2}deny term "Exa…"/);
  assert.doesNotMatch(report, /example-app/i);
});

test('the mirror flags a hosting identifier with no terms configured, and warns that the guard is off', () => {
  const { root, devTemplate, template, write, config } = promotionFixture();
  write(devTemplate, 'infra/deploy.yaml', 'service_id: 0a1b2c3d-1111-4222-8333-444455556666\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'hosting id']);
  publishDevTemplate(devTemplate);

  const result = mirrorTemplateFromSource(config, root, { dryRun: false, env: {} });
  assert.equal(result.refused, true);
  assert.equal(result.guard.findings[0].kind, 'hosting-identifier');
  assert.match(result.guard.warning, /no deny terms are configured/);
  assert.equal(fs.existsSync(path.join(template, 'infra/deploy.yaml')), false);
});

test('a clean mirror still writes, and reports the guard as off when no terms are configured', () => {
  const { root, template, config } = promotionFixture();
  const result = mirrorTemplateFromSource(config, root, { dryRun: false, env: {} });
  assert.equal(result.refused, false);
  assert.match(result.guard.warning, /guard/);
  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'committed\n');
});

function treeSnapshot(dir) {
  const files = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files[path.relative(dir, abs)] = { bytes: fs.readFileSync(abs).toString('base64'), mode: fs.statSync(abs).mode };
    }
  };
  walk(dir);
  return files;
}

test('promoteTemplate writes nothing when only the package.json it would rewrite matches a deny term', () => {
  const { root, devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }));
  write(devTemplate, 'apps/api/src/new.ts', 'export const fresh = 1;\n');
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'bump and add']);
  publishDevTemplate(devTemplate);
  write(template, 'package.json', JSON.stringify({ description: 'Starter for Example-App', dependencies: { next: '14.2.0' } }));
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', 'manifest']);
  const config = { ...loadConfig(root), publicContent: { denyTerms: ['example-app'] } };
  const before = treeSnapshot(template);

  const result = promoteTemplate(config, root, { env: {} });
  assert.equal(result.refused, true);
  assert.equal(result.mirror.guard.findings.length, 0, 'the mirrored files themselves are clean');
  assert.deepEqual(result.packageSync.guard.findings.map((finding) => finding.path), ['package.json']);
  assert.deepEqual(treeSnapshot(template), before);
  assert.equal(gitOutput(template, ['status', '--porcelain']), '');
  assert.match(fs.readFileSync(path.join(root, 'reports', 'promotion-mirror.md'), 'utf8'), /refused by the public-content guard/);
});

test('promoteTemplate writes the mirror and the manifests when nothing matches', () => {
  const { root, devTemplate, template, write } = promotionFixture();
  write(devTemplate, 'package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }));
  git(devTemplate, ['add', '-A']);
  git(devTemplate, ['commit', '-m', 'bump']);
  publishDevTemplate(devTemplate);
  write(template, 'package.json', JSON.stringify({ dependencies: { next: '14.2.0' } }));
  git(template, ['add', '-A']);
  git(template, ['commit', '-m', 'manifest']);
  const config = { ...loadConfig(root), publicContent: { denyTerms: ['example-app'] } };
  const result = promoteTemplate(config, root, { env: {} });
  assert.equal(result.refused, false);
  assert.equal(fs.readFileSync(path.join(template, 'apps/api/src/service.ts'), 'utf8'), 'committed\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(template, 'package.json'), 'utf8')).dependencies.next, '15.0.0');
});

function stackSyncFixture(prefix) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = path.join(parent, 'nestled-upgrader');
  const devTemplate = path.join(parent, 'nestled-dev-template');
  const template = path.join(parent, 'nestled-template');
  for (const dir of [root, path.join(devTemplate, 'libs', 'data-browser'), path.join(devTemplate, 'apps', 'web'),
    path.join(devTemplate, '.nestled-updates'), path.join(template, 'apps', 'web')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'upgrader.config.yaml'), `
promotion:
  source:
    name: nestled-dev-template
    path: ../nestled-dev-template
template:
  name: nestled-template
  path: ../nestled-template
projects:
  - name: nestled-template
    path: ../nestled-template
    defaultBranch: main
    role: template-promotion
    rawPatchExcludes:
      - libs/data-browser/**
    forkedAreas: []
    verification: []
`);
  return { root, devTemplate, template };
}

test('syncPackagesFromPromotion pins an internal lib exactly when the source stack lists it', () => {
  const { root, devTemplate, template } = stackSyncFixture('nestled-pkg-stack-');
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(devTemplate, 'libs', 'data-browser', 'package.json'), JSON.stringify({ name: '@nestledjs/data-browser', version: '2.1.0' }));
  fs.writeFileSync(path.join(devTemplate, '.nestled-updates', 'stack.yaml'), 'schemaVersion: 1\npackages:\n  "@nestledjs/data-browser": 2.1.0\n');
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: { '@nestledjs/data-browser': '^1.9.0' } }));
  const result = syncPackagesFromPromotion(loadConfig(root), root, { dryRun: true });
  const libUpdate = result.updates.find((u) => u.name === '@nestledjs/data-browser');
  assert.equal(libUpdate.to, '2.1.0');
});

test('syncPackagesFromPromotion keeps the caret range for an internal lib the stack does not list', () => {
  const { root, devTemplate, template } = stackSyncFixture('nestled-pkg-nostack-');
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(devTemplate, 'libs', 'data-browser', 'package.json'), JSON.stringify({ name: '@nestledjs/data-browser', version: '2.1.0' }));
  fs.writeFileSync(path.join(devTemplate, '.nestled-updates', 'stack.yaml'), 'schemaVersion: 1\npackages:\n  react: 19.3.0\n');
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: { '@nestledjs/data-browser': '^1.9.0' } }));
  const result = syncPackagesFromPromotion(loadConfig(root), root, { dryRun: true });
  assert.equal(result.updates.find((u) => u.name === '@nestledjs/data-browser').to, '^2.1.0');
});

test('syncPackagesFromPromotion syncs external versions in app manifests the two share', () => {
  const { root, devTemplate, template } = stackSyncFixture('nestled-pkg-app-');
  fs.writeFileSync(path.join(devTemplate, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(template, 'package.json'), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(devTemplate, 'apps', 'web', 'package.json'), JSON.stringify({
    dependencies: { 'react-router': '7.18.7', '@example/ui': 'workspace:*', isbot: '5.1.28' }
  }));
  fs.writeFileSync(path.join(template, 'apps', 'web', 'package.json'), JSON.stringify({
    dependencies: { 'react-router': '7.18.5', '@example/ui': '^1.0.0', isbot: '5.1.28', 'template-only': '1.0.0' }
  }));
  const result = syncPackagesFromPromotion(loadConfig(root), root, { dryRun: true });
  const appUpdates = result.updates.filter((u) => u.manifest === 'apps/web/package.json');
  assert.deepEqual(appUpdates.map((u) => [u.name, u.from, u.to]), [['react-router', '7.18.5', '7.18.7']]);
});
