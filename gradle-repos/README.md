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
`exclusiveContent` blocks in `settings.gradle(.kts)`.
