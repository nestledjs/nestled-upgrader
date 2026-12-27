import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { baselineFleet, publishFeed, readFeedManifest } from '../lib/feed.js';
import { exceptionFor, projectStackDrift, readPnpmImporters, readStackFile, stackDrift } from '../lib/stack.js';
import { parseYaml, stringifyYaml } from '../lib/yaml.js';

const STACK_YAML = [
  'schemaVersion: 1',
  '# Exact versions only.',
  'packages:',
  '  react: 19.3.0',
  '  react-dom: 19.3.0',
  '  "@types/react": 19.3.1',
  '  mjml: 5.1.0 # only some apps install it',
  '',
].join('\n');

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writePkg(dir, rel, pkg) {
  writeFile(path.join(dir, rel), `${JSON.stringify(pkg, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------
// YAML keys

test('a quoted mapping key reads back unquoted, and a key that needs quoting is written quoted', () => {
  const parsed = parseYaml('packages:\n  "@types/react": 19.3.1\n  \'@scope/x\': 1.0.0\n  plain: 2.0.0\nlist:\n  - "@a/b": 1.0.0\n');
  assert.deepEqual(parsed.packages, { '@types/react': '19.3.1', '@scope/x': '1.0.0', plain: '2.0.0' });
  assert.deepEqual(parsed.list, [{ '@a/b': '1.0.0' }]);
  const written = stringifyYaml(parsed);
  assert.match(written, /^ {2}"@types\/react": 19\.3\.1$/m);
  assert.match(written, /^ {2}plain: 2\.0\.0$/m);
  assert.deepEqual(parseYaml(written), parsed);
});

// ---------------------------------------------------------------------------------------------
// Stack file

test('readStackFile reads exact versions, sorted, and reports a missing file', t => {
  const dir = tmp(t, 'nestled-stack-file-');
  const file = path.join(dir, 'stack.yaml');
  assert.deepEqual(readStackFile(file), { missing: true });
  fs.writeFileSync(file, STACK_YAML);
  assert.deepEqual(readStackFile(file).stack, {
    '@types/react': '19.3.1',
    mjml: '5.1.0',
    react: '19.3.0',
    'react-dom': '19.3.0',
  });
});

test('readStackFile refuses ranges, placeholders and a non-map packages', t => {
  const dir = tmp(t, 'nestled-stack-bad-');
  const file = path.join(dir, 'stack.yaml');
  fs.writeFileSync(file, 'schemaVersion: 1\npackages:\n  react: ^19.3.0\n  mjml: 5.x.y\n');
  assert.throws(() => readStackFile(file), /must be exact.*react: "\^19\.3\.0".*mjml: "5\.x\.y"/);
  fs.writeFileSync(file, 'schemaVersion: 1\npackages:\n  - react\n');
  assert.throws(() => readStackFile(file), /must be a map/);
  fs.writeFileSync(file, 'schemaVersion: 2\npackages: {}\n');
  assert.throws(() => readStackFile(file), /schemaVersion 2/);
});

// ---------------------------------------------------------------------------------------------
// feed-publish

function feedFixture(t) {
  const root = tmp(t, 'nestled-stack-feed-');
  fs.mkdirSync(path.join(root, 'upgrades'));
  fs.mkdirSync(path.join(root, 'patches'));
  const template = path.join(root, 'template');
  fs.mkdirSync(path.join(template, '.nestled-upgrades'), { recursive: true });
  const git = (args) => spawnSync('git', args, { cwd: template, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  git(['add', '-A']);
  git(['commit', '-q', '--no-gpg-sign', '-m', 'init']);
  const id = '2026-12-01-docs';
  fs.writeFileSync(path.join(root, 'patches', `${id}.diff`), 'diff --git a/docs/guide.md b/docs/guide.md\n');
  fs.writeFileSync(
    path.join(root, 'upgrades', `${id}.yaml`),
    `id: ${id}\ntitle: Docs\nintent: Do it.\ndelivery: code-patch\npatch:\n  path: patches/${id}.diff\n`,
  );
  return { root, template, git, config: { template: { path: 'template' } } };
}

test('feed-publish copies the template stack into the new release as `stack`', t => {
  const { root, template, git, config } = feedFixture(t);
  writeFile(path.join(template, '.nestled-updates', 'stack.yaml'), STACK_YAML);

  const dry = publishFeed(config, { dryRun: true, env: {} }, root);
  assert.equal(dry.dryRun, true);
  assert.equal(Object.keys(dry.stack).length, 4);
  assert.equal(fs.existsSync(path.join(template, '.nestled-upgrades', 'manifest.yaml')), false);

  const result = publishFeed(config, { env: {} }, root);
  assert.equal(result.published, true);
  const text = fs.readFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'utf8');
  assert.match(text, /^ {4}stack:\n {6}"@types\/react": 19\.3\.1\n {6}mjml: 5\.1\.0\n {6}react: 19\.3\.0\n/m);
  const release = readFeedManifest(config, root).releases[0];
  assert.deepEqual(release.stack, { '@types/react': '19.3.1', mjml: '5.1.0', react: '19.3.0', 'react-dom': '19.3.0' });
  // committed with the manifest
  assert.match(git(['show', '--stat', 'HEAD']).stdout, /manifest\.yaml/);
});

test('feed-publish with no stack file publishes no `stack` field and no error', t => {
  const { root, template, config } = feedFixture(t);
  const result = publishFeed(config, { env: {} }, root);
  assert.equal(result.published, true);
  assert.equal(result.stack, undefined);
  const text = fs.readFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'utf8');
  assert.doesNotMatch(text, /stack/);
  assert.equal('stack' in readFeedManifest(config, root).releases[0], false);
});

test('feed-publish refuses an invalid stack file and writes nothing', t => {
  const { root, template, config } = feedFixture(t);
  writeFile(path.join(template, '.nestled-updates', 'stack.yaml'), 'packages:\n  react: ^19.3.0\n');
  for (const dryRun of [true, false]) {
    const result = publishFeed(config, { dryRun, env: {} }, root);
    assert.equal(result.published, false);
    assert.match(result.reason, /stack\.yaml is invalid.*must be exact/);
  }
  assert.equal(fs.existsSync(path.join(template, '.nestled-upgrades', 'manifest.yaml')), false);
});

test('the public-content guard scans the stack with the rest of the manifest', t => {
  const { root, template, config } = feedFixture(t);
  writeFile(path.join(template, '.nestled-updates', 'stack.yaml'), 'packages:\n  example-app-widgets: 1.0.0\n');
  const result = publishFeed(config, { env: { NESTLED_PUBLIC_TERMS: 'example-app' } }, root);
  assert.equal(result.published, false);
  assert.equal(result.guard.refused, true);
  assert.equal(fs.existsSync(path.join(template, '.nestled-upgrades', 'manifest.yaml')), false);
});

// ---------------------------------------------------------------------------------------------
// Lockfile reading

test('readPnpmImporters reads v9 importers, peer suffixes, scoped names and inline maps', () => {
  const lock = [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      react:',
    '        specifier: ^19.0.0',
    '        version: 19.2.0',
    '    devDependencies:',
    "      '@types/react':",
    '        specifier: 19.3.1',
    '        version: 19.3.1',
    '',
    '  apps/web:',
    '    dependencies:',
    '      react-dom:',
    '        specifier: ^19.0.0',
    '        version: 19.3.0(react@19.3.0)',
    '      mjml: {specifier: ^4.0.0, version: 4.15.3}',
    '',
    'packages:',
    '',
    '  react@19.2.0:',
    '    resolution: {integrity: sha512-x}',
    '    version: 0.0.0',
  ].join('\n');
  const importers = readPnpmImporters(lock);
  assert.equal(importers.get('.').get('react'), '19.2.0');
  assert.equal(importers.get('.').get('@types/react'), '19.3.1');
  assert.equal(importers.get('apps/web').get('react-dom'), '19.3.0');
  assert.equal(importers.get('apps/web').get('mjml'), '4.15.3');
  assert.equal(importers.size, 2);
});

test('readPnpmImporters reads a v5 workspace and a single-package lockfile without importers', () => {
  const v5 = ['lockfileVersion: 5.4', 'importers:', '  .:', '    specifiers:', '      react: ^18.0.0', '    dependencies:', '      react: 18.2.0_abc'].join('\n');
  assert.equal(readPnpmImporters(v5).get('.').get('react'), '18.2.0');
  const single = ["lockfileVersion: '6.0'", 'dependencies:', '  react:', '    specifier: ^19.0.0', '    version: 19.1.0', 'packages:', '  /react@19.1.0:', '    version: 9.9.9'].join('\n');
  const importers = readPnpmImporters(single);
  assert.equal(importers.get('.').get('react'), '19.1.0');
  assert.equal(importers.get('.').size, 1);
});

// ---------------------------------------------------------------------------------------------
// Drift

const STACK = { react: '19.3.0', 'react-dom': '19.3.0', mjml: '5.1.0' };

test('exceptionFor applies a path-scoped exception only under its paths', () => {
  const exceptions = { react: { version: '19.1.0', paths: ['apps/mobile/'] } };
  assert.ok(exceptionFor(exceptions, 'react', 'apps/mobile/package.json'));
  assert.equal(exceptionFor(exceptions, 'react', 'apps/mobile-admin/package.json'), undefined);
  assert.equal(exceptionFor(exceptions, 'react', 'package.json'), undefined);
  assert.ok(exceptionFor({ react: { reason: 'Whole project.' } }, 'react', 'apps/web/package.json'));
});

test('projectStackDrift compares lockfile-resolved versions, and declared specifiers, with the stack', t => {
  const dir = tmp(t, 'nestled-stack-drift-');
  writePkg(dir, 'package.json', { dependencies: { react: '19.3.0', lodash: '^4.0.0' } });
  writePkg(dir, 'apps/web/package.json', { dependencies: { 'react-dom': '^19.0.0', mjml: 'workspace:*' } });
  writePkg(dir, 'libs/ui/package.json', { peerDependencies: { react: '19.3.0' } });
  writePkg(dir, 'apps/mobile/package.json', { dependencies: { react: '19.1.0' } });
  writePkg(dir, 'tools/x/package.json', { dependencies: { react: '1.0.0' } });
  writeFile(
    path.join(dir, 'pnpm-lock.yaml'),
    [
      'importers:',
      '  .:',
      '    dependencies:',
      '      react:',
      '        specifier: 19.3.0',
      '        version: 19.2.0',
      '  apps/web:',
      '    dependencies:',
      '      react-dom:',
      '        specifier: ^19.0.0',
      '        version: 19.3.0',
      '  apps/mobile:',
      '    dependencies:',
      '      react:',
      '        specifier: 19.1.0',
      '        version: 19.1.0',
    ].join('\n'),
  );
  const exceptions = { react: { version: '19.1.0', paths: ['apps/mobile'], reason: 'Expo pins React.' } };
  const { entries, lockfile } = projectStackDrift(dir, STACK, exceptions);
  assert.equal(lockfile, 'pnpm-lock.yaml');
  assert.deepEqual(
    entries.map((entry) => [entry.manifest, entry.name, entry.declared, entry.resolved, entry.expected, entry.drift]),
    [
      ['package.json', 'react', '19.3.0', '19.2.0', '19.3.0', true],
      ['apps/mobile/package.json', 'react', '19.1.0', '19.1.0', '19.1.0', false],
      ['apps/web/package.json', 'react-dom', '^19.0.0', '19.3.0', '19.3.0', true],
      ['libs/ui/package.json', 'react', '19.3.0', undefined, '19.3.0', false],
    ],
  );
});

function driftFixture(t) {
  const root = tmp(t, 'nestled-stack-root-');
  const template = path.join(root, 'template');
  writeFile(path.join(template, '.nestled-updates', 'stack.yaml'), STACK_YAML);
  const a = path.join(root, 'project-a');
  writePkg(a, 'package.json', { dependencies: { react: '^19.0.0' } });
  writeFile(path.join(a, 'pnpm-lock.yaml'), 'importers:\n  .:\n    dependencies:\n      react:\n        specifier: ^19.0.0\n        version: 19.2.0\n');
  writeFile(
    path.join(a, '.nestled', 'upgrade-log.yaml'),
    'template:\n  channel: stable\nupgrades: {}\nstackExceptions:\n  "@types/react":\n    version: 19.1.0\n    reason: Waiting on a typing fix.\n',
  );
  const b = path.join(root, 'project-b');
  writePkg(b, 'package.json', { dependencies: { react: '19.3.0', 'react-dom': '19.3.0' } });
  const config = {
    template: { name: 'example-template', path: 'template' },
    projects: [
      { name: 'example-template', path: 'template', role: 'template-promotion' },
      { name: 'project-a', path: 'project-a' },
      { name: 'project-b', path: 'project-b' },
      { name: 'project-c', path: 'project-c' },
    ],
  };
  return { root, config, a, b };
}

test('stack-drift reports every configured downstream, writes reports/stack-drift.md, and changes nothing', t => {
  const { root, config, a } = driftFixture(t);
  const before = fs.readFileSync(path.join(a, 'package.json'), 'utf8');
  const result = stackDrift(config, {}, root);

  assert.deepEqual(result.results.map((item) => item.project), ['project-a', 'project-b', 'project-c']);
  const [projectA, projectB, projectC] = result.results;
  assert.deepEqual(projectA.entries.filter((e) => e.drift).map((e) => [e.name, e.declared, e.resolved]), [['react', '^19.0.0', '19.2.0']]);
  assert.deepEqual(Object.keys(projectA.exceptions), ['@types/react']);
  assert.equal(projectB.entries.some((e) => e.drift), false);
  assert.equal(projectB.lockfile, undefined);
  assert.equal(projectC.missing, true);

  const report = fs.readFileSync(path.join(root, 'reports', 'stack-drift.md'), 'utf8');
  assert.match(report, /^# Stack drift$/m);
  assert.match(report, /^## project-a$/m);
  assert.match(report, /\| package\.json \| react \| \^19\.0\.0 \| 19\.2\.0 \| 19\.3\.0 \|/);
  assert.match(report, /^- @types\/react at 19\.1\.0: Waiting on a typing fix\.$/m);
  assert.match(report, /^## project-b$\n\n0 of 2 declared stack entries drift \(no lockfile read/m);
  assert.match(report, /^## project-c$\n\nProject path not found\./m);
  assert.doesNotMatch(report, /## example-template/);
  assert.equal(fs.readFileSync(path.join(a, 'package.json'), 'utf8'), before);
});

test('stack-drift limits to one project, or compares with a published release stack', t => {
  const { root, config } = driftFixture(t);
  const only = stackDrift(config, { project: 'project-b', write: false }, root);
  assert.deepEqual(only.results.map((item) => item.project), ['project-b']);
  assert.throws(() => stackDrift(config, { project: 'nope', write: false }, root), /No downstream project named "nope"/);

  writeFile(
    path.join(root, 'template', '.nestled-upgrades', 'manifest.yaml'),
    'schemaVersion: 1\nchannels:\n  stable: 2026.12.1\nreleases:\n  - id: 2026.12.1\n    notes: []\n    stack:\n      react: 19.2.0\n  - id: 2026.12.2\n    notes: []\n',
  );
  const release = stackDrift(config, { release: '2026.12.1', project: 'project-a', write: false }, root);
  assert.equal(release.source, 'release 2026.12.1');
  assert.equal(release.results[0].entries.find((e) => e.name === 'react').drift, true);
  assert.throws(() => stackDrift(config, { release: '2026.12.2', write: false }, root), /carries no stack/);
  assert.throws(() => stackDrift(config, { release: '2026.01.1', write: false }, root), /Unknown release/);
});

test('stack-drift explains a missing stack file', t => {
  const { root, config } = driftFixture(t);
  fs.rmSync(path.join(root, 'template', '.nestled-updates'), { recursive: true });
  assert.throws(() => stackDrift(config, { write: false }, root), /No stack file at/);
});

test('baseline-fleet keeps a ledger\'s stack record and stack exceptions', t => {
  const { root, config, a } = driftFixture(t);
  baselineFleet(config, { at: '2026.12.1', remote: 'https://example.com/template.git' }, root);
  const log = fs.readFileSync(path.join(a, '.nestled', 'upgrade-log.yaml'), 'utf8');
  assert.match(log, /baselineRelease: 2026\.12\.1/);
  assert.deepEqual(parseYaml(log).stackExceptions, { '@types/react': { version: '19.1.0', reason: 'Waiting on a typing fix.' } });
});
