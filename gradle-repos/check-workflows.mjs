#!/usr/bin/env node
// Audit GitHub Actions workflows and composite actions in a repository to verify
// Gradle CI jobs configure yschimke/renovate-config/.github/actions/gradle-central-mirror
// and forward the authenticated coo.ee Maven cache inputs.
//
// Rules:
//   1. missing-central-mirror:
//      A workflow job (or local composite action) that invokes `gradle/actions/setup-gradle`
//      must also invoke `yschimke/renovate-config/.github/actions/gradle-central-mirror`
//      (directly or via a local composite action that does) before `setup-gradle`.
//   2. missing-coo-maven-token:
//      A workflow job invoking `gradle-central-mirror` (directly or via a local composite
//      action that exposes `coo-maven-token`) must pass `coo-maven-token`, `coo-maven-user`,
//      and `coo-maven-url`, unless opted out with:
//        # gradle-central-mirror: allow-unauthenticated
//      (e.g. agent workflows like claude.yml that should stay on token-free /cached)
//      or `coo-maven-cached: 'false'`.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIRROR_RE = /uses:\s*yschimke\/renovate-config\/\.github\/actions\/gradle-central-mirror@/;
const SETUP_GRADLE_RE = /uses:\s*gradle\/actions\/setup-gradle@/;
const LOCAL_ACTION_RE = /uses:\s*\.\/\.github\/actions\/([A-Za-z0-9_.-]+)/;

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function isCommentOrBlank(line) {
  const t = line.trim();
  return t === '' || t.startsWith('#');
}

/**
 * Parse top-level jobs in a workflow file into `{ name, startLine, lines }`.
 */
function parseWorkflowJobs(content) {
  const lines = content.split('\n');
  const jobs = [];
  let inJobs = false;
  let jobsIndent = -1;
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCommentOrBlank(line)) {
      if (current) current.lines.push({ num: i + 1, text: line });
      continue;
    }
    const ind = indentOf(line);
    if (!inJobs) {
      if (ind === 0 && /^jobs:\s*(#.*)?$/.test(line)) {
        inJobs = true;
        jobsIndent = 0;
      }
      continue;
    }
    if (ind === 0 && /^[A-Za-z0-9_-]+:/.test(line)) {
      break; // Left `jobs:` block
    }
    if (jobsIndent === 0 && ind > 0) {
      jobsIndent = ind;
    }
    if (ind === jobsIndent && /^\s+[A-Za-z0-9_-]+:\s*(#.*)?$/.test(line)) {
      const name = line.trim().replace(/:.*/, '');
      current = { name, startLine: i + 1, lines: [{ num: i + 1, text: line }] };
      jobs.push(current);
      continue;
    }
    if (current) {
      current.lines.push({ num: i + 1, text: line });
    }
  }
  return jobs;
}

/**
 * Parse steps within a list of `{ num, text }` lines into `{ startLine, usesLine, blockLines }`.
 */
function parseSteps(blockLines) {
  const steps = [];
  let inSteps = false;
  let stepsIndent = -1;
  let current = null;

  for (const entry of blockLines) {
    const { text } = entry;
    if (isCommentOrBlank(text)) {
      if (current) current.lines.push(entry);
      continue;
    }
    const ind = indentOf(text);
    if (!inSteps) {
      if (/^\s*steps:\s*(#.*)?$/.test(text)) {
        inSteps = true;
        stepsIndent = ind;
      }
      continue;
    }
    if (ind <= stepsIndent && !/^\s*-/.test(text)) {
      inSteps = false;
      current = null;
      continue;
    }
    if (/^\s*-\s+/.test(text)) {
      const dashIndent = ind;
      if (current && dashIndent > current.dashIndent) {
        current.lines.push(entry);
        continue;
      }
      current = { startLine: entry.num, dashIndent, lines: [entry] };
      steps.push(current);
      continue;
    }
    if (current) {
      current.lines.push(entry);
    }
  }
  return steps;
}

function stepText(step) {
  return step.lines.map((l) => l.text).join('\n');
}

function hasSuppression(lines, beforeLineNum, tag) {
  const re = new RegExp(`gradle-central-mirror:\\s*${tag}`);
  for (let i = lines.length - 1; i >= 0; i--) {
    const entry = lines[i];
    if (entry.num > beforeLineNum) continue;
    if (entry.num === beforeLineNum) {
      if (re.test(entry.text)) return true;
      continue;
    }
    const t = entry.text.trim();
    if (t === '') break;
    if (re.test(t)) return true;
    if (!t.startsWith('#') && !t.startsWith('- name:')) break;
  }
  return false;
}

/**
 * Inspect local composite actions under `.github/actions/<name>/action.yml`.
 */
export function inspectLocalActions(repoRoot) {
  const actionsDir = join(repoRoot, '.github', 'actions');
  const info = new Map();
  if (!existsSync(actionsDir)) return info;

  for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const fname of ['action.yml', 'action.yaml']) {
      const p = join(actionsDir, entry.name, fname);
      if (!existsSync(p)) continue;
      const content = readFileSync(p, 'utf8');
      info.set(entry.name, {
        file: relative(repoRoot, p),
        content,
        usesMirror: MIRROR_RE.test(content),
        usesSetupGradle: SETUP_GRADLE_RE.test(content),
        exposesCooToken: /^\s{2}coo-maven-token:/m.test(content),
      });
      break;
    }
  }
  return info;
}

export function checkWorkflowContent(content, filePath, localActions = new Map()) {
  const violations = [];
  const jobs = parseWorkflowJobs(content);

  for (const job of jobs) {
    const steps = parseSteps(job.lines);
    let mirrorSeen = false;

    for (const step of steps) {
      const text = stepText(step);
      const isDirectMirror = MIRROR_RE.test(text);
      const localMatch = text.match(LOCAL_ACTION_RE);
      const localAction = localMatch ? localActions.get(localMatch[1]) : null;
      const isActionWithMirror = Boolean(localAction?.usesMirror);
      const isDirectSetupGradle = SETUP_GRADLE_RE.test(text);

      if (isDirectMirror || isActionWithMirror) {
        mirrorSeen = true;
        const optOutCached = /coo-maven-cached:\s*['"]?false['"]?/.test(text);
        const allowUnauth =
          optOutCached ||
          hasSuppression(job.lines, step.startLine, 'allow-unauthenticated') ||
          step.lines.some((l) => /gradle-central-mirror:\s*allow-unauthenticated/.test(l.text));

        const needsTokenCheck = isDirectMirror || Boolean(localAction?.exposesCooToken);
        if (needsTokenCheck && !allowUnauth) {
          const hasUrl = /\bcoo-maven-url:/.test(text);
          const hasUser = /\bcoo-maven-user:/.test(text);
          const hasToken = /\bcoo-maven-token:/.test(text);
          if (!hasUrl || !hasUser || !hasToken) {
            violations.push({
              file: filePath,
              line: step.startLine,
              job: job.name,
              rule: 'missing-coo-maven-token',
              message: `Job '${job.name}' invokes gradle-central-mirror without passing all three coo-maven-{url,user,token} inputs (or '# gradle-central-mirror: allow-unauthenticated').`,
            });
          }
        }
      }

      if (isDirectSetupGradle && !mirrorSeen) {
        const allowNoMirror =
          hasSuppression(job.lines, step.startLine, 'allow-no-mirror') ||
          step.lines.some((l) => /gradle-central-mirror:\s*allow-no-mirror/.test(l.text));
        if (!allowNoMirror) {
          violations.push({
            file: filePath,
            line: step.startLine,
            job: job.name,
            rule: 'missing-central-mirror',
            message: `Job '${job.name}' calls gradle/actions/setup-gradle without configuring yschimke/renovate-config/.github/actions/gradle-central-mirror first.`,
          });
        }
      }
    }
  }

  return violations;
}

export function checkRepositoryWorkflows(repoRoot) {
  const absRoot = resolve(repoRoot);
  const localActions = inspectLocalActions(absRoot);
  const violations = [];

  for (const [name, action] of localActions) {
    if (action.usesSetupGradle && !action.usesMirror) {
      violations.push({
        file: action.file,
        line: 1,
        job: `action:${name}`,
        rule: 'missing-central-mirror',
        message: `Composite action '${name}' calls gradle/actions/setup-gradle without invoking gradle-central-mirror.`,
      });
    } else if (action.usesMirror && !action.exposesCooToken) {
      violations.push({
        file: action.file,
        line: 1,
        job: `action:${name}`,
        rule: 'missing-coo-maven-token',
        message: `Composite action '${name}' calls gradle-central-mirror without exposing coo-maven-{url,user,token} inputs.`,
      });
    }
  }

  const wfDir = join(absRoot, '.github', 'workflows');
  const files = [];
  if (existsSync(wfDir)) {
    for (const entry of readdirSync(wfDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(ya?ml)$/.test(entry.name)) {
        files.push(join(wfDir, entry.name));
      }
    }
    files.sort();
  }

  for (const file of files) {
    const rel = relative(absRoot, file);
    const content = readFileSync(file, 'utf8');
    violations.push(...checkWorkflowContent(content, rel, localActions));
  }

  return { files: files.map((f) => relative(absRoot, f)), violations };
}

function main(argv) {
  const rootDir = argv[0] ? resolve(argv[0]) : process.cwd();
  const { files, violations } = checkRepositoryWorkflows(rootDir);
  if (violations.length === 0) {
    console.log(
      `gradle-central-mirror workflows: OK (${files.length} workflow${files.length === 1 ? '' : 's'} checked)`,
    );
    process.exit(0);
  }
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
  }
  console.error(
    `\ngradle-central-mirror workflows: ${violations.length} finding${violations.length === 1 ? '' : 's'} across ${files.length} workflow${files.length === 1 ? '' : 's'}.`,
  );
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
