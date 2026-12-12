import { z } from 'zod';

import { linearEndpoint, TerminalError } from './config.ts';
import { checkPageSize, checklistPath, commitSha, decodeToolReply, issueIdentifier } from './evidence.ts';
import type { Scope } from './evidence.ts';
import type { RequestClient } from './app-server.ts';
import type { ToolTransport } from './evaluate.ts';

const connectorTools = { filesystem: 'read_text_file', github: 'pull_request_read', linear: 'get_issue' } as const;
type Connector = keyof typeof connectorTools;
const issues = z.object({
  identifier: issueIdentifier.optional(),
  id: z.string().optional(),
  teamId: z.string().optional(),
  team: z.union([z.string(), z.object({ id: z.string() })]).optional(),
  status: z.union([z.string(), z.object({ name: z.string() })]),
  assignee: z.unknown().optional(),
});
const toolResult = z.object({ isError: z.boolean().optional(), content: z.array(z.unknown()).max(1).optional(), structuredContent: z.unknown().optional() });
const catalog = z.object({ data: z.array(z.object({
  name: z.string(),
  httpOrigin: z.string().nullable(),
  tools: z.record(z.string(), z.object({ annotations: z.object({ readOnlyHint: z.boolean().optional() }).nullish() })),
})) });

function normalizeLinearIssue(value: unknown): unknown {
  const parsed = issues.safeParse(value);
  if (!parsed.success) return undefined;

  const { identifier, id, teamId, team, status, assignee } = parsed.data;
  const shortId = issueIdentifier.safeParse(id).data;
  if (identifier && shortId && identifier !== shortId) return undefined;

  const resolvedIdentifier = identifier ?? shortId;
  if (resolvedIdentifier === undefined) return undefined;
  const nestedTeam = typeof team === 'object' ? team.id : undefined;
  if (teamId && nestedTeam && teamId !== nestedTeam) return undefined;
  const owner = z.object({ name: z.string() }).safeParse(assignee);
  return {
    identifier: resolvedIdentifier, teamId: teamId ?? nestedTeam, status: typeof status === 'string' ? status : status.name,
    assignee: owner.success ? owner.data.name : assignee,
  };
}

function linearReply(value: unknown): unknown {
  const reply = toolResult.safeParse(value);
  if (!reply.success || reply.data.isError || reply.data.structuredContent === undefined) {
    const decoded = decodeToolReply(value, 'json');
    if (!decoded.ok) return value;
    const normalized = normalizeLinearIssue(decoded.value);
    return { content: [{ type: 'text', text: JSON.stringify(normalized ?? null) }] };
  }

  const normalized = normalizeLinearIssue(reply.data.structuredContent);
  const text = JSON.stringify(normalized ?? null);
  if (reply.data.content?.length) {
    const decoded = decodeToolReply(value, 'json');
    if (!decoded.ok || JSON.stringify(normalizeLinearIssue(decoded.value) ?? null) !== text) return null;
  }
  return { content: [{ type: 'text', text }] };
}

async function verifyConnector(client: RequestClient, threadId: string, name: Connector, signal: AbortSignal) {
  const reply = await client.request('mcpServerStatus/list', { threadId, serverName: name, detail: 'toolsAndAuthOnly' }, signal);
  const parsed = catalog.safeParse(reply);
  const entry = parsed.success && parsed.data.data.length === 1 ? parsed.data.data[0] : undefined;
  if (!entry || entry.name !== name || Object.keys(entry.tools).length !== 1) return false;

  const origin = name === 'linear' ? new URL(linearEndpoint).origin : null;
  const tool = entry.tools[connectorTools[name]];
  return entry.httpOrigin === origin && !!tool && tool.annotations?.readOnlyHint !== false &&
    (name === 'linear' || tool.annotations?.readOnlyHint === true);
}

export function createConnectorTransport(client: RequestClient, threadId: string, scope: Scope, checklistFile: string,
  enabled: ReadonlySet<Connector>): ToolTransport {
  const verified = new Set<Connector>();
  return {
    async call(request, signal) {
      if (request.tool !== connectorTools[request.server]) throw new TerminalError('Tool is outside the demo scope.');
      let args: Record<string, unknown>;
      if (request.server === 'filesystem' && request.arguments.path === checklistPath) {
        args = { path: checklistFile };
      } else if (request.server === 'linear' && request.arguments.id === scope.linear.issueId) {
        args = { id: scope.linear.issueId };
      } else if (request.server === 'github' && request.arguments.owner === scope.github.owner &&
          request.arguments.repo === scope.github.repo && request.arguments.pullNumber === scope.github.pullNumber &&
          (request.arguments.method === 'get' || request.arguments.method === 'get_check_runs')) {
        args = { ...scope.github, method: request.arguments.method };
        if (request.arguments.method === 'get_check_runs') {
          const { headSha } = request.arguments;
          if (!commitSha.safeParse(headSha).success) throw new TerminalError('Invalid GitHub candidate head.');
          Object.assign(args, { headSha, page: 1, perPage: checkPageSize });
        }
      } else {
        throw new TerminalError('Tool arguments are outside the demo scope.');
      }

      if (!enabled.has(request.server)) return { isError: true, content: [] };
      if (!verified.has(request.server)) {
        if (!await verifyConnector(client, threadId, request.server, signal)) return { isError: true, content: [] };
        verified.add(request.server);
      }
      const reply = await client.request('mcpServer/tool/call', {
        threadId, server: request.server, tool: connectorTools[request.server], arguments: args,
      }, signal);
      return request.server === 'linear' ? linearReply(reply) : reply;
    },
  };
}
