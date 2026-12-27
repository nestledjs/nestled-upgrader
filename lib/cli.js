import {
  addDiscoveredProjects,
  applyDryRun,
  applyUpgrade,
  convergenceStatus,
  createDraftUpgrade,
  downstreamProjects,
  findProject,
  findUpgrade,
  initializeAllLogs,
  inspectPlan,
  loadConfig,
  loadUpgrades,
  normalizeUpgradeLogs,
  retireAllUpgradeRecords,
  RETIRED_LOG_NAME,
  planAll,
  promoteTemplate,
  relevantUpgradesForProject,
  reportForProject,
  runWorkflow,
  summarizeProject,
  syncTemplate,
  upgradeAll,
  writePlanReport
} from './upgrader.js';
import path from 'node:path';
import { publishFeed, promoteFeed, feedStatus, baselineFleet, fleetUpdate } from './feed.js';
import { stackDrift } from './stack.js';
import { describePublicFindings } from './public-content.js';
import { draftUpstreamReport } from './report-upstream.js';
import { commandHelp, generalHelp, isHelpFlag, parseArgs } from './cli-args.js';

export { parseArgs } from './cli-args.js';

// Collaborators that read configuration or touch git, injectable so tests can prove that a
// rejected or help-only invocation never reaches them.
const defaultDeps = { loadConfig, loadUpgrades, publishFeed, promoteFeed };

export async function main(argv, deps = defaultDeps) {
  const { loadConfig, loadUpgrades, publishFeed, promoteFeed } = { ...defaultDeps, ...deps };
  const [first, second] = argv;
  if (!first || isHelpFlag(first)) return console.log(generalHelp());
  if (first === 'help') {
    if (!second) return console.log(generalHelp());
    parseArgs([second]);
    return console.log(commandHelp(second));
  }
  // Parse (and reject anything unrecognized) before loading config or touching any repository.
  const args = parseArgs(argv);
  const command = args._[0];
  if (args.help) return console.log(commandHelp(command));
  const config = loadConfig();
  if (command === 'create-upgrade') {
    const draft = createDraftUpgrade({
      from: args.from,
      to: args.to,
      templatePath: config.template?.path,
      patchExcludes: config.template?.patchExcludes || [],
    });
    console.log(`Created ${draft.id}`);
    console.log(`Record: ${draft.upgradePath}`);
    console.log(`Patch: ${draft.patchPath}`);
    return;
  }
  const upgrades = loadUpgrades();
  if (command === 'status') return status(config, upgrades, args);
  if (command === 'convergence-status') return convergenceStatusCmd(config, args);
  if (command === 'discover') return discover(config, upgrades);
  if (command === 'init') return init(config);
  if (command === 'sync-template') return sync(config);
  if (command === 'format-logs') return formatLogs(config, args);
  if (command === 'retire-upgrade-records') return retireRecords(config, args);
  if (command === 'promote-template') return promote(config, args);
  if (command === 'run') return run(config, args);
  if (command === 'upgrade') return upgrade(config, upgrades, args);
  if (command === 'plan') return plan(config, upgrades, args);
  if (command === 'apply') return apply(config, upgrades, args);
  if (command === 'report') return report(config, upgrades, args);
  if (command === 'report-upstream') return reportUpstream(config, upgrades, args);
  if (command === 'feed-publish') return feedPublish(config, args, publishFeed);
  if (command === 'feed-promote') return feedPromote(config, args, promoteFeed);
  if (command === 'feed-status') return feedShow(config);
  if (command === 'baseline-fleet') return fleetBaseline(config, args);
  if (command === 'fleet-update') return fleetRun(config, args);
  if (command === 'stack-drift') return stackDriftCmd(config, args);
  throw new Error(`Unknown command: ${command}`);
}

// One line per repo: has the template moved since it was last brought level? Reads each repo's
// `.nestled/converged-at` marker vs the local nestled-template HEAD (see the playbook §10.1).
function convergenceSentence(row, headShort) {
  switch (row.state) {
    case 'current':
      return `✓ ${row.project}: current with the template @ ${headShort}${row.date ? ` (converged ${row.date})` : ''}.`;
    case 'behind':
      return `→ ${row.project}: BEHIND by ${row.behind} template commit(s) — converged ${row.date || '?'} @ ${row.sha}. Re-run the §2 divergence scan.`;
    case 'never':
      return `✗ ${row.project}: NEVER CONVERGED — run the full playbook (no .nestled/converged-at marker).`;
    case 'unknown':
      return `? ${row.project}: recorded @ ${row.sha} is not in the template's history — re-record after the next converge.`;
    case 'missing':
      return `- ${row.project}: repo not found at ${row.repoPath}.`;
    default:
      return `${row.project}: ${row.state}`;
  }
}

// Enforcement drift is reported even for a repo that is otherwise current: "current" answers
// whether the template moved, never whether this repo is still running the template's checks.
// A never-converged repo is missing the whole modular doctor, so the raw list is 15 paths of
// noise. Name a few and count the rest — the actionable fact is "this repo predates the refactor",
// not which files.
function nameSome(files, limit = 3) {
  if (files.length <= limit) return files.join(', ');
  return `${files.slice(0, limit).join(', ')} +${files.length - limit} more`;
}

function driftLines(row) {
  const drift = row.drift;
  if (!drift) return [];
  const lines = [];
  if (drift.missing.length > 0) {
    lines.push(`⚠ ${drift.missing.length} enforcement file(s) MISSING: ${nameSome(drift.missing)}`);
  }
  if (drift.differing.length > 0) {
    lines.push(
      `⚠ ${drift.differing.length} enforcement file(s) differ from the template: ${nameSome(drift.differing)}`
    );
  }
  if (drift.extra.length > 0) {
    lines.push(`· ${drift.extra.length} enforcement file(s) the template does not have: ${nameSome(drift.extra)}`);
  }
  return lines;
}

function exceptionLine(row) {
  if (!row.exceptions || row.exceptions.length === 0) return null;
  const parts = row.exceptions.map((held) =>
    held.unreadable
      ? `${held.label}(unreadable)`
      : `${held.label}(${held.detail ?? held.entries})`
  );
  return `· exceptions held: ${parts.join(', ')}`;
}

function portLines(row) {
  const ports = row.ports;
  if (!ports) return [];
  if (ports.state === 'unassigned') {
    return [`⚠ no port block assigned — add portBlock to upgrader.config.yaml, or it runs on block 0`];
  }
  if (ports.state === 'no-env') return [];
  if (ports.state === 'ok') return [];

  const lines = [];
  if (ports.mismatched.length > 0) {
    lines.push(
      `⚠ block ${ports.block} port(s) wrong: ` +
        nameSome(ports.mismatched.map((p) => `${p.key}=${p.declared} (expected ${p.expected})`))
    );
  }
  // Unset is not neutral outside block 0: every default lands on block 0, so silence claims the
  // template's ports. portConformance only records unset for non-zero blocks, so there is nothing
  // to filter here — state and output cannot disagree.
  if (ports.unset.length > 0) {
    lines.push(
      `⚠ ${ports.unset.length} port(s) unset, so they fall back to block 0: ` +
        nameSome(ports.unset.map((p) => `${p.key}→${p.fallsBackTo} (expected ${p.expected})`))
    );
  }
  return lines;
}

function versionLines(row) {
  const version = row.version;
  if (!version || version.state === 'ok' || version.state === 'untracked') return [];
  // Each of these is a different repair, so each says which one it is rather than sharing a
  // catch-all phrasing that would send the reader after the wrong thing.
  if (version.state === 'absent') {
    return [`⚠ declares no dependency on the enforcement package (template runs ${version.expected})`];
  }
  if (version.state === 'no-manifest') {
    return [`⚠ has no package.json, so the enforcement package cannot be checked (template runs ${version.expected})`];
  }
  if (version.state === 'unreadable') {
    return [`⚠ package.json could not be parsed, so the enforcement package is unknown (template runs ${version.expected})`];
  }
  if (version.state === 'template-unreadable') {
    return [`⚠ the template's package.json could not be parsed — enforcement version unverifiable`];
  }
  if (version.state === 'unresolved') {
    return [`⚠ declares the enforcement package but no lockfile resolves it (template runs ${version.expected})`];
  }
  // Ahead is reported without a warning mark: taking a fix first is not a defect, but a reader
  // comparing two repos still needs to know they are not running the same checks.
  if (version.state === 'ahead') {
    return [`· enforcement package is ${version.actual}, ahead of the template's ${version.expected}`];
  }
  // Loud, because file comparison cannot see this: the checks themselves are the wrong build.
  return [`⚠ enforcement package is ${version.actual}, template runs ${version.expected}`];
}

function convergenceDetailLines(row) {
  const lines = [...driftLines(row), ...versionLines(row), ...portLines(row)];
  const exceptions = exceptionLine(row);
  if (exceptions) lines.push(exceptions);
  return lines;
}

function convergenceStatusCmd(config, args) {
  const result = convergenceStatus(config);
  if (!result.templateHead) {
    console.log(`Could not resolve ${result.template} HEAD — is it cloned at the configured path?`);
    return;
  }
  const only = args._[1];
  const rows = only ? result.rows.filter((row) => row.project === only) : result.rows;
  if (only && rows.length === 0) {
    console.log(`No downstream project named "${only}".`);
    return;
  }
  // Single-repo mode is for scripts and prompts: exactly the one sentence, no header, no indent.
  if (only) {
    console.log(convergenceSentence(rows[0], result.templateHeadShort));
    for (const line of convergenceDetailLines(rows[0])) console.log(`  ${line}`);
    return;
  }
  console.log(`Convergence vs ${result.template} @ ${result.templateHeadShort}\n`);
  for (const row of rows) {
    console.log(`  ${convergenceSentence(row, result.templateHeadShort)}`);
    for (const line of convergenceDetailLines(row)) console.log(`      ${line}`);
  }
  const count = (state) => result.rows.filter((row) => row.state === state).length;
  const attention = count('unknown') + count('missing');
  const portDrift = result.rows.filter(
    (row) => row.ports && (row.ports.state === 'drift' || row.ports.state === 'unassigned')
  ).length;
  const drifted = result.rows.filter(
    (row) => row.drift && (row.drift.differing.length > 0 || row.drift.missing.length > 0)
  ).length;
  // Every state that is not ok/ahead/untracked means the reader cannot say what checks a repo runs.
  const staleVersion = result.rows.filter(
    (row) => row.version && !['ok', 'ahead', 'untracked'].includes(row.version.state)
  ).length;
  console.log(
    `\n${count('behind')} behind · ${count('current')} current · ${count('never')} never converged` +
      (attention ? ` · ${attention} need attention` : '') +
      (drifted ? ` · ${drifted} running edited enforcement` : '') +
      (staleVersion ? ` · ${staleVersion} on a stale enforcement package` : '') +
      (portDrift ? ` · ${portDrift} with port drift` : '')
  );
}

function stackDriftCmd(config, args) {
  const result = stackDrift(config, { project: args.project, release: args.release });
  console.log(`Stack drift vs ${result.source} (${Object.keys(result.stack).length} packages):`);
  for (const item of result.results) {
    if (item.missing) {
      console.log(`  ${item.project}: path not found`);
      continue;
    }
    const drifted = item.entries.filter((entry) => entry.drift).length;
    const exceptions = Object.keys(item.exceptions || {}).length;
    const lock = item.lockfile ? '' : ' (no lockfile; declared only)';
    console.log(
      `  ${item.project}: ${drifted ? `${drifted} drifted` : 'aligned'} of ${item.entries.length} declared` +
        `${exceptions ? `, ${exceptions} exception(s)` : ''}${lock}`
    );
  }
  const drifting = result.results.filter((item) => item.entries.some((entry) => entry.drift)).length;
  console.log(`${drifting} of ${result.results.length} project(s) drift. Report: ${result.reportPath}`);
}

function fleetRun(config, args) {
  const results = fleetUpdate(config, {
    bin: args.bin,
    dryRun: args.dryRun,
    allowDirty: args.allowDirty,
    pr: args.pr,
    verify: args.verify
  });
  for (const item of results) {
    if (item.status === 'dry-run') {
      console.log(`  ${item.project}: ${item.command}`);
    } else {
      console.log(`  ${item.project}: ${item.status}${item.code ? ` (exit ${item.code})` : ''}`);
    }
  }
  const failed = results.filter((item) => item.status === 'failed' || item.status === 'missing');
  console.log(`Fleet update: ${results.length} site(s), ${failed.length} needing attention.`);
}

function reportUpstream(config, upgrades, args) {
  const result = draftUpstreamReport(config, upgrades, {
    title: args.title,
    description: args.description,
    repro: args.repro,
    expected: args.expected,
    upgrade: args.upgrade,
    project: args.project,
    security: args.security
  });
  if (!result.ok) {
    console.log(result.reason);
    for (const line of result.findings || []) console.log(`  - ${line}`);
    process.exitCode = 1;
    return;
  }
  if (result.security) {
    console.log('Security problems are reported privately, never as a public issue.');
    console.log(`Open: ${result.url}`);
    console.log('\nSuggested report body:\n');
    console.log(result.body);
    return;
  }
  console.log('Nothing was posted. Review the draft, then open the prefilled issue:');
  console.log(`\n${result.url}\n`);
  console.log(result.body);
}

// Prints the public-content guard's outcome. Matches arrive already redacted. Returns true when the
// guard refused, and sets a failing exit code.
function printGuard(guard, { dryRun = false, warn = true } = {}) {
  if (!guard) return false;
  if (warn && guard.warning) console.warn(`Warning: ${guard.warning}`);
  if (guard.reviews?.length) {
    console.log('public-content guard: review-only matches (not blocking):');
    for (const line of describePublicFindings(guard.reviews)) console.log(`  ${line}`);
  }
  if (!guard.findings?.length) return false;
  const verb = dryRun ? 'would refuse' : 'refused';
  console.log(`public-content guard: ${verb} to write to the public template. Nothing was written. ${guard.findings.length} match(es):`);
  for (const line of describePublicFindings(guard.findings)) console.log(`  ${line}`);
  process.exitCode = 1;
  return true;
}

function feedPublish(config, args, publishFeed) {
  const result = publishFeed(config, {
    channel: args.channel || 'canary',
    title: args.title,
    push: args.push,
    dryRun: args.dryRun,
    notes: args.note ? String(args.note).split(',').map((id) => id.trim()).filter(Boolean) : undefined,
    allowIdentifying: args.allowIdentifying
  });
  const printHeldBack = () => {
    if (!result.heldBack?.length) return;
    console.log('Held back (patch delivery, but no patch):');
    for (const item of result.heldBack) console.log(`  - ${item.id}: ${item.reason}`);
  };
  if (printGuard(result.guard, { dryRun: args.dryRun })) {
    console.log(result.reason);
    return;
  }
  if (!result.published && !result.dryRun) {
    console.log(result.reason);
    printHeldBack();
    for (const item of result.identifying || []) {
      console.log(`  ${item.id}:`);
      for (const line of item.findings) console.log(`    - ${line}`);
    }
    if (result.identifying || result.heldBack?.length) process.exitCode = 1;
    return;
  }
  const verb = result.dryRun ? 'Would publish' : 'Published';
  console.log(`${verb} release ${result.releaseId} to channel "${result.channel}" with ${result.notes.length} note(s):`);
  for (const id of result.notes) console.log(`  - ${id}`);
  console.log(
    result.stack
      ? `Stack: ${Object.keys(result.stack).length} package(s) from the template's .nestled-updates/stack.yaml.`
      : "Stack: none (the template has no .nestled-updates/stack.yaml)."
  );
  printHeldBack();
  if (result.dryRun) return;
  if (result.commit?.committed) console.log(`Committed to template: ${result.commit.sha}${result.commit.pushed ? ' (pushed)' : ''}`);
  if (result.commit?.pushError) console.log(`Push failed: ${result.commit.pushError}`);
}

function feedPromote(config, args, promoteFeed) {
  const result = promoteFeed(config, { toChannel: args.to || 'stable', release: args.release, push: args.push });
  if (printGuard(result.guard)) {
    console.log(result.reason);
    return;
  }
  if (!result.promoted) {
    console.log(result.reason);
    return;
  }
  console.log(`Promoted ${result.release} to channel "${result.toChannel}".`);
  if (result.commit?.committed) console.log(`Committed to template: ${result.commit.sha}${result.commit.pushed ? ' (pushed)' : ''}`);
  if (result.commit?.pushError) console.log(`Push failed: ${result.commit.pushError}`);
}

function feedShow(config) {
  const result = feedStatus(config);
  console.log('Channels:');
  for (const [channel, id] of Object.entries(result.channels)) console.log(`  ${channel}: ${id}`);
  if (!Object.keys(result.channels).length) console.log('  (none)');
  console.log(`Releases: ${result.releases.length}`);
  for (const release of result.releases) console.log(`  ${release.id} — ${release.title} (${release.notes} note(s))`);
}

function fleetBaseline(config, args) {
  const results = baselineFleet(config, {
    at: args.at,
    channel: args.channel || 'canary',
    remote: args.remote,
    ref: args.ref,
    dryRun: args.dryRun
  });
  const verb = args.dryRun ? 'Would baseline' : 'Baselined';
  console.log(`${verb} ${results.length} fleet site(s) at ${args.at}:`);
  for (const item of results) console.log(`  ${item.project}: baseline ${item.baselineRelease}, channel ${item.channel}`);
}

function run(config, args) {
  const result = runWorkflow(config, undefined, { allowDirty: args.allowDirty, dryRunOnly: args.dryRunOnly });
  for (const project of result.discovered) console.log(`Added ${project.name} (${project.path})`);
  const pm = result.promotion.mirror;
  if (pm) printGuard(pm.guard, { dryRun: pm.dryRun });
  if (result.promotion.packageSync?.status === 'refused') printGuard(result.promotion.packageSync.guard, { dryRun: pm?.dryRun, warn: false });
  if (pm) {
    const news = pm.changes.filter((c) => c.kind === 'new').length;
    const mods = pm.changes.filter((c) => c.kind === 'modified').length;
    const modeOnly = pm.changes.filter((c) => c.kind === 'mode').length;
    const verb = pm.dryRun ? 'would mirror' : pm.refused ? 'refused to mirror' : 'mirrored';
    console.log(`Promotion ${result.promotion.project}: ${verb} ${pm.changes.length} file(s) (${news} new, ${mods} modified, ${modeOnly} mode-only)`);
  } else {
    console.log(`Promotion ${result.promotion.project}: skipped (no template promotion target).`);
  }
  printSyncResult(result.sync);
  console.log(`Planned ${result.dryRun.length} project upgrade(s).`);
  if (args.dryRunOnly) {
    console.log('Stopped before apply because --dry-run-only was set.');
  } else {
    console.log(`Applied or classified ${result.apply.length} project upgrade(s).`);
  }
  console.log('Rollup: reports/upgrade-rollup.md');
}

function sync(config) {
  printSyncResult(syncTemplate(config));
}

export function printSyncResult(result) {
  if (result.created) {
    const drafts = (result.drafts || [result]).filter((draft) => !draft.existed);
    console.log(`Created ${drafts.length} upgrade record(s) from ${result.from}..${result.to}`);
    for (const draft of drafts) {
      console.log(`Record: ${draft.upgradePath}`);
      console.log(draft.patchOmitted ? 'Patch: none (see patchOmitted in the record)' : `Patch: ${draft.patchPath}`);
    }
  } else {
    console.log(result.reason);
  }
  // Printed whether or not anything was created: the baseline has advanced either way.
  if (result.changedNotes?.length) {
    console.log(`Edited note(s) whose existing record was kept unchanged: ${result.changedNotes.join(', ')}`);
  }
  if (result.unclaimedPaths?.length) {
    console.log("Changed paths no note's affectedPaths claims (in no patch):");
    for (const filePath of result.unclaimedPaths) console.log(`  - ${filePath}`);
  }
  if (result.publicExcluded?.length) {
    console.log('Excluded from downstream (public-content): these commits change paths no patch carries:');
    for (const { commit, paths } of result.publicExcluded) console.log(`  - ${commit}: ${paths.join(', ')}`);
  }
  if (result.fallbackNotes?.length) {
    console.log("Warning: some changes couldn't be attributed to one note's commits, so they ship as whole-range diffs (see patchFallback in each record):");
    for (const { id, paths } of result.fallbackNotes) console.log(`  - ${id}: ${paths.length} path(s)`);
  }
}

function formatLogs(config, args) {
  const check = Boolean(args.check || args.dryRun);
  const results = normalizeUpgradeLogs(config, undefined, { check, project: args.project });
  const changed = results.filter((item) => item.changed);
  const missing = results.filter((item) => item.missing);
  const skipped = results.filter((item) => item.skipped);
  for (const item of results) {
    if (item.skipped) {
      console.log(`${item.project}: skipped (${item.reason})`);
    } else if (item.missing) {
      console.log(`${item.project}: missing ${item.path}`);
    } else if (item.risks) {
      console.log(`${item.project}: REFUSED — ${item.risks.length} line(s) would lose text to a YAML comment`);
      for (const risk of item.risks) {
        console.log(`    ${item.path}:${risk.line} (${risk.key})`);
        console.log(`      kept:    ${risk.kept}`);
        console.log(`      DROPPED: ${risk.dropped}`);
      }
      console.log(`    Fix: wrap the value in double quotes, then re-run.`);
    } else if (item.changed) {
      console.log(`${item.project}: ${check ? 'would normalize' : 'normalized'}`);
    } else {
      console.log(`${item.project}: ok`);
    }
  }
  const refused = results.filter((item) => item.risks);
  const verb = check ? 'would change' : 'changed';
  console.log(`Upgrade log format: ${changed.length} ${changed.length === 1 ? 'ledger' : 'ledgers'} ${verb}, ${missing.length} missing, ${skipped.length} skipped` +
      (refused.length ? `, ${refused.length} refused (would lose text)` : '') + '.');
  // A refusal is a failure, not a note. Reporting it while exiting 0 would let a preflight pass on
  // ledgers that were never normalized, which is the state the refusal exists to surface.
  if (args.check && (changed.length || refused.length)) {
    throw new Error('Upgrade log formatting check failed.');
  }
  if (!args.check && refused.length) {
    throw new Error(`Refused ${refused.length} ledger(s) that would lose text; quote the values shown above.`);
  }
}

function retireRecords(config, args) {
  const results = retireAllUpgradeRecords(config, undefined, {
    dryRun: Boolean(args.dryRun),
    project: args.project,
    all: Boolean(args.all)
  });
  const describe = {
    retired: (row) => `retired → ${path.basename(row.to)}`,
    'would-retire': (row) => `would retire → ${path.basename(row.to)}`,
    'already-retired': () => 'already retired',
    'no-ledger': () => 'no ledger to retire',
    // Named, not silently skipped: this is the one case where doing nothing is the right answer
    // and the reader still needs to know which repos are waiting.
    'not-converged': () => 'SKIPPED — no .nestled/converged-at; retire this during its first pass',
    conflict: (row) => `SKIPPED — ${path.basename(row.to)} already exists; resolve by hand`
  };
  for (const row of results) {
    console.log(`  ${row.project}: ${(describe[row.state] ?? (() => row.state))(row)}`);
  }
  const done = results.filter((row) => row.state === 'retired' || row.state === 'would-retire').length;
  const waiting = results.filter((row) => row.state === 'not-converged').length;
  const conflicts = results.filter((row) => row.state === 'conflict').length;
  console.log(
    `\n${done} ${args.dryRun ? 'would be retired' : 'retired'}, ${waiting} waiting on a first convergence pass` +
      (conflicts ? `, ${conflicts} needing manual resolution` : '') +
      '.'
  );
  if (!args.dryRun && done > 0) {
    console.log('Files are renamed in each working tree, not committed. Review and commit per repo.');
  }
  // A summary that omits the repos needing hand-work reads as finished when it is not -- the same
  // way format-logs printed its refusals and still exited 0.
  if (conflicts > 0) {
    throw new Error(
      `${conflicts} repo(s) already have a ${RETIRED_LOG_NAME} alongside the live ledger; resolve those by hand.`
    );
  }
}

function promote(config, args) {
  const result = promoteTemplate(config, undefined, { dryRun: args.dryRun, allowDirty: args.allowDirty });
  if (result.blocked) {
    console.log(result.reason);
    return;
  }
  const m = result.mirror;
  const mirrorRefused = printGuard(m.guard, { dryRun: m.dryRun });
  const manifestsRefused = result.packageSync?.status === 'refused' && printGuard(result.packageSync.guard, { dryRun: m.dryRun, warn: false });
  if ((mirrorRefused || manifestsRefused) && !m.dryRun) {
    console.log('Report: reports/promotion-mirror.md');
    return;
  }
  const news = m.changes.filter((c) => c.kind === 'new').length;
  const mods = m.changes.filter((c) => c.kind === 'modified').length;
  const modeOnly = m.changes.filter((c) => c.kind === 'mode').length;
  const verb = m.dryRun ? 'Would mirror' : 'Mirrored';
  console.log(`${verb} ${m.source}@${m.sourceCommit} → ${result.project}: ${m.changes.length} file(s) (${news} new, ${mods} modified, ${modeOnly} mode-only)`);
  if (m.templateOnly.length) {
    console.log(`Template-only files kept (not in source): ${m.templateOnly.length}`);
  }
  if (result.packageSync?.updates?.length) {
    console.log(`Package version updates: ${result.packageSync.updates.length}`);
  }
  if (result.packageSync?.missing?.length) {
    const names = result.packageSync.missing.map((m) => m.name).join(', ');
    console.log(`Source dependencies the template does not declare (not added): ${names}`);
  }
  console.log('Report: reports/promotion-mirror.md');
  // The tree is dirty if the mirror wrote files OR the package sync did. Package sync touches
  // package.json/lockfile, which the mirror deliberately excludes, so a run can leave the template
  // dirty while reporting 0 mirrored files — gating this on m.changes alone hid the guidance
  // exactly when the only change was a dependency bump.
  const wroteFiles = m.changes.length > 0 || (result.packageSync?.updates?.length || 0) > 0;
  if (!m.dryRun && wroteFiles) {
    // Promotion never commits. Say so, so the uncommitted tree does not read as a failed run.
    console.log('');
    console.log('Left uncommitted in the template working tree. Review the report, then:');
    console.log('  git -C <template> switch -c chore/promote-<topic>');
    console.log('  git -C <template> add -A && git -C <template> commit');
    console.log('Describe the mirrored change, not just the package bumps, and open a PR.');
  }
}

function status(config, upgrades, args = {}) {
  if (!config.projects?.length) {
    console.log('No projects configured.');
    return;
  }
  if ((args.checkout || args.ledger) && !args.project) {
    throw new Error('status --checkout and --ledger read one project\'s ledger; name it with --project <name>.');
  }
  if (args.checkout && args.ledger) throw new Error('status takes --checkout or --ledger, not both.');
  const requestedProject = args.project ? findProject(config, args.project) : null;
  if (requestedProject?.role === 'template-promotion') {
    console.log(`${requestedProject.name}: promotion target (not a downstream upgrade ledger)`);
    console.log('  Run `node bin/nestled-upgrader.js promote-template --dry-run` to inspect mirror currency.');
    console.log('  Promotion report: reports/promotion-mirror.md');
    return;
  }

  if (!requestedProject) {
    for (const project of config.projects || []) {
      if (project.role === 'template-promotion') {
        console.log(`${project.name}: promotion target (not a downstream upgrade ledger)`);
      }
    }
  }

  const projects = requestedProject ? [requestedProject] : downstreamProjects(config);
  if (!projects.length) {
    console.log('No downstream projects configured.');
    return;
  }
  // A worktree's ledger is invisible at the configured path, so an agent working there can point
  // status at its own copy.
  const ledgerFile = args.ledger
    ? path.resolve(args.ledger)
    : args.checkout
    ? path.join(path.resolve(args.checkout), '.nestled', 'upgrade-log.yaml')
    : undefined;
  for (const project of projects) {
    const summary = summarizeProject(project, relevantUpgradesForProject(config, project, upgrades), undefined, upgrades, { ledgerFile });
    const counts = Object.entries(summary.counts).filter(([, count]) => count > 0).map(([key, count]) => `${key}: ${count}`).join(', ');
    console.log(`${summary.project}: ${counts || 'no upgrades'}`);
    if (ledgerFile) console.log(`  ledger: ${ledgerFile}`);
    // An orphan means work may already be done but filed under a key nothing looks up, so the
    // pending count above is an overstatement until these are reconciled.
    if (summary.orphans?.length) {
      const n = summary.orphans.length;
      console.log(`  ${n} log ${n === 1 ? 'entry matches' : 'entries match'} no known upgrade id (pending count may be overstated):`);
      for (const id of summary.orphans) console.log(`    ${id}`);
    }
  }
}

function discover(config, upgrades) {
  const discovered = addDiscoveredProjects(config);
  if (!discovered.length) {
    console.log('No new projects discovered.');
    return;
  }
  for (const project of discovered) console.log(`Added ${project.name} (${project.path})`);
  console.log(`Initialized local upgrade logs for ${downstreamProjects(config).length} downstream project(s).`);
}

function init(config) {
  const initialized = initializeAllLogs(config);
  if (!initialized.length) {
    console.log('No downstream projects configured.');
    return;
  }
  for (const item of initialized) console.log(`Initialized ${item.project}`);
}

function plan(config, upgrades, args) {
  const project = findProject(config, args.project);
  const upgrade = findUpgrade(upgrades, args.upgrade);
  const result = inspectPlan(project, upgrade);
  const reportPath = writePlanReport(project, upgrade, result);
  console.log(`${project.name}/${upgrade.id}: ${result.recommendation}`);
  console.log(result.reason);
  console.log(`Report: ${reportPath}`);
}

function apply(config, upgrades, args) {
  const project = findProject(config, args.project);
  const upgrade = findUpgrade(upgrades, args.upgrade);
  const result = args.dryRun
    ? applyDryRun(project, upgrade)
    : applyUpgrade(project, upgrade, config, undefined, { allowDirty: args.allowDirty });
  console.log(`${project.name}/${upgrade.id}: ${result.recommendation}`);
  console.log(`Report: ${result.reportPath}`);
}

function upgrade(config, upgrades, args) {
  if (!args.all) throw new Error('upgrade currently requires --all.');
  const results = args.dryRun ? planAll(config, upgrades) : upgradeAll(config, upgrades, undefined, { allowDirty: args.allowDirty });
  const counts = new Map();
  for (const result of results) {
    const key = result.recommendation || (result.patch?.applied ? 'applied' : 'blocked');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  console.log([...counts.entries()].map(([key, count]) => `${key}: ${count}`).join(', ') || 'No upgrades found.');
  console.log('Rollup: reports/upgrade-rollup.md');
}

function report(config, upgrades, args) {
  const project = findProject(config, args.project);
  if (project.role === 'template-promotion') {
    process.stdout.write([
      `# Template Promotion: ${project.name}`,
      '',
      `${project.name} is updated by the promotion mirror, not by downstream upgrade decisions.`,
      '',
      'Run `node bin/nestled-upgrader.js promote-template --dry-run` to inspect whether `nestled-dev-template` would mirror any files into this template.',
      '',
      'Promotion report: `reports/promotion-mirror.md`',
      ''
    ].join('\n'));
    return;
  }
  const output = reportForProject(project, relevantUpgradesForProject(config, project, upgrades));
  process.stdout.write(output);
}
