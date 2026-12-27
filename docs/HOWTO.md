# Nestled Upgrader HOWTO

This project promotes changes from `nestled-dev-template` into `nestled-template`, then upgrades product projects from `nestled-template`.

## Repositories

- `../nestled-dev-template`: development template and upgrade-note authoring source.
- `../nestled-template`: cloneable template used for new projects.
- configured product projects: upgrade targets listed in `upgrader.config.yaml`.

The config, state, upgrade catalog, patches, and reports are operator data and are gitignored. They
may be local directories or symlinks into a private operational repository. Do not publish real
client/project inventories, local paths, site or network assignments, or client-specific reports
with this CLI.

Do not treat `nestled-template` as a normal product project. It is promoted first with stricter filtering, then product projects are upgraded from it. `nestled-template` is not expected to carry product-style `applied`/`adapted`/`superseded`/`blocked` upgrade decisions; check its currency with `promote-template --dry-run`.

## Normal Agent Command

From this repository root, run:

```bash
node bin/nestled-upgrader.js run
```

This performs the full workflow:

1. Discover configured sibling projects, excluding repos listed under `discover.exclude`.
2. Promote pending `nestled-dev-template` upgrade notes into `nestled-template`.
3. Sync downstream upgrade records from the current `nestled-template` HEAD.
4. Plan and apply pending upgrades for product projects only.
5. Write reports under `reports/`.

To inspect without applying project patches:

```bash
node bin/nestled-upgrader.js run --dry-run-only
```

## Promotion Only

Use this when you want to validate the dev-template to clone-template step before touching product projects:

```bash
node bin/nestled-upgrader.js promote-template --dry-run
node bin/nestled-upgrader.js promote-template
```

Promotion reads from `promotion.source` in `upgrader.config.yaml`, currently `../nestled-dev-template`, and writes to the project with `role: template-promotion`, currently `../nestled-template`.

Promotion is an **import-aware file mirror**, not a patch apply, so it never blocks on conflicts. It copies every tracked source file from `nestled-dev-template` into `nestled-template` except:

- imported-vs-embedded wiring: `package.json`, lockfiles, `nx.json`, `tsconfig.base.json`, `libs/data-browser/**`, `libs/shared-components/**`, `libs/access-control/**`, `libs/mcp/**`
- template-owned docs/identity: `README.md`, `CLAUDE.md`, `WARP.md`, `AGENTS.md`, `sonar-project.properties`, `docs/template/**`, `docs/dev/**`
- dev-authoring tooling the cloneable template never carries: `.cursor/**`, `.agents/**`, `.opencode/**`, `ai-docs/**`, `plans/**`, `tools/ai-migrations/**`, …
- upgrade-note authoring, which belongs to the source template alone: `.github/pull_request_template.md` (its "Downstream Upgrade" section asks every PR author for a note) and `scripts/create-upgrade-note.ts`. `nestled-template` keeps its own app-facing PR template, because every project cloned from it inherits that file. `scripts/validate-upgrade-notes.ts` is still mirrored, since CI runs it on inbound notes.

On the way in it rewrites the two per-clone seams: `@nestled-template/data-browser` → the `@nestledjs/data-browser` package, and the Compose project `name:` → `nestled-template`. Extend the exclude/substitution sets under `promotion.mirror` in `upgrader.config.yaml`.

The mirror is **additive** — it never deletes. Files that exist only in `nestled-template` are preserved and listed under "Template-only files" in the report. File modes travel with content: a file committed executable (`100755`) in `nestled-dev-template` is written executable, and a template file whose content already matches but whose executable bit differs is fixed and listed under "Mode changes" (`--dry-run` reports it without writing). Windows has no executable bit, so modes are neither compared nor applied there. Published package sources (`data-browser`, `shared-components`, and `access-control`) are excluded; their versions flow through dependency synchronization in root or app-level package manifests, not copied source.

Dependency synchronization only moves the versions of packages the template already declares. A root dependency that is new in `nestled-dev-template` is listed in the report under "Source dependencies the template does not declare" and is not added, because some source dependencies exist only for the excluded package sources. Add the ones the mirrored files need to the template's `package.json` by hand and update the lockfile in the same promotion PR.

Because promotion mirrors dev-template's committed state, any fix must originate in `nestled-dev-template` and flow down — do not patch `nestled-template` directly, or the next promotion will revert it.

### Keeping template-only paths out of note patches

A note's patch is the template diff across the sync range, so a commit to something only the template carries, such as its own automation config, rides into every downstream patch that shares the range. List such paths under `template.patchExcludes` in `upgrader.config.yaml`: they are left out of every note patch, and a range that touches only them creates no upgrade.

### Public-content guard

`nestled-template` is public, and the upgrader writes into it in these ways: the promotion mirror and its package-manifest sync, the note patches sync generates from template history, and the `.nestled-upgrades/` feed that `feed-publish` and `feed-promote` commit. All of them go through one guard.

**Shared exclusions.** The dev-authoring tooling paths in `PUBLIC_EXCLUDED_PATHS` (`lib/public-content.js`) are never written: `.nestled/**`, `agents/**`, `.cursor/**`, `.agents/**`, `.opencode/**`, `.junie/**`, `.windsurf/**`, `.gemini/**`, `.codex/**`, `.ai/**`, `ai-docs/**`, `plans/**`, `tools/ai-migrations/**`. The mirror leaves them out, and every note patch leaves them out too, whatever `template.patchExcludes` says. `feed-publish` also refuses a patch, generated before this list existed, that still touches one of these paths.

The baseline never moves past these paths silently. Sync lists every commit in the range that changed one, under "Excluded from downstream (public-content)", with the commit and the paths, including when that commit was the whole range and so created no upgrade.

The mirror's other exclusions stay mirror-only: `AGENTS.md`, the imported-vs-embedded wiring, and the upgrade-note authoring files. `nestled-template`'s own copies of those are template-owned, so their changes still reach downstream projects in patches. The template's `AGENTS.md` is one of them.

**Deny terms.** Everything to be written is scanned before it is written: before `promote-template` mirrors files or rewrites `package.json`, and before `feed-publish` or `feed-promote` writes or commits. The scan covers each mirrored file's new content and path, each package manifest, each patch, and the manifest exactly as it will be written. The feed commit stages only the manifest and the patches that run wrote. Anything else in `.nestled-upgrades/`, or already staged, stays out of the commit. Terms are operator data and stay local. Set them in any of these places (they combine):

```yaml
# upgrader.config.yaml (gitignored)
publicContent:
  denyTerms:
    - example-app            # a literal, case-insensitive substring
    - /project-[ab]\.example/ # /…/ is a case-insensitive regular expression
    - "review: example-org"  # review-only: reported, never blocking
  termsFile: ../private/public-terms.txt
```

- `publicContent.termsFile`, or the `NESTLED_PUBLIC_TERMS_FILE` environment variable, names a file that uses the template CI's `NESTLED_PUBLIC_TERMS` format: one case-insensitive extended regular expression per line, blank lines and `#` lines skipped, and `review:` lines review-only.
- The `NESTLED_PUBLIC_TERMS` environment variable can hold that same text directly, so the secret the template CI uses can be reused as is.

A term list that is configured but checks nothing fails closed and stops the run. That covers a missing file, a file or variable with no blocking entries (empty, or only comments and `review:` lines), and a pattern that can't be compiled. The error names the line, never the term.

Patterns use the CI's dialect, POSIX ERE as `grep -iE` reads it. `/…/` entries in `denyTerms` use it too. The guard translates the supported subset and rejects anything else, so no pattern is ever compiled to something that quietly matches less than grep would:

- literals, `.`, `^`, `$`, `*`, `+`, `?`, `{m,n}`, `|`, `( )`
- bracket expressions with ranges, `^` negation, a leading `]`, and a literal backslash
- the classes `[:alpha:]`, `[:digit:]`, `[:alnum:]`, `[:upper:]`, `[:lower:]`, `[:space:]`, `[:blank:]`, `[:punct:]`, `[:xdigit:]`, `[:cntrl:]`, `[:print:]` and `[:graph:]`
- the word boundaries `\<` and `\>`, and GNU's `\b`, `\B`, `\w`, `\W`, `\s`, `\S` and back-references `\1`–`\9`

The guard rejects equivalence classes `[=a=]`, collating symbols `[.a.]`, other classes, `` \` ``, `\'`, and escapes such as `\d`.

**Encoded and binary content.** UTF-16 is decoded before the scan, recognized by its BOM or by the NUL-every-other-byte pattern. Any other binary file is scanned as its printable runs, the way `strings` reads it: ASCII runs and UTF-16LE runs of at least four characters. Matches in binary content are reported as `path (binary content)`. A binary hunk in a patch is base85 text, so scanning the patch checks nothing in it. `feed-publish` therefore refuses one unless every file in it is an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.ico`, `.avif`, `.bmp`) whose new blob it read from the template and scanned.

**Hosting identifiers.** Separately, and with no configuration, the guard refuses a UUID keyed as a hosting project, environment, service or workspace:
- on a line with `project_id`, `environmentId`, `SERVICE-ID` and the like
- as a field: `"project": "<uuid>"`, `service: <uuid>`, `workspace=<uuid>`
- as a CLI flag: `--project <uuid>`, `--environment=<uuid>`

**On a match nothing is written.** The mirror writes no file, the package sync writes no manifest, and the feed writes and commits nothing. The refusal lists each match as `file:line` (line 0 means the path itself). The matched text is cut to its first three characters, both in content and wherever it appears inside a path:

```
public-content guard: refused to write to the public template. Nothing was written. 2 match(es):
  apps/api/src/service.ts:2  deny term "Exa…"
  .nestled-upgrades/patches/2026-11-01-fix.diff:6  hosting identifier (UUID keyed as a project/environment/service/workspace) "0a1…"
```

The command exits non-zero, and `reports/promotion-mirror.md` records the same lines under "Public-content guard". `--dry-run` runs the same scan and reports "would refuse". `--allow-identifying` does not override the guard. Fix the content in `nestled-dev-template` (or the upgrade record) and run the command again. With no deny terms configured, every run prints a warning that only the hosting-identifier check ran.

### Committing a promotion

**Promotion never commits.** It writes to the `nestled-template` working tree, writes `reports/promotion-mirror.md`, and stops. Committing is a review step, not a tool step:

```bash
cd ../nestled-template
git switch -c chore/promote-<topic>       # never commit straight onto develop
git add -A && git commit                  # write the message yourself
gh pr create --base develop
```

Write the message from the report, not from the package bumps. A single promotion routinely carries product files, new upgrade notes, and dependency bumps at once, and the interesting part is usually in the notes — e.g. "go straight to forms 0.8.2, skip 0.8.1" is a fact you can only get by reading them.

This used to be automatic and it went wrong in a way worth remembering: the package-version step ran `git add -A` and committed the entire tree — mirror, notes, and any unrelated work in progress — under a generated message naming only the bumped packages, straight onto whichever branch was checked out. The commit claimed to be a version bump while carrying 26 files. Nothing verified it, because it happened before anyone read the report.

Promotion also refuses to run against a dirty template. `--allow-dirty` is safe when your only local edits are ones the mirror excludes anyway (`package.json`, lockfiles); otherwise commit or stash first.

After a promotion is merged, re-running promotion should report no changes. If it doesn't, something was patched directly in `nestled-template`.

## Downstream Only

Use this after `nestled-template` has been promoted and committed:

```bash
node bin/nestled-upgrader.js sync-template
node bin/nestled-upgrader.js upgrade --all --dry-run
node bin/nestled-upgrader.js upgrade --all
```

Downstream sync reads from `template.path` in `upgrader.config.yaml`, currently `../nestled-template`.

Product projects do not receive promotion-only records from `nestled-dev-template`.

### What sync records, and what it leaves alone

`sync-template` creates one record per upgrade note added or changed in the range since the last sync, under `.nestled-updates/upgrade-notes/`. These rules keep that from offering stale or oversized work:

- **Archived notes never produce a record.** Retired notes live under `.nestled-updates/upgrade-notes/archive/`. Moving a note there, or reformatting one already there, is history, not an upgrade. When a range adds or changes no active note, changes under `upgrade-notes/` count as bookkeeping, including a retired note's old path when Git reports the move as a delete plus an add. A range that touches nothing else creates no upgrade and just advances the baseline.
- **An edited note keeps its existing record.** If `upgrades/<id>.yaml` already exists, sync never re-creates or overwrites it or its patch, because the record may already be published or applied. Sync names the edited note instead ("existing record(s) kept unchanged"). If the edit matters downstream, ship it as a new note with a new id.
- **One sync, several notes.** A note that is alone in its range gets the whole range diff as its patch, as before; its `affectedPaths` stay hints. When two or more notes arrive in one range, each note's patch is built from that note's own commits where they can be told apart (next rule), and otherwise covers only the changed paths its `affectedPaths` declares, so a small note doesn't carry the whole release. Matching is glob-aware. A plain entry (`apps/api`, `AGENTS.md`) matches that path and anything under it, the way `template.patchExcludes` entries do. `*` and `?` stay within one path segment, `**` matches any depth, and a glob that matches a directory claims everything in it. A rename goes to a note that claims either its old or its new path. Only notes being recorded in this sync claim paths, because a note that already has a record keeps its old patch. Changed paths no note claims go into no patch, and sync lists them under "Changed paths no note's affectedPaths claims". Either add them to the right note's patch by hand (`git -C <template> diff <range> -- <path>... >> patches/<id>.diff`), or confirm the change doesn't need to reach projects.
- **Each note's patch comes from its own commits.** Sync walks the range's first-parent commits, so a merged pull request counts as one commit. A commit that adds or changes exactly one note's file belongs to that note: that is how sync finds notes in the first place, and a note is written in the same change as the code it describes. A commit that changes no note file belongs to a note when that note's `affectedPaths` is the only one covering every path it changes (a fix committed before its note). A changed path whose commits all belong to notes that declare it is split between them: each note's patch carries that path's change from just before the note's first commit on it to just after its last, so two notes that edit the same file each carry only their own hunks. When one note's commits on a path come after another's, sync records the earlier note in the later one's `applyAfter`, and applied in that order the patches reproduce the range. The record lists the commits the patch came from in `patchCommits`. `run` and `upgrade --all` apply a project's records in `applyAfter` order rather than filename order, and leave a record pending (reported as `deferred`, not recorded as `blocked`) while a prerequisite in the same batch has not applied in that project, so it applies on a later run once the prerequisite does.
- **Otherwise, each changed path ships in one patch.** A path is not split by commit when a commit that changes it can't be attributed to one note (it changes several notes' files, as a single promotion commit carrying a whole release does, or it changes no note and its paths fall under several notes or none), when a note that doesn't declare the path, isn't being recorded, or never publishes a patch made the change, when two notes' commits on it interleave, when a commit that changes it also changes a path the range as a whole leaves unchanged (a helper one note adds and a later note removes, which no patch can carry), or when the order the commits imply contradicts the notes' own `applyAfter`. Such a path falls back to whole-range scoping: every patch in a range is a diff from the same base, and a project applies a release's notes one after another, so the path goes only to the first note that claims it in apply order (`applyAfter`, then id), because a second copy fails once the first has applied, and `git apply` then refuses that whole patch, including files nobody touched downstream. That whole-range diff can include other notes' changes to the path, so the receiving note's record names each such path and why in `patchFallback`, and sync prints a warning listing those notes. Review those patches before publishing. A note that loses a shared path still lists it in `affectedPaths`, so its intent stays complete. If every path a note claims went to an earlier note, its record has no patch and its `patchOmitted` names that note.

If a note's share of a multi-note range is empty, its record has no `patch` and a `patchOmitted` field explaining why. No patch file is written, because `git apply` rejects an empty diff. A code-patch or hybrid record like this won't apply downstream, and `feed-publish` holds it back by name. Give it a patch by hand (write `patches/<id>.diff` from the record's `sourceCommitRange` and set `patch.path`), or change its `delivery` to `intent-only` with a `review`.

## Reading Results

Start with:

```bash
node bin/nestled-upgrader.js status
```

`status` reports downstream product projects. It labels the `template-promotion` target separately so a stale or historical template ledger cannot look like product upgrade backlog.

`status` reads each project's ledger at its configured `path`. Work done in a worktree or another checkout of the project isn't visible there until it merges, so point `status` at that copy:

```bash
node bin/nestled-upgrader.js status --project project-a --checkout ../worktrees/project-a-upgrade
node bin/nestled-upgrader.js status --project project-a --ledger ../worktrees/project-a-upgrade/.nestled/upgrade-log.yaml
```

`--checkout <path>` reads `<path>/.nestled/upgrade-log.yaml`; `--ledger <file>` reads that file. Both need `--project`, and the output names the ledger it read. A path that has no ledger is an error, not a list of pending upgrades.

Then read:

- `reports/upgrade-rollup.md`
- `reports/<project>/<upgrade-id>.md`
- `upgrades/<upgrade-id>.yaml`
- `<project>/.nestled/upgrade-log.yaml`

## Stack Drift

The template's `.nestled-updates/stack.yaml` lists the exact versions every project should run.
`feed-publish` copies it into each release, and `@nestledjs/upgrades` 0.5.0 or later aligns each
project with it on every `apply`. Alignment only ever changes packages a project already declares;
it never adds one. To see how far the configured projects are from it:

```bash
node bin/nestled-upgrader.js stack-drift
node bin/nestled-upgrader.js stack-drift --project project-a
node bin/nestled-upgrader.js stack-drift --release 2027.01.1   # a published release's stack
```

It reads each project's lockfile (`pnpm-lock.yaml` importers, or `package-lock.json`) and
`package.json` files: the root, and `apps/*`, `libs/*`, `packages/*` one level down. An entry
drifts when its declared specifier or resolved version differs from the stack. It changes nothing
and writes `reports/stack-drift.md`.

A project that must keep a package at another version records an exception in its own
`.nestled/upgrade-log.yaml`. Stack sync then leaves the package alone, and drift is measured
against the exception's version:

```yaml
stackExceptions:
  react:
    version: 19.1.0
    paths: [apps/mobile]     # optional; omit for the whole project
    reason: Expo SDK 54 pins React 19.1 until the Expo 58 upgrade.
```

A drifted project with no exception usually just needs `npx @nestledjs/upgrades apply` (0.5.0 or
later). If that sync's install or verification fails, the run is rolled back. Fix the cause, or
record an exception with its reason, and run it again.

## Upgrade Log Formatting

Downstream `.nestled/upgrade-log.yaml` files are machine-owned ledgers. The upgrader
canonicalizes them with its own YAML writer: plain scalars when safe, double quotes
when YAML requires quoting. To avoid quote-only churn appearing inside unrelated
product upgrade PRs, check formatting before starting a round:

```bash
node bin/nestled-upgrader.js format-logs --check
```

To normalize configured downstream product ledgers:

```bash
node bin/nestled-upgrader.js format-logs
```

The command skips the `template-promotion` project because `nestled-template` is not
a downstream upgrade ledger.

Common outcomes:

- `applied`: patch/package update applied and verification passed.
- `superseded`: project already satisfied the intent.
- `not-applicable`: project does not contain the relevant surface.
- `blocked`: direct automation stopped; an agent or human must inspect and adapt.
- `pending-release`: package release metadata is incomplete or unavailable.

## Handling Blocked Items

For each blocked report:

1. Open `reports/<project>/<upgrade-id>.md`.
2. Open `upgrades/<upgrade-id>.yaml`.
3. Move into the project folder from `upgrader.config.yaml`.
4. Use or create branch `nestled-upgrade/<upgrade-id>`.
5. Implement the upgrade intent conservatively.
6. Run verification from the project config and upgrade record.
7. Update the downstream project's `.nestled/upgrade-log.yaml`.
8. Commit the result in the downstream repo.
9. Run `npx @nestledjs/upgrades apply --project .` in the downstream repo. When every note in a feed
   release is terminal, it advances `baselineRelease`; commit that ledger change too. Don't edit
   `baselineRelease` or `lastReviewedCommit` by hand.
   From @nestledjs/upgrades 0.4.0 it stays on your current branch and never overwrites an outcome
   you recorded. Any later notes still pending are applied and verified on that same branch, so
   review the result before committing.

Use `blocked` only when the upgrade itself can't go in. If it is in place but verification fails on
something that predates it, record `adapted` with a note and track the failure separately; otherwise
the project's baseline is held back indefinitely and the real problem stays buried in the ledger.

Always key log entries by the exact `id` in `upgrades/<upgrade-id>.yaml`. The
catalog may declare `legacyIds` to reconcile historical aliases from older
manual runs, but new entries should never invent a date/slug. `status` warns
only for ids that match neither a canonical catalog id nor a declared legacy id.

Patch failure is not final failure. Treat it as an instruction to adapt the upgrade intent to the local code.

## Reporting Problems Upstream

Template problems are fixed in nestled-dev-template and flow down; don't patch template-derived code
in one project. The template repositories are public, so a report describes the template, never your
installation:

```bash
node bin/nestled-upgrader.js report-upstream \
  --title "register() mints a signup token without the primary-address check" \
  --description "What happens, in template terms" \
  --repro "Steps on a fresh clone of nestled-template" \
  --upgrade <upgrade-id> --project <your-project>
```

`--project` is used only to read the template release from that project's ledger; the project isn't
named in the report. The command refuses a draft that names one of your projects, links a private
repository or contains a local path, and it never posts anything: open the printed link to file the
issue. Keep the installation-specific detail (which site, which client, the local workaround) in
your own private notes, and link it to the public issue there.

**Security problems** are never public issues. Use `--security` to get the private vulnerability
reporting link.

## Upgrade Note Delivery Rules

- `code-patch`: apply or adapt behavior described by `intent`.
- `package-release`: bump package versions and lockfiles; do not copy package source.
- `hybrid`: apply package-release first, then code-patch behavior.

For `package-release`, every package release must include `targetVersion` or `versionRange`. If neither is present, the upgrader blocks as `pending-release`.

## First Run Expectations

If there is no previous state, the upgrader records the current source commit as baseline and may report no upgrades. That is expected.

State is split:

- `upgrader.state.yaml.template`: downstream source state for `nestled-template`.
- `upgrader.state.yaml.promotion`: promotion source state for `nestled-dev-template`.

Do not manually merge these state sections.
