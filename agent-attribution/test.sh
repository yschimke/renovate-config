#!/usr/bin/env bash
# Self-test for agent-attribution/scan.sh.
#
# Exercises both directions — what must be REJECTED (agent-authored commits)
# and what must be ALLOWED (human authors, footers including Co-authored-by,
# GitHub App bots, agent committers when author is human).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCAN="$SCRIPT_DIR/scan.sh"

if [ ! -x "$SCAN" ]; then
  printf 'missing or non-executable: %s\n' "$SCAN" >&2
  exit 2
fi

pass=0; fail=0
check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1)); printf 'ok   %-62s (exit %s)\n' "$1" "$3"
  else
    fail=$((fail + 1)); printf 'FAIL %-62s (want %s, got %s)\n' "$1" "$2" "$3"
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== argument handling (must fail closed, never silently pass) =="
"$SCAN" >/dev/null 2>&1;                       check "no arguments -> exit 2" 2 $?
"$SCAN" --bogus x >/dev/null 2>&1;             check "unknown flag -> exit 2" 2 $?
"$SCAN" --range nope123..alsonope >/dev/null 2>&1
                                               check "unresolvable revision -> exit 2" 2 $?

echo
echo "== literal identity (--ident) =="
"$SCAN" --ident author "Claude <noreply@anthropic.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "'Claude <noreply@anthropic.com>' rejected" 1 $?
"$SCAN" --ident author "Yuri Schimke <noreply@anthropic.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "human name + anthropic.com email rejected" 1 $?
"$SCAN" --ident author "Codex <bot@openai.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "'Codex <bot@openai.com>' rejected" 1 $?
"$SCAN" --ident author "Claude <someone@example.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "author named literally 'Claude' rejected" 1 $?
"$SCAN" --ident author "Yuri Schimke <yuri@schimke.ee> 1700000000 +0000" >/dev/null 2>&1
                                               check "ordinary human identity accepted" 0 $?
"$SCAN" --ident author "Claude Martin <c.martin@example.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "human named 'Claude Martin' accepted" 0 $?
"$SCAN" --ident author "claude[bot] <1+claude[bot]@users.noreply.github.com> 1700000000 +0000" >/dev/null 2>&1
                                               check "GitHub App bot identity exempt" 0 $?

echo
echo "== commit range scanning (--range) =="
repo="$tmp/repo"
git init -q -b main "$repo"
cd "$repo" || exit 2
git config user.name "Yuri Schimke"
git config user.email "yuri@schimke.ee"

echo init > f
git add f
git commit -q -m "chore: initial commit"
base="$(git rev-parse HEAD)"

# 1. Human author with Co-authored-by and Generated-with footers -> ALLOWED
git checkout -q -b ok-footers "$base"
echo a >> f
git commit -q -am "$(printf 'feat: allow footers\n\nCo-authored-by: Claude Opus 4.6 <noreply@anthropic.com>\nCo-authored-by: Codex <codex@openai.com>\n\n🤖 Generated with Claude Code\nhttps://claude.ai/code/session_x\n')"
"$SCAN" --range "${base}..HEAD" >/dev/null 2>&1
                                               check "human author + Co-authored-by footers accepted" 0 $?

# 2. Human author with agent committer -> ALLOWED (squash-merge replaces committer)
git checkout -q -b ok-committer "$base"
echo b >> f
GIT_COMMITTER_NAME="Claude" GIT_COMMITTER_EMAIL="noreply@anthropic.com" \
  git commit -q -am "feat: human author, agent committer"
"$SCAN" --range "${base}..HEAD" >/dev/null 2>&1
                                               check "human author + agent committer accepted" 0 $?

# 3. GitHub App bot author -> EXEMPT
git checkout -q -b ok-bot "$base"
echo c >> f
GIT_AUTHOR_NAME="claude[bot]" GIT_AUTHOR_EMAIL="1+claude[bot]@users.noreply.github.com" \
  git commit -q -am "chore: bot commit"
"$SCAN" --range "${base}..HEAD" >/dev/null 2>&1
                                               check "claude[bot] author exempt" 0 $?

# 4. Agent author (Claude <noreply@anthropic.com>) -> REJECTED
git checkout -q -b bad-claude "$base"
echo d >> f
GIT_AUTHOR_NAME="Claude" GIT_AUTHOR_EMAIL="noreply@anthropic.com" \
  git commit -q -am "feat: agent authored"
"$SCAN" --range "${base}..HEAD" >/dev/null 2>&1
                                               check "Claude author rejected" 1 $?

# 5. Agent author buried in earlier commit of multi-commit branch -> REJECTED
git checkout -q -b bad-earlier "$base"
echo e >> f
GIT_AUTHOR_NAME="Codex" GIT_AUTHOR_EMAIL="codex@openai.com" \
  git commit -q -am "feat: earlier codex commit"
echo e2 >> f
git commit -q -am "fix: later human commit"
"$SCAN" --range "${base}..HEAD" >/dev/null 2>&1
                                               check "earlier agent-authored commit in branch rejected" 1 $?

echo
printf 'Result: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
