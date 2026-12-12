#!/usr/bin/env bash
# Runs right after release-please-action (with `continue-on-error: true`) in a push to the release
# branch, and repairs what a release PR merged *during* that run leaves behind.
#
# The race: release-please reads the latest release (say v1.4.0) and the open release PR (#10, for
# 1.5.0). The person merges #10. release-please, still working from v1.4.0, finds the release
# branch deleted on merge, re-creates it on top of the merge with a 1.5.0 release commit again,
# opens #11 as a second `chore(main): release 1.5.0`, then fails updating #10 ("The pull request
# cannot be reopened"). The merge's own run rebuilds #11 correctly once v1.5.0 is tagged, but only
# minutes later, after its publish; merged before that, #11 lands a second 1.5.0 release commit,
# which tags nothing and leaves the commits it carries unreleased.
#
# So this:
#   1. closes any open release PR for the version the branch's manifest already holds, with a
#      comment; the next push's run opens the next release PR;
#   2. turns a release-please failure into a notice when the branch moved on during the run (a lost
#      race, which that newer push's run repairs), and fails otherwise.
#
# Only single-package manifests are checked; a manifest with several packages is left alone.
#
# Env:
#   GH_TOKEN, GH_REPO    as in any workflow step (GH_REPO is owner/name)
#   OUTCOME              the release-please step's outcome: success, failure, skipped, cancelled
#   SHA                  the commit this run was started for (github.sha)
#   TARGET_BRANCH        the release branch, default main
#   MANIFEST             the manifest's path, default .release-please-manifest.json
set -euo pipefail

: "${GH_REPO:?GH_REPO is required}"
branch="${TARGET_BRANCH:-main}"
manifest="${MANIFEST:-.release-please-manifest.json}"

released="$(gh api "repos/${GH_REPO}/contents/${manifest}?ref=${branch}" --jq .content |
  base64 -d | jq -r 'if length == 1 then .[] else empty end')"

if [ -z "${released}" ]; then
  echo "${manifest} on ${branch} does not hold exactly one package; not checking release PRs"
else
  # The release branch is release-please--branches--<branch>, or, with a package-name or
  # separate-pull-requests, release-please--branches--<branch>--components--<component>.
  prefix="release-please--branches--${branch}"
  gh api "repos/${GH_REPO}/pulls?state=open&per_page=100&base=${branch}" --paginate \
    --jq ".[] | select(.head.repo.full_name == \"${GH_REPO}\")
      | select(.head.ref == \"${prefix}\" or (.head.ref | startswith(\"${prefix}--components--\")))
      | [.number, .title] | @tsv" |
    while IFS=$'\t' read -r number title; do
      # `chore(main): release 1.5.0`, `chore(main): release <component> 1.5.0`, or either with a
      # `v` (include-v-in-release-name). Only release-please's own branches get here.
      case "${title}" in
        *" ${released}" | *" v${released}")
          echo "::warning::#${number} (${title}) would release ${released} again; closing it"
          gh api --method PATCH "repos/${GH_REPO}/pulls/${number}" -f state=closed >/dev/null
          gh api --method POST "repos/${GH_REPO}/issues/${number}/comments" -f body="Closed: \`${branch}\` has already released ${released}, so merging this would release it again. It was opened by a release-please run that raced the release PR's merge; the next push's run opens the next release PR." >/dev/null
          ;;
        *) echo "#${number} (${title}) is ahead of ${released}" ;;
      esac
    done
fi

if [ "${OUTCOME:-success}" = "failure" ]; then
  head="$(gh api "repos/${GH_REPO}/commits/${branch}" --jq .sha)"
  if [ "${head}" = "${SHA:-}" ]; then
    echo "::error::release-please failed with ${branch} still at ${SHA:-}"
    exit 1
  fi
  echo "::notice::release-please lost a race with ${head} on ${branch}; that push's run updates the release PR"
fi
