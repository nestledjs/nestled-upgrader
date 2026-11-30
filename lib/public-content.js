// The public-content guard: what the upgrader may write into the public template.
//
// The upgrader writes into the template in three ways: `promote-template` mirrors files into it (and
// syncs its package manifests), sync generates note patches from its history, and `feed-publish` /
// `feed-promote` write and commit a manifest and those patches in its `.nestled-upgrades/` feed.
// Everything written there is public, so two things hold for all of them:
//
//   1. Dev-authoring tooling paths (`PUBLIC_EXCLUDED_PATHS`) are never written: the mirror leaves
//      them out and no patch carries them.
//   2. Before anything is written, its content is scanned. A line that matches one of the operator's
//      deny terms, or a hosting identifier (a UUID keyed as a project, environment, service or
//      workspace), stops the write. Nothing is written, and the refusal names file:line with every
//      match, in content and in paths, redacted to its first three characters.
//
// Deny terms are operator data and never live in this repository. They come from:
//   - `publicContent.denyTerms` in upgrader.config.yaml (gitignored): literal strings, or `/pattern/`
//   - `publicContent.termsFile` in upgrader.config.yaml, or the NESTLED_PUBLIC_TERMS_FILE env var:
//     a file in the same format as the template CI's NESTLED_PUBLIC_TERMS secret
//   - the NESTLED_PUBLIC_TERMS env var itself, holding that same text
// That format is one case-insensitive POSIX extended regular expression per line (the CI runs
// `grep -iE`); blank lines and lines starting with `#` are skipped, and a line starting with
// `review:` is review-only (reported, never blocking). `/pattern/` entries use the same dialect.
// See translateEre() for the supported subset.

import fs from 'node:fs';
import path from 'node:path';

// Dev-authoring tooling paths. The promotion mirror never copies them and no note patch may carry
// them, because both end up in the public template. Agent pipeline configuration under `agents/` is
// the case that made this a shared list: it held hosting and project identifiers, the mirror
// excluded it, and patches generated from template history still shipped it whole.
//
// AGENTS.md is deliberately not here. The mirror leaves dev-template's copy out because the template
// owns its own, but the template's AGENTS.md is a product file that downstream projects receive.
export const PUBLIC_EXCLUDED_PATHS = Object.freeze([
  '.nestled/**',
  '.cursor/**',
  '.agents/**',
  '.opencode/**',
  '.junie/**',
  '.windsurf/**',
  '.gemini/**',
  '.codex/**',
  '.ai/**',
  'agents/**',
  'ai-docs/**',
  'plans/**',
  'tools/ai-migrations/**'
]);

// Glob match limited to the shapes the exclusion lists use: exact paths, `dir/**` subtrees, and
// single-segment `*` wildcards.
export function pathMatchesExclude(rel, excludes) {
  return excludes.some((pattern) => {
    if (pattern === rel) return true;
    if (pattern.endsWith('/**')) {
      const base = pattern.slice(0, -3);
      return rel === base || rel.startsWith(`${base}/`);
    }
    if (pattern.includes('*')) {
      const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
      return re.test(rel);
    }
    return false;
  });
}

// Files that police the public templates themselves: the CI that scans every change for operator
// deny terms, and the policy it enforces. They are public, and nestled-dev-template and
// nestled-template both carry them (the mirror keeps the two in step), but they describe a public
// repository and read a secret only the templates hold. A downstream project is neither, so no note
// patch ever carries them to one.
export const TEMPLATE_ONLY_PATHS = Object.freeze([
  '.github/workflows/public-content-*.yml',
  'docs/PUBLIC-REPOSITORY-POLICY.md'
]);

/** True when a template path belongs to the templates alone and never reaches a downstream. */
export function isTemplateOnlyPath(rel) {
  return pathMatchesExclude(rel, TEMPLATE_ONLY_PATHS);
}

/** A note's affectedPaths without the paths no downstream may receive or recreate. */
export function downstreamAffectedPaths(paths) {
  return paths.filter((rel) => typeof rel !== 'string' || (!isPublicExcludedPath(rel) && !isTemplateOnlyPath(rel)));
}

/** Git pathspecs that leave the template-only paths out of a diff. */
export function templateOnlyPathspecs() {
  return TEMPLATE_ONLY_PATHS.map((pattern) => `:(exclude,glob)${pattern}`);
}

/** True when a template path must never be written to the public template. */
export function isPublicExcludedPath(rel) {
  return pathMatchesExclude(rel, PUBLIC_EXCLUDED_PATHS);
}

/** Git pathspecs that leave the shared exclusions out of a diff. */
export function publicExcludePathspecs() {
  return PUBLIC_EXCLUDED_PATHS.map((pattern) => `:(exclude,glob)${pattern}`);
}

// --- patch parsing --------------------------------------------------------------------------

const C_ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };

// Git quotes a path with spaces, quotes, control or non-ASCII bytes as a C string: "a/x\ty\303\251".
// Returns [value, indexAfterClosingQuote]; `start` is the opening quote.
function readQuoted(text, start) {
  const bytes = [];
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (/[0-7]/.test(next)) {
        const octal = /^[0-7]{1,3}/.exec(text.slice(i + 1))[0];
        bytes.push(parseInt(octal, 8) & 0xff);
        i += 1 + octal.length;
        continue;
      }
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      i += 2;
      continue;
    }
    bytes.push(...Buffer.from(text[i], 'utf8'));
    i += 1;
  }
  return [Buffer.from(bytes).toString('utf8'), i + 1];
}

function stripPrefix(value) {
  return value.replace(/^[ab]\//, '');
}

// A path after `rename from`, `--- `, `+++ ` and the like: quoted or the rest of the line.
function readPathValue(value) {
  const trimmed = value.replace(/\t.*$/, '');
  if (trimmed === '/dev/null') return null;
  return stripPrefix(trimmed.startsWith('"') ? readQuoted(trimmed, 0)[0] : trimmed);
}

// Both paths from `diff --git <a> <b>`, either side quoted or not.
function readHeaderPaths(rest) {
  if (rest.startsWith('"')) {
    const [first, after] = readQuoted(rest, 0);
    const tail = rest.slice(after).replace(/^ /, '');
    return [stripPrefix(first), stripPrefix(tail.startsWith('"') ? readQuoted(tail, 0)[0] : tail)];
  }
  const quotedB = rest.indexOf(' "b/');
  if (quotedB !== -1) return [stripPrefix(rest.slice(0, quotedB)), stripPrefix(readQuoted(rest, quotedB + 1)[0])];
  // Unquoted on both sides. The paths are equal unless the file moved, and then the rename/copy
  // and ---/+++ lines name them unambiguously.
  const same = /^a\/(.+) b\/\1$/.exec(rest);
  if (same) return [same[1], same[1]];
  const split = /^a\/(.+?) b\/(.+)$/.exec(rest);
  return split ? [split[1], split[2]] : [];
}

/**
 * Split a patch into per-file sections: `{ paths, binary, oldBlob, newBlob }`. Paths come from the
 * header and from the rename/copy and ---/+++ lines, each of which may be C-quoted. `binary` is true
 * for a `GIT binary patch` or `Binary files … differ` section; the blob ids are from its index line.
 */
export function patchSections(patch) {
  const sections = [];
  let current = null;
  let inHeader = false;
  for (const line of String(patch || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = { paths: new Set(readHeaderPaths(line.slice('diff --git '.length)).filter(Boolean)), binary: false, oldBlob: null, newBlob: null };
      sections.push(current);
      inHeader = true;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) {
      current.binary = true;
      inHeader = false;
      continue;
    }
    if (!inHeader) continue;
    if (line.startsWith('@@')) {
      inHeader = false;
      continue;
    }
    const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
    if (index) {
      current.oldBlob = index[1];
      current.newBlob = index[2];
      continue;
    }
    const named = /^(?:rename from|rename to|copy from|copy to|--- |\+\+\+ )\s*(.*)$/.exec(line);
    if (named) {
      const value = readPathValue(named[1]);
      if (value) current.paths.add(value);
    }
  }
  return sections.map((section) => ({ ...section, paths: [...section.paths] }));
}

/** Every path a patch touches. */
export function patchPaths(patch) {
  return [...new Set(patchSections(patch).flatMap((section) => section.paths))];
}

// Binary content feed-publish accepts in a patch, once the blob's raw bytes have been scanned.
export const SCANNABLE_BINARY_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.avif', '.bmp']);

// --- deny terms -----------------------------------------------------------------------------

const REVIEW_PREFIX = 'review:';

const POSIX_CLASSES = {
  alpha: 'a-zA-Z',
  digit: '0-9',
  alnum: 'a-zA-Z0-9',
  upper: 'A-Z',
  lower: 'a-z',
  space: ' \\t\\n\\r\\f\\v',
  blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~',
  xdigit: '0-9A-Fa-f',
  cntrl: '\\x00-\\x1f\\x7f',
  print: '\\x20-\\x7e',
  graph: '\\x21-\\x7e'
};

function unsupported(where, what) {
  return new Error(`public-content guard: ${where} uses ${what}, which the guard does not support. Rewrite the pattern; see docs/HOWTO.md for the supported syntax.`);
}

/**
 * Translate a POSIX ERE (as `grep -E` reads it) into an equivalent JavaScript pattern, or throw.
 * Supported: literals, `.`, `^`, `$`, `*`, `+`, `?`, `{m,n}` (and `{,n}`), `|`, `( )`, bracket expressions with
 * ranges, negation, a leading `]`, literal backslashes and the classes [:alpha:] [:digit:] [:alnum:]
 * [:upper:] [:lower:] [:space:] [:blank:] [:punct:] [:xdigit:] [:cntrl:] [:print:] [:graph:], the
 * word boundaries `\<` `\>`, and GNU's `\b` `\B` `\w` `\W` `\s` `\S`. Equivalence classes `[=a=]`,
 * collating symbols `[.a.]`, `\`` and `\'` are rejected: nothing is compiled that would quietly fail
 * to match what grep matches.
 */
export function translateEre(pattern, where = 'a term') {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) throw unsupported(where, 'a trailing backslash');
      if (next === '<') out += '\\b(?=\\w)';
      else if (next === '>') out += '\\b(?<=\\w)';
      else if (next === '`' || next === "'") throw unsupported(where, `\\${next}`);
      else if (/[bBwWsS]/.test(next) || /[1-9]/.test(next)) out += `\\${next}`;
      else if (/[a-zA-Z0-9]/.test(next)) throw unsupported(where, `the escape \\${next}`);
      else out += `\\${next}`;
      i += 2;
      continue;
    }
    if (char === '{' && pattern[i + 1] === ',') {
      // grep -E reads `{,n}` as `{0,n}`; JavaScript would read it as literal text.
      out += '{0';
      i += 1;
      continue;
    }
    if (char !== '[') {
      out += char;
      i += 1;
      continue;
    }
    // A bracket expression. Inside it a backslash is an ordinary character.
    let body = '';
    i += 1;
    if (pattern[i] === '^') {
      body += '^';
      i += 1;
    }
    if (pattern[i] === ']') {
      body += '\\]';
      i += 1;
    }
    let closed = false;
    while (i < pattern.length) {
      const c = pattern[i];
      if (c === ']') {
        closed = true;
        i += 1;
        break;
      }
      if (c === '[' && (pattern[i + 1] === ':' || pattern[i + 1] === '=' || pattern[i + 1] === '.')) {
        const kind = pattern[i + 1];
        const end = pattern.indexOf(`${kind}]`, i + 2);
        if (end === -1) throw unsupported(where, 'an unterminated bracket expression');
        const name = pattern.slice(i + 2, end);
        if (kind !== ':') throw unsupported(where, kind === '=' ? 'an equivalence class [=…=]' : 'a collating symbol [.….]');
        if (!POSIX_CLASSES[name]) throw unsupported(where, `the class [:${name}:]`);
        body += POSIX_CLASSES[name];
        i = end + 2;
        continue;
      }
      body += c === '\\' || c === '[' ? `\\${c}` : c;
      i += 1;
    }
    if (!closed) throw unsupported(where, 'an unterminated bracket expression');
    out += `[${body}]`;
  }
  return out;
}

function compile(pattern, where) {
  const source = translateEre(pattern, where);
  try {
    return new RegExp(source, 'i');
  } catch {
    // The pattern itself is never echoed: it is the private term.
    throw new Error(`public-content guard: ${where} is not a valid regular expression, so nothing could be checked. Fix the term list.`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse the NESTLED_PUBLIC_TERMS format: one case-insensitive POSIX extended regular expression per
 * line, `#` and blank lines skipped, `review:` lines review-only.
 */
export function parseTermLines(text, source = 'term list') {
  const block = [];
  const review = [];
  String(text || '').split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*(#|$)/.test(raw)) return;
    const where = `line ${index + 1} of ${source}`;
    if (raw.startsWith(REVIEW_PREFIX)) {
      const pattern = raw.slice(REVIEW_PREFIX.length);
      if (pattern.trim()) review.push(compile(pattern, where));
      return;
    }
    block.push(compile(raw, where));
  });
  return { block, review };
}

/** Parse `publicContent.denyTerms`: literal strings, or `/pattern/` (the same ERE dialect). */
export function parseDenyTerms(entries, source = 'publicContent.denyTerms') {
  if (entries == null) return { block: [], review: [] };
  if (!Array.isArray(entries)) throw new Error(`public-content guard: ${source} must be a list of strings.`);
  const block = [];
  const review = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== 'string') throw new Error(`public-content guard: entry ${index + 1} of ${source} must be a string.`);
    let value = entry.trim();
    if (!value) return;
    let target = block;
    if (value.startsWith(REVIEW_PREFIX)) {
      target = review;
      value = value.slice(REVIEW_PREFIX.length).trim();
      if (!value) return;
    }
    const regex = /^\/(.+)\/$/s.exec(value);
    const where = `entry ${index + 1} of ${source}`;
    target.push(regex ? compile(regex[1], where) : new RegExp(escapeRegExp(value), 'i'));
  });
  return { block, review };
}

/**
 * Load the operator's deny terms from config and environment. Returns `{ block, review, sources }`;
 * `sources` names where terms came from (never the terms), and is empty when none are configured.
 * A configured term list that is missing, unreadable or has no blocking entries fails closed.
 */
export function loadDenyTerms(config, { env = process.env, root = process.cwd() } = {}) {
  const block = [];
  const review = [];
  const sources = [];
  const add = (parsed, source) => {
    if (!parsed.block.length && !parsed.review.length) return;
    block.push(...parsed.block);
    review.push(...parsed.review);
    sources.push(source);
  };
  // A list that was configured but checks nothing is a mistake (an emptied secret, a wrong file), and
  // treating it as "no terms" would publish unchecked.
  const required = (parsed, label) => {
    if (!parsed.block.length) throw new Error(`public-content guard: ${label} is configured but has no blocking entries, so nothing could be checked.`);
    return parsed;
  };
  const settings = config?.publicContent || {};
  add(parseDenyTerms(settings.denyTerms), 'publicContent.denyTerms');
  const files = [
    settings.termsFile && { file: path.resolve(root, String(settings.termsFile)), label: 'publicContent.termsFile' },
    env.NESTLED_PUBLIC_TERMS_FILE && { file: path.resolve(root, env.NESTLED_PUBLIC_TERMS_FILE), label: 'NESTLED_PUBLIC_TERMS_FILE' }
  ].filter(Boolean);
  for (const { file, label } of files) {
    if (!fs.existsSync(file)) throw new Error(`public-content guard: ${label} points to a file that does not exist: ${file}`);
    add(required(parseTermLines(fs.readFileSync(file, 'utf8'), label), label), label);
  }
  if (env.NESTLED_PUBLIC_TERMS) {
    add(required(parseTermLines(env.NESTLED_PUBLIC_TERMS, 'NESTLED_PUBLIC_TERMS'), 'NESTLED_PUBLIC_TERMS'), 'NESTLED_PUBLIC_TERMS');
  }
  return { block, review, sources };
}

// --- decoding -------------------------------------------------------------------------------

const MIN_RUN = 4;

// Printable runs of raw bytes, the way `strings` reads them: ASCII runs, and UTF-16LE runs (a
// printable byte followed by a NUL), at least four characters long.
export function printableRuns(buffer) {
  const runs = [];
  let ascii = '';
  for (const byte of buffer) {
    if ((byte >= 0x20 && byte < 0x7f) || byte === 0x09) {
      ascii += String.fromCharCode(byte);
      continue;
    }
    if (ascii.length >= MIN_RUN) runs.push(ascii);
    ascii = '';
  }
  if (ascii.length >= MIN_RUN) runs.push(ascii);
  for (const offset of [0, 1]) {
    let wide = '';
    for (let i = offset; i + 1 < buffer.length; i += 2) {
      const [lo, hi] = [buffer[i], buffer[i + 1]];
      if (hi === 0 && ((lo >= 0x20 && lo < 0x7f) || lo === 0x09)) {
        wide += String.fromCharCode(lo);
        continue;
      }
      if (wide.length >= MIN_RUN) runs.push(wide);
      wide = '';
    }
    if (wide.length >= MIN_RUN) runs.push(wide);
  }
  return runs;
}

// UTF-16 without a BOM: ASCII-range text puts a NUL in every other byte, on one side only.
function utf16Parity(buffer) {
  const sample = buffer.subarray(0, 4096 - (Math.min(buffer.length, 4096) % 2));
  if (sample.length < 4) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < sample.length; i += 1) if (sample[i] === 0) (i % 2 ? odd++ : even++);
  const half = sample.length / 2;
  if (odd / half > 0.4 && even / half < 0.05) return 'le';
  if (even / half > 0.4 && odd / half < 0.05) return 'be';
  return null;
}

function decodeUtf16(buffer, order) {
  if (order === 'le') return buffer.toString('utf16le');
  const swapped = Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2)));
  swapped.swap16();
  return swapped.toString('utf16le');
}

/**
 * Decode content for scanning. Text (UTF-8, or UTF-16 by BOM or NUL pattern) comes back as
 * `{ text }`; other binary content comes back as `{ runs }`, its printable byte runs.
 */
export function decodeForScan(content) {
  if (!Buffer.isBuffer(content)) return { text: String(content) };
  if (content[0] === 0xff && content[1] === 0xfe) return { text: decodeUtf16(content.subarray(2), 'le') };
  if (content[0] === 0xfe && content[1] === 0xff) return { text: decodeUtf16(content.subarray(2), 'be') };
  if (!content.includes(0)) return { text: content.toString('utf8') };
  const order = utf16Parity(content);
  if (order) return { text: decodeUtf16(content, order) };
  return { runs: printableRuns(content) };
}

// --- scanning -------------------------------------------------------------------------------

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID = new RegExp(UUID_SOURCE, 'i');
const KEY = '(?:project|environment|service|workspace)';
const HOSTING_PATTERNS = [
  // `project_id`, `environmentId`, `SERVICE-ID` anywhere on a line with a UUID.
  new RegExp(`${KEY}[_-]?id`, 'i'),
  // The words apart: `PROJECT ID <uuid>`, `Service  Id: <uuid>`.
  new RegExp(`\\b${KEY}\\s+id\\b`, 'i'),
  // A key named for one, quoted or not, followed by the UUID: `"project": "<uuid>"`, `service=<uuid>`.
  new RegExp(`\\b${KEY}(?:[_-]?id)?["']?\\s*[:=]\\s*["']?${UUID_SOURCE}`, 'i'),
  // A CLI flag: `--project <uuid>`, `--environment=<uuid>`.
  new RegExp(`--${KEY}(?:[_-]?id)?(?:=|\\s+)["']?${UUID_SOURCE}`, 'i')
];

function hostingIdentifier(text) {
  return HOSTING_PATTERNS.some((pattern) => pattern.test(text)) ? UUID.exec(text) : null;
}

/** The first three characters of a match, so a refusal never repeats the private text. */
export function redact(text) {
  const value = String(text);
  return value.length <= 3 ? `${value}…` : `${value.slice(0, 3)}…`;
}

function globalOf(regex) {
  return new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
}

/** `text` with every term match and every UUID cut to its first three characters. */
export function redactTerms(text, terms = { block: [], review: [] }) {
  let value = String(text);
  for (const regex of [...terms.block, ...terms.review]) {
    value = value.replace(globalOf(regex), (match) => (match ? redact(match) : match));
  }
  return value.replace(new RegExp(UUID_SOURCE, 'gi'), (match) => redact(match));
}

/**
 * Scan content bound for the public template. `items` is a list of `{ path, content }` (a string or a
 * Buffer; UTF-16 is decoded, and other binary content is scanned as its printable byte runs). Returns
 * `{ findings, reviews }`, each a list of `{ path, line, kind, match }`. `match` and `path` are already
 * redacted. `line` is 0 for a match in the path itself, and null for one in binary content.
 */
export function scanPublicContent(items, terms = { block: [], review: [] }) {
  const findings = [];
  const reviews = [];
  for (const item of items) {
    const shownPath = redactTerms(item.path, terms);
    const check = (text, line) => {
      const base = { path: shownPath, line };
      for (const regex of terms.block) {
        const match = regex.exec(text);
        if (match) findings.push({ ...base, kind: 'deny-term', match: redact(match[0]) });
      }
      for (const regex of terms.review) {
        const match = regex.exec(text);
        if (match) reviews.push({ ...base, kind: 'review-term', match: redact(match[0]) });
      }
      const uuid = hostingIdentifier(text);
      if (uuid) findings.push({ ...base, kind: 'hosting-identifier', match: redact(uuid[0]) });
    };
    check(item.path, 0);
    if (item.content == null) continue;
    const decoded = decodeForScan(item.content);
    if (decoded.runs) {
      for (const run of decoded.runs) check(run, null);
      continue;
    }
    decoded.text.split('\n').forEach((text, index) => check(text, index + 1));
  }
  return { findings, reviews };
}

const KIND_LABELS = {
  'deny-term': 'deny term',
  'review-term': 'review term',
  'hosting-identifier': 'hosting identifier (UUID keyed as a project/environment/service/workspace)',
  'excluded-path': 'path that is never public',
  'template-only-path': 'template-only path (never sent to a downstream)',
  'binary-content': 'binary content that cannot be checked'
};

/** One line per finding, for local console output and local reports. Paths are already redacted. */
export function describePublicFindings(findings) {
  return findings.map((finding) => {
    const location = finding.line === null ? `${finding.path} (binary content)` : finding.line ? `${finding.path}:${finding.line}` : finding.path;
    const label = KIND_LABELS[finding.kind] || finding.kind;
    return finding.match ? `${location}  ${label} "${finding.match}"` : `${location}  ${label}`;
  });
}

export const GUARD_OFF_WARNING =
  'public-content guard: no deny terms are configured (publicContent.denyTerms, publicContent.termsFile, ' +
  'NESTLED_PUBLIC_TERMS_FILE or NESTLED_PUBLIC_TERMS), so only the built-in hosting-identifier check ran. ' +
  'Project, client and site names are not being checked.';

/**
 * Run the guard over everything about to be written to the public template. Returns
 * `{ refused, findings, reviews, warning, sources }`; `refused` is true when anything must stop the
 * write. `extraFindings` are the caller's own (`{ path, kind, touched? }`); their paths are redacted
 * here, against the same terms.
 */
export function guardPublicContent(items, config, options = {}) {
  const terms = options.terms || loadDenyTerms(config, options);
  const { findings, reviews } = scanPublicContent(items, terms);
  const extra = (options.extraFindings || []).map(({ touched, ...finding }) => ({
    line: 0,
    match: '',
    ...finding,
    path: `${redactTerms(finding.path, terms)}${touched ? ` (touches ${redactTerms(touched, terms)})` : ''}`
  }));
  const all = [...extra, ...findings];
  return {
    refused: all.length > 0,
    findings: all,
    reviews,
    sources: terms.sources || [],
    warning: terms.block.length || terms.review.length ? null : GUARD_OFF_WARNING
  };
}
