import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { promoteFeed, publishFeed, readFeedManifest, writeFeedManifest } from '../lib/feed.js';

test('rewriting a feed preserves numeric schema versions and string commit identifiers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-feed-yaml-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { template: { path: 'template' } };
  const directory = path.join(root, 'template', '.nestled-upgrades');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'manifest.yaml');
  fs.writeFileSync(file, 'schemaVersion: 1\nreleases:\n  - id: 2026.01.1\n    templateCommit: "1234567"\n');

  for (let cycle = 0; cycle < 3; cycle++) {
    const manifest = readFeedManifest(config, root);
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.releases[0].templateCommit, '1234567');
    writeFeedManifest(config, manifest, root);
    const output = fs.readFileSync(file, 'utf8');
    assert.match(output, /^schemaVersion: 1$/m);
    assert.match(output, /^    templateCommit: "1234567"$/m);
  }
});

function feedFixture(t, records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-feed-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'upgrades'), { recursive: true });
  fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
  fs.mkdirSync(path.join(root, 'template', '.nestled-upgrades'), { recursive: true });
  for (const [id, body] of Object.entries(records)) {
    fs.writeFileSync(path.join(root, 'upgrades', `${id}.yaml`), `id: ${id}\ntitle: ${id}\nintent: Do it.\n${body}`);
  }
  return { root, config: { template: { path: 'template' } } };
}

test('feed-publish holds back a patch-delivery record that has no patch', t => {
  const { root, config } = feedFixture(t, {
    '2026-07-01-docs': 'delivery: code-patch\npatch:\n  path: patches/2026-07-01-docs.diff\n',
    '2026-07-01-stale': 'delivery: code-patch\npatchOmitted: No change matches this note.\n',
    '2026-07-01-hybrid': 'delivery: hybrid\npackageReleases:\n  - name: "@nestledjs/forms"\n    targetVersion: 1.0.0\n',
  });
  fs.writeFileSync(path.join(root, 'patches', '2026-07-01-docs.diff'), 'diff --git a/docs/guide.md b/docs/guide.md\n');

  const all = publishFeed(config, { dryRun: true }, root);
  assert.equal(all.dryRun, true);
  assert.deepEqual(all.notes, ['2026-07-01-docs']);
  assert.deepEqual(all.heldBack, [
    { id: '2026-07-01-hybrid', reason: 'delivery is hybrid but the record has no patch' },
    { id: '2026-07-01-stale', reason: 'No change matches this note.' },
  ]);

  const named = publishFeed(config, { dryRun: true, notes: ['2026-07-01-stale'] }, root);
  assert.equal(named.published, false);
  assert.equal(named.dryRun, undefined);
  assert.match(named.reason, /without a patch: 2026-07-01-stale/);
});

test('feed-publish refuses a patch that failed to generate, even in a dry run', t => {
  const { root, config } = feedFixture(t, {
    '2026-07-01-lockfile': 'delivery: code-patch\npatch:\n  path: patches/2026-07-01-lockfile.diff\n',
  });
  fs.writeFileSync(
    path.join(root, 'patches', '2026-07-01-lockfile.diff'),
    '# Unable to generate patch automatically: spawnSync git ENOBUFS\n',
  );

  for (const dryRun of [true, false]) {
    const result = publishFeed(config, { dryRun }, root);
    assert.equal(result.published, false);
    assert.match(result.reason, /Patch for 2026-07-01-lockfile failed to generate/);
  }
  assert.equal(fs.existsSync(path.join(root, 'template', '.nestled-upgrades', 'patches')), false);
});

function patched(root, id) {
  fs.writeFileSync(path.join(root, 'patches', `${id}.diff`), `diff --git a/${id} b/${id}\n`);
  return `delivery: code-patch\npatch:\n  path: patches/${id}.diff\n`;
}

test('feed-publish orders notes by applyAfter, then id', t => {
  const { root, config } = feedFixture(t, {});
  const write = (id, extra = '') =>
    fs.writeFileSync(path.join(root, 'upgrades', `${id}.yaml`), `id: ${id}\ntitle: ${id}\nintent: Do it.\n${patched(root, id)}${extra}`);
  // The follow-up sorts first by id but patches a file the spec note introduces.
  write('2026-07-01-a-follow-up', 'applyAfter:\n  - 2026-07-01-b-adds-spec\n');
  write('2026-07-01-b-adds-spec');
  write('2026-07-01-c-other');
  write('2026-07-02-d-single', 'applyAfter: 2026-07-01-c-other\n');

  const result = publishFeed(config, { dryRun: true }, root);
  assert.deepEqual(result.notes, ['2026-07-01-b-adds-spec', '2026-07-01-a-follow-up', '2026-07-01-c-other', '2026-07-02-d-single']);

  publishFeed(config, {}, root);
  const notes = readFeedManifest(config, root).releases[0].notes;
  assert.deepEqual(notes.map((note) => note.id), result.notes);
  assert.deepEqual(notes[1].applyAfter, ['2026-07-01-b-adds-spec']);
  assert.deepEqual(notes[3].applyAfter, ['2026-07-01-c-other']);
});

test('feed-publish refuses an applyAfter cycle or a prerequisite left out of the release', t => {
  const { root, config } = feedFixture(t, {});
  const write = (id, after) =>
    fs.writeFileSync(
      path.join(root, 'upgrades', `${id}.yaml`),
      `id: ${id}\ntitle: ${id}\nintent: Do it.\n${patched(root, id)}${after ? `applyAfter: ${after}\n` : ''}`,
    );
  write('2026-07-01-a', '2026-07-01-b');
  write('2026-07-01-b', '2026-07-01-a');
  write('2026-07-01-c');
  write('2026-07-01-d', '2026-07-01-c');
  write('2026-07-01-e', '2026-06-01-nonexistent');

  const cycle = publishFeed(config, { dryRun: true, notes: ['2026-07-01-a', '2026-07-01-b'] }, root);
  assert.equal(cycle.published, false);
  assert.deepEqual(cycle.cycle, ['2026-07-01-a', '2026-07-01-b']);
  assert.match(cycle.reason, /cycle among 2026-07-01-a, 2026-07-01-b/);

  write('2026-07-01-f', '2026-07-01-f');
  const self = publishFeed(config, { dryRun: true, notes: ['2026-07-01-f'] }, root);
  assert.equal(self.published, false);
  assert.deepEqual(self.cycle, ['2026-07-01-f']);

  const leftOut = publishFeed(config, { dryRun: true, notes: ['2026-07-01-d'] }, root);
  assert.equal(leftOut.published, false);
  assert.match(leftOut.reason, /2026-07-01-d applies after 2026-07-01-c, which is not published and not in this release/);

  const unknown = publishFeed(config, { dryRun: true, notes: ['2026-07-01-e'] }, root);
  assert.match(unknown.reason, /2026-07-01-e applies after 2026-06-01-nonexistent, which is not a known note/);

  // A prerequisite already published is satisfied.
  const ok = publishFeed(config, { notes: ['2026-07-01-c'] }, root);
  assert.equal(ok.published, true);
  assert.deepEqual(publishFeed(config, { dryRun: true, notes: ['2026-07-01-d'] }, root).notes, ['2026-07-01-d']);
});

test('feed-publish carries agentHints and skipIf into the manifest entry', t => {
  const { root, config } = feedFixture(t, {});
  const id = '2026-07-01-hints';
  fs.writeFileSync(
    path.join(root, 'upgrades', `${id}.yaml`),
    `id: ${id}\ntitle: ${id}\nintent: Do it.\n${patched(root, id)}` +
      'skipIf:\n  - Project has its own client-side conversion.\n' +
      'agentHints:\n  - Also skip list-valued fields.\n  - Register each sharded coverage report.\n',
  );
  fs.writeFileSync(path.join(root, 'upgrades', '2026-07-01-empty.yaml'), `id: 2026-07-01-empty\ntitle: t\nintent: i\n${patched(root, '2026-07-01-empty')}skipIf: []\n`);
  assert.equal(publishFeed(config, {}, root).published, true);
  const notes = readFeedManifest(config, root).releases[0].notes;
  const hinted = notes.find((note) => note.id === id);
  assert.deepEqual(hinted.skipIf, ['Project has its own client-side conversion.']);
  assert.deepEqual(hinted.agentHints, ['Also skip list-valued fields.', 'Register each sharded coverage report.']);
  const empty = notes.find((note) => note.id === '2026-07-01-empty');
  assert.equal('skipIf' in empty, false);
  assert.equal('agentHints' in empty, false);
});

// --- public-content guard -----------------------------------------------------------------

function guardRecord(root, id, { intent = 'Do it.', patch = `diff --git a/docs/${id}.md b/docs/${id}.md\n` } = {}) {
  fs.writeFileSync(path.join(root, 'patches', `${id}.diff`), patch);
  fs.writeFileSync(
    path.join(root, 'upgrades', `${id}.yaml`),
    `id: ${id}\ntitle: ${id}\nintent: ${intent}\ndelivery: code-patch\npatch:\n  path: patches/${id}.diff\n`,
  );
}

const feedFiles = (root) => fs.readdirSync(path.join(root, 'template', '.nestled-upgrades'));

test('feed-publish refuses a note matching a deny term, in a dry run too, and writes nothing', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-01-fix', { intent: 'Fix the bug seen on Example-App.' });
  const guarded = { ...config, publicContent: { denyTerms: ['example-app'] } };
  for (const dryRun of [true, false]) {
    const result = publishFeed(guarded, { dryRun, env: {}, allowIdentifying: true }, root);
    assert.equal(result.published, false);
    assert.match(result.reason, /public-content guard/);
    assert.equal(result.guard.findings.length, 1);
    const [finding] = result.guard.findings;
    assert.equal(finding.path, '.nestled-upgrades/manifest.yaml');
    assert.equal(finding.kind, 'deny-term');
    assert.equal(finding.match, 'Exa…');
    assert.ok(finding.line > 0);
  }
  assert.deepEqual(feedFiles(root), []);
});

test('feed-publish refuses terms from NESTLED_PUBLIC_TERMS inside a patch', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-02-fix', {
    patch: 'diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-old\n+hosted at project-a.example.com\n',
  });
  const result = publishFeed(config, { env: { NESTLED_PUBLIC_TERMS: '# private list\nproject-a\\.example\nreview:something-else\n' } }, root);
  assert.equal(result.published, false);
  assert.deepEqual(result.guard.findings, [
    { path: '.nestled-upgrades/patches/2026-11-02-fix.diff', line: 6, kind: 'deny-term', match: 'pro…' },
  ]);
  assert.deepEqual(feedFiles(root), []);
});

test('feed-publish refuses a patch that touches a never-public path or carries a hosting identifier', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-03-old', { patch: 'diff --git a/agents/pipeline-config.md b/agents/pipeline-config.md\n+notes\n' });
  guardRecord(root, '2026-11-03-ids', { patch: 'diff --git a/docs/a.md b/docs/a.md\n+environment_id: 0a1b2c3d-1111-4222-8333-444455556666\n' });
  const result = publishFeed(config, { env: {} }, root);
  assert.equal(result.published, false);
  const kinds = result.guard.findings.map((finding) => `${finding.kind} ${finding.path}`).sort();
  assert.deepEqual(kinds, [
    'excluded-path .nestled-upgrades/patches/2026-11-03-old.diff (touches agents/pipeline-config.md)',
    'hosting-identifier .nestled-upgrades/patches/2026-11-03-ids.diff',
  ]);
  assert.deepEqual(feedFiles(root), []);
});

test('feed-publish refuses a stale patch that carries a template-only path', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-03-guard', { patch: 'diff --git a/.github/workflows/public-content-guard.yml b/.github/workflows/public-content-guard.yml\n+on: push\n' });
  const result = publishFeed(config, { env: {} }, root);
  assert.equal(result.published, false);
  assert.deepEqual(result.guard.findings.map((finding) => `${finding.kind} ${finding.path}`), [
    'template-only-path .nestled-upgrades/patches/2026-11-03-guard.diff (touches .github/workflows/public-content-guard.yml)',
  ]);
  assert.deepEqual(feedFiles(root), []);
});

test('feed-publish drops never-public and template-only paths from a note\'s affectedPaths', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-03-hints');
  fs.appendFileSync(
    path.join(root, 'upgrades', '2026-11-03-hints.yaml'),
    'affectedPaths:\n  - docs/a.md\n  - docs/PUBLIC-REPOSITORY-POLICY.md\n  - .github/workflows/public-content-guard.yml\n  - agents/pipeline-config.md\n',
  );
  assert.equal(publishFeed(config, { env: {} }, root).published, true);
  const manifest = fs.readFileSync(path.join(root, 'template', '.nestled-upgrades', 'manifest.yaml'), 'utf8');
  assert.match(manifest, /docs\/a\.md/);
  assert.doesNotMatch(manifest, /PUBLIC-REPOSITORY-POLICY|public-content-guard|agents\//);
});

test('feed-publish reports the guard as off when no terms are configured', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-04-fix');
  const result = publishFeed(config, { dryRun: true, env: {} }, root);
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.notes, ['2026-11-04-fix']);
  assert.match(result.guard.warning, /no deny terms are configured/);
});

// --- public-content guard: review follow-ups -------------------------------------------------

function gitIn(cwd, args, input) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', input });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

function gitFeedFixture(t) {
  const fixture = feedFixture(t, {});
  const template = path.join(fixture.root, 'template');
  gitIn(template, ['init', '-q']);
  gitIn(template, ['config', 'user.email', 'test@example.com']);
  gitIn(template, ['config', 'user.name', 'Test User']);
  gitIn(template, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(template, 'README.md'), 'template\n');
  gitIn(template, ['add', '-A']);
  gitIn(template, ['commit', '-qm', 'initial']);
  return { ...fixture, template };
}

test('feed-publish commits only the manifest and the patches it wrote', t => {
  const { root, config, template } = gitFeedFixture(t);
  guardRecord(root, '2026-11-05-fix');
  // Unscanned files: one lying in the feed directory, one the operator already staged elsewhere.
  fs.writeFileSync(path.join(template, '.nestled-upgrades', 'stray.txt'), 'not scanned\n');
  fs.writeFileSync(path.join(template, 'other.txt'), 'staged by hand\n');
  gitIn(template, ['add', 'other.txt']);

  const result = publishFeed(config, { env: {} }, root);
  assert.equal(result.published, true);
  assert.equal(result.commit.committed, true);
  const committed = gitIn(template, ['show', '--name-only', '--format=', 'HEAD']).split('\n').sort();
  assert.deepEqual(committed, ['.nestled-upgrades/manifest.yaml', '.nestled-upgrades/patches/2026-11-05-fix.diff']);
  const status = gitIn(template, ['status', '--porcelain']);
  assert.match(status, /^A {2}other\.txt$/m);
  assert.match(status, /^\?\? \.nestled-upgrades\/stray\.txt$/m);
});

test('feed-promote scans the manifest it rewrites and refuses on a match', t => {
  const { root, config, template } = gitFeedFixture(t);
  writeFeedManifest(config, {
    schemaVersion: 1,
    channels: { canary: '2026.11.1' },
    releases: [{ id: '2026.11.1', title: 'Fixes for Example-App', notes: [] }],
  }, root);
  const before = fs.readFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'utf8');
  const result = promoteFeed({ ...config, publicContent: { denyTerms: ['example-app'] } }, { env: {} }, root);
  assert.equal(result.promoted, false);
  assert.match(result.reason, /public-content guard/);
  assert.equal(result.guard.findings[0].match, 'Exa…');
  assert.equal(fs.readFileSync(path.join(template, '.nestled-upgrades', 'manifest.yaml'), 'utf8'), before);
  assert.equal(gitIn(template, ['rev-list', '--count', 'HEAD']), '1');

  const clean = promoteFeed(config, { env: {} }, root);
  assert.equal(clean.promoted, true);
  assert.deepEqual(gitIn(template, ['show', '--name-only', '--format=', 'HEAD']).split('\n'), ['.nestled-upgrades/manifest.yaml']);
});

function binaryPatch(file, blob) {
  return `diff --git a/${file} b/${file}\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..${blob}\nGIT binary patch\nliteral 4\nLcmZ?wbYcJi00RI6\n\nliteral 0\nHcmV?d00001\n\n`;
}

test('feed-publish refuses a binary hunk unless it is an image whose raw bytes scan clean', t => {
  const { root, config, template } = gitFeedFixture(t);
  const store = (bytes) => gitIn(template, ['hash-object', '-w', '--stdin'], bytes);
  const cleanBlob = store('\x89PNG plain image bytes');
  const leakyBlob = store('\x89PNG\0\0tEXtAuthor\0made for example-app\0');
  const guarded = { ...config, publicContent: { denyTerms: ['example-app'] } };

  guardRecord(root, '2026-11-06-clean', { patch: binaryPatch('assets/logo.png', cleanBlob) });
  assert.equal(publishFeed(guarded, { dryRun: true, env: {} }, root).dryRun, true);

  guardRecord(root, '2026-11-06-leaky', { patch: binaryPatch('assets/icon.png', leakyBlob) });
  const leaky = publishFeed(guarded, { dryRun: true, env: {} }, root);
  assert.equal(leaky.published, false);
  assert.deepEqual(leaky.guard.findings.map((finding) => [finding.path, finding.line, finding.match]), [
    ['.nestled-upgrades/patches/2026-11-06-leaky.diff (assets/icon.png)', null, 'exa…'],
  ]);
  fs.rmSync(path.join(root, 'upgrades', '2026-11-06-leaky.yaml'));

  guardRecord(root, '2026-11-06-archive', { patch: binaryPatch('assets/bundle.zip', cleanBlob) });
  guardRecord(root, '2026-11-06-missing', { patch: binaryPatch('assets/gone.png', 'f'.repeat(40)) });
  const refused = publishFeed(guarded, { env: {} }, root);
  assert.equal(refused.published, false);
  assert.deepEqual(refused.guard.findings.map((finding) => `${finding.kind} ${finding.path}`).sort(), [
    'binary-content .nestled-upgrades/patches/2026-11-06-archive.diff (touches assets/bundle.zip)',
    'binary-content .nestled-upgrades/patches/2026-11-06-missing.diff (touches assets/gone.png)',
  ]);
  assert.deepEqual(feedFiles(root), []);
});

test('feed-publish redacts a term inside a patch path it refuses', t => {
  const { root, config } = feedFixture(t, {});
  guardRecord(root, '2026-11-07-old', { patch: 'diff --git "a/agents/example-app deploy.md" "b/agents/example-app deploy.md"\n+x\n' });
  const result = publishFeed({ ...config, publicContent: { denyTerms: ['example-app'] } }, { dryRun: true, env: {} }, root);
  assert.equal(result.published, false);
  const paths = result.guard.findings.map((finding) => finding.path);
  assert.ok(paths.includes('.nestled-upgrades/patches/2026-11-07-old.diff (touches agents/exa… deploy.md)'), paths.join('\n'));
  assert.ok(paths.every((shown) => !/example-app/i.test(shown)));
});
