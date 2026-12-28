#!/usr/bin/env node
// Reports, as the `Agent review` check run, whether an agent has reviewed the change a pull request
// holds now. It never blocks: the check is `success` when reviewed and `neutral` otherwise.
//
// What counts as a review:
//   - a completed review by Codex's GitHub app, read from the state in its summary comment and, when
//     that says findings are open, from whether its review threads are resolved
//   - a receipt: a comment by the owner or a collaborator that starts with
//     <!-- agent-review:v1 {"commit":"<full sha>","verdict":"ready"} -->      (or "fix-first")
// A review holds while the diff is the one that was reviewed, so a clean rebase keeps it.
//
// It reads only GitHub's API, never the pull request's code. Dependency-free. The idea, and the
// receipt, come from https://github.com/aglose/apksim/pull/1626.
//
//   GITHUB_TOKEN=... node agent-review/check.mjs --repo yschimke/skills --pr 206 [--dry-run]

import { pathToFileURL } from 'node:url';

export const CHECK_NAME = 'Agent review';
export const DOCS = 'https://github.com/yschimke/renovate-config/blob/main/agent-review/README.md';

const CODEX = 'chatgpt-codex-connector[bot]';
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SHA = /^[0-9a-f]{40}$/;
// Both only at the start of a comment: a quoted one is not a review.
const RECEIPT = /^<!-- agent-review:v1 (\{[^\n]*\}) -->/;
const CODEX_STATE = /^<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 (\{[^\n]*\}) -->/;
// Changes here can alter what CI, a release or the next agent does, so the check points them out.
const SENSITIVE = [
  /^\.github\//, /^\.githooks\//, /^\.(claude|codex|agents)\//, /(^|\/)(AGENTS|CLAUDE)\.md$/,
  /(^|\/)\.?release-please-(config|manifest)\.json$/,
];

function parsed(pattern, body) {
  const match = pattern.exec((body ?? '').replaceAll('\r\n', '\n'));
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/**
 * The latest review by each reviewer among a pull request's comments (REST shape, oldest first):
 * {by, commit, verdict}, where verdict is `ready`, `fix-first` or, for Codex, `running`.
 */
export function reviewsOf(comments) {
  const latest = new Map();
  for (const { user, author_association: association, body } of comments) {
    let review = null;
    if (user?.login === CODEX) {
      const code = parsed(CODEX_STATE, body)?.code_review;
      if (code?.status === 'completed') {
        review = { by: 'Codex', commit: code.commit_sha, verdict: code.has_unresolved_findings === false ? 'ready' : 'fix-first' };
      } else if (code?.status === 'running') {
        review = { by: 'Codex', commit: code.commit_sha, verdict: 'running' };
      }
    } else if (user?.type === 'User' && TRUSTED.has(association)) {
      const receipt = parsed(RECEIPT, body);
      if (['ready', 'fix-first'].includes(receipt?.verdict)) {
        review = { by: `${user.login}'s agent`, commit: receipt.commit, verdict: receipt.verdict };
      }
    }
    if (review && SHA.test(review.commit)) latest.set(review.by, review);
  }
  return [...latest.values()];
}

/** {conclusion, title} for the reviews; `sameChange(sha)` says whether the diff is still that commit's. */
export async function decide(reviews, sameChange) {
  const finished = reviews.filter(r => r.verdict !== 'running');
  const current = [];
  for (const review of finished) if (await sameChange(review.commit)) current.push(review);

  const at = r => `${r.by} at ${r.commit.slice(0, 7)}`;
  const open = current.find(r => r.verdict === 'fix-first');
  if (open) return { conclusion: 'neutral', title: `Open findings from ${at(open)}` };
  if (current.length) return { conclusion: 'success', title: `Reviewed by ${current.map(at).join(' and ')}` };
  if (reviews.length > finished.length) return { conclusion: 'neutral', title: 'Codex is reviewing it' };
  if (finished.length) return { conclusion: 'neutral', title: `Changed since the review by ${at(finished.at(-1))}` };
  return { conclusion: 'neutral', title: 'Not reviewed by an agent' };
}

export function sensitiveFiles(files) {
  const names = files.flatMap(f => [f.filename, f.previous_filename]).filter(Boolean);
  return [...new Set(names)].filter(name => SENSITIVE.some(p => p.test(name)));
}

/** A diff without what moves when only its base does: hunk positions, and the blob names of text files. */
export function normalized(diff) {
  return diff.split(/^(?=diff --git )/m).map(file => {
    const hunksAt = file.search(/^@@ /m);
    const header = hunksAt < 0 ? file : file.slice(0, hunksAt);
    const hunks = hunksAt < 0 ? '' : file.slice(hunksAt);
    // A file with no hunks is binary, renamed or only changed mode. Its blob names are all there is to compare.
    return (hunks ? header.replace(/^index \S+/m, 'index') : header) + hunks.replace(/^@@ .*$/gm, '@@');
  }).join('');
}

/** Whether two {diff, mergeBase} make the same change. */
export function sameDiff(a, b) {
  if (!a.diff || !b.diff) return false;
  // From the same base only an identical diff is the same change: the same lines elsewhere in a file are not.
  return a.mergeBase === b.mergeBase ? a.diff === b.diff : normalized(a.diff) === normalized(b.diff);
}

export function client(token, repo) {
  const send = async (url, { accept = 'application/vnd.github+json', ...init } = {}) => {
    const response = await fetch(url, {
      ...init,
      headers: { accept, authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'agent-review' },
    });
    if (!response.ok) {
      throw Object.assign(new Error(`${init.method ?? 'GET'} ${url}: HTTP ${response.status} ${await response.text()}`),
        { status: response.status });
    }
    return response;
  };
  const request = (path, init) => send(`https://api.github.com/repos/${repo}/${path}`, init);
  return {
    async graphql(query, number) {
      const [owner, name] = repo.split('/');
      const body = JSON.stringify({ query, variables: { owner, name, number } });
      const { data, errors } = await (await send('https://api.github.com/graphql', { method: 'POST', body })).json();
      if (errors?.length) throw new Error(errors[0].message);
      return data;
    },
    json: async (path, init) => (await request(path, init)).json(),
    text: async (path, accept) => (await request(path, { accept })).text(),
    async all(path) {
      const items = [];
      for (let page = 1; ; page++) {
        const batch = await this.json(`${path}?per_page=100&page=${page}`);
        items.push(...batch);
        if (batch.length < 100) return items;
      }
    },
  };
}

async function changeAt(api, base, sha) {
  const path = `compare/${encodeURIComponent(base)}...${sha}`;
  const [diff, comparison] = await Promise.all([
    api.text(path, 'application/vnd.github.diff'), api.json(`${path}?per_page=1`)]);
  return { diff, mergeBase: comparison.merge_base_commit.sha };
}

/**
 * Codex's marker keeps saying that findings are open after their threads are resolved, so ask for the
 * threads. When GitHub does not answer, the marker stands.
 */
export async function withThreads(reviews, openThreads) {
  const codex = reviews.find(r => r.by === 'Codex' && r.verdict === 'fix-first');
  if (!codex) return reviews;
  try {
    if (await openThreads() > 0) return reviews;
  } catch (error) {
    console.log(`::warning::Could not read the review threads: ${String(error.message).split('\n')[0]}`);
    return reviews;
  }
  return reviews.map(r => r === codex ? { ...r, verdict: 'ready' } : r);
}

const THREADS = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){
  pullRequest(number:$number){reviewThreads(last:100){pageInfo{hasPreviousPage} nodes{isResolved comments(first:1){nodes{author{login}}}}}}}}`;

/** How many of the threads that Codex started are not resolved, or an error when that cannot be told. */
export function openCodexThreads(data) {
  const { nodes, pageInfo } = data.repository.pullRequest.reviewThreads;
  if (pageInfo.hasPreviousPage) throw new Error('More threads than one request returns');
  const threads = nodes
    .filter(t => t.comments.nodes[0]?.author?.login === CODEX.replace('[bot]', ''));
  if (!threads.length) throw new Error('Codex reports open findings but started no thread');
  return threads.filter(t => !t.isResolved).length;
}

export async function evaluate(api, number) {
  const pr = await api.json(`pulls/${number}`);
  const [comments, files] = await Promise.all([api.all(`issues/${number}/comments`), api.all(`pulls/${number}/files`)]);
  const head = pr.head.sha;
  const sameChange = async sha => {
    if (sha === head) return true;
    try {
      return sameDiff(...await Promise.all([changeAt(api, pr.base.ref, sha), changeAt(api, pr.base.ref, head)]));
    } catch (error) {
      if ([404, 406, 422].includes(error.status)) return false; // the commit is gone, or the diff is too large to serve
      throw error;
    }
  };
  const reviews = await withThreads(reviewsOf(comments), async () => openCodexThreads(await api.graphql(THREADS, Number(number))));
  const result = await decide(reviews, sameChange);
  const sensitive = sensitiveFiles(files);
  const shown = sensitive.slice(0, 20).map(name => `- \`${name.replaceAll('`', '')}\``);
  if (sensitive.length > shown.length) shown.push(`- and ${sensitive.length - shown.length} more`);
  return {
    head,
    conclusion: result.conclusion,
    title: sensitive.length ? `${result.title}. Changes CI, release or agent files` : result.title,
    summary: [
      `${result.title}.`,
      ...(sensitive.length ? ['', 'These files affect CI, releases or what agents do, so they are worth a look by a person:', ...shown] : []),
      '', `This check never blocks a merge. [What it means, and how to post a review](${DOCS})`,
    ].join('\n'),
  };
}

export async function report(api, { head, conclusion, title, summary }) {
  const found = await api.json(`commits/${head}/check-runs?check_name=${encodeURIComponent(CHECK_NAME)}&filter=latest`);
  const existing = found.check_runs.find(run => run.app?.slug === 'github-actions');
  const body = JSON.stringify({ name: CHECK_NAME, status: 'completed', conclusion, output: { title, summary }, ...(existing ? {} : { head_sha: head }) });
  return existing
    ? api.json(`check-runs/${existing.id}`, { method: 'PATCH', body })
    : api.json('check-runs', { method: 'POST', body });
}

async function main(argv) {
  const option = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
  const repo = option('--repo') ?? process.env.GITHUB_REPOSITORY;
  const number = option('--pr');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^\d+$/.test(number ?? '')) {
    throw new Error('Usage: check.mjs --repo OWNER/NAME --pr NUMBER [--dry-run]');
  }
  const api = client(process.env.GITHUB_TOKEN, repo);
  const result = await evaluate(api, number);
  console.log(`${repo}#${number} ${result.head.slice(0, 7)}: ${result.conclusion}: ${result.title}`);
  if (!argv.includes('--dry-run')) await report(api, result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`::error::${String(error.message).split('\n')[0]}`);
    process.exitCode = 1;
  });
}
