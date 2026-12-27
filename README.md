# nestled-upgrader

Control-plane CLI for promoting `nestled-dev-template` into `nestled-template`, then upgrading downstream Nestled projects from `nestled-template`.

`nestled-template` is configured as a template-promotion target because it is the clean clone source for new projects. Promotions from `nestled-dev-template` should be validated there first, then normal upgrades can run across product projects.

The primary workflow is:

1. Discover sibling product projects and create their local upgrade history.
2. Run `promote-template` to mirror allowed product-surface changes from `nestled-dev-template` into `nestled-template`.
3. Generate downstream upgrade records and patches from `nestled-template` commit ranges.
4. Run `upgrade --all` to check every product project, apply clean patches, and produce agent handoff reports for adaptations.

## Install

```bash
npm install -g @nestledjs/upgrader
```

Run `nestled-upgrader` from your own operations folder: it reads `upgrader.config.yaml`, keeps its
state, and writes `upgrades/`, `patches/` and `reports/` in the current directory. Start from
[`upgrader.config.example.yaml`](upgrader.config.example.yaml). To work on the CLI itself, clone this
repository and run `node bin/nestled-upgrader.js` instead.

## Usage

For the operational runbook, start with [docs/HOWTO.md](docs/HOWTO.md).

Every command accepts `--help` (or `-h`), which prints its options and defaults and does nothing else.
An option a command doesn't recognize is an error: the command exits non-zero before reading
configuration or touching any repository.

### Operational data boundary

This repository contains the reusable CLI, not an operator's project inventory or run history.
`upgrader.config.yaml`, `upgrader.state.yaml`, `upgrades`, `patches`, and `reports` are intentionally
gitignored. Keep them locally or in a private operational repository; the ignored paths may be
directories or symlinks to that private store. Start configuration from the fictional
`upgrader.config.example.yaml` checked in here.

#### Upgrading past the commit that untracked these paths

`upgrader.config.yaml` used to be tracked. The commit that removed it deletes your working copy on
`git pull`, and the CLI then stops with `Missing upgrader.config.yaml` — your configuration is not
corrupted, just gone from the working tree. Recover it before pulling, or afterwards from history:

```bash
git show THAT_COMMIT_SHA^:upgrader.config.yaml > upgrader.config.yaml
```

Then move it into your private store and symlink it back, so the next such change cannot take it
with it. The same applies to `upgrader.state.yaml`, `upgrades`, `patches`, and `reports` if you were
carrying them in the repo.

Never commit real client/project inventories, local paths, site or network assignments, or
client-specific reports to a public upgrader checkout. A private Git repository can back up those
artifacts, but credentials and secrets still belong in a secret manager rather than either repo.

Run commands from this repository:

```bash
node bin/nestled-upgrader.js status
node bin/nestled-upgrader.js discover
node bin/nestled-upgrader.js init
node bin/nestled-upgrader.js sync-template
node bin/nestled-upgrader.js promote-template --dry-run
node bin/nestled-upgrader.js promote-template
node bin/nestled-upgrader.js run
node bin/nestled-upgrader.js run --dry-run-only
node bin/nestled-upgrader.js create-upgrade --from <commit> --to <commit>
node bin/nestled-upgrader.js upgrade --all --dry-run
node bin/nestled-upgrader.js upgrade --all
node bin/nestled-upgrader.js plan --project <name> --upgrade <id>
node bin/nestled-upgrader.js apply --project <name> --upgrade <id> --dry-run
node bin/nestled-upgrader.js apply --project <name> --upgrade <id>
node bin/nestled-upgrader.js report --project <name>
node bin/nestled-upgrader.js stack-drift [--project <name>]
```

`discover` scans sibling directories next to `nestled-upgrader`, adds likely Nestled product projects to `upgrader.config.yaml`, and initializes `.nestled/upgrade-log.yaml` in each downstream project. A sibling is discovered when it already has `.nestled/` or its `package.json` name/workspaces/dependencies reference Nestled. `init` only initializes or refreshes local history for downstream projects already in config; the template-promotion target is not a downstream upgrade ledger.

`sync-template` compares `upgrader.state.yaml` with the current `nestled-template` HEAD and creates a draft downstream upgrade record plus patch when the clone template has moved. If no state exists yet, it records the current clone template commit as the ground-zero baseline. Archived notes never produce records, existing records are never rewritten, and when one range carries several notes each patch is limited to that note's `affectedPaths`. See "What sync records" in [docs/HOWTO.md](docs/HOWTO.md).

`promote-template` compares separate promotion state with `nestled-dev-template`, then mirrors allowed tracked files into `nestled-template` using template-promotion policy. Raw promotion excludes root package manifests, lockfiles, and package source directories such as `libs/data-browser/**` and `libs/shared-components/**`; package/library changes must be represented as `package-release` or `hybrid` notes so `nestled-template` consumes published packages instead of copying source.

`run` is the top-to-bottom agent entry point. It discovers projects, runs template promotion first, syncs `nestled-template`, writes dry-run reports for product projects, applies clean direct patches, and leaves agent handoff reports for blocked adaptations. On the first run, it establishes the current clone template commit as ground zero when no prior sync state exists.

Upgrade notes from `.nestled-updates/upgrade-notes/*.yaml` use the contract in `nestled-dev-template/.nestled-updates/UPGRADER-CONTRACT.md`. `delivery: code-patch` drives source adaptation, `delivery: package-release` drives dependency bumps without copying package source files, and `delivery: hybrid` does package-release first followed by source adaptation.

`upgrade --all --dry-run` writes reports without touching downstream logs or code. `upgrade --all` creates `nestled-upgrade/<upgrade-id>` branches, applies patches that fit cleanly, runs configured verification, records outcomes, commits successful direct patches with `--no-gpg-sign`, and marks patch failures as agent adaptation work instead of treating them as final failure.

Reports are written under `reports/`, with a cross-project rollup at `reports/upgrade-rollup.md`.

`feed-publish` copies the template's `.nestled-updates/stack.yaml` (exact versions of the Nestled stack) into each release as `stack:`. `@nestledjs/upgrades` 0.5.0 or later aligns every project's existing declarations with it on `apply`, and never adds a package. `stack-drift` is read-only: it compares each configured project's lockfile-resolved versions with the stack, honouring the project's `stackExceptions`, and writes `reports/stack-drift.md`. See "Stack Drift" in [docs/HOWTO.md](docs/HOWTO.md#stack-drift).

When the same non-library upgrade is applied or adapted across at least three projects with no pending, blocked, skipped, or not-applicable outcomes, the upgrader writes an advisory extraction signal under `reports/recommendations/`. These reports do not create packages or refactor code.

### Keeping your installations out of public text

The template, its issue tracker and the update feed are public. Your project names, client names,
URLs and run history are not, and nothing the upgrader publishes should reveal them.

- **`feed-publish` checks every note and patch before publishing.** It refuses if one names a
  configured project (its `name` or path), contains a term under `publicSafety.terms`, links a
  repository that isn't public, or contains an absolute local path. Rewrite the note in template
  terms, or pass `--allow-identifying` once you've reviewed it. `--note <id>[,<id>]` publishes
  selected notes only.
- **The public-content guard runs before `promote-template` and `feed-publish` write anything.**
  It also runs before `feed-promote`. It refuses content that matches a deny term from
  `publicContent.denyTerms`, `publicContent.termsFile`, `NESTLED_PUBLIC_TERMS_FILE` or
  `NESTLED_PUBLIC_TERMS`, and a UUID keyed as a hosting project, environment, service or
  workspace. Note patches never carry dev-authoring paths such as `agents/**`. See
  [docs/HOWTO.md](docs/HOWTO.md#public-content-guard).
- **`report-upstream` drafts a template issue** from template-relative facts: the release, the
  upgrade id, and your description. It applies the same check and never posts anything; it prints a
  prefilled issue link. With `--security` it points you to private vulnerability reporting instead,
  because security problems are never filed as public issues.
- **`.nestled/upgrade-log.yaml` and `reports/` are yours.** Don't paste them into public issues.

See [docs/HOWTO.md#reporting-problems-upstream](docs/HOWTO.md#reporting-problems-upstream).

Agents launched in this directory should start with [AGENTS.md](AGENTS.md).

Template-side setup is specified in [docs/NESTLED_TEMPLATE_UPGRADER_INTEGRATION.md](docs/NESTLED_TEMPLATE_UPGRADER_INTEGRATION.md).

## Test

```bash
npm test
```
