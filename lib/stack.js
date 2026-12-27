import fs from 'node:fs';
import path from 'node:path';
import { downstreamProjects, readYamlFile, ROOT } from './upgrader.js';
import { readFeedManifest } from './feed.js';

// The Nestled stack: one set of exact package versions every app cloned from the template runs.
// The template authors it at `.nestled-updates/stack.yaml`; feed-publish copies it into each release
// as `stack:`; the consumer (@nestledjs/upgrades) aligns every package.json that already declares a
// stack package (align-if-present, never adding one). `stack-drift` is the operator's read-only view
// of the configured projects against it. See docs/DISTRIBUTION-SPEC.md.

export const STACK_FILE = path.posix.join('.nestled-updates', 'stack.yaml');

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies'];
const WORKSPACE_DIRS = ['apps', 'libs', 'packages'];
// Specifiers that name no registry version; the consumer never rewrites them, so they are not drift.
const NON_REGISTRY = /^(?:workspace:|link:|file:|portal:|catalog:|npm:|git\+|git:|github:|https?:|\.{0,2}\/)/;

export function isExactVersion(version) {
  return typeof version === 'string' && EXACT_VERSION.test(version);
}

function isAlignable(specifier) {
  return typeof specifier === 'string' && specifier.trim() !== '' && !NON_REGISTRY.test(specifier.trim());
}

function isMap(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read and validate a stack file. Returns `{ stack }`, or `{ missing: true }` when there is no file.
 * Throws on a file that is not a valid stack: a release must never carry a stack the consumer would
 * reject, since the consumer refuses the whole manifest then.
 */
export function readStackFile(file) {
  if (!fs.existsSync(file)) return { missing: true };
  let parsed;
  try {
    parsed = readYamlFile(file);
  } catch (error) {
    throw new Error(`${file} is not valid YAML: ${error.message}`);
  }
  if (!isMap(parsed)) throw new Error(`${file} is not a map.`);
  if (parsed.schemaVersion != null && String(parsed.schemaVersion) !== '1') {
    throw new Error(`${file} has schemaVersion ${parsed.schemaVersion}; only 1 is supported.`);
  }
  const packages = parsed.packages ?? {};
  if (!isMap(packages)) throw new Error(`${file}: \`packages\` must be a map of package names to exact versions.`);
  const invalid = Object.entries(packages).filter(([, version]) => !isExactVersion(version));
  if (invalid.length) {
    const list = invalid.map(([name, version]) => `${name}: ${JSON.stringify(version)}`).join(', ');
    throw new Error(`${file}: stack versions must be exact (e.g. 1.2.3), not ranges: ${list}`);
  }
  // Sorted, so a release's snapshot is stable whatever order the file lists packages in.
  const stack = Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.localeCompare(b)));
  return { stack };
}

/** The template checkout's stack (`<template>/.nestled-updates/stack.yaml`). */
export function readTemplateStack(templatePath) {
  return readStackFile(path.join(templatePath, STACK_FILE));
}

/**
 * The package.json files the consumer aligns, relative to the project: the root, and `apps/*`,
 * `libs/*`, `packages/*` one level down. Symlinks are skipped, as the consumer skips them.
 */
export function findStackManifests(projectPath) {
  const candidates = ['package.json'];
  for (const dir of WORKSPACE_DIRS) {
    const absolute = path.join(projectPath, dir);
    if (!fs.existsSync(absolute) || !fs.lstatSync(absolute).isDirectory()) continue;
    const entries = fs.readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules') candidates.push(`${dir}/${entry.name}/package.json`);
    }
  }
  return candidates.filter((rel) => {
    const absolute = path.join(projectPath, rel);
    return fs.existsSync(absolute) && !fs.lstatSync(absolute).isSymbolicLink();
  });
}

function normalizeDir(dir) {
  const cleaned = String(dir).split(path.sep).join('/').replace(/^\.\/+/, '').replace(/\/+$/, '');
  return cleaned === '' ? '.' : cleaned;
}

/** The project's exception covering `name` in the package.json at `manifest`, if any. */
export function exceptionFor(exceptions, name, manifest) {
  const exception = isMap(exceptions) ? exceptions[name] : undefined;
  if (!isMap(exception)) return undefined;
  const paths = Array.isArray(exception.paths) ? exception.paths.filter((item) => typeof item === 'string') : [];
  if (!paths.length) return exception;
  const dir = normalizeDir(path.posix.dirname(manifest));
  const covered = paths.some((scope) => {
    const normalized = normalizeDir(scope);
    return normalized === '.' || dir === normalized || dir.startsWith(`${normalized}/`);
  });
  return covered ? exception : undefined;
}

function unquote(text) {
  const trimmed = text.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Drop pnpm peer suffixes: `19.3.0(react@19.3.0)` (v6+), `19.3.0_react@19.3.0` (v5). */
function cleanVersion(raw) {
  const value = unquote(raw);
  if (!value) return undefined;
  if (value.startsWith('link:') || value.startsWith('file:')) return value;
  return value.split('(')[0].split('_')[0];
}

/**
 * Resolved versions per importer from a pnpm lockfile, read line by line: only the `importers:` block
 * (or, in a single-package lockfile before v9, the top-level dependency sections) is read, so the
 * rest of a large lockfile never goes through a YAML parser. Handles the v6+/v9 form
 * (`name:` then `specifier:`/`version:`) and the v5 form (`name: version`).
 * Returns Map<importer, Map<name, version>>.
 */
export function readPnpmImporters(text) {
  const importers = new Map();
  const lines = text.split(/\r?\n/);
  const hasImporters = lines.some((line) => /^importers:\s*$/.test(line));
  // Indent of the importer keys, of the dependency sections, and of the packages.
  const base = hasImporters ? 2 : 0;
  let inBlock = !hasImporters;
  let importer = hasImporters ? null : '.';
  let section = null;
  let pkg = null;
  const record = (name, version) => {
    if (!importer || !version) return;
    if (!importers.has(importer)) importers.set(importer, new Map());
    const versions = importers.get(importer);
    if (!versions.has(name)) versions.set(name, version);
  };
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const match = line.trim().match(/^((?:'[^']*'|"[^"]*"|[^:\s][^:]*?)):(?:\s+(.*))?$/);
    if (indent === 0) {
      if (hasImporters) {
        inBlock = /^importers:\s*$/.test(line);
        importer = null;
      } else {
        section = match && DEP_FIELDS.concat('optionalDependencies').includes(match[1]) ? match[1] : null;
      }
      pkg = null;
      continue;
    }
    if (!inBlock || !match) continue;
    const key = unquote(match[1]);
    const value = match[2];
    if (hasImporters && indent === base) {
      importer = normalizeDir(key);
      section = null;
      pkg = null;
    } else if (hasImporters && indent === base + 2) {
      section = ['dependencies', 'devDependencies', 'optionalDependencies'].includes(key) ? key : null;
      pkg = null;
    } else if (section && indent === base + (hasImporters ? 4 : 2)) {
      pkg = key;
      if (value && !value.startsWith('{')) record(key, cleanVersion(value));
      else if (value?.startsWith('{')) {
        const inline = value.match(/version:\s*([^,}]+)/);
        if (inline) record(key, cleanVersion(inline[1]));
      }
    } else if (section && pkg && indent === base + (hasImporters ? 6 : 4) && key === 'version' && value) {
      record(pkg, cleanVersion(value));
    }
  }
  return importers;
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isMap(value) ? value : null;
  } catch {
    return null;
  }
}

/** A function `(importer, name) => version | undefined` over the project's lockfile, or null. */
function lockfileReader(projectPath) {
  const pnpm = path.join(projectPath, 'pnpm-lock.yaml');
  if (fs.existsSync(pnpm)) {
    const importers = readPnpmImporters(fs.readFileSync(pnpm, 'utf8'));
    return { file: 'pnpm-lock.yaml', version: (importer, name) => importers.get(importer)?.get(name) };
  }
  const npm = path.join(projectPath, 'package-lock.json');
  const packages = fs.existsSync(npm) ? readJson(npm)?.packages : null;
  if (isMap(packages)) {
    return {
      file: 'package-lock.json',
      version(importer, name) {
        const base = importer === '.' ? '' : `${importer}/`;
        return packages[`${base}node_modules/${name}`]?.version ?? packages[`node_modules/${name}`]?.version;
      },
    };
  }
  return null;
}

/**
 * One project's drift from `stack`: every declared stack package (registry specifiers only), with
 * its declared specifier, its lockfile-resolved version, and what it should be. An entry covered by
 * one of the project's `stackExceptions` is compared with the exception's `version`, and is never
 * drift when the exception gives none. Peer dependencies are compared by specifier only.
 */
export function projectStackDrift(projectPath, stack, exceptions) {
  const lock = lockfileReader(projectPath);
  const entries = [];
  for (const manifest of findStackManifests(projectPath)) {
    const pkg = readJson(path.join(projectPath, manifest));
    if (!pkg) continue;
    const importer = normalizeDir(path.posix.dirname(manifest));
    for (const field of DEP_FIELDS) {
      if (!isMap(pkg[field])) continue;
      for (const [name, declared] of Object.entries(pkg[field])) {
        const target = stack[name];
        if (target == null || !isAlignable(declared)) continue;
        const exception = exceptionFor(exceptions, name, manifest);
        const expected = exception ? exception.version ?? null : target;
        const resolved = field === 'peerDependencies' ? undefined : lock?.version(importer, name);
        const drift = expected == null ? false : declared !== expected || (resolved != null && resolved !== expected);
        entries.push({ manifest, field, name, declared, resolved, expected: expected ?? target, excepted: Boolean(exception), drift });
      }
    }
  }
  return { entries, lockfile: lock?.file };
}

function cell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|');
}

/**
 * Compare every configured downstream project with the stack, and write `reports/stack-drift.md`.
 * The stack comes from the template checkout's `.nestled-updates/stack.yaml`, or with `release`, from
 * that release in the published feed. Read-only on every project.
 */
export function stackDrift(config, options = {}, root = ROOT) {
  const { project: only, release, write = true } = options;
  if (!config.template?.path) throw new Error('config.template.path is required to read the stack.');
  const templatePath = path.resolve(root, config.template.path);
  let stack;
  let source;
  if (release) {
    const entry = (readFeedManifest(config, root).releases || []).find((item) => item.id === release);
    if (!entry) throw new Error(`Unknown release: ${release}`);
    if (!isMap(entry.stack)) throw new Error(`Release ${release} carries no stack.`);
    stack = entry.stack;
    source = `release ${release}`;
  } else {
    const read = readTemplateStack(templatePath);
    if (read.missing) throw new Error(`No stack file at ${path.join(templatePath, STACK_FILE)}.`);
    stack = read.stack;
    source = `${config.template.name || 'template'} ${STACK_FILE}`;
  }

  const projects = downstreamProjects(config).filter((item) => !only || item.name === only);
  if (only && !projects.length) throw new Error(`No downstream project named "${only}".`);
  const results = [];
  for (const item of projects) {
    const projectPath = path.resolve(root, item.path);
    if (!fs.existsSync(projectPath)) {
      results.push({ project: item.name, missing: true, entries: [], exceptions: {} });
      continue;
    }
    const log = readYamlFile(path.join(projectPath, '.nestled', 'upgrade-log.yaml'), {}) || {};
    const exceptions = isMap(log.stackExceptions) ? log.stackExceptions : {};
    const drift = projectStackDrift(projectPath, stack, exceptions);
    results.push({ project: item.name, ...drift, exceptions });
  }

  const reportPath = path.join(root, 'reports', 'stack-drift.md');
  if (write) {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, renderStackDrift({ source, stack, results }));
  }
  return { source, stack, results, reportPath: write ? reportPath : undefined };
}

export function renderStackDrift({ source, stack, results }) {
  const lines = [
    '# Stack drift',
    '',
    `Stack: ${source} (${Object.keys(stack).length} packages). Generated ${new Date().toISOString()}.`,
    '',
    'An entry drifts when its declared specifier or its lockfile-resolved version differs from the stack',
    "version (or from the project's exception version). Packages a project does not declare are not listed:",
    'stack alignment never adds one.',
    '',
  ];
  for (const result of results) {
    lines.push(`## ${result.project}`, '');
    if (result.missing) {
      lines.push('Project path not found.', '');
      continue;
    }
    const drifted = result.entries.filter((entry) => entry.drift);
    lines.push(
      `${drifted.length} of ${result.entries.length} declared stack entries drift` +
        `${result.lockfile ? ` (resolved from ${result.lockfile})` : ' (no lockfile read; declared specifiers only)'}.`,
      '',
    );
    if (drifted.length) {
      lines.push('| package.json | package | declared | resolved | expected |', '| --- | --- | --- | --- | --- |');
      for (const entry of drifted) {
        const expected = entry.excepted ? `${entry.expected} (exception)` : entry.expected;
        lines.push(`| ${cell(entry.manifest)} | ${cell(entry.name)} | ${cell(entry.declared)} | ${cell(entry.resolved)} | ${cell(expected)} |`);
      }
      lines.push('');
    }
    const exceptions = Object.entries(result.exceptions || {});
    if (exceptions.length) {
      lines.push('Exceptions:', '');
      for (const [name, exception] of exceptions) {
        const version = exception?.version ? ` at ${exception.version}` : '';
        const where = Array.isArray(exception?.paths) && exception.paths.length ? ` in ${exception.paths.join(', ')}` : '';
        lines.push(`- ${name}${version}${where}${exception?.reason ? `: ${exception.reason}` : ''}`);
      }
      lines.push('');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
