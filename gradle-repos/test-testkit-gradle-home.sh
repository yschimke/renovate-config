#!/usr/bin/env bash
# Runs a real build whose test runs another build with TestKit, with the init scripts installed in the
# Gradle user home as the action installs them. Checks which Gradle user home the nested build gets,
# whether the mirror's init script reached it, and that a test or test task with a TestKit home of its
# own keeps it. Needs gradle on PATH and the network (JUnit comes from the Maven Central mirror).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
# A stopped Gradle daemon still writes to its home for a moment, which makes rm fail with "Directory
# not empty". A scratch directory left behind is not a failed test.
cleanup() {
  for _ in 1 2 3 4 5 6 7 8 9 10; do rm -rf "$work" 2>/dev/null && return; sleep 1; done
  echo "left behind: $work" >&2
}
trap cleanup EXIT
home="$work/guh"
mkdir -p "$home/init.d" "$work/p/src/test/java"
# The caller's proxy and trust store settings, if any, have to reach this home too.
if [[ -f "${GRADLE_USER_HOME:-$HOME/.gradle}/gradle.properties" ]]; then
  cp "${GRADLE_USER_HOME:-$HOME/.gradle}/gradle.properties" "$home/"
fi
cp "$here/maven-central-mirror.init.gradle" "$here/testkit-gradle-home.init.gradle" "$home/init.d/"

cat > "$work/p/settings.gradle.kts" <<'KTS'
rootProject.name = "p"
dependencyResolutionManagement { repositories { mavenCentral() } }
KTS
cat > "$work/p/build.gradle.kts" <<'KTS'
plugins { java }
dependencies { testImplementation(gradleTestKit()); testImplementation("junit:junit:4.13.2") }
tasks.test {
  testLogging.showStandardStreams = true
  providers.gradleProperty("taskHome").orNull?.let { systemProperty("org.gradle.testkit.dir", it) }
}
KTS
cat > "$work/p/src/test/java/NestedTest.java" <<'JAVA'
import java.io.File;
import java.nio.file.*;
import org.gradle.testkit.runner.GradleRunner;
import org.junit.Test;

public class NestedTest {
  private static void run(String label, File testKitDir) throws Exception {
    Path dir = Files.createTempDirectory("nested");
    Files.writeString(dir.resolve("settings.gradle"),
        "dependencyResolutionManagement { repositories { mavenCentral() } }\n"
            + "gradle.settingsEvaluated { println 'NESTED ' + gradle.gradleUserHomeDir + ' '"
            + " + dependencyResolutionManagement.repositories*.name.join(',') }\n");
    GradleRunner runner = GradleRunner.create().withProjectDir(dir.toFile()).withArguments("help");
    if (testKitDir != null) runner = runner.withTestKitDir(testKitDir);
    runner.build().getOutput().lines().filter(l -> l.startsWith("NESTED "))
        .forEach(l -> System.out.println(label + l.substring("NESTED".length())));
  }

  @Test public void nested() throws Exception {
    run("DEFAULT", null);
    run("OWN", new File(System.getenv("OWN_HOME")));
  }
}
JAVA

failed=0
check() { # label want-default [gradle args...]
  local label=$1 want=$2 out got; shift 2
  if ! out=$(cd "$work/p" && OWN_HOME="$work/own" gradle --gradle-user-home "$home" test "$@" 2>&1); then
    echo "FAIL $label: build failed"; echo "$out" | tail -30; failed=1; return
  fi
  got=$(echo "$out" | sed -nE 's/^ *(DEFAULT|OWN) /\1 /p')
  want=$(printf 'DEFAULT %s\nOWN %s' "$want" "$work/own MavenRepo")
  if [[ $got == "$want" ]]; then echo "ok   $label"; else echo "FAIL $label: got '$got', want '$want'"; failed=1; fi
}
shared="$home MavenCentralMirror,MavenRepo"
check "nested build gets the Gradle home and the mirror" "$shared"
check "configuration cache, stored"                      "$shared" --configuration-cache --rerun-tasks
check "configuration cache, reused"                      "$shared" --configuration-cache --rerun-tasks
check "a test task's own TestKit home is kept"           "$work/task MavenRepo" -PtaskHome="$work/task"

# The Gradle home's location is not an input: the same build in a moved home is still up to date.
(cd "$work/p" && OWN_HOME="$work/own" gradle -q --gradle-user-home "$home" test >/dev/null 2>&1)
gradle --gradle-user-home "$home" --stop >/dev/null 2>&1 || true
mv "$home" "$work/moved"
if (cd "$work/p" && OWN_HOME="$work/own" gradle --gradle-user-home "$work/moved" test --console=plain 2>&1) |
    grep -qx '> Task :test UP-TO-DATE'; then
  echo "ok   moving the Gradle home leaves the test up to date"
else
  echo "FAIL moving the Gradle home reran the test"; failed=1
fi
gradle --gradle-user-home "$work/moved" --stop >/dev/null 2>&1 || true
exit $failed
