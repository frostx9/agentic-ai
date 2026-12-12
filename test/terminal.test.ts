import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { createAppServerClient, initializeAppServer } from '../src/app-server.ts';
import type { RequestClient } from '../src/app-server.ts';
import { prepareProfile } from '../src/config.ts';
import { createConnectorTransport } from '../src/connectors.ts';
import { createReleaseEvaluator } from '../src/evaluate.ts';
import { assertLiveSmoke } from './smoke.ts';
import { renderReport } from '../src/report.ts';
import fixtures from './fixtures/mcp-responses.json' with { type: 'json' };

const checklist = readFileSync(new URL('../demo-docs/release-checklist.md', import.meta.url), 'utf8');
const fixturePath = 'C:\\test fixtures\\demo-docs\\release-checklist.md';
const fixtureConnectors = new Set(['filesystem', 'github', 'linear'] as const);

test('profile preparation backs up and upgrades only the exact legacy profile', async () => {
  const codexHome = await mkdtemp(join(tmpdir(), 'release-profile-test-'));
  const config = { codexHome, scope: fixtures.scope, codexExecutable: 'unused', checklistFile: fixturePath,
    legacyProfile: 'old generated profile', profile: 'new generated profile' };
  const profile = join(codexHome, 'config.toml');
  try {
    await writeFile(profile, 'custom profile');
    await assert.rejects(prepareProfile(config), /differs from the generated/);
    assert.equal(await readFile(profile, 'utf8'), 'custom profile');
    await writeFile(profile, config.legacyProfile);
    await prepareProfile(config);
    await prepareProfile(config);

    const backups = (await readdir(codexHome)).filter((file) => file.endsWith('.bak'));
    assert.equal(backups.length, 1);
    const [backup] = backups;
    assert.ok(backup);
    assert.equal(await readFile(join(codexHome, backup), 'utf8'), config.legacyProfile);
    assert.equal(await readFile(profile, 'utf8'), config.profile);
  } finally {
    for (const file of await readdir(codexHome)) await unlink(join(codexHome, file));
    await rmdir(codexHome);
  }
});

const readCheck = { annotations: { readOnlyHint: true } };
const fixtureCatalog = {
  filesystem: { httpOrigin: null, tools: { read_text_file: readCheck } },
  github: { httpOrigin: null, tools: { pull_request_read: readCheck } },
  linear: { httpOrigin: 'https://mcp.linear.app', tools: { get_issue: readCheck } },
};

function withCatalog(request: RequestClient['request']): RequestClient {
  return {
    async request(method, params, signal) {
      if (method !== 'mcpServerStatus/list') return request(method, params, signal);
      const name = params.serverName;
      if (name !== 'filesystem' && name !== 'github' && name !== 'linear') assert.fail('Unexpected connector');
      return { data: [{ name, ...fixtureCatalog[name] }] };
    },
  };
}

function wire() {
  const input = new PassThrough();
  const output = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  input.setEncoding('utf8');
  input.on('data', (line: string) => sent.push(JSON.parse(line)));
  const client = createAppServerClient(input, output);
  function send(message: object) {
    const line = Buffer.from(`${JSON.stringify(message)}\n`);
    output.write(line.subarray(0, 9));
    output.write(line.subarray(9));
  }
  return { client, sent, send, output };
}

test('stdio initializes and correlates split, out-of-order replies', async () => {
  const { client, sent, send } = wire();
  const initializing = initializeAppServer(client);
  assert.equal(sent[0]?.method, 'initialize');
  send({ id: sent[0]?.id, result: { userAgent: 'codex/0.173.0' } });
  await initializing;
  assert.equal(sent[1]?.method, 'initialized');

  const first = client.request('first', {});
  const second = client.request('second', {});
  send({ id: sent[3]?.id, result: 'second' });
  send({ id: sent[2]?.id, result: 'first' });
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
});

test('stdio drops late replies and refuses server-initiated approvals', async () => {
  const { client, sent, send } = wire();
  const controller = new AbortController();
  const delayed = client.request('lookup', {}, controller.signal);
  controller.abort();
  await assert.rejects(delayed, /timed out/);
  const fresh = client.request('lookup', {});
  send({ id: sent[0]?.id, result: 'late' });
  send({ id: 'approval-1', method: 'item/permissions/requestApproval', params: { secret: 'private' } });
  assert.deepEqual(sent[2], { id: 'approval-1', error: { code: -32601, message: 'Client request unsupported.' } });
  send({ id: sent[1]?.id, result: 'fresh' });
  assert.equal(await fresh, 'fresh');
});

test('stdio fails closed when the server emits oversized output', async () => {
  const { client, output } = wire();
  const pending = client.request('lookup', {});
  output.write(Buffer.alloc(2_100_000, 65));
  await assert.rejects(pending, /invalid response/);
  await assert.rejects(client.request('lookup', {}), /invalid response/);
});

test('remote errors are sanitized and do not disrupt unrelated replies', async () => {
  const { client, sent, send } = wire();
  const rejected = client.request('first', {});
  const accepted = client.request('second', {});
  send({ id: sent[0]?.id, error: { code: -32000, message: 'private diagnostics' } });
  await assert.rejects(rejected, { message: 'App Server rejected the request.' });
  send({ id: sent[1]?.id, result: true });
  assert.equal(await accepted, true);
});

test('connector discovery excludes extra tools and unexpected HTTP origins', async () => {
  const toolCalls: unknown[] = [];
  const client = {
    async request(method, params) {
      assert.equal(params.threadId, 'fixture-thread');
      if (method === 'mcpServer/tool/call') {
        toolCalls.push(params.server);
        return { content: [{ type: 'text', text: checklist }] };
      }
      assert.equal(method, 'mcpServerStatus/list');
      if (params.serverName === 'filesystem') {
        return { data: [{ name: 'filesystem', ...fixtureCatalog.filesystem }] };
      }
      if (params.serverName === 'github') {
        return { data: [{ name: 'github', httpOrigin: 'https://other.example', tools: { pull_request_read: readCheck } }] };
      }
      return { data: [{ name: 'linear', httpOrigin: 'https://mcp.linear.app', tools: { get_issue: readCheck, update_issue: readCheck } }] };
    },
  } satisfies RequestClient;
  const transport = createConnectorTransport(client, 'fixture-thread', fixtures.scope, fixturePath, fixtureConnectors);
  assert.equal((await createReleaseEvaluator(fixtures.scope, transport)()).verdict, 'Unknown');
  assert.deepEqual(toolCalls, ['filesystem']);
});

test('invalid policy prevents discovery of remote connectors', async () => {
  const requests: unknown[] = [];
  const client = {
    async request(method, params) {
      requests.push(params.serverName ?? params.server);
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'filesystem', ...fixtureCatalog.filesystem }] };
      return { content: [{ type: 'text', text: 'invalid policy' }] };
    },
  } satisfies RequestClient;
  const transport = createConnectorTransport(client, 'fixture-thread', fixtures.scope, fixturePath, fixtureConnectors);
  assert.equal((await createReleaseEvaluator(fixtures.scope, transport)()).verdict, 'Unknown');
  assert.deepEqual(requests, ['filesystem', 'filesystem']);
});

test('connector dispatch pins source arguments and reaches Blocked through the real evaluator', async () => {
  const methods: string[] = [];
  const transport = createConnectorTransport(withCatalog(async (method, params) => {
    methods.push(method);
    assert.equal(method, 'mcpServer/tool/call');
    assert.equal(params.threadId, 'fixture-thread');
    if (params.server === 'filesystem') {
      assert.deepEqual(params.arguments, { path: fixturePath });
      return { content: [{ type: 'text', text: checklist }] };
    }
    if (params.server === 'linear') {
      assert.deepEqual(params.arguments, { id: fixtures.scope.linear.issueId });
      return { structuredContent: {
        identifier: fixtures.issue.identifier, team: { id: fixtures.issue.teamId }, status: 'Todo', assignee: { name: 'Demo Owner' },
      } };
    }

    assert.equal(params.server, 'github');
    assert.equal(params.tool, 'pull_request_read');
    const args = params.arguments;
    assert.ok(typeof args === 'object' && args !== null && 'method' in args);
    assert.ok('pullNumber' in args && args.pullNumber === fixtures.scope.github.pullNumber);
    if (args.method === 'get_check_runs') {
      assert.ok('headSha' in args && args.headSha === fixtures.pull.head.sha);
    }
    const payload = args.method === 'get_check_runs' ? fixtures.checks : fixtures.pull;
    return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
  }), 'fixture-thread', fixtures.scope, fixturePath, fixtureConnectors);

  const result = await createReleaseEvaluator(fixtures.scope, transport)();
  assertLiveSmoke(result);
  assert.equal(methods.length, 5);
  assert.equal(result.linearAssignee, 'Demo Owner');
  const report = renderReport(result);
  assert.match(report, /^Blocked/);
  assert.ok(report.includes(`${fixtures.pull.base.repo.full_name} PR #${fixtures.pull.number}`));
  assert.ok(report.includes(fixtures.issue.identifier));
  await assert.rejects(transport.call({ server: 'linear', tool: 'get_issue', arguments: { id: 'DEMO-18' } }, new AbortController().signal), /outside the demo scope/);
  assert.equal(methods.length, 5);
});

test('minimal GitHub check replies cannot establish a candidate-head failure', async () => {
  const transport = createConnectorTransport(withCatalog(async (_, params) => {
    if (params.server === 'filesystem') return { content: [{ type: 'text', text: checklist }] };
    if (params.server === 'linear') return { structuredContent: fixtures.issue };
    const args = params.arguments;
    const payload = typeof args === 'object' && args !== null && 'method' in args && args.method === 'get_check_runs'
      ? { total_count: 1, check_runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'failure' }] }
      : fixtures.pull;
    return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
  }), 'fixture-thread', fixtures.scope, fixturePath, fixtureConnectors);

  const result = await createReleaseEvaluator(fixtures.scope, transport)();
  assert.equal(result.verdict, 'Unknown');
  assert.throws(() => assertLiveSmoke(result), /passing CI/);
});

test('conflicting Linear team identities cannot establish an open blocker', async () => {
  const transport = createConnectorTransport(withCatalog(async (_, params) => {
    if (params.server === 'filesystem') return { content: [{ type: 'text', text: checklist }] };
    if (params.server === 'linear') {
      return { structuredContent: { ...fixtures.issue, status: 'Todo', team: { id: 'some-other-team' } } };
    }
    return { isError: true, content: [] };
  }), 'fixture-thread', fixtures.scope, fixturePath, fixtureConnectors);
  const result = await createReleaseEvaluator(fixtures.scope, transport)();
  assert.equal(result.verdict, 'Unknown');
  assert.ok(!result.citations.some((citation) => citation.source === 'linear'));
});

test('Linear text replies can use a short id if it agrees with any explicit identifier', async () => {
  const liveIssue = { id: fixtures.issue.identifier, uuid: '12345678-1234-4234-8234-123456789abc',
    team: 'Demo Team', teamId: fixtures.issue.teamId, status: 'Todo', assignee: 'Demo Owner' };
  for (const [issue, verdict] of [
    [liveIssue, 'Blocked'],
    [{ ...liveIssue, identifier: 'DEMO-18' }, 'Unknown'],
    [{ ...liveIssue, status: 'Backlog' }, 'Unknown'],
  ] as const) {
    const transport = createConnectorTransport(withCatalog(async (_, params) => {
      if (params.server === 'filesystem') return { content: [{ type: 'text', text: checklist }] };
      return { content: [{ type: 'text', text: JSON.stringify(issue) }] };
    }), 'fixture-thread', fixtures.scope, fixturePath, new Set(['filesystem', 'linear']));
    const result = await createReleaseEvaluator(fixtures.scope, transport)();
    assert.equal(result.verdict, verdict);
    assert.equal(result.citations.some(({ source }) => source === 'linear'), verdict === 'Blocked');
  }
});
