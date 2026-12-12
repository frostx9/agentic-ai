import {
  checkHintsSchema, checkKey, checkPageSchema, checkPageSize, checkRunSchema, checklistPath,
  checklistSection, classifyCheck, decodeToolReply, issueOwnerSchema, issueSchema, parseScope, pullSchema, readPolicy,
} from './evidence.ts';
import type { LookupFailure, LookupResult, Policy, Scope } from './evidence.ts';

type GithubArguments = Scope['github'] & (
  { method: 'get' } | { method: 'get_check_runs'; headSha: string; page: 1; perPage: typeof checkPageSize }
);

export type ToolCall =
  | { server: 'filesystem'; tool: 'read_text_file'; arguments: { path: typeof checklistPath } }
  | { server: 'github'; tool: 'pull_request_read'; arguments: GithubArguments }
  | { server: 'linear'; tool: 'get_issue'; arguments: { id: string } };

export interface ToolTransport {
  call(request: ToolCall, signal: AbortSignal): Promise<unknown>;
}

type Source = ToolCall['server'];
type Reason = LookupFailure | 'invalid_policy' | 'scope_mismatch' | 'head_changed' | 'incomplete_checks' |
  'missing_check' | 'wrong_sha' | 'ambiguous_check' | 'unmapped_check' | 'pending' | 'unmapped_status' | 'invalid_owner';

type Gap = Readonly<{ source: Source; reason: Reason; gate?: string }>;
type Gate = Readonly<
  | { source: 'github'; name: string; producer: string; state: 'passed' | 'pending' | 'failed' | 'unverified' }
  | { source: 'linear'; issueId: string; state: 'open' | 'resolved' | 'unverified' }
>;

type Citation = Readonly<
  | { source: 'filesystem'; path: typeof checklistPath; section: typeof checklistSection }
  | ({ source: 'github' } & Scope['github'])
  | ({ source: 'linear' } & Scope['linear'])
>;

type Observation = {
  gates: Gate[];
  gaps: Gap[];
  citation?: Citation;
  candidateSha?: string;
  linearAssignee?: string | null;
};

export type Evaluation = Readonly<{
  releaseId: string;
  observedAt: string;
  verdict: 'Ready' | 'Blocked' | 'Unknown';
  policyDigest?: string;
  candidateSha?: string;
  linearAssignee?: string | null;
  gates: readonly Gate[];
  gaps: readonly Gap[];
  citations: readonly Citation[];
}>;

type Timeouts = { lookupTimeoutMs: number; evaluationTimeoutMs: number };
type Lookup = (request: ToolCall) => Promise<LookupResult<unknown>>;

async function readTool(transport: ToolTransport, request: ToolCall, timeoutMs: number): Promise<LookupResult<unknown>> {
  if (timeoutMs <= 0) return { ok: false, reason: 'timeout' };

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<LookupResult<unknown>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, reason: 'timeout' });
      controller.abort();
    }, timeoutMs);
  });
  const call = async (): Promise<LookupResult<unknown>> => {
    try {
      const reply = await transport.call(request, controller.signal);
      return decodeToolReply(reply, request.server === 'filesystem' ? 'text' : 'json');
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  };

  try {
    return await Promise.race([deadline, call()]);
  } finally {
    clearTimeout(timer);
  }
}

function readGithub(args: GithubArguments, lookup: Lookup) {
  return lookup({ server: 'github', tool: 'pull_request_read', arguments: args });
}

function candidateHead(value: unknown, github: Scope['github']) {
  const pull = pullSchema.safeParse(value);
  if (!pull.success) return { ok: false, reason: 'invalid_evidence' } as const;
  if (pull.data.number !== github.pullNumber || pull.data.base.repo.full_name !== `${github.owner}/${github.repo}`) {
    return { ok: false, reason: 'scope_mismatch' } as const;
  }
  return { ok: true, sha: pull.data.head.sha } as const;
}

function assessChecks(value: unknown, policy: Policy, candidateSha: string, citation: Citation): Observation {
  const page = checkPageSchema.safeParse(value);
  if (!page.success) return githubGap(policy, 'invalid_evidence', citation, candidateSha);
  // This single-repo demo reads one bounded page. A partial snapshot cannot settle rerun ambiguity.
  if (page.data.total_count !== page.data.check_runs.length) {
    return githubGap(policy, 'incomplete_checks', citation, candidateSha);
  }

  const rows = page.data.check_runs.map((run) => ({ hints: checkHintsSchema.parse(run), run }));
  const seenIds = new Set<number>();
  const duplicateIds = new Set<number>();
  for (const { hints: { id } } of rows) {
    if (id === undefined) continue;
    if (seenIds.has(id)) duplicateIds.add(id);
    seenIds.add(id);
  }

  const gaps: Gap[] = [];
  const gates = policy.requiredChecks.map((check): Gate => {
    const key = checkKey(check);
    const matches = rows.filter(({ hints }) =>
      (hints.name === undefined || hints.name === check.name) &&
      (hints.app === undefined || hints.app.slug === check.producer));
    const parsed = matches.map(({ run }) => checkRunSchema.safeParse(run));
    const onHead = parsed.flatMap((run) => run.success && run.data.head_sha === candidateSha ? [run.data] : []);
    const [candidate] = onHead;
    const unverified = (reason: Reason): Gate => {
      gaps.push({ source: 'github', reason, gate: key });
      return { source: 'github', ...check, state: 'unverified' };
    };

    if (parsed.some((run) => !run.success || duplicateIds.has(run.data.id))) return unverified('invalid_evidence');
    if (!candidate) return unverified(matches.length === 0 ? 'missing_check' : 'wrong_sha');
    if (onHead.length > 1) return unverified('ambiguous_check');

    const state = classifyCheck(candidate, policy);
    if (state === 'unverified') return unverified('unmapped_check');
    if (state === 'pending') gaps.push({ source: 'github', reason: 'pending', gate: key });
    return { source: 'github', ...check, state };
  });

  return { gates, gaps, citation, candidateSha };
}

function githubGap(policy: Policy, reason: Reason, citation?: Citation, sha?: string): Observation {
  return {
    gates: policy.requiredChecks.map((check) => ({ source: 'github', ...check, state: 'unverified' })),
    gaps: [{ source: 'github', reason }],
    ...(citation && { citation }),
    ...(sha && { candidateSha: sha }),
  };
}

async function observeGithub(policy: Policy, lookup: Lookup): Promise<Observation> {
  const { github } = policy;
  const initial = await readGithub({ ...github, method: 'get' }, lookup);
  if (!initial.ok) return githubGap(policy, initial.reason);
  const head = candidateHead(initial.value, github);
  if (!head.ok) return githubGap(policy, head.reason);

  const citation = { source: 'github', ...github } as const;
  const checks = await readGithub({ ...github, method: 'get_check_runs', headSha: head.sha, page: 1, perPage: checkPageSize }, lookup);
  if (!checks.ok) return githubGap(policy, checks.reason, citation, head.sha);

  const final = await readGithub({ ...github, method: 'get' }, lookup);
  if (!final.ok) return githubGap(policy, final.reason, citation);
  const finalHead = candidateHead(final.value, github);
  if (!finalHead.ok) return githubGap(policy, finalHead.reason, citation);
  if (finalHead.sha !== head.sha) return githubGap(policy, 'head_changed', citation);
  return assessChecks(checks.value, policy, head.sha, citation);
}

async function observeLinear(policy: Policy, lookup: Lookup): Promise<Observation> {
  const { linear } = policy;
  const baseGate = { source: 'linear', issueId: linear.issueId } as const;
  const unverified = (reason: Reason): Observation => ({
    gates: [{ ...baseGate, state: 'unverified' }], gaps: [{ source: 'linear', reason }],
  });

  const response = await lookup({ server: 'linear', tool: 'get_issue', arguments: { id: linear.issueId } });
  if (!response.ok) return unverified(response.reason);
  const issue = issueSchema.safeParse(response.value);
  if (!issue.success) return unverified('invalid_evidence');
  if (issue.data.identifier !== linear.issueId || issue.data.teamId !== linear.teamId) return unverified('scope_mismatch');

  const { status } = issue.data;
  const state = policy.openStates.includes(status) ? 'open' : policy.resolvedStates.includes(status) ? 'resolved' : 'unverified';
  if (state === 'unverified') return unverified('unmapped_status');
  const owner = issueOwnerSchema.safeParse(response.value);
  return {
    gates: [{ ...baseGate, state }],
    gaps: owner.success ? [] : [{ source: 'linear', reason: 'invalid_owner' }],
    citation: { source: 'linear', ...linear },
    ...(owner.success && { linearAssignee: owner.data.assignee }),
  };
}

function buildRecord(releaseId: string, gates: Gate[], gaps: Gap[], citations: Citation[],
  details: Pick<Evaluation, 'policyDigest' | 'candidateSha' | 'linearAssignee'> = {}): Evaluation {
  const blocked = gates.some((gate) => gate.state === 'failed' || gate.state === 'open');
  const confirmed = gates.length > 0 && gates.every((gate) => gate.state === 'passed' || gate.state === 'resolved');
  return Object.freeze({
    releaseId,
    observedAt: new Date().toISOString(),
    verdict: blocked ? 'Blocked' : confirmed && gaps.length === 0 ? 'Ready' : 'Unknown',
    ...details,
    gates: Object.freeze(gates.map((gate) => Object.freeze(gate))),
    gaps: Object.freeze(gaps.map((gap) => Object.freeze(gap))),
    citations: Object.freeze(citations.map((citation) => Object.freeze(citation))),
  });
}

export function createReleaseEvaluator(config: unknown, transport: ToolTransport, timeouts: Timeouts = {
  lookupTimeoutMs: 5_000, evaluationTimeoutMs: 20_000,
}): () => Promise<Evaluation> {
  const scope = parseScope(config);
  const { lookupTimeoutMs, evaluationTimeoutMs } = timeouts;
  if ([lookupTimeoutMs, evaluationTimeoutMs].some((ms) => !Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647)) {
    throw new Error('Invalid evaluation timeout.');
  }

  async function evaluate(): Promise<Evaluation> {
    const expiresAt = performance.now() + evaluationTimeoutMs;
    const lookup: Lookup = (request) => readTool(transport, request,
      Math.min(lookupTimeoutMs, expiresAt - performance.now()));
    const response = await lookup({ server: 'filesystem', tool: 'read_text_file', arguments: { path: checklistPath } });
    const parsed = response.ok ? readPolicy(response.value, scope) : undefined;
    if (!parsed) {
      const reason = response.ok ? 'invalid_policy' : response.reason;
      return buildRecord(scope.releaseId, [], [{ source: 'filesystem', reason }], []);
    }

    const [github, linear] = await Promise.all([observeGithub(parsed.policy, lookup), observeLinear(parsed.policy, lookup)]);
    const citations: Citation[] = [{ source: 'filesystem', path: checklistPath, section: checklistSection }];
    if (github.citation) citations.push(github.citation);
    if (linear.citation) citations.push(linear.citation);

    return buildRecord(scope.releaseId, [...github.gates, ...linear.gates], [...github.gaps, ...linear.gaps], citations, {
      policyDigest: parsed.digest,
      ...(github.candidateSha && { candidateSha: github.candidateSha }),
      ...(linear.linearAssignee !== undefined && { linearAssignee: linear.linearAssignee }),
    });
  }

  let active: Promise<Evaluation> | undefined;
  return () => {
    active ??= evaluate().finally(() => { active = undefined; });
    return active;
  };
}
