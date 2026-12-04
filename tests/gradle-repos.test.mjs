import assert from 'node:assert/strict';
import test from 'node:test';

import { checkSettingsContent } from '../gradle-repos/check.mjs';

const VALID_SETTINGS = `
pluginManagement {
  repositories {
    google {
      mavenContent {
        includeGroupAndSubgroups("androidx")
        includeGroupAndSubgroups("com.android")
        includeGroupAndSubgroups("com.google")
      }
    }
    gradlePluginPortal()
    mavenCentral()
  }
}

dependencyResolutionManagement {
  repositories {
    google {
      mavenContent {
        includeGroupAndSubgroups("androidx")
        includeGroupAndSubgroups("com.android")
        includeGroupAndSubgroups("com.google")
      }
    }
    mavenCentral()
    exclusiveContent {
      forRepository { maven("https://repo.gradle.org/gradle/libs-releases") }
      filter { includeModule("org.gradle", "gradle-tooling-api") }
    }
    exclusiveContent {
      forRepository { maven("https://jitpack.io") }
      filter { includeGroup("com.github.xgouchet") }
    }
    exclusiveContent {
      forRepository {
        ivy("https://github.com/yschimke/rc-players/releases/download") {
          patternLayout { artifact("v[revision]/[module].[ext]") }
          metadataSources { artifact() }
        }
      }
      filter { includeModule("ee.schimke.composeai", "rc-player-wasm") }
    }
    if (useSnapshots) {
      maven("https://androidx.dev/snapshots/builds/12345/artifacts/repository") {
        content { includeGroupByRegex("androidx\\\\.compose\\\\.remote.*") }
        mavenContent { snapshotsOnly() }
      }
    }
  }
}
`;

test('accepts properly scoped google(), exclusiveContent niche repos, and scoped snapshots', () => {
  const violations = checkSettingsContent(VALID_SETTINGS);
  assert.deepEqual(violations, []);
});

test('rejects bare repo.gradle.org and content-only niche repos without exclusiveContent', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    google {
      mavenContent {
        includeGroupAndSubgroups("androidx")
        includeGroupAndSubgroups("com.android")
        includeGroupAndSubgroups("com.google")
      }
    }
    mavenCentral()
    maven("https://repo.gradle.org/gradle/libs-releases")
    maven("https://jitpack.io") { content { includeGroup("com.github.xgouchet") } }
    maven("https://raw.githubusercontent.com/yschimke/a2ui-catalog-out/a2ui-cmp-maven") {
      content { includeGroup("ee.schimke.a2uicmp") }
    }
    ivy("https://github.com/yschimke/compose-ui-builder/releases/download") {
      content { includeModule("ee.schimke.composeai", "compose-preview-ui-builder-web") }
    }
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.equal(violations.length, 4);
  for (const v of violations) {
    assert.equal(v.rule, 'exclusive-niche-repo');
  }
});

test('rejects exclusiveContent with an empty filter', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    exclusiveContent {
      forRepository { maven("https://repo.gradle.org/gradle/libs-releases") }
      filter {}
    }
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'exclusive-niche-repo');
});

test('rejects google() after mavenCentral() or gradlePluginPortal()', () => {
  const src = `
pluginManagement {
  repositories {
    gradlePluginPortal()
    google {
      mavenContent {
        includeGroupAndSubgroups("androidx")
      }
    }
    mavenCentral()
  }
}

dependencyResolutionManagement {
  repositories {
    mavenCentral()
    google {
      mavenContent {
        includeGroupAndSubgroups("androidx")
      }
    }
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.deepEqual(
    violations.map((v) => v.rule),
    ['google-before-central', 'google-before-central'],
  );
});

test('rejects unscoped google() alongside mavenCentral() or gradlePluginPortal()', () => {
  const src = `
pluginManagement {
  repositories {
    google()
    gradlePluginPortal()
  }
}

dependencyResolutionManagement {
  repositories {
    google()
    mavenCentral()
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.deepEqual(
    violations.map((v) => v.rule),
    ['scoped-google-repo', 'scoped-google-repo'],
  );
});

test('rejects unscoped snapshot repositories', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    mavenCentral()
    maven("https://central.sonatype.com/repository/maven-snapshots/")
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.deepEqual(
    violations.map((v) => v.rule),
    ['scoped-snapshot-repo'],
  );
});

test('supports inline gradle-repo-policy: ignore comments', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    google {
      mavenContent { includeGroupAndSubgroups("androidx") }
    }
    mavenCentral()
    // Intentional fallback to Central for older versions.
    // gradle-repo-policy: ignore[exclusive-niche-repo]
    ivy("https://github.com/yschimke/compose-ui-builder/releases/download") {
      content { includeModule("ee.schimke.composeai", "compose-preview-ui-builder-render-bundle") }
    }
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.deepEqual(violations, []);
});

test('ignores commented-out repository declarations', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    // maven("https://repo.gradle.org/gradle/libs-releases")
    /* google() */
    mavenCentral()
  }
}
`;
  const violations = checkSettingsContent(src);
  assert.deepEqual(violations, []);
});

test('supports Groovy settings.gradle syntax with single quotes and setUrl', () => {
  const src = `
dependencyResolutionManagement {
  repositories {
    mavenCentral()
    maven {
      url = uri('https://repo.gradle.org/gradle/libs-releases')
    }
  }
}
`;
  const violations = checkSettingsContent(src, 'settings.gradle');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'exclusive-niche-repo');
});
