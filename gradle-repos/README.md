# Gradle repository policy

Shared policy checker and CI helpers ensuring every Gradle build routes each artifact to the
repository that actually publishes it — preventing HTTP 429 Too Many Requests failures from
Maven Central or the Gradle Plugin Portal on misses (see
[android-simulator#313](https://github.com/yschimke/android-simulator/pull/313)).

## Why this exists

When a repository is declared *after* `google()` and `mavenCentral()`, Gradle still queries every
earlier repository first. A `content { includeGroup(...) }` filter on the niche repository only
restricts what that repository answers — it does **not** stop `mavenCentral()` from being asked
first. Under CI load, `repo.maven.apache.org` answers misses with HTTP 429, which Gradle treats as
a fatal error rather than a 404 miss, failing the build before it ever reaches the real repository.

## Policy rules (`gradle-repos/check.mjs`)

1. **`exclusive-niche-repo`** — Single-purpose / niche repositories (`repo.gradle.org`,
   `jitpack.io`, `raw.githubusercontent.com`, `github.com/<owner>/<repo>/releases/download`) must
   be wrapped in `exclusiveContent { forRepository { ... } filter { ... } }` with at least one
   `include*` matcher in `filter`.
2. **`google-before-central`** — When `google()` is declared alongside `gradlePluginPortal()` or
   `mavenCentral()` in `pluginManagement` or `dependencyResolutionManagement`, `google` must come
   first so AndroidX / AGP artifacts never query Central or the Plugin Portal first.
3. **`scoped-google-repo`** — When `google()` is declared alongside `gradlePluginPortal()` or
   `mavenCentral()`, `google { ... }` must declare a `mavenContent` or `content` include filter
   (typically `includeGroupAndSubgroups` for `"androidx"`, `"com.android"`, and `"com.google"`) so
   non-Google artifacts skip Google Maven.
4. **`scoped-snapshot-repo`** — Snapshot repositories (`central.sonatype.com/.../maven-snapshots`,
   `oss.sonatype.org/.../snapshots`, `androidx.dev/snapshots/...`) must declare a `content` or
   `mavenContent` include filter so ordinary dependencies never query them.

### Inline escape hatch

For a documented, intentional exception, place a comment on the repository line or immediately
above it:

```kotlin
// gradle-repo-policy: ignore[exclusive-niche-repo]
```

## Usage in a consuming repository

### 1. Enforce the policy in CI

Add `.github/workflows/gradle-repo-policy.yml`:

```yaml
name: Gradle Repository Policy

on:
  pull_request:
    paths:
      - '**/settings.gradle'
      - '**/settings.gradle.kts'
      - '.github/workflows/gradle-repo-policy.yml'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  check:
    name: Gradle repository policy
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: yschimke/renovate-config/.github/actions/gradle-repo-policy@main # zizmor: ignore[unpinned-uses]
```

Run locally from any repository:

```sh
node /path/to/renovate-config/gradle-repos/check.mjs
```

### 2. Optional: use Google's Maven Central mirror on CI runners

Add a step before running Gradle in any CI workflow:

```yaml
- uses: yschimke/renovate-config/.github/actions/gradle-central-mirror@main # zizmor: ignore[unpinned-uses]
```

This installs [`maven-central-mirror.init.gradle`](maven-central-mirror.init.gradle) into
`$HOME/.gradle/init.d/`, preferring `https://maven-central.storage-download.googleapis.com/maven2/`
for Maven Central downloads while excluding `androidx` and `com.android` and respecting all
`exclusiveContent` blocks in `settings.gradle(.kts)`. It leaves a build with no `pluginManagement` repositories
resolving plugins from the Gradle Plugin Portal, and leaves an empty
`dependencyResolutionManagement` alone.

#### Builds that tests run with TestKit

The action also installs [`testkit-gradle-home.init.gradle`](testkit-gradle-home.init.gradle).
TestKit (`GradleRunner`) gives the builds it runs a Gradle user home of their own, which starts empty:
they got none of these init scripts, and downloaded everything they needed from Maven Central again,
which answered 429 in rc-players' plugin tests (2026-12-27). The script sets
`org.gradle.testkit.dir` for every `Test` task to the Gradle user home of the build running it, so nested
builds share its init scripts (and so the coo.ee cache, with its token) and its downloads.

- A test that calls `withTestKitDir`, or a test task that sets the system property
  `org.gradle.testkit.dir`, keeps its own home. That is how a test that needs an empty one opts out.
- Everything else in the Gradle user home reaches nested builds too: `gradle.properties`, other init
  scripts (`setup-gradle`'s, for example) and the local build cache. A test that runs with
  `--build-cache` and expects a task to run, not `FROM-CACHE`, needs a `buildCache` directory of its own.
- Nested builds have the mirrors among their repositories, so a test can't assert an exact list of them.
- The home's path isn't an input of the test task, so it doesn't affect up-to-date checks or build
  cache keys.

It applies only where the action runs, so not on developer machines.
[`test-testkit-gradle-home.sh`](test-testkit-gradle-home.sh) checks this with real nested builds (CI:
`Policy tests`).

### 3. maven.coo.ee's token-free cache (installed by the same action)

The `gradle-central-mirror` action also installs
[`coo-maven-cached.init.gradle`](coo-maven-cached.init.gradle) unless given
`coo-maven-cached: 'false'`. It puts `https://maven.coo.ee/cached/{google,gradle-plugins,central}`,
the artifacts the coo.ee Maven cache already stores (whatever these repositories' own builds use),
ahead of the build's own settings repositories (see the order below), without a token. It is built to only ever help:

- `/cached` answers a stored file or 404, nothing else: never a 5xx, never a fetch. Gradle (8.14 and
  9.9, checked) moves on to its next repository on a 404 (and on 401, 403, 429 or a refused
  connection) but fails on a 5xx or a hang.
- It serves a `.pom`/`.module` only when the module's main jar/aar/klib is stored too, because Gradle
  takes all of a module's artifacts from the repository that answered its metadata. It never serves
  `maven-metadata.xml`, so dynamic versions and snapshots resolve from the build's own repositories.
- The repositories are added only after a 3-second probe sees `/cached` answer, once per build, so an
  unreachable or hanging host costs at most the probe.
- An empty `pluginManagement` (meaning "the Gradle Plugin Portal") gets the portal added back
  explicitly, since any added repository would replace that default. An empty
  `dependencyResolutionManagement` is left alone, so builds with per-project repositories only get
  `/cached` for plugins. Projects' own repositories are never touched (that would fail
  `FAIL_ON_PROJECT_REPOS`).

The one gap: a module whose main artifact is cached but which also needs a classifier artifact our
builds never fetched (natives for another platform, a Kotlin `-metadata.jar`) 404s that artifact,
and Gradle does not look elsewhere. A token closes it (next section). Opt out per build with
`COO_MAVEN_CACHED=false`.
[`test-coo-maven-cached.sh`](test-coo-maven-cached.sh) runs real Gradle builds against fake
repositories to check all of the above and the token cases below (CI: `Policy tests`).

#### With a token: the authenticated cache, which fills itself

Give the action all three of the cache's URL, a Reposilite read token's name and its secret, the
Actions variables and secret that `yschimke/preview-coo-ee`'s `deploy/maven-cache/distribute-token.sh`
sets on every repository extending this preset:

```yaml
- uses: yschimke/renovate-config/.github/actions/gradle-central-mirror@main # zizmor: ignore[unpinned-uses]
  with:
    coo-maven-url: ${{ vars.COO_MAVEN_URL }}
    coo-maven-user: ${{ vars.COO_MAVEN_USER }}
    coo-maven-token: ${{ secrets.COO_MAVEN_TOKEN }}
```

The init script then adds `<url>/{google,gradle-plugins,central}` with those credentials (Basic,
sent preemptively), with the same content filters and in the same place, **instead of** `/cached`.
Reposilite fetches whatever it has not stored from upstream and keeps it, so every artifact asked of
it, classifiers included, comes from and lands in the cache. Not as well as `/cached`: `/cached`
answering a module's `.module` first would still pin the module's other artifacts to `/cached`,
which is the gap.

- **All three or nothing.** With any of them empty (fork pull requests get empty secrets, other
  repositories have none) the action writes nothing and the build gets `/cached` exactly as before.
- **How the credentials reach Gradle.** The action masks the token and writes the three values, one
  per line, to `~/.gradle/coo-maven.credentials` (mode 600); only `coo-maven-cached.init.gradle`
  reads it. Not `$GITHUB_ENV`, which would hand the token to every later step, and every process a
  build forks (test JVMs, Kotlin daemons), as an environment variable; not `~/.gradle/gradle.properties`,
  which would make it a project property every build script can read. The file stays for the rest of
  the job; GitHub-hosted runners are discarded afterwards (a self-hosted runner keeps it until the
  action next runs without a token, which deletes it). The init script also takes the three from
  the environment (`COO_MAVEN_URL`, `COO_MAVEN_USER`, `COO_MAVEN_TOKEN`, all set) ahead of the file,
  for agent sandboxes and workflows that already export them.
- **Probed like `/cached`.** A 3-second authenticated probe must answer 404 for a module that does
  not exist. Unreachable, hanging, a bad token (401) or one without read access (403) fall back to
  `/cached`, and from there to nothing, as before: a broken token never fails a build.
- **A 5xx mid-build fails the build**, which `/cached` never does: the authenticated repositories are
  Reposilite itself, so a crash, or an upstream outage it reports as a 5xx, after the probe passed
  reaches Gradle. That is acceptable because it is the same failure the build's own upstream
  repositories have (and Gradle retries transient 5xx and timeouts a few times before giving up), the
  probe keeps an already-down cache out of the build, and the cache it replaces could not fetch
  anything at all. A build that must not depend on it opts out with `COO_MAVEN_CACHED=false`.

Both init scripts add their repositories once the settings script has run, so they know what the
build declared: an empty `pluginManagement` gets the Gradle Plugin Portal added back explicitly
(adding any repository there would otherwise replace that default), and an empty
`dependencyResolutionManagement` is left empty. The resulting order is:

1. the build's own `google()`, when it lists that first;
2. the Central mirror;
3. the coo.ee cache (`CooMaven-*` for the authenticated cache, `CooMavenCached-*` for `/cached`);
4. the build's other repositories.

Google's two hosts come first because they are fast and don't rate limit runners. The coo.ee cache
answers what they lack, such as Gradle plugins or a release the mirror doesn't have yet, before the
build reaches Maven Central. It used to come first, which was slow: Gradle fetches a dependency graph's
metadata largely one file after another, and `compose-preview-daemon`'s 1,764 files took 251, 364 and
420 seconds from `maven.coo.ee` on GitHub's runners, against 72, 84 and 122 without it (2026-12-26).
The cost is that CI no longer stores everything it uses in the cache.

## Standard CI setup across repositories

1. **Composite setup action (`.github/actions/setup/action.yml`)** for repositories with 3+ Gradle
   workflows: forward `coo-maven-url`, `coo-maven-user`, and `coo-maven-token` inputs to
   `yschimke/renovate-config/.github/actions/gradle-central-mirror@main` before `setup-java` and
   `gradle/actions/setup-gradle`. (GitHub Actions composite actions cannot read `secrets.*` or
   `vars.*` directly, and setting `COO_MAVEN_TOKEN` in workflow-level `env:` would leak the token
   into every step and forked test JVM.)
2. **Pull requests vs. pushes:** Default `setup-gradle`'s `cache-read-only` to
   `${{ inputs.cache-read-only != '' && inputs.cache-read-only || github.event_name == 'pull_request' }}`
   so PR runs do not write multi-gigabyte caches that evict `main`'s entries, and pass
   `cache-read-only: 'true'` on release/publish jobs. `setup-gradle` caches only its own
   subdirectories (`caches`, `notifications`, `wrapper`, `jdks`), so
   `~/.gradle/coo-maven.credentials` is never saved into the GitHub Actions cache.
3. **Agent / untrusted workflows (`claude.yml`, etc.):** Omit the `coo-maven-*` inputs so they use
   token-free `/cached` rather than placing the `ci` token on disk inside an agent-driven job.
4. **Resetting a poisoned Gradle User Home cache:** Gradle caches negative lookup results ("file not
   found") permanently for fixed release versions inside the saved Gradle User Home. If a cache or
   mirror outage leaves `main`'s saved Gradle home refusing to re-check a now-present artifact (as
   happened in `homeassistant-remotecompose#1961`), set `setup-gradle`'s cache prefix once at the
   workflow level:

   ```yaml
   env:
     GRADLE_BUILD_ACTION_CACHE_KEY_PREFIX: reset-YYYY-MM-DD
   ```

   Every job in that workflow starts from an empty Gradle home once, `main` writes clean entries under
   the new prefix, and the old entries age out. Only set this when recovering from a poisoned home.

### Auditing workflows (`gradle-repos/check-workflows.mjs`)

Check that every Gradle CI job installs `gradle-central-mirror` and passes `coo-maven-token` (or
explicitly opts out with `# gradle-central-mirror: allow-unauthenticated` for agent workflows):

```sh
node /path/to/renovate-config/gradle-repos/check-workflows.mjs /path/to/repo
```
