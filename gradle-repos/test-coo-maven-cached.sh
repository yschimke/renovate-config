#!/usr/bin/env bash
# Real Gradle builds with coo-maven-cached.init.gradle against local fake repositories: a /cached that
# behaves like maven.coo.ee's (stored files or 404) and the build's own upstream. Checks that cached
# artifacts come from /cached, everything else falls through, and a down, hanging or opted-out
# /cached never fails or slows a build beyond the probe. With a token (a coo-maven.credentials file in
# the Gradle user home, as the action writes it), a fake authenticated cache that fetches anything
# replaces /cached, and a bad, unreachable or hanging one falls back to /cached. Needs gradle and
# python3 on PATH.
set -euo pipefail
# A real token in the caller's environment would win over the fake ones below.
unset COO_MAVEN_URL COO_MAVEN_USER COO_MAVEN_TOKEN COO_MAVEN_CACHED COO_MAVEN_CACHED_URL
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'kill $(cat "$work/pid") 2>/dev/null || true; rm -rf "$work"' EXIT
port=${PORT:-18765}

cat > "$work/repos.py" <<'PY'
import base64, re, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
GOOD = 'Basic ' + base64.b64encode(b'ci-reader:s3cret').decode()
def pom(v): return f'<project><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>lib</artifactId><version>{v}</version></project>'.encode()
class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        authed = ' authed' if self.headers.get('Authorization') == GOOD else ''
        sys.stderr.write(f"{self.command} {self.path}{authed}\n"); sys.stderr.flush()
    def send(self, code, body=b'', headers=()):
        self.send_response(code)
        for k, v in headers: self.send_header(k, v)
        self.send_header('Content-Length', str(len(body))); self.end_headers()
        if self.command == 'GET': self.wfile.write(body)
    def do_GET(self):
        p = self.path
        if p.startswith('/hang/'): time.sleep(600); return
        # /auth/*: Reposilite's authenticated repositories, which fetch anything from upstream.
        if p.startswith('/auth/'):
            if self.headers.get('Authorization') != GOOD:
                return self.send(401, headers=[('WWW-Authenticate', 'Basic realm="Reposilite"')])
        m = re.match(r'^/(cached/central|upstream|auth/central)/t/lib/([^/]+)/lib-\2(-natives)?\.(pom|jar)$', p)
        if p.startswith('/upstream/') and p.endswith('/t/lib/maven-metadata.xml'):
            return self.send(200, b'<metadata><groupId>t</groupId><artifactId>lib</artifactId><versioning><versions><version>1.0</version><version>1.2</version></versions></versioning></metadata>')
        if not m: return self.send(404)
        where, v, natives, ext = m.groups()
        # /cached holds only 1.0's pom and main jar: the README's gap is its natives classifier.
        if where == 'cached/central' and (v != '1.0' or natives): return self.send(404)
        if ext == 'pom' and natives: return self.send(404)
        body = pom(v) if ext == 'pom' else f'{where.split("/")[0]}-jar-{v}{natives or ""}'.encode()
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
    if [[ $want == FAIL ]]; then echo "ok   $label"; return; fi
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
check "a classifier /cached lacks fails the build (the gap)" t:lib:1.0:natives FAIL "$base"

# With a token: the authenticated cache, with credentials, in place of /cached.
creds="$work/guh/coo-maven.credentials"
mkdir -p "$work/guh"
url=http://127.0.0.1:$port/auth
token() { printf '%s\n' "$@" > "$creds"; } # url user secret, as the action writes it
asked() { tail -n +"$((mark + 1))" "$work/requests.log" | grep -c "$1" || true; }
token "$url" ci-reader s3cret
mark=$(wc -l < "$work/requests.log")
check "token: cached artifact comes from the authenticated cache" t:lib:1.0 auth-jar-1.0 "$base"
if [[ $(asked '^GET /cached/') == 0 && $(asked '^GET /auth/central/t/lib/1.0/lib-1.0.jar authed$') == 1 ]]; then
  echo "ok   token: /cached never asked, the authenticated cache asked with credentials"
else
  echo "FAIL token: requests were"; tail -n +"$((mark + 1))" "$work/requests.log"; failed=1
fi
check "token: uncached artifact is fetched by the authenticated cache" t:lib:1.2 auth-jar-1.2 "$base"
# A follow-up --offline build in the same Gradle user home must find the artifact cached from the
# authenticated cache without probing or making any HTTP requests.
mark=$(wc -l < "$work/requests.log")
if out=$(cd "$work/p" && env "$base" gradle -q --offline --gradle-user-home "$work/guh" \
    -I "$here/coo-maven-cached.init.gradle" res 2>&1) &&
   [[ $(echo "$out" | sed -n 's/^JAR //p') == "auth-jar-1.2" ]] &&
   [[ $(asked '^') == 0 ]]; then
  echo "ok   token: --offline resolves artifact cached from authenticated cache with 0 HTTP requests"
else
  echo "FAIL token: --offline failed (requests=$(asked '^'))"; echo "$out" | tail -20; failed=1
fi
check "token: the classifier /cached lacks resolves"   t:lib:1.0:natives auth-jar-1.0-natives "$base"
check "token: dynamic version (no metadata in the fake) upstream" 't:lib:1.+' upstream-jar-1.2 "$base"
GRADLE_ARGS=--configuration-cache check "token: configuration cache" t:lib:1.0 auth-jar-1.0 "$base"
check "token: opted out leaves the build alone"        t:lib:1.0 upstream-jar-1.0 "$base" COO_MAVEN_CACHED=false
token http://127.0.0.1:1 ci-reader s3cret
check "token: unreachable cache falls back to /cached" t:lib:1.0 cached-jar-1.0 "$base"
check "token: both down falls through to upstream"     t:lib:1.0 upstream-jar-1.0 COO_MAVEN_CACHED_URL=http://127.0.0.1:1/cached
token "http://127.0.0.1:$port/hang" ci-reader s3cret
check "token: hanging cache falls back to /cached"     t:lib:1.0 cached-jar-1.0 "$base"
token "$url" ci-reader wrong
check "bad token falls back to /cached"                t:lib:1.0 cached-jar-1.0 "$base"
token "$url" ci-reader
check "token name without a secret is no token"        t:lib:1.0 cached-jar-1.0 "$base"
token "" ci-reader s3cret
check "token without a URL is no token"                t:lib:1.0 cached-jar-1.0 "$base"
# The environment, as preview-coo-ee's README has workflows set it, wins over the file when complete.
check "token from the environment"                     t:lib:1.0 auth-jar-1.0 "$base" \
  COO_MAVEN_URL="$url" COO_MAVEN_USER=ci-reader COO_MAVEN_TOKEN=s3cret
check "environment missing one of the three is ignored" t:lib:1.0 cached-jar-1.0 "$base" \
  COO_MAVEN_URL="$url" COO_MAVEN_USER=ci-reader
rm -f "$creds"
check "no token: /cached as before"                    t:lib:1.0 cached-jar-1.0 "$base"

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
# survives, and the order is google() if it leads, the mirror, /cached, then the build's others.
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
order() { # dir [env...]: prints the dependencyResolutionManagement repository names, comma separated
  local dir=$1; shift
  (cd "$dir" && env "$base" "$@" gradle -q --gradle-user-home "$work/guh" \
    -I "$here/coo-maven-cached.init.gradle" -I "$here/maven-central-mirror.init.gradle" help 2>&1 || true) |
    sed -n 's/^ORDER //p'
}
printer='gradle.settingsEvaluated { println("ORDER " + dependencyResolutionManagement.repositories.map { it.name }.joinToString(",")) }'
mkdir -p "$work/order" "$work/empty"
{ cat "$work/p/settings.gradle.kts"; echo "$printer"; } > "$work/order/settings.gradle.kts"
{ echo 'rootProject.name = "empty"'; echo "$printer"; } > "$work/empty/settings.gradle.kts"
got=$(order "$work/order")
want="MavenCentralMirror,CooMavenCached-google,CooMavenCached-central,upstream"
if [[ $got == "$want" ]]; then echo "ok   repository order $got"; else echo "FAIL order '$got', want '$want'"; failed=1; fi
token "$url" ci-reader s3cret
got=$(order "$work/order")
rm -f "$creds"
want="MavenCentralMirror,CooMaven-google,CooMaven-central,upstream"
if [[ $got == "$want" ]]; then echo "ok   token: repository order $got"; else echo "FAIL token: order '$got', want '$want'"; failed=1; fi
# A leading google() stays ahead of all of them; one further down stays where the build put it.
mkdir -p "$work/google-first" "$work/google-last"
{ echo 'dependencyResolutionManagement { repositories { google(); mavenCentral() } }'; echo "$printer"; } > "$work/google-first/settings.gradle.kts"
{ echo 'dependencyResolutionManagement { repositories { mavenCentral(); google() } }'; echo "$printer"; } > "$work/google-last/settings.gradle.kts"
for case in \
  "google-first=Google,MavenCentralMirror,CooMavenCached-google,CooMavenCached-central,MavenRepo" \
  "google-last=MavenCentralMirror,CooMavenCached-google,CooMavenCached-central,MavenRepo,Google"; do
  got=$(order "$work/${case%%=*}")
  if [[ $got == "${case#*=}" ]]; then echo "ok   ${case%%=*}: repository order $got"
  else echo "FAIL ${case%%=*}: order '$got', want '${case#*=}'"; failed=1; fi
done
# An empty dependencyResolutionManagement stays empty (PREFER_SETTINGS builds with per-project repositories).
got=$(order "$work/empty")
if [[ $got == "" ]] && (cd "$work/empty" && env "$base" gradle -q --gradle-user-home "$work/guh" \
      -I "$here/coo-maven-cached.init.gradle" -I "$here/maven-central-mirror.init.gradle" help 2>&1 | grep -qx 'ORDER '); then
  echo "ok   empty dependencyResolutionManagement left empty"
else
  echo "FAIL empty dependencyResolutionManagement got '$got'"; failed=1
fi
exit $failed
