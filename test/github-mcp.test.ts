import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGithubReader } from '../src/github-mcp.ts';
import fixtures from './fixtures/mcp-responses.json' with { type: 'json' };

const scope = fixtures.scope.github;
const pr = { ...scope, method: 'get' };
const checks = { ...scope, method: 'get_check_runs', headSha: fixtures.pull.head.sha, page: 1, perPage: 100 };
const api = `https://api.github.com/repos/${scope.owner}/${scope.repo}`;

test('GitHub adapter reads the scoped PR and preserves check SHA and producer', async () => {
  const urls: string[] = [];
  const read = createGithubReader(scope, async (url, options) => {
    urls.push(String(url));
    assert.equal(options?.redirect, 'error');
    return Response.json(urls.length === 1 ? { ...fixtures.pull, body: 'discard me' } : fixtures.checks);
  });

  assert.deepEqual(await read(pr), fixtures.pull);
  assert.deepEqual(await read(checks), fixtures.checks);
  assert.deepEqual(urls, [`${api}/pulls/${scope.pullNumber}`, `${api}/commits/${checks.headSha}/check-runs?filter=all&per_page=100&page=1`]);
});

test('GitHub adapter rejects unchecked SHAs, repository changes, unsupported methods, and extra fields', async () => {
  let calls = 0;
  const read = createGithubReader(scope, async () => { calls++; return Response.json(fixtures.pull); });
  await assert.rejects(read(checks), /candidate head/);
  await assert.rejects(read({ ...pr, repo: 'other' }), /scope/);
  await assert.rejects(read({ ...pr, method: 'get_diff' }), /invalid/i);
  await assert.rejects(read({ ...pr, url: 'https://other.example' }), /invalid/i);
  await read(pr);
  await assert.rejects(read({ ...checks, headSha: 'a'.repeat(40) }), /candidate head/);
  assert.equal(calls, 1);
});

test('GitHub adapter rejects oversized and unsuccessful upstream responses', async () => {
  const oversized = createGithubReader(scope, async () => new Response('x'.repeat(1_048_577)));
  await assert.rejects(oversized(pr), /too large/);
  const denied = createGithubReader(scope, async () => new Response('private diagnostics', { status: 403 }));
  await assert.rejects(denied(pr), { message: 'GitHub evidence is unavailable.' });
});

test('an older in-flight PR response cannot authorize check reads after a newer one', async () => {
  let finishOld: ((response: Response) => void) | undefined;
  const oldHead = new Promise<Response>((resolve) => { finishOld = resolve; });
  const newHead = 'a'.repeat(40);
  let calls = 0;
  const read = createGithubReader(scope, async () => {
    calls++;
    if (calls === 1) return oldHead;
    if (calls === 2) return Response.json({ ...fixtures.pull, head: { sha: newHead } });
    return Response.json(fixtures.checks);
  });
  const stale = read(pr);
  await read(pr);
  assert.ok(finishOld);
  finishOld(Response.json(fixtures.pull));
  await stale;

  await assert.rejects(read(checks), /candidate head/);
  await read({ ...checks, headSha: newHead });
  assert.equal(calls, 3);
});
