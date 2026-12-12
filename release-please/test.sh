#!/usr/bin/env bash
# Self-test for release-please/guard.sh, against a stub `gh` on PATH.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GUARD="$SCRIPT_DIR/guard.sh"

pass=0; fail=0
check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1)); printf 'ok   %-62s (%s)\n' "$1" "$3"
  else
    fail=$((fail + 1)); printf 'FAIL %-62s (want %s, got %s)\n' "$1" "$2" "$3"
  fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"
# The stub answers from FAKE_* and logs every write to $tmp/calls.
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
args="$*"
case "$args" in
  *--method*) echo "$args" >> "$FAKE_CALLS" ;;
  "api repos/o/r/contents/"*) printf '%s' "$FAKE_MANIFEST" | base64 ;;
  "api repos/o/r/pulls?state=open"*)
    filter="${args##*--jq }"
    printf '%s' "$FAKE_PRS" | jq -r "$filter" ;;
  "api repos/o/r/commits/main"*) echo "$FAKE_HEAD" ;;
  *) echo "unexpected: $args" >&2; exit 9 ;;
esac
STUB
chmod +x "$tmp/bin/gh"

pr() { # pr <number> <head ref> <title> [head repo]
  printf '{"number":%s,"head":{"ref":"%s","repo":{"full_name":"%s"}},"title":"%s"}' "$1" "$2" "${4:-o/r}" "$3"
}
main=release-please--branches--main
comp=release-please--branches--main--components--r

run() { # run <manifest> <prs json array> <outcome> <head>; sets rc and closed
  : > "$tmp/calls"
  PATH="$tmp/bin:$PATH" GH_REPO=o/r FAKE_CALLS="$tmp/calls" FAKE_MANIFEST="$1" FAKE_PRS="$2" \
    OUTCOME="$3" FAKE_HEAD="$4" SHA=aaa "$GUARD" >/dev/null 2>&1
  rc=$?
  closed="$(grep -o 'pulls/[0-9]*' "$tmp/calls" | tr '\n' ' ' | sed 's/ $//')"
}

run '{".":"1.5.0"}' "[$(pr 11 $main 'chore(main): release 1.5.0')]" success aaa
check "duplicate release PR is closed" "pulls/11" "$closed"
check "  ...and the job passes" 0 "$rc"

run '{".":"1.5.0"}' "[$(pr 11 $main 'chore(main): release v1.5.0')]" success aaa
check "duplicate with a v-prefixed title is closed" "pulls/11" "$closed"

run '{".":"1.5.0"}' "[$(pr 12 $main 'chore(main): release 1.6.0')]" success aaa
check "release PR ahead of the manifest is left open" "" "$closed"

run '{".":"1.5.0"}' "[$(pr 12 $main 'chore(main): release 1.5.01')]" success aaa
check "a version that only starts with the released one is left open" "" "$closed"

run '{".":"1.5.0","lib":"2.0.0"}' "[$(pr 11 $main 'chore(main): release 1.5.0')]" success aaa
check "multi-package manifest is not checked" "" "$closed"

run '{".":"1.5.0"}' '[]' failure bbb
check "failure while the branch moved on passes (lost race)" 0 "$rc"

run '{".":"1.5.0"}' '[]' failure aaa
check "failure with the branch unmoved fails" 1 "$rc"

run '{".":"1.5.0"}' "[$(pr 11 $main 'chore(main): release 1.5.0')]" failure bbb
check "lost race still closes the duplicate" "pulls/11" "$closed"

run '{".":"1.5.0"}' "[$(pr 13 $comp 'chore(main): release 1.5.0')]" success aaa
check "duplicate on a component branch is closed" "pulls/13" "$closed"

run '{".":"1.5.0"}' "[$(pr 14 $comp 'chore(main): release r 1.5.0')]" success aaa
check "duplicate with the component in its title is closed" "pulls/14" "$closed"

run '{".":"1.5.0"}' "[$(pr 15 release-please--branches--main--release-notes 'chore(main): release 1.5.0')]" success aaa
check "a branch that only shares the prefix is left open" "" "$closed"

run '{".":"1.5.0"}' "[$(pr 16 $main 'chore(main): release 1.5.0' fork/r)]" success aaa
check "a fork's PR is left open" "" "$closed"

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
