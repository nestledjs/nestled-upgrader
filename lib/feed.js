import fs from 'node:fs';
import { describeFindings, findIdentifying } from './public-safety.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, PATCH_FAILURE_PREFIX, readYamlFile, writeYamlFile, loadUpgrades } from './upgrader.js';
import { applyAfterIds, orderNotes } from './note-order.js';
import { SCANNABLE_BINARY_EXTENSIONS, downstreamAffectedPaths, guardPublicContent, isPublicExcludedPath, isTemplateOnlyPath, patchSections } from './public-content.js';
import { stringifyYaml } from './yaml.js';
import { STACK_FILE, readTemplateStack } from './stack.js';

// Producer side of the distribution channel: bundles the upgrader's unpublished
// downstream upgrade records into a release written to the template's
// `.nestled-upgrades/` feed, and moves channel pointers. See
// docs/DISTRIBUTION-SPEC.md. The consumer that reads this feed is
// `@nestledjs/upgrades` (nestled-update).

function templateRepoPath(config, root = ROOT) {
  if (!config.template?.path) throw new Error('config.template.path is required to publish a feed.');
  return path.resolve(root, config.template.path);
}

function feedDir(config, root = ROOT) {
  return path.join(templateRepoPath(config, root), '.nestled-upgrades');
}

function manifestPath(config, root = ROOT) {
  return path.join(feedDir(config, root), 'manifest.yaml');
}

export function readFeedManifest(config, root = ROOT) {
  const manifest = readYamlFile(manifestPath(config, root), { schemaVersion: 1, channels: {}, releases: [] });
  // Our lightweight reader keeps numeric scalars as strings. The public feed contract
  // requires a numeric schema version; commit identifiers must remain strings instead.
  if (manifest.schemaVersion === '1') manifest.schemaVersion = 1;
  return manifest;
}

export function writeFeedManifest(config, manifest, root = ROOT) {
  writeYamlFile(manifestPath(config, root), manifest);
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: result.status ?? 1, stdout: (result.stdout || '').trim(), stderr: result.stderr || '' };
}

function gitOut(cwd, args) {
  const result = git(cwd, args);
  return result.status === 0 ? result.stdout : '';
}

/** Downstream records are the unscoped `<id>.yaml` files (not `*.<source>.yaml`). */
function downstreamRecords(upgrades) {
  return upgrades.filter(
    (upgrade) =>
      upgrade.recordPath && path.basename(upgrade.recordPath).replace(/\.ya?ml$/, '') === upgrade.id,
  );
}

function publishedNoteIds(manifest) {
  return new Set((manifest.releases || []).flatMap((release) => (release.notes || []).map((note) => note.id)));
}

function nextReleaseId(manifest, dateStr) {
  const [year, month] = dateStr.split('-');
  const prefix = `${year}.${month}.`;
  const taken = (manifest.releases || [])
    .map((release) => release.id)
    .filter((id) => typeof id === 'string' && id.startsWith(prefix))
    .map((id) => Number(id.slice(prefix.length)))
    .filter((n) => Number.isFinite(n));
  const next = (taken.length ? Math.max(...taken) : 0) + 1;
  return `${prefix}${next}`;
}

function includesPatch(record) {
  return !record.delivery || record.delivery === 'code-patch' || record.delivery === 'hybrid';
}

function includesPackage(record) {
  return record.delivery === 'package-release' || record.delivery === 'hybrid';
}

/** Convert an upgrade record to a feed note; returns the note + the patch to copy. */
function buildNote(record) {
  const note = {
    id: record.id,
    title: record.title || record.id,
    delivery: record.delivery || 'code-patch',
    intent: record.intent || '',
  };
  if (record.area) note.area = record.area;
  // affectedPaths are hints a downstream agent adapts from, so a path no downstream may receive is
  // dropped here even when the note's author listed it.
  const affectedPaths = Array.isArray(record.affectedPaths) ? downstreamAffectedPaths(record.affectedPaths) : [];
  if (affectedPaths.length) note.affectedPaths = affectedPaths;
  if (record.review) note.review = record.review;
  if (Array.isArray(record.verification) && record.verification.length) {
    note.verification = record.verification;
  }
  // An agent working from the feed alone sees only the manifest entry, so the note's adaptation
  // guidance travels with it rather than staying in the template's note file.
  for (const field of ['skipIf', 'agentHints']) {
    const value = record[field];
    if (Array.isArray(value) ? value.length : typeof value === 'string' && value.trim()) note[field] = value;
  }
  const applyAfter = applyAfterIds(record);
  if (applyAfter.length) note.applyAfter = applyAfter;
  let patchSource = null;
  if (includesPatch(record) && record.patch?.path) {
    note.patch = `patches/${record.id}.diff`;
    patchSource = record.patch.path;
  }
  if (includesPackage(record) && Array.isArray(record.packageReleases)) {
    note.packageReleases = record.packageReleases;
  }
  return { note, patchSource };
}

// Where a record's sync range ends in the template's history: records from an earlier sync come
// first, because a later range's patch is a diff from the state the earlier one produced. A record
// whose range can't be read sorts last, and id order decides among records of the same sync.
function syncRank(templatePath, record) {
  const end = String(record.sourceCommitRange || '').split('..')[1];
  const count = end ? Number(gitOut(templatePath, ['rev-list', '--count', end])) : Number.NaN;
  return Number.isFinite(count) && count > 0 ? count : Number.MAX_SAFE_INTEGER;
}

// Commits exactly `files` (template-relative): the ones this run wrote, after the guard scanned them.
// Anything else lying in .nestled-upgrades/, or already staged, is left out of the commit.
function commitFeed(templatePath, message, push, files) {
  const pathspecs = ['--', ...files.map((file) => `:(literal)${file}`)];
  git(templatePath, ['add', ...pathspecs]);
  const status = gitOut(templatePath, ['status', '--porcelain', ...pathspecs]);
  if (!status) return { committed: false, sha: gitOut(templatePath, ['rev-parse', '--short', 'HEAD']) };
  const commit = git(templatePath, ['commit', '--no-gpg-sign', '-m', message, ...pathspecs]);
  if (commit.status !== 0) return { committed: false, error: commit.stderr || commit.stdout };
  const sha = gitOut(templatePath, ['rev-parse', '--short', 'HEAD']);
  let pushed = false;
  let pushError;
  if (push) {
    const result = git(templatePath, ['push']);
    pushed = result.status === 0;
    if (!pushed) pushError = result.stderr || result.stdout;
  }
  return { committed: true, sha, pushed, pushError };
}

export function publishFeed(config, options = {}, root = ROOT) {
  const { channel = 'canary', title, push = false, dryRun = false, notes: onlyNotes, allowIdentifying = false, env = process.env } = options;
  const manifest = readFeedManifest(config, root);
  const published = publishedNoteIds(manifest);
  const unpublished = downstreamRecords(loadUpgrades(root)).filter(
    (record) => !published.has(record.id) && record.priority !== 'ignore',
  );
  // A code-patch or hybrid note without a patch would block every consumer ("declares a code patch
  // but has no patch reference"). Sync records one that way when its share of a multi-note range is
  // empty (`patchOmitted`); it is held back and named, never published and never silently dropped.
  const heldBack = unpublished
    .filter((record) => includesPatch(record) && !record.patch?.path)
    .map((record) => ({
      id: record.id,
      reason: record.patchOmitted || `delivery is ${record.delivery || 'code-patch'} but the record has no patch`,
    }));
  const held = new Set(heldBack.map((item) => item.id));
  let records = unpublished.filter(
    (record) =>
      !held.has(record.id) &&
      (record.patch?.path || (record.packageReleases || []).length > 0 || Boolean(record.review)),
  );
  if (onlyNotes?.length) {
    const wanted = new Set(onlyNotes);
    const heldWanted = heldBack.filter((item) => wanted.has(item.id));
    if (heldWanted.length) {
      return {
        published: false,
        heldBack: heldWanted,
        reason: `Refusing to publish a patch-delivery note without a patch: ${heldWanted.map((item) => item.id).join(', ')}`,
      };
    }
    const unknown = onlyNotes.filter((id) => !records.some((record) => record.id === id));
    if (unknown.length) {
      return { published: false, reason: `Not an unpublished, publishable record: ${unknown.join(', ')}` };
    }
    records = records.filter((record) => wanted.has(record.id));
  }
  const heldBackOutsideSelection = onlyNotes?.length ? [] : heldBack;
  if (!records.length) {
    return { published: false, heldBack: heldBackOutsideSelection, reason: 'No unpublished downstream upgrade records to publish.' };
  }

  const templatePath = templateRepoPath(config, root);

  // A consumer applies a release's notes in manifest order, on one working tree. A note that declares
  // `applyAfter` must follow those notes; every other note keeps the order sync recorded it in.
  const selected = new Set(records.map((record) => record.id));
  const unpublishedIds = new Set(unpublished.map((record) => record.id));
  const missing = [];
  for (const record of records) {
    for (const id of applyAfterIds(record)) {
      if (selected.has(id) || published.has(id)) continue;
      missing.push(
        unpublishedIds.has(id)
          ? `${record.id} applies after ${id}, which is not published and not in this release; publish them together`
          : `${record.id} applies after ${id}, which is not a known note`,
      );
    }
  }
  if (missing.length) {
    return { published: false, reason: `Refusing to publish: a prerequisite is missing.\n  - ${missing.join('\n  - ')}` };
  }
  const { ordered, cycle } = orderNotes(records, { rank: (record) => syncRank(templatePath, record) });
  if (cycle.length) {
    return { published: false, cycle, reason: `Refusing to publish: applyAfter forms a cycle among ${cycle.join(', ')}` };
  }
  records = ordered;

  const templateCommit = gitOut(templatePath, ['rev-parse', '--short', 'HEAD']);
  const date = new Date().toISOString().slice(0, 10);
  const releaseId = nextReleaseId(manifest, date);
  const built = records.map(buildNote);

  // The feed is public. Refuse to publish a note, or a patch, that identifies one of the operator's
  // own installations, unless the operator explicitly overrides after reviewing it.
  const identifying = [];
  for (const { note, patchSource } of built) {
    const listed = (value) => (Array.isArray(value) ? value : value ? [value] : []);
    const fields = [
      note.title,
      note.intent,
      note.review,
      ...(note.verification || []),
      ...(note.affectedPaths || []),
      ...listed(note.skipIf),
      ...listed(note.agentHints),
    ];
    let findings = findIdentifying(fields.filter(Boolean).join('\n'), config);
    if (patchSource) {
      const source = path.resolve(root, patchSource);
      if (fs.existsSync(source)) findings = [...findings, ...findIdentifying(fs.readFileSync(source, 'utf8'), config)];
    }
    if (findings.length) identifying.push({ id: note.id, findings: describeFindings(findings) });
  }
  if (identifying.length && !allowIdentifying) {
    return {
      published: false,
      identifying,
      reason:
        'Refusing to publish: these notes would identify your own projects in the public feed. ' +
        'Rewrite them in template terms, or pass --allow-identifying after review.',
    };
  }

  // Each release carries a snapshot of the stack it was tested with: the template's
  // .nestled-updates/stack.yaml at publish time. No file means no `stack` field. A file the consumer
  // would reject (a range, a malformed map) stops the publish: it would make the whole manifest
  // unreadable for every project on a stack-aware @nestledjs/upgrades.
  let stack;
  try {
    stack = readTemplateStack(templatePath).stack;
  } catch (error) {
    return { published: false, reason: `Refusing to publish: ${STACK_FILE} is invalid. ${error.message}` };
  }
  const release = {
    id: releaseId,
    date,
    title: title || `Release ${releaseId}`,
    templateCommit,
    notes: built.map((item) => item.note),
  };
  if (stack && Object.keys(stack).length) release.stack = stack;
  manifest.releases = [...(manifest.releases || []), release];
  manifest.channels = { ...manifest.channels, [channel]: releaseId };
  manifest.generatedAt = date;

  // Checked before a dry run returns, so the dry run catches a patch that can't be published.
  for (const { note, patchSource } of built) {
    if (!patchSource) continue;
    const source = path.resolve(root, patchSource);
    if (!fs.existsSync(source)) {
      return { published: false, reason: `Patch file missing for ${note.id}: ${source}` };
    }
    if (fs.readFileSync(source, 'utf8').startsWith(PATCH_FAILURE_PREFIX)) {
      return { published: false, reason: `Patch for ${note.id} failed to generate; re-run sync after fixing it: ${source}` };
    }
  }

  // The public-content guard: scan the manifest and every patch exactly as they would be written, and
  // refuse before anything is. A patch generated before the shared exclusions existed may still carry a
  // never-public path such as agents/**; that is refused too, by path. --allow-identifying does not
  // override this: a deny term is the operator's own hard line.
  const feedRel = (rel) => path.posix.join('.nestled-upgrades', rel);
  const items = [{ path: feedRel('manifest.yaml'), content: stringifyYaml(manifest) }];
  const extraFindings = [];
  for (const { note, patchSource } of built) {
    if (!patchSource) continue;
    const content = fs.readFileSync(path.resolve(root, patchSource), 'utf8');
    const rel = feedRel(note.patch);
    items.push({ path: rel, content });
    for (const section of patchSections(content)) {
      for (const touched of section.paths.filter(isPublicExcludedPath)) {
        extraFindings.push({ path: rel, kind: 'excluded-path', touched });
      }
      // A patch generated before a path became template-only can still carry it.
      for (const touched of section.paths.filter(isTemplateOnlyPath)) {
        extraFindings.push({ path: rel, kind: 'template-only-path', touched });
      }
      // A binary hunk is base85 text, so scanning the patch checks nothing in it. Publish one only for
      // an image type, and only once its blob's raw bytes have been scanned too.
      if (section.binary) {
        const unchecked = (touched) => extraFindings.push({ path: rel, kind: 'binary-content', touched });
        const deleted = !section.newBlob || /^0+$/.test(section.newBlob);
        const imagesOnly = section.paths.every((file) => SCANNABLE_BINARY_EXTENSIONS.includes(path.extname(file).toLowerCase()));
        if (!imagesOnly) {
          unchecked(section.paths.join(', '));
          continue;
        }
        if (deleted) continue;
        const blob = spawnSync('git', ['cat-file', 'blob', section.newBlob], { cwd: templatePath, maxBuffer: 256 * 1024 * 1024 });
        if (blob.status !== 0) {
          unchecked(section.paths.join(', '));
          continue;
        }
        items.push({ path: `${rel} (${section.paths.at(-1)})`, content: blob.stdout });
      }
    }
  }
  const guard = guardPublicContent(items, config, { env, root, extraFindings });
  if (guard.refused) {
    return {
      published: false,
      dryRun: dryRun || undefined,
      guard,
      reason: 'Refusing to publish: the public-content guard matched content bound for the public template. Nothing was written.',
    };
  }

  const noteIds = release.notes.map((note) => note.id);
  if (dryRun) {
    return { published: false, dryRun: true, releaseId, channel, notes: noteIds, stack: release.stack, heldBack: heldBackOutsideSelection, guard };
  }

  const patchesDir = path.join(feedDir(config, root), 'patches');
  fs.mkdirSync(patchesDir, { recursive: true });
  for (const { note, patchSource } of built) {
    if (!patchSource) continue;
    fs.copyFileSync(path.resolve(root, patchSource), path.join(patchesDir, `${note.id}.diff`));
  }
  writeFeedManifest(config, manifest, root);
  const written = [feedRel('manifest.yaml'), ...built.filter((item) => item.patchSource).map((item) => feedRel(item.note.patch))];
  const commit = commitFeed(templatePath, `feed: publish ${releaseId} (${channel})`, push, written);
  return { published: true, releaseId, channel, notes: noteIds, stack: release.stack, commit, heldBack: heldBackOutsideSelection, guard };
}

export function promoteFeed(config, options = {}, root = ROOT) {
  const { toChannel = 'stable', release, push = false, env = process.env } = options;
  const manifest = readFeedManifest(config, root);
  const target = release || manifest.channels?.canary;
  if (!target) return { promoted: false, reason: 'No release to promote (canary pointer is empty).' };
  if (!(manifest.releases || []).some((item) => item.id === target)) {
    return { promoted: false, reason: `Unknown release: ${target}` };
  }
  manifest.channels = { ...manifest.channels, [toChannel]: target };
  // Moving a pointer rewrites and commits the whole manifest, so it is scanned like a publish.
  const manifestRel = path.posix.join('.nestled-upgrades', 'manifest.yaml');
  const guard = guardPublicContent([{ path: manifestRel, content: stringifyYaml(manifest) }], config, { env, root });
  if (guard.refused) {
    return {
      promoted: false,
      guard,
      reason: 'Refusing to promote: the public-content guard matched the feed manifest. Nothing was written.',
    };
  }
  writeFeedManifest(config, manifest, root);
  const commit = commitFeed(templateRepoPath(config, root), `feed: promote ${target} to ${toChannel}`, push, [manifestRel]);
  return { promoted: true, toChannel, release: target, commit, guard };
}

export function feedStatus(config, root = ROOT) {
  const manifest = readFeedManifest(config, root);
  return {
    channels: manifest.channels || {},
    releases: (manifest.releases || []).map((release) => ({
      id: release.id,
      title: release.title,
      notes: (release.notes || []).length,
    })),
  };
}

/**
 * Fleet manager: run the `nestled-update` consumer across every fleet site.
 * Reuses the same project list the upgrader already manages (upgrader.config.yaml)
 * — no separate fleet.yaml is needed because the producer is private. Each site
 * follows the channel recorded in its own `.nestled/upgrade-log.yaml` (canary
 * for the fleet), so this just invokes `apply` per site and collects outcomes.
 */
export function fleetUpdate(config, options = {}, root = ROOT) {
  // Default to npx so the fleet loop works whether or not a site has the
  // updater installed as a devDependency yet (bootstrap-friendly).
  const { bin = process.env.NESTLED_UPDATE_BIN || 'npx -y @nestledjs/upgrades', dryRun = false, allowDirty = false, pr = false, verify } = options;
  const results = [];
  for (const project of config.projects || []) {
    if (project.role === 'template-promotion') continue;
    const projectPath = path.resolve(root, project.path);
    if (!fs.existsSync(projectPath)) {
      results.push({ project: project.name, status: 'missing', output: `Path not found: ${projectPath}` });
      continue;
    }
    const args = ['apply', '--project', projectPath];
    if (allowDirty) args.push('--allow-dirty');
    if (pr) args.push('--pr');
    if (verify != null) args.push('--verify', verify);
    if (dryRun) {
      results.push({ project: project.name, status: 'dry-run', command: `${bin} ${args.join(' ')}` });
      continue;
    }
    const result = spawnSync(bin, args, { encoding: 'utf8', shell: true });
    results.push({
      project: project.name,
      status: (result.status ?? 1) === 0 ? 'ok' : 'failed',
      code: result.status ?? 1,
      output: (result.stdout || '') + (result.stderr || ''),
    });
  }
  return results;
}

/**
 * One-time migration: stamp every fleet site with a baseline so it only receives
 * releases published after the cutover. Sites default to the `canary` channel
 * (the fleet validates releases before they reach `stable`). Preserves any
 * existing per-note history.
 */
export function baselineFleet(config, options = {}, root = ROOT) {
  const { at, channel = 'canary', remote, ref, dryRun = false } = options;
  if (!at) throw new Error('baseline-fleet requires --at <release>.');
  const templatePath = templateRepoPath(config, root);
  const originUrl = remote || gitOut(templatePath, ['remote', 'get-url', 'origin']);
  const feedRef = ref || config.template?.mainBranch || 'develop';

  const results = [];
  for (const project of config.projects || []) {
    if (project.role === 'template-promotion') continue;
    const logFile = path.join(path.resolve(root, project.path), '.nestled', 'upgrade-log.yaml');
    const existing = readYamlFile(logFile, { template: {}, upgrades: {} });
    // Other top-level sections (`stack`, `stackExceptions`) belong to the consumer and the operator.
    const log = {
      ...existing,
      template: {
        ...existing.template,
        channel: existing.template?.channel || channel,
        baselineRelease: at,
        remote: existing.template?.remote || originUrl || undefined,
        ref: existing.template?.ref || feedRef,
      },
      upgrades: existing.upgrades || {},
    };
    if (!dryRun) writeYamlFile(logFile, log);
    results.push({ project: project.name, baselineRelease: at, channel: log.template.channel });
  }
  return results;
}
