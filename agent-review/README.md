# Agent review check

The `Agent review` check on a pull request says whether an agent has reviewed the change it holds
now. It only reports. It is never red, and it must not be added to a repository's required checks.

| Check | Means |
| --- | --- |
| ✅ `Reviewed by Codex at 1a2b3c4` | reviewed, with no finding left open |
| ⬜ `Open findings from Codex at 1a2b3c4` | reviewed, with review threads that are not resolved |
| ⬜ `Changed since the review by …` | the diff is no longer the one that was reviewed |
| ⬜ `Codex is reviewing it` | wait for it |
| ⬜ `Not reviewed by an agent` | nothing has reviewed it |

`Changes CI, release or agent files` is added when the pull request touches `.github/`, git hooks,
release-please files, `AGENTS.md`, `CLAUDE.md` or an agent's own directory. Those are worth a look by
a person, whatever an agent said.

A green check proves that a review was posted for this change. It does not prove that the review was
a good one.

## What counts

- **Codex's GitHub app**, which already reviews pull requests in these repositories. Nothing to do.
- **A receipt**: a comment from the owner or a collaborator that starts with the line below. Post one
  when another agent did the review, for example because Codex is out of quota.

A review holds while the diff stays the same, so a clean rebase keeps it and a push that changes
anything does not.

Bots' pull requests (Renovate, release-please) get no check until a review is posted on one, and
neither do pull requests from forks.

## Posting a receipt

Review the pull request's whole diff first, then fix or answer what you find. The commit is the full
SHA of the head that the verdict is about, with the fixes in it.

```
<!-- agent-review:v1 {"commit":"0123456789abcdef0123456789abcdef01234567","verdict":"ready"} -->
**Agent review: ready.** Reviewed by a separate agent that had not seen the work.

- Found 3, fixed 2.
- Left: the retry has no upper limit. The caller already has a timeout.
```

- `verdict` is `ready`, or `fix-first` when a serious finding is still open. A reviewer's newest
  receipt replaces their earlier ones.
- Say who reviewed it. An agent that reviewed its own work says so.
- Say why for each finding that is left.

## Adding it to a repository

Add this as `.github/workflows/agent-review.yml`. Comment events use the copy on the default branch,
so a review is first picked up after it merges.

```yaml
name: Agent Review

# Shows on each pull request whether an agent has reviewed its current change. Never blocks a merge.
# https://github.com/yschimke/renovate-config/blob/main/agent-review/README.md

on:
  pull_request:
    types: [opened, synchronize, reopened]
  # Runs no code from a pull request, only a script that reads the API.
  issue_comment: # zizmor: ignore[dangerous-triggers]
    types: [created, edited, deleted]
  pull_request_review_comment:
    types: [created]

permissions: {}

jobs:
  agent-review:
    permissions:
      checks: write
      contents: read
      issues: read
      pull-requests: read
    uses: yschimke/renovate-config/.github/workflows/agent-review-reusable.yml@main # zizmor: ignore[unpinned-uses]
```

See what it would say without posting anything:

```sh
GITHUB_TOKEN=$(gh auth token) node agent-review/check.mjs --repo yschimke/skills --pr 206 --dry-run
```

## Known limits

- GitHub starts no workflow when a thread is resolved. The check looks again when somebody replies in a
  thread, so reply first, then resolve. If it still says `Open findings`, the next push, reply or
  receipt updates it.
- A pull request whose base branch is changed keeps a review of the same head commit, although its
  diff may be different.
- Two open pull requests with the same head commit share one check.
- Codex's state is read from a marker in its comment, which is not a documented format. If Codex
  changes it, its reviews show as `Not reviewed by an agent`.

The receipt and the comparison by diff come from
[aglose/apksim#1626](https://github.com/aglose/apksim/pull/1626).
