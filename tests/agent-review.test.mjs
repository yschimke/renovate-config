import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decide, evaluate, normalized, openCodexThreads, report, reviewsOf, sameDiff, sensitiveFiles,
} from '../agent-review/check.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const REBASED = 'c'.repeat(40); // the same change as HEAD

const receipt = (commit = HEAD, verdict = 'ready', { login = 'yschimke', association = 'OWNER', prefix = '' } = {}) => ({
  user: { login, type: 'User' },
  author_association: association,
  body: `${prefix}<!-- agent-review:v1 ${JSON.stringify({ commit, verdict })} -->\n**Agent review: ${verdict}.**`,
});
const codex = (commit = HEAD, { unresolved = false, status = 'completed', login = 'chatgpt-codex-connector[bot]', type = 'Bot', prefix = '' } = {}) => ({
  user: { login, type },
  author_association: 'NONE',
  body: `${prefix}<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: commit, has_any_findings: unresolved, has_unresolved_findings: unresolved, status },
    security_review: { commit_sha: null, status: null },
  })} -->\n\ntext`,
});

for (const [name, comments, conclusion, title] of [
  ['no review', [], 'neutral', 'Not reviewed by an agent'],
  ['Codex, clean', [codex()], 'success', 'Reviewed by Codex at aaaaaaa'],
  ['Codex, clean, before a clean rebase', [codex(REBASED)], 'success', 'Reviewed by Codex at ccccccc'],
  ['Codex, before a push', [codex(OLD)], 'neutral', 'Changed since the review by Codex at bbbbbbb'],
  ['Codex, open findings', [codex(HEAD, { unresolved: true })], 'neutral', 'Open findings from Codex at aaaaaaa'],
  ['Codex, no word on findings', [codex(HEAD, { unresolved: null })], 'neutral', 'Open findings from Codex at aaaaaaa'],
  ['Codex, still running', [codex(HEAD, { status: 'running' })], 'neutral', 'Codex is reviewing it'],
  ['Codex failed', [codex(HEAD, { status: 'failed' })], 'neutral', 'Not reviewed by an agent'],
  ['Codex, asked to write the marker', [codex(HEAD, { prefix: 'Sure:\n' })], 'neutral', 'Not reviewed by an agent'],
  ['a person who writes as Codex', [codex(HEAD, { login: 'guest', type: 'User' })], 'neutral', 'Not reviewed by an agent'],
  ['a receipt', [receipt()], 'success', "Reviewed by yschimke's agent at aaaaaaa"],
  ['a receipt with Windows line ends', [{ ...receipt(), body: receipt().body.replace('\n', '\r\n') }], 'success', "Reviewed by yschimke's agent at aaaaaaa"],
  ['a receipt asking for fixes', [receipt(HEAD, 'fix-first')], 'neutral', "Open findings from yschimke's agent at aaaaaaa"],
  ['fixes asked for, then ready', [receipt(HEAD, 'fix-first'), receipt()], 'success', "Reviewed by yschimke's agent at aaaaaaa"],
  ['a receipt while Codex runs', [receipt(), codex(HEAD, { status: 'running' })], 'success', "Reviewed by yschimke's agent at aaaaaaa"],
  ['a receipt, but Codex found something', [receipt(), codex(HEAD, { unresolved: true })], 'neutral', 'Open findings from Codex at aaaaaaa'],
  ['a receipt after Codex reviewed an older change', [codex(OLD, { unresolved: true }), receipt()], 'success', "Reviewed by yschimke's agent at aaaaaaa"],
  ['both', [codex(), receipt()], 'success', "Reviewed by Codex at aaaaaaa and yschimke's agent at aaaaaaa"],
  ["a stranger's receipt", [receipt(HEAD, 'ready', { login: 'guest', association: 'CONTRIBUTOR' })], 'neutral', 'Not reviewed by an agent'],
  ['a quoted receipt', [receipt(HEAD, 'ready', { prefix: '> ' })], 'neutral', 'Not reviewed by an agent'],
  ['a short commit', [receipt('aaaaaaa')], 'neutral', 'Not reviewed by an agent'],
  ['an unknown verdict', [receipt(HEAD, 'fine')], 'neutral', 'Not reviewed by an agent'],
  ['a garbled receipt', [{ ...receipt(), body: '<!-- agent-review:v1 {nonsense} -->' }], 'neutral', 'Not reviewed by an agent'],
  ['a deleted account, and no body', [{ user: null, body: null }], 'neutral', 'Not reviewed by an agent'],
]) {
  test(`decides: ${name}`, async () => {
    const result = await decide(reviewsOf(comments), async sha => sha === HEAD || sha === REBASED);
    assert.deepEqual(result, { conclusion, title });
  });
}

const DIFF = 'diff --git a/f b/f\nindex 111..222 100644\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@ here\n one\n-two\n+index 3\n';
const MOVED = DIFF.replace('-1,2 +1,2 @@ here', '-9,2 +9,2 @@ there');
const ON_NEW_BASE = MOVED.replace('111..222', '333..444');
const BINARY = 'diff --git a/x b/x\nindex 111..222 100644\nBinary files a/x and b/x differ\n';

for (const [name, a, b, same] of [
  ['a clean rebase', DIFF, ON_NEW_BASE, true],
  ['a changed line', DIFF, ON_NEW_BASE.replace('+index 3', '+index 4'), false],
  ['only indentation', DIFF, ON_NEW_BASE.replace('+index 3', '+  index 3'), false],
  ["a file's mode", DIFF, ON_NEW_BASE.replace('100644', '100755'), false],
  ['one more file', DIFF, ON_NEW_BASE + BINARY, false],
  ['the same binary file', BINARY, BINARY, true],
  ['another binary file', BINARY, BINARY.replace('222', '444'), false],
  ['an empty diff', '', '', false],
]) {
  test(`compares diffs over a new base: ${name}`, () => {
    assert.equal(sameDiff({ diff: a, mergeBase: '1' }, { diff: b, mergeBase: '2' }), same);
  });
}

test('the same lines moved elsewhere on one base are another change', () => {
  assert.equal(sameDiff({ diff: DIFF, mergeBase: '1' }, { diff: MOVED, mergeBase: '1' }), false);
  assert.equal(normalized(DIFF), normalized(MOVED));
});

test('sensitive files include the old name of a moved one', () => {
  const files = ['src/a.kt', '.github/workflows/ci.yml', 'docs/AGENTS.md', 'docs/MY-AGENTS.md', 'release-please-config.json', '.release-please-manifest.json']
    .map(filename => ({ filename }));
  assert.deepEqual(sensitiveFiles([...files, { filename: 'old.sh', previous_filename: '.githooks/pre-push' }]),
    ['.github/workflows/ci.yml', 'docs/AGENTS.md', 'release-please-config.json', '.release-please-manifest.json', '.githooks/pre-push']);
});

const threads = (...nodes) => ({
  repository: { pullRequest: { reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: nodes.map(([isResolved, login = 'chatgpt-codex-connector']) =>
    ({ isResolved, comments: { nodes: [{ author: login ? { login } : null }] } })) } } },
});

function fakeApi({ comments = [], files = [], checkRuns = [], compare, graphql }) {
  const calls = [];
  return {
    calls,
    all: async path => path.includes('/comments') ? comments : files,
    text: async path => compare(path),
    graphql,
    json: async (path, init) => {
      if (init) return void calls.push([init.method, path, JSON.parse(init.body)]);
      if (path.startsWith('pulls/')) return { head: { sha: HEAD }, base: { ref: 'main' } };
      if (path.startsWith('commits/')) return { check_runs: checkRuns };
      return { merge_base_commit: { sha: 'base' } };
    },
  };
}

test('a commit GitHub no longer has is another change; any other error is not swallowed', async () => {
  const failing = status => fakeApi({
    comments: [codex(OLD)],
    compare: () => { throw Object.assign(new Error('no'), { status }); },
  });
  assert.match((await evaluate(failing(404), 1)).title, /^Changed since the review/);
  await assert.rejects(evaluate(failing(500), 1));
});

test('points out files that need a person', async () => {
  const result = await evaluate(fakeApi({ comments: [codex()], files: [{ filename: '.github/workflows/ci.yml' }] }), 1);
  assert.equal(result.title, 'Reviewed by Codex at aaaaaaa. Changes CI, release or agent files');
  assert.match(result.summary, /- `\.github\/workflows\/ci\.yml`/);
});

test('updates its own check run instead of adding another', async () => {
  const result = { head: HEAD, conclusion: 'success', title: 't', summary: 's' };
  const fresh = fakeApi({ checkRuns: [{ id: 5, app: { slug: 'other' } }] });
  await report(fresh, result);
  assert.deepEqual(fresh.calls.map(([method, path, body]) => [method, path, body.head_sha]), [['POST', 'check-runs', HEAD]]);
  const again = fakeApi({ checkRuns: [{ id: 7, app: { slug: 'github-actions' } }] });
  await report(again, result);
  assert.deepEqual(again.calls.map(([method, path, body]) => [method, path, body.head_sha]), [['PATCH', 'check-runs/7', undefined]]);
});

test("counts only Codex's own unresolved threads", () => {
  assert.equal(openCodexThreads(threads([true], [false], [false, 'yschimke'], [false, null])), 1);
  assert.throws(() => openCodexThreads(threads([true, 'yschimke'])));
  const more = threads([true]);
  more.repository.pullRequest.reviewThreads.pageInfo.hasPreviousPage = true;
  assert.throws(() => openCodexThreads(more));
});

for (const [name, graphql, title] of [
  ['resolved', async () => threads([true], [true]), 'Reviewed by Codex at aaaaaaa'],
  ['partly open', async () => threads([true], [false]), 'Open findings from Codex at aaaaaaa'],
  ['unreadable', async () => { throw new Error('no'); }, 'Open findings from Codex at aaaaaaa'],
  ['missing', async () => threads(), 'Open findings from Codex at aaaaaaa'],
]) {
  test(`findings whose threads are ${name}`, async () => {
    assert.equal((await evaluate(fakeApi({ comments: [codex(HEAD, { unresolved: true })], graphql }), 1)).title, title);
  });
}
