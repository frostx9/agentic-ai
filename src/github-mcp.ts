import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { loadGithubScope } from './config.ts';
import { checkHintsSchema, checkPageSchema, checkPageSize, checkRunSchema, commitSha, githubScopeSchema, pullSchema } from './evidence.ts';

const maxResponseBytes = 1_048_576;
const getPull = githubScopeSchema.extend({ method: z.literal('get') });
const getChecks = githubScopeSchema.extend({
  method: z.literal('get_check_runs'), headSha: commitSha, page: z.literal(1), perPage: z.literal(checkPageSize),
});
const requestSchema = z.discriminatedUnion('method', [getPull, getChecks]);

async function readGithubJson(url: URL, request: typeof fetch, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(4500);
  const response = await request(url, {
    method: 'GET',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('GitHub evidence is unavailable.');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxResponseBytes) {
        await reader.cancel();
        throw new Error('GitHub response is too large.');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }

  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

export function createGithubReader(configuredScope: unknown, request = fetch) {
  const scope = githubScopeSchema.parse(configuredScope);
  const repository = `${scope.owner}/${scope.repo}`;
  const repoApi = `https://api.github.com/repos/${repository}`;
  let observedHead: string | undefined;
  let latestPullLookup = 0;

  return async function read(input: unknown, signal?: AbortSignal) {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new Error('Invalid GitHub lookup arguments.');
    const args = parsed.data;
    if (args.owner !== scope.owner || args.repo !== scope.repo || args.pullNumber !== scope.pullNumber) {
      throw new Error('GitHub lookup is outside the configured PR scope.');
    }

    if (args.method === 'get') {
      const lookup = ++latestPullLookup;
      observedHead = undefined;
      const body = await readGithubJson(new URL(`${repoApi}/pulls/${scope.pullNumber}`), request, signal);
      const pull = pullSchema.parse(body);
      if (pull.number !== scope.pullNumber || pull.base.repo.full_name !== repository) {
        throw new Error('GitHub PR evidence is outside the configured scope.');
      }
      if (lookup === latestPullLookup) observedHead = pull.head.sha;
      return pull;
    }

    if (args.headSha !== observedHead) throw new Error('The requested candidate head has not been verified for the demo PR.');
    const url = new URL(`${repoApi}/commits/${args.headSha}/check-runs`);
    url.search = new URLSearchParams({ filter: 'all', per_page: String(args.perPage), page: String(args.page) }).toString();
    const page = checkPageSchema.parse(await readGithubJson(url, request, signal));
    return { total_count: page.total_count, check_runs: page.check_runs.map((row) => {
      const run = checkRunSchema.safeParse(row);
      return run.success ? run.data : checkHintsSchema.parse(row);
    }) };
  };
}

if (import.meta.main) {
  try {
    const read = createGithubReader(await loadGithubScope());
    const server = new McpServer({ name: 'release-readiness-github', version: '1.0.0' });
    server.registerTool('pull_request_read', {
      description: 'Read the public demo PR or its candidate-head checks.',
      inputSchema: githubScopeSchema.extend({
        method: z.enum(['get', 'get_check_runs']), headSha: commitSha.optional(),
        page: z.literal(1).optional(), perPage: z.literal(checkPageSize).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async (args, { signal }) => {
      try {
        const evidence = await read(args, signal);
        return { content: [{ type: 'text', text: JSON.stringify(evidence) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'GitHub evidence is unavailable.' }] };
      }
    });
    await server.connect(new StdioServerTransport());
  } catch {
    process.stderr.write('The GitHub MCP adapter could not start.\n');
    process.exitCode = 1;
  }
}
