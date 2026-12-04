#!/usr/bin/env node
// Shared Gradle repository policy checker for yschimke repositories.
//
// Enforces repository routing rules in settings.gradle(.kts) so Gradle asks only
// the repository that owns each artifact and never fails a build on an HTTP 429
// from Maven Central or the Gradle Plugin Portal on a miss (android-simulator#313):
//
//   1. exclusive-niche-repo:
//      Niche / single-purpose repositories (repo.gradle.org, jitpack.io,
//      raw.githubusercontent.com, github.com/.../releases/download) MUST be
//      wrapped in `exclusiveContent { forRepository { ... } filter { ... } }`
//      with a non-empty `filter` (`includeModule*` / `includeGroup*`). A plain
//      `content { ... }` filter only restricts what that repository answers; it
//      does NOT stop mavenCentral() or google() from being queried first.
//
//   2. google-before-central:
//      When `google()` is declared alongside `gradlePluginPortal()` or
//      `mavenCentral()`, `google` MUST come first so AndroidX / AGP lookups
//      never hit Central or the Plugin Portal first.
//
//   3. scoped-google-repo:
//      When `google()` is declared alongside `gradlePluginPortal()` or
//      `mavenCentral()`, `google { ... }` MUST declare a `mavenContent` or
//      `content` block with `include*` filters (typically `androidx`,
//      `com.android`, `com.google`) so non-Google artifacts never query Google
//      Maven.
//
//   4. scoped-snapshot-repo:
//      Snapshot repositories (`maven-snapshots`, `repositories/snapshots`,
//      `androidx.dev/snapshots`) MUST declare a `content` / `mavenContent`
//      include filter (or `exclusiveContent`) so ordinary dependencies never
//      query them.
//
// Inline escape hatch:
//   Add `// gradle-repo-policy: ignore` or `// gradle-repo-policy: ignore[rule-id]`
//   on the repository line or the comment line immediately above it.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_EXCLUDED_DIRS = new Set([
  '.git',
  '.gradle',
  '.idea',
  'build',
  'node_modules',
  'third_party',
  'vendor',
  'experiments',
  'fixtures',
]);

const NICHE_HOST_RULES = [
  { name: 'repo.gradle.org', pattern: /https?:\/\/repo\.gradle\.org(?:\/|$)/i },
  { name: 'jitpack.io', pattern: /https?:\/\/(?:www\.)?jitpack\.io(?:\/|$)/i },
  { name: 'raw.githubusercontent.com', pattern: /https?:\/\/raw\.githubusercontent\.com\//i },
  {
    name: 'GitHub releases',
    pattern: /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases\/download(?:\/|$)/i,
  },
];

const SNAPSHOT_REPO_PATTERNS = [
  /https?:\/\/central\.sonatype\.com\/repository\/maven-snapshots(?:\/|$)/i,
  /https?:\/\/oss\.sonatype\.org\/content\/repositories\/snapshots(?:\/|$)/i,
  /https?:\/\/s01\.oss\.sonatype\.org\/content\/repositories\/snapshots(?:\/|$)/i,
  /https?:\/\/androidx\.dev\/snapshots\//i,
];

const INCLUDE_FILTER_RE = /\binclude(?:Group|GroupAndSubgroups|GroupByRegex|Module|ModuleByRegex|Version|VersionByRegex)\s*\(/;

/**
 * Strip comments and string contents into a same-length parallel buffer where
 * comments and string interiors are replaced by spaces (preserving newlines).
 * That keeps every character offset and line number identical to the source.
 */
function maskCode(src) {
  const out = new Array(src.length);
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    // Line comment
    if (ch === '/' && next === '/') {
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n && src[i] !== '\n') out[i++] = ' ';
      continue;
    }
    // Block comment (supports nesting in Kotlin)
    if (ch === '/' && next === '*') {
      let depth = 1;
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth++;
          out[i++] = ' ';
          out[i++] = ' ';
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          out[i++] = ' ';
          out[i++] = ' ';
        } else {
          out[i] = src[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      continue;
    }
    // Triple-quoted string
    if (ch === '"' && next === '"' && src[i + 2] === '"') {
      out[i++] = '"';
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n) {
        if (src[i] === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
          out[i++] = ' ';
          out[i++] = ' ';
          out[i++] = '"';
          break;
        }
        out[i] = src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    // Single- or double-quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out[i++] = quote;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          out[i++] = ' ';
          out[i] = src[i] === '\n' ? '\n' : ' ';
          i++;
          continue;
        }
        if (src[i] === quote) {
          out[i++] = quote;
          break;
        }
        out[i] = src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join('');
}

function lineNumberAt(src, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (src[i] === '\n') line++;
  }
  return line;
}

function findMatchingDelimiter(masked, openPos, openChar, closeChar) {
  let depth = 0;
  for (let i = openPos; i < masked.length; i++) {
    if (masked[i] === openChar) depth++;
    else if (masked[i] === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipWhitespace(masked, pos) {
  while (pos < masked.length && /\s/.test(masked[pos])) pos++;
  return pos;
}

/**
 * Find named blocks like `pluginManagement { ... }` or `repositories { ... }`
 * within [start, end) at the given nesting level (depth 0 relative to start).
 */
function findDirectBlocks(masked, start, end, names) {
  const nameSet = new Set(names);
  const results = [];
  let depth = 0;
  let i = start;
  while (i < end) {
    const ch = masked[i];
    if (ch === '{') {
      depth++;
      i++;
      continue;
    }
    if (ch === '}') {
      depth--;
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const identStart = i;
      while (i < end && /[A-Za-z0-9_]/.test(masked[i])) i++;
      const ident = masked.slice(identStart, i);
      if (!nameSet.has(ident)) continue;
      // Ensure not preceded by `.` (member access on something else)
      let prev = identStart - 1;
      while (prev >= start && /\s/.test(masked[prev])) prev--;
      if (prev >= start && masked[prev] === '.') continue;

      let cursor = skipWhitespace(masked, i);
      let argsStart = -1;
      let argsEnd = -1;
      if (cursor < end && masked[cursor] === '(') {
        argsStart = cursor;
        argsEnd = findMatchingDelimiter(masked, cursor, '(', ')');
        if (argsEnd === -1 || argsEnd >= end) continue;
        cursor = skipWhitespace(masked, argsEnd + 1);
      }
      let bodyStart = -1;
      let bodyEnd = -1;
      if (cursor < end && masked[cursor] === '{') {
        bodyStart = cursor;
        bodyEnd = findMatchingDelimiter(masked, cursor, '{', '}');
        if (bodyEnd === -1 || bodyEnd >= end) continue;
        i = bodyEnd + 1;
      } else {
        i = argsEnd !== -1 ? argsEnd + 1 : i;
      }
      results.push({
        name: ident,
        start: identStart,
        end: i,
        argsStart,
        argsEnd,
        bodyStart,
        bodyEnd,
      });
      continue;
    }
    i++;
  }
  return results;
}

function extractUrls(rawText) {
  const urls = [];
  const re = /(["'])(https?:\/\/[^"']+)\1/g;
  let m;
  while ((m = re.exec(rawText)) !== null) {
    urls.push(m[2]);
  }
  return urls;
}

function hasIncludeFilter(maskedSlice) {
  // Check for `content { ... include*(...) ... }` or `mavenContent { ... include*(...) ... }`
  const blocks = findAnyNestedBlocks(maskedSlice, 0, maskedSlice.length, [
    'content',
    'mavenContent',
  ]);
  for (const b of blocks) {
    if (b.bodyStart === -1) continue;
    const body = maskedSlice.slice(b.bodyStart + 1, b.bodyEnd);
    if (INCLUDE_FILTER_RE.test(body)) return true;
  }
  return false;
}

function findAnyNestedBlocks(masked, start, end, names) {
  const nameSet = new Set(names);
  const results = [];
  let i = start;
  while (i < end) {
    if (/[A-Za-z_]/.test(masked[i])) {
      const identStart = i;
      while (i < end && /[A-Za-z0-9_]/.test(masked[i])) i++;
      const ident = masked.slice(identStart, i);
      if (nameSet.has(ident)) {
        let prev = identStart - 1;
        while (prev >= start && /\s/.test(masked[prev])) prev--;
        if (prev < start || masked[prev] !== '.') {
          let cursor = skipWhitespace(masked, i);
          let argsStart = -1;
          let argsEnd = -1;
          if (cursor < end && masked[cursor] === '(') {
            argsStart = cursor;
            argsEnd = findMatchingDelimiter(masked, cursor, '(', ')');
            if (argsEnd !== -1 && argsEnd < end) {
              cursor = skipWhitespace(masked, argsEnd + 1);
            }
          }
          if (cursor < end && masked[cursor] === '{') {
            const bodyEnd = findMatchingDelimiter(masked, cursor, '{', '}');
            if (bodyEnd !== -1 && bodyEnd < end) {
              results.push({
                name: ident,
                start: identStart,
                end: bodyEnd + 1,
                argsStart,
                argsEnd,
                bodyStart: cursor,
                bodyEnd,
              });
            }
          }
        }
      }
    } else {
      i++;
    }
  }
  return results;
}

function isSuppressed(lines, lineNum, ruleId) {
  const checkLine = (idx) => {
    if (idx < 0 || idx >= lines.length) return false;
    const text = lines[idx];
    const m = text.match(/gradle-repo-policy:\s*ignore(?:\[([^\]]+)\])?/);
    if (!m) return false;
    if (!m[1]) return true;
    const allowed = m[1].split(',').map((s) => s.trim());
    return allowed.includes(ruleId);
  };
  if (checkLine(lineNum - 1)) return true;
  // Walk upward through contiguous comment lines immediately above the statement.
  for (let idx = lineNum - 2; idx >= 0; idx--) {
    const trimmed = lines[idx].trim();
    if (trimmed === '') break;
    if (!trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')) break;
    if (checkLine(idx)) return true;
  }
  return false;
}

/**
 * Walk statements inside a `repositories { ... }` block (recursing into `if`,
 * `else`, `let`, `apply`, etc.) and collect repository declarations.
 */
function collectRepositories(src, masked, start, end, inExclusive = false, out = []) {
  let i = start;
  while (i < end) {
    const ch = masked[i];
    if (/[A-Za-z_]/.test(ch)) {
      const identStart = i;
      while (i < end && /[A-Za-z0-9_]/.test(masked[i])) i++;
      const ident = masked.slice(identStart, i);

      let prev = identStart - 1;
      while (prev >= start && /\s/.test(masked[prev])) prev--;
      const isMemberCall = prev >= start && masked[prev] === '.';

      if (ident === 'exclusiveContent' && !isMemberCall) {
        const cursor = skipWhitespace(masked, i);
        if (cursor < end && masked[cursor] === '{') {
          const bodyEnd = findMatchingDelimiter(masked, cursor, '{', '}');
          if (bodyEnd !== -1 && bodyEnd < end) {
            const bodyMasked = masked.slice(cursor + 1, bodyEnd);
            const filterBlocks = findAnyNestedBlocks(bodyMasked, 0, bodyMasked.length, ['filter']);
            const hasValidFilter = filterBlocks.some(
              (fb) =>
                fb.bodyStart !== -1 &&
                INCLUDE_FILTER_RE.test(bodyMasked.slice(fb.bodyStart + 1, fb.bodyEnd)),
            );
            out.push({
              kind: 'exclusiveContent',
              offset: identStart,
              hasValidFilter,
            });
            collectRepositories(src, masked, cursor + 1, bodyEnd, true, out);
            i = bodyEnd + 1;
            continue;
          }
        }
      }

      if (
        !isMemberCall &&
        (ident === 'google' ||
          ident === 'mavenCentral' ||
          ident === 'gradlePluginPortal' ||
          ident === 'maven' ||
          ident === 'ivy')
      ) {
        let cursor = skipWhitespace(masked, i);
        let argsStart = -1;
        let argsEnd = -1;
        if (cursor < end && masked[cursor] === '(') {
          argsStart = cursor;
          argsEnd = findMatchingDelimiter(masked, cursor, '(', ')');
          if (argsEnd === -1 || argsEnd >= end) continue;
          cursor = skipWhitespace(masked, argsEnd + 1);
        }
        let bodyStart = -1;
        let bodyEnd = -1;
        if (cursor < end && masked[cursor] === '{') {
          bodyStart = cursor;
          bodyEnd = findMatchingDelimiter(masked, cursor, '{', '}');
          if (bodyEnd === -1 || bodyEnd >= end) continue;
        }
        // Only treat as a repository call if it has `(...)` or `{ ... }`
        if (argsStart !== -1 || bodyStart !== -1) {
          const callEnd = bodyEnd !== -1 ? bodyEnd + 1 : argsEnd + 1;
          const rawSlice = src.slice(identStart, callEnd);
          const maskedBody = bodyStart !== -1 ? masked.slice(bodyStart + 1, bodyEnd) : '';
          out.push({
            kind: ident,
            offset: identStart,
            inExclusive,
            urls: extractUrls(rawSlice),
            hasIncludeFilter: bodyStart !== -1 && hasIncludeFilter(maskedBody),
          });
          i = callEnd;
          continue;
        }
      }

      continue;
    }
    i++;
  }
  return out;
}

export function checkSettingsContent(src, filePath = 'settings.gradle.kts') {
  const masked = maskCode(src);
  const lines = src.split('\n');
  const violations = [];

  const addViolation = (rule, offset, message) => {
    const line = lineNumberAt(src, offset);
    if (isSuppressed(lines, line, rule)) return;
    violations.push({ file: filePath, line, rule, message });
  };

  const sections = findDirectBlocks(masked, 0, masked.length, [
    'pluginManagement',
    'dependencyResolutionManagement',
  ]);

  for (const section of sections) {
    if (section.bodyStart === -1) continue;
    const repoBlocks = findDirectBlocks(masked, section.bodyStart + 1, section.bodyEnd, [
      'repositories',
    ]);

    for (const repoBlock of repoBlocks) {
      if (repoBlock.bodyStart === -1) continue;
      const entries = collectRepositories(src, masked, repoBlock.bodyStart + 1, repoBlock.bodyEnd);

      const nonExclusive = entries.filter((e) => !e.inExclusive);
      const googleEntry = nonExclusive.find((e) => e.kind === 'google');
      const centralEntry = nonExclusive.find((e) => e.kind === 'mavenCentral');
      const portalEntry = nonExclusive.find((e) => e.kind === 'gradlePluginPortal');

      if (googleEntry && (centralEntry || portalEntry)) {
        const earlier = [centralEntry, portalEntry]
          .filter(Boolean)
          .find((other) => other.offset < googleEntry.offset);
        if (earlier) {
          addViolation(
            'google-before-central',
            googleEntry.offset,
            `In ${section.name}.repositories, google() must be declared before ${earlier.kind}() so AndroidX/AGP lookups do not hit ${earlier.kind}() first.`,
          );
        }
        if (!googleEntry.hasIncludeFilter) {
          addViolation(
            'scoped-google-repo',
            googleEntry.offset,
            `In ${section.name}.repositories, google() must be scoped with mavenContent/content (e.g. includeGroupAndSubgroups for "androidx", "com.android", "com.google").`,
          );
        }
      }

      for (const entry of entries) {
        if (entry.kind === 'exclusiveContent') {
          if (!entry.hasValidFilter) {
            addViolation(
              'exclusive-niche-repo',
              entry.offset,
              `exclusiveContent in ${section.name}.repositories must declare a filter { ... } with at least one include* matcher.`,
            );
          }
          continue;
        }

        if (entry.kind !== 'maven' && entry.kind !== 'ivy') continue;

        for (const url of entry.urls) {
          const niche = NICHE_HOST_RULES.find((r) => r.pattern.test(url));
          if (niche && !entry.inExclusive) {
            addViolation(
              'exclusive-niche-repo',
              entry.offset,
              `Repository ${url} (${niche.name}) in ${section.name}.repositories must be wrapped in exclusiveContent { forRepository { ... } filter { ... } } so mavenCentral()/google() are never queried for its modules.`,
            );
            continue;
          }

          const isSnapshot = SNAPSHOT_REPO_PATTERNS.some((p) => p.test(url));
          if (isSnapshot && !entry.inExclusive && !entry.hasIncludeFilter) {
            addViolation(
              'scoped-snapshot-repo',
              entry.offset,
              `Snapshot repository ${url} in ${section.name}.repositories must declare a content { ... } or mavenContent { ... } include filter.`,
            );
          }
        }
      }
    }
  }

  return violations;
}

export function findSettingsFiles(rootDir, extraExcludedDirs = []) {
  const excluded = new Set([...DEFAULT_EXCLUDED_DIRS, ...extraExcludedDirs]);
  const files = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excluded.has(entry.name) || /fixture/i.test(entry.name)) continue;
        walk(fullPath);
      } else if (
        entry.isFile() &&
        (entry.name === 'settings.gradle.kts' || entry.name === 'settings.gradle')
      ) {
        files.push(fullPath);
      }
    }
  }

  walk(rootDir);
  files.sort();
  return files;
}

export function checkDirectory(rootDir, options = {}) {
  const absRoot = resolve(rootDir);
  const files = options.files?.length
    ? options.files.map((f) => resolve(absRoot, f))
    : findSettingsFiles(absRoot, options.excludeDirs);

  const violations = [];
  for (const file of files) {
    const rel = relative(absRoot, file) || file;
    const content = readFileSync(file, 'utf8');
    violations.push(...checkSettingsContent(content, rel));
  }
  return { files: files.map((f) => relative(absRoot, f) || f), violations };
}

function main(argv) {
  let rootDir = process.cwd();
  const files = [];
  const excludeDirs = [];
  let quiet = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && i + 1 < argv.length) {
      rootDir = argv[++i];
    } else if (arg === '--file' && i + 1 < argv.length) {
      files.push(argv[++i]);
    } else if (arg === '--exclude-dir' && i + 1 < argv.length) {
      excludeDirs.push(argv[++i]);
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: check.mjs [--root <dir>] [--file <path>]... [--exclude-dir <name>]... [--quiet]',
      );
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      const resolved = resolve(arg);
      if (statSync(resolved).isDirectory()) rootDir = resolved;
      else files.push(resolved);
    } else {
      console.error(`gradle-repo-policy: unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  const result = checkDirectory(rootDir, { files, excludeDirs });

  if (result.violations.length === 0) {
    if (!quiet) {
      console.log(
        `gradle-repo-policy: OK (${result.files.length} settings file${result.files.length === 1 ? '' : 's'} checked)`,
      );
    }
    process.exit(0);
  }

  for (const v of result.violations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
  }
  console.error(
    `\ngradle-repo-policy: ${result.violations.length} violation${result.violations.length === 1 ? '' : 's'} found across ${result.files.length} settings file${result.files.length === 1 ? '' : 's'}.`,
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
