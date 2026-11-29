import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GUARD_OFF_WARNING,
  PUBLIC_EXCLUDED_PATHS,
  describePublicFindings,
  guardPublicContent,
  isPublicExcludedPath,
  loadDenyTerms,
  parseDenyTerms,
  parseTermLines,
  patchPaths,
  publicExcludePathspecs,
  redact,
  scanPublicContent
} from '../lib/public-content.js';

const UUID_A = '0a1b2c3d-1111-4222-8333-444455556666';

test('the shared exclusions cover dev-authoring tooling and agent pipeline config', () => {
  for (const rel of ['agents/pipeline-config.md', 'agents/pipeline/deploy.md', '.cursor/rules/x.mdc', 'AGENTS.md', 'plans/a.md']) {
    assert.equal(isPublicExcludedPath(rel), true, rel);
  }
  for (const rel of ['apps/api/src/main.ts', 'docs/agents.md', 'libs/agents/index.ts', 'README.md']) {
    assert.equal(isPublicExcludedPath(rel), false, rel);
  }
  assert.equal(publicExcludePathspecs().length, PUBLIC_EXCLUDED_PATHS.length);
  assert.ok(publicExcludePathspecs().every((spec) => spec.startsWith(':(exclude,glob)')));
});

test('patchPaths reads both sides of every diff header', () => {
  const patch = 'diff --git a/old.ts b/agents/new.md\nrename from old.ts\ndiff --git a/x.ts b/x.ts\n';
  assert.deepEqual(patchPaths(patch).sort(), ['agents/new.md', 'old.ts', 'x.ts']);
});

test('the term file format matches NESTLED_PUBLIC_TERMS: regex per line, # and blank skipped, review: is review-only', () => {
  const terms = parseTermLines('# a comment\n\nexample-app\nproject-a\\.example\\.com\nreview:maybe-term\n   # indented comment\n');
  assert.equal(terms.block.length, 2);
  assert.equal(terms.review.length, 1);
  assert.equal(terms.block[0].test('Built for EXAMPLE-APP'), true);
  assert.equal(terms.block[1].test('project-aXexampleYcom'), false);
});

test('an invalid term fails closed and never echoes the term', () => {
  assert.throws(() => parseTermLines('ok\nsecret-name(\n', 'list'), (error) => {
    assert.match(error.message, /line 2 of list is not a valid regular expression/);
    assert.doesNotMatch(error.message, /secret-name/);
    return true;
  });
});

test('config denyTerms are literals unless written as /regex/, and take a review: prefix', () => {
  const terms = parseDenyTerms(['example.app', '/project-[ab]/', 'review: project-c', '']);
  assert.equal(terms.block.length, 2);
  assert.equal(terms.review.length, 1);
  assert.equal(terms.block[0].test('exampleXapp'), false, 'a literal dot is not a wildcard');
  assert.equal(terms.block[0].test('Example.App'), true);
  assert.equal(terms.block[1].test('PROJECT-B'), true);
  assert.throws(() => parseDenyTerms('example-app'), /must be a list/);
});

test('deny terms load from config, a terms file, NESTLED_PUBLIC_TERMS_FILE and NESTLED_PUBLIC_TERMS', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-terms-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'config-terms.txt'), 'project-a\n');
  fs.writeFileSync(path.join(root, 'env-terms.txt'), '# none here\nproject-b\n');
  const config = { publicContent: { denyTerms: ['example-app'], termsFile: 'config-terms.txt' } };
  const terms = loadDenyTerms(config, { root, env: { NESTLED_PUBLIC_TERMS_FILE: 'env-terms.txt', NESTLED_PUBLIC_TERMS: 'project-c\nreview:project-d' } });
  assert.deepEqual(terms.sources, ['publicContent.denyTerms', 'publicContent.termsFile', 'NESTLED_PUBLIC_TERMS_FILE', 'NESTLED_PUBLIC_TERMS']);
  assert.equal(terms.block.length, 4);
  assert.equal(terms.review.length, 1);

  assert.deepEqual(loadDenyTerms({}, { root, env: {} }).sources, []);
  assert.throws(() => loadDenyTerms({}, { root, env: { NESTLED_PUBLIC_TERMS_FILE: 'missing.txt' } }), /does not exist/);
});

test('a scan reports file:line with the match redacted to three characters', () => {
  const terms = parseDenyTerms(['example-app']);
  const { findings } = scanPublicContent([{ path: 'docs/guide.md', content: 'line one\nDeployed for Example-App here\n' }], terms);
  assert.deepEqual(findings, [{ path: 'docs/guide.md', line: 2, kind: 'deny-term', match: 'Exa…' }]);
  const described = describePublicFindings(findings);
  assert.deepEqual(described, ['docs/guide.md:2  deny term "Exa…"']);
  assert.doesNotMatch(described.join('\n'), /example-app/i);
  assert.equal(redact('ab'), 'ab…');
});

test('a scan checks paths, skips binary content, and keeps review-only matches separate', () => {
  const terms = parseDenyTerms(['example-app', 'review:project-a']);
  const { findings, reviews } = scanPublicContent([
    { path: 'apps/example-app/main.ts', content: 'clean\n' },
    { path: 'image.png', content: Buffer.from([0x65, 0x78, 0x00, 0x61]) },
    { path: 'notes.md', content: 'see project-a\n' }
  ], terms);
  assert.deepEqual(findings, [{ path: 'apps/example-app/main.ts', line: 0, kind: 'deny-term', match: 'exa…' }]);
  assert.deepEqual(reviews, [{ path: 'notes.md', line: 1, kind: 'review-term', match: 'pro…' }]);
});

test('a UUID on the same line as a hosting id key is flagged without any configured terms', () => {
  const none = { block: [], review: [] };
  const content = [
    `project_id: ${UUID_A}`,
    `  "environmentId": "${UUID_A}"`,
    `SERVICE_ID=${UUID_A}`,
    `workspace-id ${UUID_A}`,
    `requestId: ${UUID_A}`,
    'project_id: not-a-uuid',
    `id: ${UUID_A}`
  ].join('\n');
  const { findings } = scanPublicContent([{ path: 'agents/pipeline-config.md', content }], none);
  assert.deepEqual(findings.map((finding) => finding.line), [1, 2, 3, 4]);
  assert.ok(findings.every((finding) => finding.kind === 'hosting-identifier' && finding.match === '0a1…'));
});

test('the guard warns when no terms are configured and refuses on any finding', () => {
  const clean = guardPublicContent([{ path: 'a.md', content: 'fine\n' }], {}, { env: {} });
  assert.equal(clean.refused, false);
  assert.equal(clean.warning, GUARD_OFF_WARNING);

  const configured = guardPublicContent([{ path: 'a.md', content: 'example-app\n' }], { publicContent: { denyTerms: ['example-app'] } }, { env: {} });
  assert.equal(configured.refused, true);
  assert.equal(configured.warning, null);
});
