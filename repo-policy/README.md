# repo-policy

One merge policy for every repository that extends this Renovate preset, applied from
[`policy.json`](policy.json) by [`apply-repo-policy.sh`](apply-repo-policy.sh). It replaces the
per-repository `scripts/setup-repo-protection.sh` copies the catalog repositories used to carry.

```sh
./apply-repo-policy.sh                        # read-only: print drift, exit 1 if any
./apply-repo-policy.sh --apply                # converge every repository
./apply-repo-policy.sh --apply m3-catalog     # or just some
```

It needs `gh` logged in as the owner (or a fine-grained PAT with **Administration: read/write**).
No workflow can run it: a default `GITHUB_TOKEN` cannot administer other repositories, and the
check-only mode is what to re-run after anyone changes a setting in the GitHub UI.

## What every repository gets

**Repository settings**

| Setting | Value | Why |
| --- | --- | --- |
| Merge methods | squash only | one commit per PR on `main`; release-please reads them |
| Squash title / body | `PR_TITLE` / `BLANK` | the PR title is the commit headline even for a one-commit PR, so the `Conventional Commit title` check validates what actually lands; a blank body keeps branch `Co-authored-by:` trailers off `main` |
| Auto-merge | on | lets GitHub-native auto-merge be used |
| Delete branch on merge, update-branch button | on | |
| Actions `GITHUB_TOKEN` default | read-only | every job declares the permissions it needs; a write default hands them to jobs that never asked |
| Actions may create and approve PRs | on | release-please and the generated-file refreshes open PRs with `GITHUB_TOKEN`; with 0 required approvals, approving grants nothing extra |

**The `Protect Main` ruleset**, on the default branch:

- no deletion, no force-push (`non_fast_forward`);
- a pull request is required (0 approvals — single maintainer), squash the only allowed method;
- the repository's checks from `policy.json` are required, pinned to the GitHub Actions app so
  no other integration can satisfy one by reporting the same name;
- **admin bypass in `always` mode**: an admin can land a PR whose checks are red or pending
  ("Merge without waiting for requirements to be met", the GitHub mobile app's merge button, or
  `gh pr merge <n> --squash --admin`). Every bypass is recorded in the repository's rule insights.

  `always` rather than `pull_request` is deliberate. `pull_request` ("For pull requests only")
  would also stop an admin pushing or force-pushing to `main`, but GitHub then reports
  `viewerCanMergeAsAdmin: false`, and neither the mobile app nor `gh pr merge` offers the bypass —
  only the merge box on github.com does ([cli/cli#13388](https://github.com/cli/cli/issues/13388)).
  `exempt` keeps mobile merging but skips the rules silently, with no bypass audit entry, so it
  is not used. The cost of `always`: an admin's direct or force push to `main` is not blocked.

**The `Protect long-lived branches` ruleset**, on the non-default branches listed under
`long_lived_branches` in `policy.json`: deletion is blocked and nothing else. These are preview
baselines (`preview/*`, `compose-preview/*`), design records, the Wear Compose port lane
(`wear-compose-cmp`) and, in the `-out` repositories, every generated branch except `agent/**/*` (any depth).

The `-out` repositories are not listed one by one. `long_lived_branches.generated_repos` gives
the branches for every unarchived repository of the owner whose name ends in `-out`, and the
script finds them with `gh repo list`, so an output repository is protected from the first
`--apply` after it is created, whatever its name in front of the suffix
(`m3-catalog-out`, `yschimke-homeassistant-remotecompose-out`). A repository listed under
`long_lived_branches.repos` keeps its own entry instead. Pass a name to limit a run to it as
for any other repository:

```sh
./apply-repo-policy.sh --apply yschimke-meshcore-mobile-out
```
The workflows that write them force-push (a `design-artifacts/*` branch is rewritten on every
republish), so a force-push rule would break them. No workflow in compose-ai-tools or the
design-parity driver deletes a branch. Per-PR branches (`ui-builder-designs/pr-N`) are left out.

**Other branches developed through pull requests** (`branch_rulesets`, e.g. wear-m3-catalog's
`wear-compose-cmp` port lane) get the same ruleset as `main`, named `Protect <branch>` and
scoped to that branch. `Protect Main` covers only the default branch, so without this a pull
request into such a branch has no required checks at all.

## Choosing required checks

Required checks are each repository's **build and unit-test jobs** (`repos` in `policy.json`),
plus the two **common checks** every repository carries: `Conventional Commit title` (squash
merges use the PR title as the commit headline) and `Reject agent attribution`. Lint, format,
render and visual-diff jobs still run and show red on a PR, but they do not block merging.

A common check is required on a branch only once that branch's workflow declares the job, so
landing the workflow and requiring the check never have to be ordered by hand: re-run the
script after the workflow merges. Until then the check is reported as `pending`, not drift.


A required check must **report on every PR**:

- A job skipped by its `if:` counts as passing.
- A workflow that never triggers (a `paths:` filter, a `types:` list missing `reopened`) leaves
  the check "Expected — waiting" forever, and the PR can only land by admin bypass.
- Renaming a job that is a required check blocks every PR until `policy.json` is updated and
  re-applied. Change both in the same sitting.

### Pull requests a workflow opens

release-please and the asset syncs (compose-preview-mcp's `Sync server assets`,
compose-agent-plugins' `Sync viewer`) open their pull requests with `GITHUB_TOKEN`, and GitHub
starts no workflow for anything that token does. Such a PR never gets a `pull_request` run, so
the two common checks stay "Expected — waiting", and auto-merge on it never fires.

The fix is in each repository, since the required checks must still come from the GitHub Actions
app:

- `pr-title.yml` and `no-agent-attribution.yml` also take `workflow_dispatch` with a `pr` input.
  A dispatched run reports the same check name on the branch head, checks that the PR's head is
  that commit, and reads the title, body and commit range from the PR.
- The workflow that opens or updates the PR then dispatches both on the PR's branch:

  ```sh
  gh workflow run pr-title.yml --ref "$BRANCH" -f pr="$number"
  gh workflow run no-agent-attribution.yml --ref "$BRANCH" -f pr="$number"
  ```

  It dispatches the repository's own CI the same way, since that is required too.

  Dispatching needs `permissions: actions: write` on that job, because the policy makes
  `GITHUB_TOKEN` read-only by default.

A dispatch runs the workflow file as it is on that branch, so a branch cut before the workflow
learned `workflow_dispatch` cannot be dispatched. Re-run the sync, or rebase the branch, once the
change is on `main`. The script prints a `note:` for each repository whose common-check workflow
does not take `workflow_dispatch` yet. That is not drift, because only repositories with
workflow-opened PRs need it.

### Shared `Reject agent attribution` action

The agent-attribution check lives here in [`.github/actions/no-agent-attribution/action.yml`](../.github/actions/no-agent-attribution/action.yml)
and [`agent-attribution/scan.sh`](../agent-attribution/scan.sh) (tested by `agent-attribution/test.sh` in `policy-tests.yml`)
rather than being copied into every repository.

- **Allowed:** `Co-authored-by:` footers, `Generated with …` footers, session links, and branch committers
  (`squash_merge_commit_message=BLANK` drops commit messages and PR bodies, and GitHub replaces the committer
  with `GitHub <noreply@github.com>` on squash-merge).
- **Still rejected:** commits whose git **author** is an AI agent (`Claude`, `Codex`, `@anthropic.com`,
  `@openai.com`, etc.), because GitHub's squash-merge credits every distinct branch commit author on `main`
  even when `squash_merge_commit_message=BLANK`. GitHub App bots (`claude[bot]`, `renovate[bot]`,
  `github-actions[bot]`) are exempt.

Each consuming repository only needs a thin `.github/workflows/no-agent-attribution.yml` calling
`yschimke/renovate-config/.github/actions/no-agent-attribution@main` (or pinned to a commit SHA where
required), keeping the job name `Reject agent attribution` so `Protect Main` rulesets need no changes:

```yaml
name: No Agent Attribution

on:
  pull_request:
    types: [opened, synchronize, reopened]
  workflow_dispatch:
    inputs:
      pr:
        description: Number of a pull request a workflow opened, scanned on its head branch
        required: true
        type: number

permissions:
  contents: read
  pull-requests: read

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  scan:
    name: Reject agent attribution
    runs-on: ubuntu-latest
    steps:
      - uses: yschimke/renovate-config/.github/actions/no-agent-attribution@main # zizmor: ignore[unpinned-uses]
        with:
          pr: ${{ inputs.pr }}
```

So path-filtered workflows (`plugin-pin`, `e2e-external`, `catalog-registry`'s `lint`) are left
out, and a repository whose jobs are only path-filtered (`compose-preview-imports`) gets the
ruleset with no required checks.

The longer-term shape is one aggregate gate job per repository — `compose-preview-server`'s
`gradle` job is the pattern: `needs:` the jobs it covers, `if: !cancelled()`, and fail unless
every result is `success`. Then the list here shrinks to the gate plus `Conventional Commit
title` and `Reject agent attribution`, and adding or renaming a job never touches the ruleset.

## compose-ai-contrib

Almost every job in compose-ai-contrib is path-filtered: each of the Amper, Bazel, Buck2 and
scripting fixtures builds only when its own directory changes. That includes the four
end-to-end `*-apply` jobs. Its hand-made `main` ruleset required those four, so a pull request
touching any other fixture waited on them forever and could land only by admin bypass. It joins
the policy with the checks that report on every pull request: the two jobs of its
`no-ai-coauthors.yml` (`Reject AI agent branch names`, `Scan commits and PR body`). Once a
`pr-title.yml` with `Conventional Commit title` lands there, that common check is required too.
`retired_rulesets` lists the old `main` ruleset, so `--apply` deletes it next to creating
`Protect Main`; until then the check run reports it as drift.

```sh
./apply-repo-policy.sh --apply compose-ai-contrib
```

The fixture jobs still run and show red on a pull request; they gate nothing. Requiring them
again means one aggregate gate job (see above) that runs on every pull request and skips the
fixtures a change does not touch.

## compose-preview-bazel

Besides `Bazel rules validation`, compose-preview-bazel requires `Analysis tests`, `Android
aspect` and `External Compose consumer`. The last is an end-to-end render, which the rule above
would leave non-blocking. It is required here because it is the only test of the render
toolchain and the external-archive path. These three jobs are also the ones a contributor can
least easily run locally: they need Bazel, an Android SDK and the compose-ai-tools CLI.
compose-preview-bazel#18 auto-merged a minute after opening because only `Bazel rules validation`
was required, while all three were still running. All four jobs run on every pull request with
no `paths:` filter or job-level `if:`. Its release PRs get them through the same dispatch as the
common checks.

```sh
./apply-repo-policy.sh --apply compose-preview-bazel
```

## Agent repositories

`skills` and `compose-agent-plugins` use the same merge settings and common
checks. Their required validation jobs are `Validate manifests and skills`
and `validate`, respectively. To apply just these repositories with an owner
credential that has Administration access:

```sh
./apply-repo-policy.sh --apply skills compose-agent-plugins
./apply-repo-policy.sh skills compose-agent-plugins
```

Apply again after their common-check workflows merge: the script requires
those checks only once their jobs exist on the default branch.

## App repositories

`cadence`, `meshcore-mobile` and `homeassistant-remotecompose` carry their own PR-title and
attribution workflows (`pr-title.yml`, `no-ai-coauthors.yml`) under different job names than the
common checks, so the common checks stay `pending` there. Their equivalents — `Validate PR title
(conventional commits)` and `Scan commits and PR body` — are listed as the repository's own
required checks instead, next to the assemble and `Unit tests` jobs. The Compose Preview
`preview / Render previews (baseline or PR comment, auto-selected)` job is required too: these repositories
set `platformAutomerge: true`, and without it a dependency bump that breaks preview rendering
merged on green build checks — meshcore-mobile#621 left eight widget previews unrenderable on
`main`, and the AGP 9.5.0 PRs fail only that job in cadence and meshcore-mobile. The job is
skipped on release-please PRs, which a required check accepts. So is `Simulator`, the gate job of
each repository's simulator workflow (it calls android-simulator's reusable `simulator-tests.yml`):
the workflow runs on every PR, a `changes` job decides from the PR's files whether the simulator
tests are needed, and `Simulator` passes when they passed or weren't needed and fails otherwise — the
aggregate-gate pattern above, so its own path filter never leaves it "Expected — waiting". Android
lint and the instrumented / iOS jobs run but do not block merging.

```sh
./apply-repo-policy.sh --apply cadence meshcore-mobile homeassistant-remotecompose
```

## livery

[yschimke/livery](https://github.com/yschimke/livery) follows the aggregate-gate pattern from the
start: its only required build check is `gradle`, the last job of `ci.yml`, which `needs:` every
job it gates and fails unless each succeeded. It carries `pr-title.yml` and
`no-agent-attribution.yml` under the common check names, and `renovate.json` extends this preset.

```sh
./apply-repo-policy.sh livery            # drift
./apply-repo-policy.sh --apply livery
```
