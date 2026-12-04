#!/usr/bin/env bash
# Shared agent-author detector for yschimke repositories.
#
# What is rejected (deliberately narrow):
#   Commits whose AUTHOR identity is an AI agent — an agent email domain
#   (@anthropic.com, @openai.com, …) or a bare agent name ("Claude", "Codex", …).
#
# Why only commit authors (and NOT footers or committers):
#   - All repositories in repo-policy use squash-only merges with
#     squash_merge_commit_message=BLANK, so commit message footers (including
#     `Co-authored-by:` trailers and `Generated with …` lines) and PR bodies
#     do not reach `main`. Allowing footers stops agent sessions from fighting
#     the check over harmless trailers.
#   - GitHub squash-merge always replaces the committer with
#     `GitHub <noreply@github.com>`, so branch committers do not reach `main`.
#   - GitHub squash-merge DOES credit every distinct branch commit AUTHOR as a
#     `Co-authored-by:` line on `main` even with BLANK (and can preserve a
#     single-commit PR's author), so agent-authored commits must still be
#     rejected.
#   - GitHub App bot accounts (e.g. `claude[bot]`, `renovate[bot]`,
#     `github-actions[bot]`) are exempt because the name match is anchored to
#     the whole field (`^...$`).
#
# Usage:
#   scan.sh [--range <rev>]... [--ident <role> <ident>]... [--rev-args <rev>...]
#
# Exit codes:
#   0  nothing found
#   1  agent author found (records printed to stderr)
#   2  could not scan — bad arguments, or a revision that does not resolve
#
# FAIL CLOSED: every `git log` status is checked explicitly so an unresolvable
# revision exits 2, never 0.
set -uo pipefail

# IDENTITY vocabulary — matched against a commit's author fields. The name is
# matched ANCHORED (`^...$`), so it must stay a list of bare agent names: a
# token that also occurs in human names would reject real people.
AGENT_NAME='(claude|codex|chatgpt|copilot|gemini|cursor|devin|aider|jules)'
AGENT_EMAIL='@(anthropic[.]com|openai[.]com|cursor[.](sh|com)|devin[.]ai|sourcegraph[.]com|continue[.]dev|factory[.]ai)'

revs=()
ident_roles=()
ident_values=()

usage() {
  printf 'agent-attribution-scan: %s\n' "$1" >&2
  printf 'usage: scan.sh [--range <rev>]... [--ident <role> <ident>]... [--rev-args <rev>...]\n' >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --range)
      [ $# -ge 2 ] || usage "--range needs a value"
      revs+=("$2"); shift 2 ;;
    --ident)
      [ $# -ge 3 ] || usage "--ident needs a role and an identity"
      ident_roles+=("$2"); ident_values+=("$3"); shift 3 ;;
    --rev-args)
      shift
      [ $# -ge 1 ] || usage "--rev-args needs at least one revision"
      revs+=("$@"); break ;;
    *)
      usage "unknown argument: $1" ;;
  esac
done

if [ "${#revs[@]}" -eq 0 ] && [ "${#ident_values[@]}" -eq 0 ]; then
  usage "nothing to scan — pass at least one of --range / --ident / --rev-args"
fi

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

problems=""

# ---------------------------------------------------------------------------
# 1. Literal identities supplied by the caller (`--ident`).
# ---------------------------------------------------------------------------
i=0
while [ "$i" -lt "${#ident_values[@]}" ]; do
  role="${ident_roles[$i]}"
  ident="${ident_values[$i]}"
  i=$((i + 1))
  # "A U Thor <author@example.com> 1712345678 +0000" -> name / email
  name="$(printf '%s' "$ident" | sed -n 's/ <[^>]*>.*//p')"
  email="$(printf '%s' "$ident" | sed -n 's/.*<\([^>]*\)>.*/\1/p')"
  if printf '%s' "$email" | grep -Eqi "$AGENT_EMAIL"; then
    problems="${problems}${role} email '${email}' is an AI agent.
"
  elif printf '%s' "$name" | grep -Eqi "^${AGENT_NAME}$"; then
    problems="${problems}${role} name '${name}' is an AI agent.
"
  fi
done

# ---------------------------------------------------------------------------
# 2. Author identity of every commit in the given revisions.
#
#    One record per commit: <sha>\tauthor\t<name>\t<email>.
# ---------------------------------------------------------------------------
: > "$workdir/idents.txt"
if [ "${#revs[@]}" -gt 0 ]; then
  if ! git log \
    --format='%H%x09author%x09%an%x09%ae' \
    "${revs[@]}" > "$workdir/idents.txt" 2> "$workdir/git.err"; then
    printf 'agent-attribution-scan: cannot resolve revision arguments (%s) — refusing to report clean.\n' \
      "${revs[*]}" >&2
    sed 's/^/  git: /' "$workdir/git.err" >&2
    exit 2
  fi
fi

# tolower() rather than IGNORECASE so this holds on mawk (the default awk on
# ubuntu-latest) as well as gawk. The email match is a substring, while the NAME
# match is anchored ("^…$") so "Claude Martin" and "claude[bot]" both pass.
ident_hits="$(awk -F'\t' -v nre="$AGENT_NAME" -v ere="$AGENT_EMAIL" '
  BEGIN { nre = tolower(nre); ere = tolower(ere) }
  tolower($4) ~ ere            { print; next }
  tolower($3) ~ ("^" nre "$")  { print }
' "$workdir/idents.txt" || true)"
if [ -n "$ident_hits" ]; then
  problems="${problems}Commit author identity is an agent:
${ident_hits}
"
fi

if [ -n "$problems" ]; then
  printf '%s\n' "$problems" >&2
  exit 1
fi

echo "No agent-authored commits found."
