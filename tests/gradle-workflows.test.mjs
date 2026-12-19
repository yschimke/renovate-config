import assert from 'node:assert/strict';
import test from 'node:test';

import { checkWorkflowContent } from '../gradle-repos/check-workflows.mjs';

test('accepts a job with gradle-central-mirror and all three coo-maven inputs before setup-gradle', () => {
  const wf = `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: yschimke/renovate-config/.github/actions/gradle-central-mirror@main
        with:
          coo-maven-url: \${{ vars.COO_MAVEN_URL }}
          coo-maven-user: \${{ vars.COO_MAVEN_USER }}
          coo-maven-token: \${{ secrets.COO_MAVEN_TOKEN }}
      - uses: actions/checkout@v7.0.1
      - uses: gradle/actions/setup-gradle@v6.5.0
`;
  assert.deepEqual(checkWorkflowContent(wf, '.github/workflows/ci.yml'), []);
});

test('flags setup-gradle without gradle-central-mirror', () => {
  const wf = `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7.0.1
      - uses: gradle/actions/setup-gradle@v6.5.0
`;
  const v = checkWorkflowContent(wf, '.github/workflows/ci.yml');
  assert.equal(v.length, 1);
  assert.equal(v[0].rule, 'missing-central-mirror');
});

test('flags gradle-central-mirror without coo-maven inputs unless opted out', () => {
  const wf = `
name: CI
on: [push]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: yschimke/renovate-config/.github/actions/gradle-central-mirror@main
      - uses: gradle/actions/setup-gradle@v6.5.0
  agent:
    runs-on: ubuntu-latest
    steps:
      # gradle-central-mirror: allow-unauthenticated
      - uses: yschimke/renovate-config/.github/actions/gradle-central-mirror@main
      - uses: gradle/actions/setup-gradle@v6.5.0
`;
  const v = checkWorkflowContent(wf, '.github/workflows/ci.yml');
  assert.equal(v.length, 1);
  assert.equal(v[0].job, 'build');
  assert.equal(v[0].rule, 'missing-coo-maven-token');
});

test('recognizes a local composite setup action that invokes gradle-central-mirror', () => {
  const actions = new Map([
    [
      'setup',
      {
        file: '.github/actions/setup/action.yml',
        usesMirror: true,
        usesSetupGradle: true,
        exposesCooToken: true,
      },
    ],
  ]);
  const wf = `
name: CI
on: [push]
jobs:
  ok:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/setup
        with:
          coo-maven-url: \${{ vars.COO_MAVEN_URL }}
          coo-maven-user: \${{ vars.COO_MAVEN_USER }}
          coo-maven-token: \${{ secrets.COO_MAVEN_TOKEN }}
  missing:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/setup
`;
  const v = checkWorkflowContent(wf, '.github/workflows/ci.yml', actions);
  assert.equal(v.length, 1);
  assert.equal(v[0].job, 'missing');
  assert.equal(v[0].rule, 'missing-coo-maven-token');
});
