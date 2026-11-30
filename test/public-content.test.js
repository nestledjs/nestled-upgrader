import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GUARD_OFF_WARNING,
  PUBLIC_EXCLUDED_PATHS,
  TEMPLATE_ONLY_PATHS,
  describePublicFindings,
  guardPublicContent,
  isPublicExcludedPath,
  isTemplateOnlyPath,
  loadDenyTerms,
  parseDenyTerms,
  parseTermLines,
  patchPaths,
  patchSections,
  translateEre,
  publicExcludePathspecs,
  redact,
  scanPublicContent,
  templateOnlyPathspecs
} from '../lib/public-content.js';

const UUID_A = '0a1b2c3d-1111-4222-8333-444455556666';

test('the shared exclusions cover dev-authoring tooling and agent pipeline config', () => {
  for (const rel of ['agents/pipeline-config.md', 'agents/pipeline/deploy.md', '.cursor/rules/x.mdc', 'plans/a.md']) {
    assert.equal(isPublicExcludedPath(rel), true, rel);
  }
  // The template's own AGENTS.md is a product file downstream projects receive in patches.
  for (const rel of ['AGENTS.md', 'apps/api/src/main.ts', 'docs/agents.md', 'libs/agents/index.ts', 'README.md']) {
    assert.equal(isPublicExcludedPath(rel), false, rel);
  }
  assert.equal(publicExcludePathspecs().length, PUBLIC_EXCLUDED_PATHS.length);
  assert.ok(publicExcludePathspecs().every((spec) => spec.startsWith(':(exclude,glob)')));
});

test('the template-only paths are the public-content CI and policy, and nothing a downstream needs', () => {
  for (const rel of [
    '.github/workflows/public-content-guard.yml',
    '.github/workflows/public-content-review-guard.yml',
    '.github/workflows/public-content-review-listener.yml',
    'docs/PUBLIC-REPOSITORY-POLICY.md'
  ]) {
    assert.equal(isTemplateOnlyPath(rel), true, rel);
    // Template-only is not never-public: the mirror still keeps the two templates in step.
    assert.equal(isPublicExcludedPath(rel), false, rel);
  }
  for (const rel of ['.github/workflows/ci.yml', '.github/workflows/sub/public-content-x.yml', 'docs/README.md']) {
    assert.equal(isTemplateOnlyPath(rel), false, rel);
  }
  assert.equal(templateOnlyPathspecs().length, TEMPLATE_ONLY_PATHS.length);
  assert.ok(templateOnlyPathspecs().every((spec) => spec.startsWith(':(exclude,glob)')));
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

test('a scan checks paths, redacting the term in them, and keeps review-only matches separate', () => {
  const terms = parseDenyTerms(['example-app', 'review:project-a']);
  const { findings, reviews } = scanPublicContent([
    { path: 'apps/example-app/main.ts', content: 'clean\n' },
    { path: 'image.png', content: Buffer.from([0x65, 0x78, 0x00, 0x61]) },
    { path: 'notes.md', content: 'see project-a\n' }
  ], terms);
  assert.deepEqual(findings, [{ path: 'apps/exa…/main.ts', line: 0, kind: 'deny-term', match: 'exa…' }]);
  assert.doesNotMatch(describePublicFindings(findings).join('\n'), /example-app/);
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

// --- review follow-ups ----------------------------------------------------------------------

test('a term inside a path is redacted wherever the path is printed, including (touches …)', () => {
  const config = { publicContent: { denyTerms: ['example-app'] } };
  const guard = guardPublicContent(
    [{ path: 'apps/example-app-site/x.ts', content: 'ok\nexample-app again\n' }],
    config,
    { env: {}, extraFindings: [{ path: '.nestled-upgrades/patches/fix.diff', kind: 'excluded-path', touched: 'agents/example-app.md' }] }
  );
  const printed = describePublicFindings(guard.findings).join('\n');
  assert.doesNotMatch(printed, /example-app/i);
  assert.match(printed, /\.nestled-upgrades\/patches\/fix\.diff \(touches agents\/exa…\.md\) {2}path that is never public/);
  assert.match(printed, /apps\/exa…-site\/x\.ts:2 {2}deny term "exa…"/);
});

test('UTF-16 content is decoded before scanning, with or without a BOM', () => {
  const terms = parseDenyTerms(['example-app']);
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('one\nbuilt for example-app\n', 'utf16le')]);
  const bare = Buffer.from('no bom here, example-app\n', 'utf16le');
  const be = Buffer.from('xx example-app', 'utf16le');
  be.swap16();
  const bom = Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
  const { findings } = scanPublicContent([
    { path: 'le.txt', content: le },
    { path: 'bare.txt', content: bare },
    { path: 'be.txt', content: bom }
  ], terms);
  assert.deepEqual(findings.map((finding) => `${finding.path}:${finding.line}`), ['le.txt:2', 'bare.txt:1', 'be.txt:1']);
});

test('other binary content is scanned as its printable runs, like strings', () => {
  const terms = parseDenyTerms(['example-app']);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x12]),
    Buffer.from('tEXtComment\0made for example-app'),
    Buffer.from([0, 0, 0xff, 0x00, 0x01]),
    Buffer.from('w\0i\0d\0e\0 \0p\0r\0o\0j\0e\0c\0t\0-\0a\0', 'latin1')
  ]);
  const { findings } = scanPublicContent([{ path: 'logo.png', content: png }], { ...terms, block: [...terms.block, ...parseDenyTerms(['project-a']).block] });
  assert.deepEqual(findings.map((finding) => [finding.line, finding.match]), [[null, 'exa…'], [null, 'pro…']]);
  assert.deepEqual(describePublicFindings(findings.slice(0, 1)), ['logo.png (binary content)  deny term "exa…"']);
});

test('patchSections reads quoted headers with C-style escapes, and ignores hunk lines', () => {
  const patch = [
    'diff --git "a/agents/x y.md" "b/agents/x y.md"',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ "b/agents/x y.md"',
    '@@ -0,0 +1 @@',
    '+--- a/not-a-header.md',
    'diff --git "a/docs/caf\\303\\251 \\"q\\".md" b/docs/plain.md',
    'similarity index 90%',
    'rename from "docs/caf\\303\\251 \\"q\\".md"',
    'rename to docs/plain.md',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'index 2222222222222222222222222222222222222222..3333333333333333333333333333333333333333 100644',
    'GIT binary patch',
    'literal 10',
    'zcmV'
  ].join('\n');
  const sections = patchSections(patch);
  assert.deepEqual(sections.map((section) => section.paths), [
    ['agents/x y.md'],
    ['docs/café "q".md', 'docs/plain.md'],
    ['assets/logo.png']
  ]);
  assert.deepEqual(sections.map((section) => section.binary), [false, false, true]);
  assert.equal(sections[2].newBlob, '3333333333333333333333333333333333333333');
  assert.ok(patchPaths(patch).includes('agents/x y.md'));
  assert.ok(!patchPaths(patch).includes('not-a-header.md'));
  assert.equal(isPublicExcludedPath(patchPaths('diff --git "a/agents/x\\ty.md" "b/agents/x\\ty.md"\n')[0]), true);
});

test('a terms file that is configured but empty fails closed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nestled-terms-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'empty.txt'), '');
  fs.writeFileSync(path.join(root, 'comments.txt'), '# only comments\n\nreview:project-a\n');
  for (const name of ['empty.txt', 'comments.txt']) {
    assert.throws(() => loadDenyTerms({ publicContent: { termsFile: name } }, { root, env: {} }), /publicContent\.termsFile is configured but has no blocking entries/);
    assert.throws(() => loadDenyTerms({}, { root, env: { NESTLED_PUBLIC_TERMS_FILE: name } }), /NESTLED_PUBLIC_TERMS_FILE is configured but has no blocking entries/);
  }
  assert.throws(() => loadDenyTerms({}, { root, env: { NESTLED_PUBLIC_TERMS: '# nothing\n' } }), /no blocking entries/);
});

test('POSIX ERE classes and word boundaries translate to patterns that match what grep -E matches', () => {
  const [digits, word, bracket, backslash, space] = parseTermLines('example[[:digit:]]+\n\\<app\\>\n[]x]y\na[\\.]b\nproject[[:space:]]a\n').block;
  assert.equal(digits.test('Example42'), true);
  assert.equal(digits.test('example'), false);
  assert.equal(word.test('an app here'), true);
  assert.equal(word.test('apply'), false);
  assert.equal(bracket.test(']y'), true);
  assert.equal(backslash.test('a\\b'), true, 'a backslash inside brackets is literal in ERE');
  assert.equal(backslash.test('a.b'), true);
  assert.equal(space.test('project\ta'), true);
  assert.equal(translateEre('[^[:alpha:]]'), '[^a-zA-Z]');
});

test('unsupported ERE syntax is rejected, never compiled to a pattern that silently misses', () => {
  for (const pattern of ['secret[[:word:]]', 'secret[[=a=]]', 'secret[[.a.]]', 'secret\\d', 'secret\\`', 'secret[abc']) {
    assert.throws(() => parseTermLines(pattern, 'list'), (error) => {
      assert.match(error.message, /line 1 of list uses .* not support/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    }, pattern);
  }
});

test('hosting identifiers keyed as JSON fields or CLI flags are flagged', () => {
  const none = { block: [], review: [] };
  const lines = [
    `{ "project": "${UUID_A}" }`,
    `  "environment" : "${UUID_A}",`,
    `service: ${UUID_A}`,
    `workspace='${UUID_A}'`,
    `hosting-cli up --project ${UUID_A}`,
    `cli deploy --environment=${UUID_A}`,
    `--service-id "${UUID_A}"`,
    `"name": "${UUID_A}"`,
    `projection: ${UUID_A}`,
    `--projects ${UUID_A}`
  ];
  const { findings } = scanPublicContent([{ path: 'x.json', content: lines.join('\n') }], none);
  assert.deepEqual(findings.map((finding) => finding.line), [1, 2, 3, 4, 5, 6, 7]);
});

test('an interval with no lower bound reads as grep -E does', () => {
  const [interval] = parseTermLines('ab{,3}c\n').block;
  assert.equal(translateEre('ab{,3}c'), 'ab{0,3}c');
  for (const text of ['ac', 'abc', 'abbbc']) assert.equal(interval.test(text), true, text);
  assert.equal(interval.test('abbbbc'), false);
});

test('a hosting id written as separate words is flagged', () => {
  const { findings } = scanPublicContent([{ path: 'notes.md', content: `PROJECT ID ${UUID_A}\nService  Id: ${UUID_A}\nproject idea ${UUID_A}\n` }], { block: [], review: [] });
  assert.deepEqual(findings.map((finding) => finding.line), [1, 2]);
});
