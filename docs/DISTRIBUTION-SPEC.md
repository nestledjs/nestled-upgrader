# Nestled Update — Distribution & Channel Spec

Status: **draft for review**. This describes how the current private fleet upgrader evolves
into a public, versioned update channel that any `nestled-template` clone can consume, while
keeping note-authoring private and adding a staged (fleet-first) rollout.

It specifies the three genuinely new pieces:

1. The **release manifest** (the published feed) with **channels** for staged rollout.
2. The per-clone **baseline stamp** (reusing today's `.nestled/upgrade-log.yaml`).
3. The **command surface** for `nestled-update` (public consumer) and the private producer.

Everything inside "apply a note" — 3-way patch, intent fallback, per-project log, blocked-item
handling — already exists in `lib/upgrader.js` and is reused unchanged.

---

## 0. Roles & repos

| Piece | Visibility | Responsibility |
|---|---|---|
| `nestled-dev-template` | private | Where you author changes. |
| `nestled-upgrade-producer` (today's repo) | private | Promote dev→template, generate notes, cut releases, move channel pointers. Owns your `fleet.yaml`. |
| `nestled-template` | private-to-you, cloned by all sites | Canonical template **and** carries a committed version stamp. |
| Update feed (`manifest.yaml` + patches) | public-readable | The ordered list of releases + channel pointers. Transport TBD (see §5). |
| `nestled-update` | **public** package | The consumer. Installed in every site. Reads feed, applies pending, records state. |
| Fleet manager | optional, can ship with `nestled-update` | Thin orchestrator: loops your sites, runs `nestled-update` on the `canary` channel. |

Authoring is **always private** (only you author). Every clone only ever *consumes*. Your ~11
fleet sites are just consumers #1–N that happen to run on the `canary` channel first.

---

## 1. Channels — fleet-first staged rollout

Two channels:

- **`canary`** — your fleet consumes this. Every release lands here first.
- **`stable`** — the public consumes this. A release reaches it only after canary validation.

The manifest carries the full ordered `releases[]` **plus a pointer per channel**:

```yaml
channels:
  canary: "2026.07.1"   # newest release the fleet should have
  stable: "2026.06.3"   # newest release the public should have
```

A consumer on channel `C` applies every release with `baseline < release.id <= channels[C]`.
Because `canary` points further ahead than `stable`, your fleet sees newer releases than the
world does. Promotion is just advancing the `stable` pointer to catch up.

### Rollout lifecycle

```
author (dev-template, private)
      │
      ▼ promote
nestled-template  ──►  publish --channel canary   (release enters manifest, canary pointer advances)
      │
      ▼
fleet manager runs `nestled-update` (canary) across your sites  ──►  surfaces bugs
      │  fix → back to dev-template → new canary release, repeat
      ▼  happy
promote-release <id> --to stable   (stable pointer advances)
      │
      ▼
the world runs `nestled-update` (stable) and gets it
```

This satisfies the "roll out to my fleet **before** publishing the official version" requirement:
a release is live on `canary` (fleet-only) for as long as you want before `stable` moves.

---

## 2. The release manifest (the feed)

One document, published to the channel transport (§5). Schema:

```yaml
schemaVersion: 1
generatedAt: "2026-07-06"

channels:
  canary: "2026.07.1"
  stable: "2026.06.3"

releases:
  - id: "2026.07.1"           # ordered, comparable (date-based recommended)
    date: "2026-07-06"
    title: "Auth hardening + data-browser bump"
    templateCommit: "a1b2c3d"  # nestled-template commit this release corresponds to
    notes:
      - id: "2026-07-06-auth-token-rotation"
        title: "Rotate auth tokens on refresh"
        delivery: code-patch          # code-patch | package-release | hybrid | intent-only
        intent: "Refresh handler must rotate the token; treat affectedPaths as hints."
        affectedPaths: ["src/auth/refresh.ts"]
        patch: "patches/2026-07-06-auth-token-rotation.diff"
      - id: "2026-07-06-data-browser-1.4.0"
        title: "Bump @nestled/data-browser to 1.4.0"
        delivery: package-release
        package:
          name: "@nestled/data-browser"
          targetVersion: "1.4.0"
          versionRange: "^1.4.0"
      - id: "2026-07-06-annotate-date-only-fields"
        title: "Annotate calendar-day columns"
        delivery: intent-only         # no patch: every schema.prisma differs, so there's nothing to diff
        intent: "Calendar-day fields should be declared with @dateOnly instead of guessed by name."
        review: "Walk your schema.prisma and annotate every calendar-day field with @dateOnly."
    stack:                            # optional: the Nestled stack this release was tested with
      "@types/react": 19.3.1
      react: 19.3.0
      react-dom: 19.3.0
```

Notes map 1:1 to today's `upgrades/*.yaml` records — the producer emits them into the manifest
instead of (only) a local folder. `delivery`, `intent`, `affectedPaths`, and the package fields
are unchanged from the current model, so the consumer's apply logic is reused verbatim.

A note may also carry `skipIf` and `agentHints` (adaptation guidance for an agent that reads only
the feed) and `applyAfter` (ids of notes it must be applied after). Consumers apply a release's
notes in manifest order, and the producer writes them in an order that honours `applyAfter`.

`review` is orthogonal to `delivery` — any note, including `hybrid`, may carry it when a release
couples a mechanical change to a judgment call the template author can't make on the consumer's
behalf. See `@nestledjs/upgrades`' README for the full consumer-side contract (why the baseline
holds below such a note instead of advancing past it, and how a human/agent resolves it).

### The stack (`releases[].stack`)

Every app cloned from the template should run the same versions of the same libraries. The template
authors that set at `.nestled-updates/stack.yaml` (in `nestled-dev-template`, mirrored into
`nestled-template` like the rest of `.nestled-updates/`):

```yaml
schemaVersion: 1
packages:
  react: 19.3.0
  "@types/react": 19.3.1
  mjml: 5.1.0     # listed even though only some apps install it
```

Versions are exact (`1.2.3`, optionally with a prerelease); no ranges.

- **Producer.** `feed-publish` copies the template checkout's `stack.yaml` into each new release as
  `stack:` (sorted by name). Each release then carries the stack it was tested with. No file means
  no `stack` field, and publishing goes ahead. A file that isn't a valid stack (a range, a
  placeholder, `packages` not a map, `schemaVersion` other than 1) stops the publish and nothing is
  written: a stack-aware consumer rejects the whole manifest over a bad stack. The public-content
  guard scans the stack with the rest of the manifest. Package names and versions are public.
- **Consumer** (`@nestledjs/upgrades` ≥ 0.5.0). After applying pending notes, `apply` aligns the
  project with the stack of the release its baseline ends on: the newest release it applied or,
  when nothing was pending, the release it was already on. It is align-if-present. Every
  `dependencies`, `devDependencies` and `peerDependencies` entry naming a stack package is set to
  the exact stack version, in the root `package.json` and in `apps/*`, `libs/*` and `packages/*` one
  level down. A package the project doesn't declare is never added.

  Sync leaves alone `workspace:`, `link:` and `file:` specifiers (and other non-registry ones),
  `pnpm.overrides`, and anything covered by a `stackExceptions` entry (§3). Only when something
  changed does it install, commit and run the same verification as a package-release note. It
  then records the sync under `stack:` in the upgrade log. Earlier consumers ignore the field.
- **Drift.** `nestled-update stack` (and `status`) shows one project's drift. The operator's
  `stack-drift` command shows every configured project's (§4).

`releases[].id` should be **sortable** so "newer than baseline" is a simple comparison. Date-based
(`YYYY.MM.N`) is recommended over semver because these are cumulative template states, not an API.

---

## 3. The per-clone baseline (reuses `.nestled/upgrade-log.yaml`)

Today's log already has exactly the fields we need:

```yaml
template:
  repo: nestled-template
  originCommit: <short-sha>       # ← the baseline
  lastReviewedCommit: <short-sha> # ← advanced as notes apply
upgrades:
  <note-id>: applied | blocked | superseded | not-applicable | pending-release
```

We add three fields and one companion file:

```yaml
template:
  repo: nestled-template
  channel: canary                 # NEW: which channel this clone follows (default: stable)
  baselineRelease: "2026.06.3"    # NEW: newest release considered already-present
  originCommit: <short-sha>       # kept (commit the clone started from)
  lastReviewedCommit: <short-sha> # kept
```

Companion stamp committed **into `nestled-template`** (travels with every clone):

```
.nestled/template-version   →   { release: "2026.06.3", commit: "a1b2c3d" }
```

Because the stamp is committed in the template, a fresh clone *carries proof of the version it
came from*. `nestled-update init` reads it and sets `baselineRelease` with no guessing. Every
`nestled-update apply` advances `baselineRelease` (and `lastReviewedCommit`) as it goes.

**Pending computation:** `pending = releases where baselineRelease < id <= channels[channel]`.

Two top-level sections serve the stack (§2). `apply` writes `stack` after a sync that changed
something. The project owner writes `stackExceptions` by hand, and no tool rewrites it:

```yaml
stack:
  release: "2027.01.1"
  syncedAt: "2027-01-05T10:00:00.000Z"
  changed:
    - react@^19.0.0→19.3.0
stackExceptions:
  react:
    version: 19.1.0          # what this project keeps
    paths: [apps/mobile]     # optional; omit = whole project
    reason: Expo SDK 54 pins React 19.1 until the Expo 58 upgrade.
```

An exception with `paths` covers only package.json files at or under those paths. `init` and
`baseline-fleet` keep both sections when they rewrite a ledger.

---

## 4. Command surface

### Public consumer — `nestled-update`

| Command | What it does |
|---|---|
| `nestled-update init` (a.k.a. `workspace-setup`) | Establish baseline from `.nestled/template-version` (or `--at <release>`), set `channel`, write `.nestled/upgrade-log.yaml`. Idempotent. Marks all releases ≤ baseline as present, none to apply. |
| `nestled-update check` | Show pending releases/notes for this channel. No changes. |
| `nestled-update` / `... apply` | Apply pending up to the channel pointer on the current branch (`--branch [name]` for a dedicated `nestled-update/*` branch; `--pr` requires it on a long-lived branch): 3-way patch, run verification, record outcomes only for notes with none (never `blocked`; a note that can't go in stays pending), advance baseline past every fully terminal release, optional PR. Flags: `--channel <c>`, `--to <release>`, `--allow-dirty`, `--branch [name]`, `--pr` (unknown options are refused; use `check` to preview). Since @nestledjs/upgrades 0.4.0. |
| `nestled-update status` | Print current channel, baseline, applied history, and drift from the stack (when the feed can be read). |
| `nestled-update stack` | Print drift from the stack of the newest release on the channel: each declared stack package whose specifier or lockfile-resolved version differs, and the active `stackExceptions`. No changes. Since 0.5.0. |

### Private producer — `nestled-upgrader` (implemented in `lib/feed.js`)

| Command | What it does |
|---|---|
| existing `promote-template`, `sync-template`, `create-upgrade` | Author notes. `sync-template` skips archived notes (`upgrade-notes/archive/`), never rewrites an existing record, and narrows each note's patch to its `affectedPaths` when a range carries several notes (see HOWTO, "What sync records"). |
| `feed-publish --channel canary [--title …] [--push] [--dry-run]` | Bundle unpublished downstream records into a new date-based release, copy their patches into the template's `.nestled-upgrades/`, advance the `canary` pointer, commit (and optionally push) the template. A `code-patch`/`hybrid` record with no patch is held back and listed rather than published, since consumers block on a patch-delivery note with no `patch`; naming one with `--note` fails. Notes are written in apply order: a note's `applyAfter: [<id>]` puts it after those notes, and otherwise records from an earlier sync come first, then id order. A cycle, or a prerequisite that is neither published nor in the release, is refused. Each entry carries the note's `skipIf`, `agentHints` and `applyAfter` when it has them. The release carries the template's `.nestled-updates/stack.yaml` as `stack` when the file exists; an invalid one stops the publish (§2). |
| `feed-promote --to stable [--release <id>] [--push]` | Advance the `stable` (or named) pointer to a release; commit the template. Defaults to the current `canary` release. |
| `feed-status` | Print the feed's channel pointers and releases. |
| `stack-drift [--project <name>] [--release <id>]` | Read-only. For every configured downstream project, compare each declared stack package's lockfile-resolved version (pnpm `importers`, or `package-lock.json`) and declared specifier with the stack, honouring the project's `stackExceptions`. Writes `reports/stack-drift.md` and prints a summary. The stack is the template checkout's `stack.yaml`, or a published release's with `--release`. |
| `baseline-fleet --at <release> [--channel canary] [--remote <url>] [--ref <branch>] [--dry-run]` | One-time migration (see §6): stamp every fleet site's `.nestled/upgrade-log.yaml` with baseline, channel, and feed remote/ref. |

### Fleet manager (optional, thin)

Reads a **gitignored** `fleet.yaml` (your list of sites — never committed to the public repo),
loops sites, and runs `nestled-update apply --channel canary` in each. This is today's
`run` / `upgrade --all`, re-pointed to call the public consumer. Pull-model alternative: each
site runs `nestled-update` itself on CI/cron and you just monitor.

---

## 5. Feed transport — DECIDED: committed in the public `nestled-template`

`nestled-template` is public, so the feed lives **inside it** — no npm publish, no separate
artifact. The maintainer commits, alongside the template's own changes:

- `.nestled-upgrades/manifest.yaml` — the manifest (§2), including the channel pointers.
- `.nestled-upgrades/patches/*.diff` — the patch files the notes reference.

Cutting a release is therefore just a commit to `nestled-template` that appends the release and
advances the `canary` pointer; promotion is a later commit that advances `stable`. The patches
ride in the same commit that produced the change, so a note can never point at a patch that
doesn't match its template commit.

**Consumer read path: `git fetch`.** `nestled-update` keeps `nestled-template` as an upstream
remote, does a shallow fetch, and reads `.nestled-upgrades/manifest.yaml` + the referenced
patches at that ref. Rationale over npm/CDN:

- The public-repo case removes npm's only real advantage (no-auth access for strangers).
- Reuses git, which every site already has; patches are exact blobs tied to the manifest commit.
- Works unchanged if the template is ever made private (git creds), so no lock-in to "public".
- Matches the existing `currency-check` precedent, which already reads a ledger from a git ref
  (default `origin/develop`).

Why not npm: it adds a mandatory `npm publish` step per release and a version-mapping surface,
buying nothing here. Why not raw HTTPS (`raw.githubusercontent.com`): lighter, but GitHub-public
-only and host-tied — kept as a possible fast path, not the primary.

The manifest schema (§2) is transport-agnostic, so only the "load manifest" step depends on this.

---

## 6. Migration: baseline the existing world now

Your fleet is currently *every* nestled project that exists, and you control them all — so there
are no unknown legacy clones to detect. Do a clean cutover **before** shipping the updater:

1. Choose `BASELINE_COMMIT` = current `nestled-template` HEAD.
2. Commit `.nestled/template-version = { release: "<baseline-release-id>", commit: BASELINE_COMMIT }`
   into `nestled-template` at that commit.
3. Run `baseline-fleet --at BASELINE_COMMIT` across all known sites → writes each site's
   `.nestled/upgrade-log.yaml` with `baselineRelease` set and **no notes to apply**.
4. From now on, only commits *after* `BASELINE_COMMIT` become releases.

This sidesteps the "legacy adoption / declare-your-baseline" problem entirely for now. That
fallback (prompt or detect a baseline for a clone that predates the stamp) only becomes necessary
if third parties ever clone the template *without* going through `nestled-update init` — worth
designing later, not needed for launch.

---

## 7. What's reused vs. new

**Reused unchanged** from `lib/upgrader.js`: patch application (3-way + rawPatch excludes),
intent-based fallback, package-release version bumps, per-project `.nestled/upgrade-log.yaml`,
branch/commit/PR helpers, verification runner, blocked-item outcomes, report writers.

**New**: the manifest/release/channel format (§2), the `.nestled/template-version` stamp +
`baselineRelease`/`channel` fields (§3), fetch-from-channel + pending computation (§3–5), the
`init`/`check`/`status` consumer commands and `publish`/`promote-release`/`baseline-fleet`
producer commands (§4).
