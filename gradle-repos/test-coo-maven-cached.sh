#!/usr/bin/env bash
# Real Gradle builds with coo-maven-cached.init.gradle against local fake repositories: a /cached that
# behaves like maven.coo.ee's (stored files or 404) and the build's own upstream. Checks that cached
# artifacts come from /cached, everything else falls through, and a down, hanging or opted-out
# /cached never fails or slows a build beyond the probe. Needs gradle and python3 on PATH.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'kill $(cat "$work/pid") 2>/dev/null || true; rm -rf "$work"' EXIT
port=${PORT:-18765}

cat > "$work/repos.py" <<'PY'
import re, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
def pom(v): return f'<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>lib</artifactId><version>{v}</version></project>'.encode()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): sys.stderr.write(f"{self.command} {self.path}\n"); sys.stderr.flush()
    def send(self, code, body=b''):
        self.send_response(code); self.send_header('Content-Length', str(len(body))); self.end_headers()
        if self.command == 'GET': self.wfile.write(body)
    def do_GET(self):
        p = self.path
        if p.startswith('/hang/'): time.sleep(600); return
        m = re.match(r'^/(cached/central|upstream)/t/lib/([^/]+)/lib-\2\.(pom|jar)$', p)
        if p.startswith('/upstream/') and p.endswith('/t/lib/maven-metadata.xml'):
            return self.send(200, b'<metadata><groupId>t</groupId><artifactId>lib</artifactId><versioning><versions><version>1.0</version><version>1.2</version></versions></versioning></metadata>')
        if not m: return self.send(404)
        where, v, ext = m.groups()
        if where == 'cached/central' and v != '1.0': return self.send(404)   # /cached holds only 1.0
        body = pom(v) if ext == 'pom' else f'{where.split("/")[0]}-jar-{v}'.encode()
        return self.send(200, body)
    do_HEAD = do_GET
ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
python3 "$work/repos.py" "$port" 2> "$work/requests.log" & echo $! > "$work/pid"
for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$port/x" && break; sleep 0.1; done

mkdir -p "$work/p"
cat > "$work/p/settings.gradle.kts" <<KTS
rootProject.name = "p"
dependencyResolutionManagement {
  repositories { maven("http://127.0.0.1:$port/upstream") { name = "upstream"; isAllowInsecureProtocol = true } }
}
KTS
failed=0
check() { # label dep expected-jar-body [env...]
  local label=$1 dep=$2 want=$3; shift 3
  cat > "$work/p/build.gradle.kts" <<KTS
plugins { java }
dependencies { implementation("$dep") }
tasks.register("res") { val f: FileCollection = configurations["runtimeClasspath"]; doLast { f.forEach { println("JAR " + it.readText()) } } }
KTS
  rm -rf "$work/guh/caches/modules-2"
  local start=$SECONDS out
  if ! out=$(cd "$work/p" && env "$@" gradle -q --gradle-user-home "$work/guh" -I "$here/coo-maven-cached.init.gradle" \
      ${GRADLE_ARGS:-} res 2>&1); then
    echo "FAIL $label: build failed"; echo "$out" | tail -20; failed=1; return
  fi
  local got; got=$(echo "$out" | sed -n 's/^JAR //p')
  if [[ $got != "$want" ]]; then echo "FAIL $label: got '$got', want '$want'"; failed=1; return; fi
  if (( SECONDS - start > 60 )); then echo "FAIL $label: took $((SECONDS - start))s"; failed=1; return; fi
  echo "ok   $label ($((SECONDS - start))s)"
}
base=COO_MAVEN_CACHED_URL=http://127.0.0.1:$port/cached
check "cached artifact comes from /cached"            t:lib:1.0 cached-jar-1.0 "$base"
check "uncached artifact falls through"               t:lib:1.2 upstream-jar-1.2 "$base"
check "dynamic version resolves upstream"             't:lib:1.+' upstream-jar-1.2 "$base"
check "opted out leaves the build alone"              t:lib:1.0 upstream-jar-1.0 "$base" COO_MAVEN_CACHED=false
check "unreachable /cached is skipped"                t:lib:1.0 upstream-jar-1.0 COO_MAVEN_CACHED_URL=http://127.0.0.1:1/cached
check "hanging /cached is skipped after the probe"    t:lib:1.0 upstream-jar-1.0 COO_MAVEN_CACHED_URL=http://127.0.0.1:$port/hang
GRADLE_ARGS=--configuration-cache check "configuration cache" t:lib:1.0 cached-jar-1.0 "$base"

# A build with no pluginManagement repositories resolves plugins from the Gradle Plugin Portal. Adding
# any repository there replaces that default, so the init script must add the portal back. Needs the
# real portal (network); /cached is the fake one, which 404s the plugin.
mkdir -p "$work/plugin"
echo 'rootProject.name = "plugin"' > "$work/plugin/settings.gradle.kts"
echo 'plugins { id("com.github.ben-manes.versions") version "0.51.0" }' > "$work/plugin/build.gradle.kts"
for cached in "$base" COO_MAVEN_CACHED=false; do
  if (cd "$work/plugin" && env "$cached" gradle -q --gradle-user-home "$work/guh" \
        -I "$here/coo-maven-cached.init.gradle" help >"$work/plugin.log" 2>&1); then
    echo "ok   plugin from the portal with no pluginManagement ($cached)"
  else
    echo "FAIL plugin from the portal with no pluginManagement ($cached)"; tail -20 "$work/plugin.log"; failed=1
  fi
done
grep -q "GET /cached/gradle-plugins/com/github/ben-manes/versions/com.github.ben-manes.versions.gradle.plugin/0.51.0/" \
  "$work/requests.log" || { echo "FAIL the plugin was not asked of /cached first"; failed=1; }

# The same with maven-central-mirror.init.gradle installed too (both are, by the action): the portal
# survives, and the order is /cached, the mirror, then the build's own repositories.
if (cd "$work/plugin" && env "$base" gradle -q --gradle-user-home "$work/guh" \
      -I "$here/coo-maven-cached.init.gradle" -I "$here/maven-central-mirror.init.gradle" help >"$work/plugin.log" 2>&1); then
  echo "ok   plugin from the portal with both init scripts"
else
  echo "FAIL plugin from the portal with both init scripts"; tail -20 "$work/plugin.log"; failed=1
fi
if (cd "$work/plugin" && gradle -q --gradle-user-home "$work/guh" \
      -I "$here/maven-central-mirror.init.gradle" help >"$work/plugin.log" 2>&1); then
  echo "ok   plugin from the portal with the mirror alone"
else
  echo "FAIL plugin from the portal with the mirror alone"; tail -20 "$work/plugin.log"; failed=1
fi
# The repositories a build ends up with, printed from the settings script once the init scripts' own
# settingsEvaluated hooks (registered before it) have run.
order() { # dir: prints the dependencyResolutionManagement repository names, comma separated
  (cd "$1" && env "$base" gradle -q --gradle-user-home "$work/guh" \
    -I "$here/coo-maven-cached.init.gradle" -I "$here/maven-central-mirror.init.gradle" help 2>&1 || true) |
    sed -n 's/^ORDER //p'
}
printer='gradle.settingsEvaluated { println("ORDER " + dependencyResolutionManagement.repositories.map { it.name }.joinToString(",")) }'
mkdir -p "$work/order" "$work/empty"
{ cat "$work/p/settings.gradle.kts"; echo "$printer"; } > "$work/order/settings.gradle.kts"
{ echo 'rootProject.name = "empty"'; echo "$printer"; } > "$work/empty/settings.gradle.kts"
got=$(order "$work/order")
want="CooMavenCached-google,CooMavenCached-central,MavenCentralMirror,upstream"
if [[ $got == "$want" ]]; then echo "ok   repository order $got"; else echo "FAIL order '$got', want '$want'"; failed=1; fi
# An empty dependencyResolutionManagement stays empty (PREFER_SETTINGS builds with per-project repositories).
got=$(order "$work/empty")
if [[ $got == "" ]] && (cd "$work/empty" && env "$base" gradle -q --gradle-user-home "$work/guh" \
      -I "$here/coo-maven-cached.init.gradle" -I "$here/maven-central-mirror.init.gradle" help 2>&1 | grep -qx 'ORDER '); then
  echo "ok   empty dependencyResolutionManagement left empty"
else
  echo "FAIL empty dependencyResolutionManagement got '$got'"; failed=1
fi
exit $failed
