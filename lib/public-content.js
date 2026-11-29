// The public-content guard: what the upgrader may write into the public template.
//
// The upgrader writes into the template in three ways: `promote-template` mirrors files into it,
// sync generates note patches from its history, and `feed-publish` copies those patches and a
// manifest into its `.nestled-upgrades/` feed. Everything written there is public, so two things
// hold for all three:
//
//   1. Paths that are dev-authoring tooling or identity (`PUBLIC_EXCLUDED_PATHS`) are never written:
//      the mirror leaves them out and no patch carries them.
//   2. Before anything is written, its content is scanned. A line that matches one of the operator's
//      deny terms, or a hosting identifier (a UUID beside `project_id`, `environment_id`, `service_id`
//      or `workspace_id`), stops the write. Nothing is written, and the refusal names file:line with
//      the match redacted to its first three characters.
//
// Deny terms are operator data and never live in this repository. They come from, in order:
//   - `publicContent.denyTerms` in upgrader.config.yaml (gitignored): literal strings, or `/regex/`
//   - `publicContent.termsFile` in upgrader.config.yaml, or the NESTLED_PUBLIC_TERMS_FILE env var:
//     a file in the same format as the template CI's NESTLED_PUBLIC_TERMS secret
//   - the NESTLED_PUBLIC_TERMS env var itself, holding that same text
// That format is one case-insensitive extended regular expression per line; blank lines and lines
// starting with `#` are skipped, and a line starting with `review:` is review-only (reported, never
// blocking). A `review:` prefix works on `denyTerms` entries too.

import fs from 'node:fs';
import path from 'node:path';

// Dev-authoring tooling and identity paths. The promotion mirror never copies them and no note patch
// may carry them, because both end up in the public template. Agent pipeline configuration under
// `agents/` is the case that made this a shared list: it held hosting and project identifiers, the
// mirror excluded it, and patches generated from template history still shipped it whole.
export const PUBLIC_EXCLUDED_PATHS = Object.freeze([
  'AGENTS.md',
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

/** True when a template path must never be written to the public template. */
export function isPublicExcludedPath(rel) {
  return pathMatchesExclude(rel, PUBLIC_EXCLUDED_PATHS);
}

/** Git pathspecs that leave the shared exclusions out of a diff. */
export function publicExcludePathspecs() {
  return PUBLIC_EXCLUDED_PATHS.map((pattern) => `:(exclude,glob)${pattern}`);
}

/** The paths a patch touches, from its `diff --git a/<old> b/<new>` headers. */
export function patchPaths(patch) {
  const paths = new Set();
  for (const match of String(patch || '').matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    paths.add(match[1]);
    paths.add(match[2]);
  }
  return [...paths];
}

// --- deny terms -----------------------------------------------------------------------------

const REVIEW_PREFIX = 'review:';

function compile(pattern, where) {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    // The pattern itself is never echoed: it is the private term.
    throw new Error(`public-content guard: ${where} is not a valid regular expression, so nothing could be checked. Fix the term list.`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse the NESTLED_PUBLIC_TERMS format: one case-insensitive extended regular expression per line,
 * `#` and blank lines skipped, `review:` lines review-only.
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

/** Parse `publicContent.denyTerms`: literal strings, or `/pattern/` regular expressions. */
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
  const settings = config?.publicContent || {};
  add(parseDenyTerms(settings.denyTerms), 'publicContent.denyTerms');
  const files = [
    settings.termsFile && { file: path.resolve(root, String(settings.termsFile)), label: 'publicContent.termsFile' },
    env.NESTLED_PUBLIC_TERMS_FILE && { file: path.resolve(root, env.NESTLED_PUBLIC_TERMS_FILE), label: 'NESTLED_PUBLIC_TERMS_FILE' }
  ].filter(Boolean);
  for (const { file, label } of files) {
    // A configured list that can't be read fails closed: carrying on would publish unchecked.
    if (!fs.existsSync(file)) throw new Error(`public-content guard: ${label} points to a file that does not exist: ${file}`);
    add(parseTermLines(fs.readFileSync(file, 'utf8'), label), label);
  }
  if (env.NESTLED_PUBLIC_TERMS) add(parseTermLines(env.NESTLED_PUBLIC_TERMS, 'NESTLED_PUBLIC_TERMS'), 'NESTLED_PUBLIC_TERMS');
  return { block, review, sources };
}

// --- scanning -------------------------------------------------------------------------------

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const HOSTING_KEY = /(?:project|environment|service|workspace)[_-]?id/i;

/** The first three characters of a match, so a refusal never repeats the private text. */
export function redact(text) {
  const value = String(text);
  return value.length <= 3 ? `${value}…` : `${value.slice(0, 3)}…`;
}

/**
 * Scan content bound for the public template. `items` is a list of `{ path, content }` (content a
 * string or Buffer; binary content is skipped, the path is still checked). Returns
 * `{ findings, reviews }`, each a list of `{ path, line, kind, match }` with `match` already redacted.
 * `line` is 0 for a match in the path itself.
 */
export function scanPublicContent(items, terms = { block: [], review: [] }) {
  const findings = [];
  const reviews = [];
  for (const item of items) {
    const check = (text, line) => {
      for (const regex of terms.block) {
        const match = regex.exec(text);
        if (match) findings.push({ path: item.path, line, kind: 'deny-term', match: redact(match[0]) });
      }
      for (const regex of terms.review) {
        const match = regex.exec(text);
        if (match) reviews.push({ path: item.path, line, kind: 'review-term', match: redact(match[0]) });
      }
      const uuid = HOSTING_KEY.test(text) ? UUID.exec(text) : null;
      if (uuid) findings.push({ path: item.path, line, kind: 'hosting-identifier', match: redact(uuid[0]) });
    };
    check(item.path, 0);
    const content = item.content;
    if (content == null) continue;
    if (Buffer.isBuffer(content) && content.includes(0)) continue;
    String(content).split('\n').forEach((text, index) => check(text, index + 1));
  }
  return { findings, reviews };
}

const KIND_LABELS = {
  'deny-term': 'deny term',
  'review-term': 'review term',
  'hosting-identifier': 'hosting identifier (UUID beside a project/environment/service/workspace id)',
  'excluded-path': 'path that is never public'
};

/** One line per finding, for local console output and local reports. */
export function describePublicFindings(findings) {
  return findings.map((finding) => {
    const location = finding.line ? `${finding.path}:${finding.line}` : finding.path;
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
 * `{ refused, findings, reviews, warning, sources }`; `refused` is true when anything must stop the write.
 */
export function guardPublicContent(items, config, options = {}) {
  const terms = options.terms || loadDenyTerms(config, options);
  const { findings, reviews } = scanPublicContent(items, terms);
  const extra = options.extraFindings || [];
  const all = [...extra, ...findings];
  return {
    refused: all.length > 0,
    findings: all,
    reviews,
    sources: terms.sources || [],
    warning: terms.block.length || terms.review.length ? null : GUARD_OFF_WARNING
  };
}
