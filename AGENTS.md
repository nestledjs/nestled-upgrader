# Nestled Upgrader Agent Entry Point

When launched in this folder, your job is to promote `nestled-dev-template` into `nestled-template`, then upgrade configured Nestled downstream projects from `nestled-template`.

## This repository is public

nestled-upgrader is open source, and operators we don't know run it against installations we must never
identify. Everything committed here, and every issue, PR, comment and commit message, is public.

- **Never name a downstream project, client, organization or site,** and never link a private repository:
  not in code, comments, tests, docs, fixtures, issues or commit messages. Use placeholders such as
  `project-a` or `example-app`.
- **Operator data stays with the operator:** `upgrader.config.yaml`, `upgrader.state.yaml`, `reports/`,
  `upgrades/`, `patches/`, and each downstream's `.nestled/upgrade-log.yaml`. They are gitignored here
  for that reason; never commit them, or paste them into an issue.
- **Upgrade notes published to the feed** describe the defect and the template-relative fix, never where it
  was found.
- **Template problems** are reported on nestled-dev-template, written against the template. **Security
  problems** go through private vulnerability reporting, never a public issue.

- **The public-content guard** stops `promote-template`, `feed-publish` and `feed-promote` from
  writing anything that matches the operator's deny terms. Terms come from
  `publicContent.denyTerms` or `publicContent.termsFile` in `upgrader.config.yaml`, or from
  `NESTLED_PUBLIC_TERMS_FILE` or `NESTLED_PUBLIC_TERMS`, in the template CI's grep -E format. The
  guard also refuses a UUID keyed as a project, environment, service or workspace. On a refusal
  nothing is written. Fix the content at its source and run the command again; never work around
  the guard. Note patches never carry the paths in `PUBLIC_EXCLUDED_PATHS`
  (`lib/public-content.js`), such as `agents/**`. Sync lists the commits it left out under
  "Excluded from downstream (public-content)". The templates' own public-content CI and policy
  (`TEMPLATE_ONLY_PATHS`: `.github/workflows/public-content-*.yml`, `docs/PUBLIC-REPOSITORY-POLICY.md`)
  are mirrored between the two templates but never carried to a downstream in a note patch. A warning that no terms are configured means
  project and client names are not being checked.

Read [docs/HOWTO.md](docs/HOWTO.md) first for the operational sequence, expected outcomes, and blocked-item handling.

`nestled-template` is the canonical clone source for new projects and is configured as a template-promotion target. Promote `nestled-dev-template` into it first, then upgrade product projects from the promoted template state. Do not treat `nestled-template` as a product downstream with `applied`/`adapted`/`superseded`/`blocked` decisions; check it with `promote-template --dry-run`.

To inspect or run template promotion by itself:

```bash
node bin/nestled-upgrader.js promote-template
```

Template promotion is an **import-aware file mirror**, not a patch apply: it copies `nestled-dev-template`'s product surface into `nestled-template` and never blocks on conflicts. It excludes the imported-vs-embedded wiring (`package.json`, lockfiles, `nx.json`, `tsconfig.base.json`, `libs/data-browser/**`, `libs/shared-components/**`, `libs/access-control/**`, `libs/mcp/**`), template-owned docs/identity (`README.md`, `CLAUDE.md`, `WARP.md`, `AGENTS.md`, sonar, `docs/template/**`, `docs/dev/**`), and dev-authoring tooling (`.cursor/**`, `.agents/**`, `ai-docs/**`, `plans/**`, `tools/ai-migrations/**`, …). It substitutes the two seams that differ per clone: the `@nestled-template/data-browser` import becomes the `@nestledjs/data-browser` package, and the Compose project `name:` becomes `nestled-template`. Package versions still flow through dependency synchronization (handled separately), including dependencies declared in app-level manifests. The mirror is additive — it never deletes; template-only files are reported, not removed. Promotion never commits — it writes to the `nestled-template` working tree and reports. Review `reports/promotion-mirror.md`, then commit on a branch and open a PR. Write the message yourself: describe the mirrored change, not just the package bumps, since one promotion routinely carries product files, upgrade notes, and dependency bumps together. Promotion also refuses to run against a dirty template; `--allow-dirty` is for when your only local edits are ones the mirror excludes anyway (`package.json`, lockfiles). Because it mirrors dev-template's committed state, fixes must originate in `nestled-dev-template` and flow down — never patch `nestled-template` directly.

Run this workflow from the repository root:

```bash
node bin/nestled-upgrader.js run
```

`run` performs promotion first, then downstream sync and upgrades. On the very first downstream run, this establishes today as the `nestled-template` baseline if no previous sync state exists. Future runs create upgrade records for `nestled-template` commits after that baseline. Then inspect `reports/upgrade-rollup.md`.

Also inspect `reports/recommendations/` if present. These are advisory shared-library extraction signals only; do not create packages unless explicitly asked.

If you want to inspect without applying direct patches:

```bash
node bin/nestled-upgrader.js run --dry-run-only
```

For each blocked item:

1. Open `reports/<project>/<upgrade-id>.md`.
2. Open `upgrades/<upgrade-id>.yaml`.
3. Move into the downstream project folder from `upgrader.config.yaml`.
4. Stay on or create `nestled-upgrade/<upgrade-id>`.
5. Implement the upgrade intent conservatively.
6. Run the project verification commands listed in config and the upgrade record.
7. Update the downstream project's `.nestled/upgrade-log.yaml` with `adapted`, `superseded`, `skipped`, `not-applicable`, or `blocked`. **Key the entry by the upgrade's exact `id`** — copy it from `upgrades/<upgrade-id>.yaml`, never invent one from the date, the branch name, or the package version. Entries are only ever found by exact id, so a key of your own making is invisible: the upgrade stays `pending` forever and is offered again on every future run. The forms 0.8.0 rollout was recorded under four different ids across eight repos this way. Run `node bin/nestled-upgrader.js status` afterwards — it lists log entries matching no upgrade id, and yours should not appear.
8. Update the report with what happened and why.
9. From the downstream project, run `npx @nestledjs/upgrades apply --project .`. Once every note in a feed release has a terminal outcome (`applied`, `adapted`, `skipped`, `superseded`, `not-applicable`), it moves the project's `baselineRelease` forward. With @nestledjs/upgrades 0.4.0 or later it stays on your current branch and never overwrites an outcome you recorded; any later notes still pending are applied and verified on this same branch too, so check the result before committing. Commit the ledger change. Never edit `baselineRelease` or `lastReviewedCommit` by hand.

**`blocked` means the upgrade itself can't go in.** If the upgrade is in place but the project's verification fails on problems that predate it (a flaky test, an unrelated doctor finding, a missing local database), record `adapted` with a note, and track the failure separately. Recording `blocked` for a pre-existing failure holds the project's baseline back indefinitely and hides the real problem in a ledger note.

Delivery rules:

- `code-patch`: adapt the behavior described by `intent`; treat `affectedPaths` as hints.
- `package-release`: bump package versions and lockfiles only; do not copy files from package `sourcePath`.
- `hybrid`: do package-release work first, then code-patch adaptation.
- Missing package `targetVersion` and `versionRange` means pending release; do not apply.

Rules:

- Do not use destructive git commands.
- Do not overwrite local product decisions in auth, billing, design, or database code.
- Do not edit secrets or `.env` files.
- Treat patch failure as a request for intent-based adaptation, not as final failure.
- If the template has no new commits and there are no pending upgrade records, stop after reporting that no upgrade was created.
