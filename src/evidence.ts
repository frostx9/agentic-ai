import { createHash } from 'node:crypto';
import { z } from 'zod';

export const checklistPath = 'demo-docs/release-checklist.md';
export const checklistSection = 'Release gates';
export const checkPageSize = 100;
const maxPolicyBytes = 32_768;
const maxReplyTextBytes = 1_048_576;

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const issueIdentifier = z.string().regex(/^[A-Z][A-Z0-9]{0,19}-[1-9][0-9]{0,8}$/);
const safeLabel = z.string().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
  .refine((value) => value.trim().length > 0);
const positiveInteger = z.number().int().positive();
export const commitSha = z.string().regex(/^[a-f0-9]{40}$/i).transform((value) => value.toLowerCase());
export const githubScopeSchema = z.strictObject({ owner: identifier, repo: identifier, pullNumber: positiveInteger });

const scopeSchema = z.strictObject({
  releaseId: identifier,
  github: githubScopeSchema,
  linear: z.strictObject({ teamId: identifier, issueId: issueIdentifier }),
});

const checkIdentitySchema = z.strictObject({ name: safeLabel, producer: identifier });
const policySchema = scopeSchema.extend({
  requiredChecks: z.array(checkIdentitySchema).min(1).max(25),
  failureConclusions: z.array(z.enum(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'])).min(1).max(6),
  openStates: z.array(safeLabel).min(1).max(25),
  resolvedStates: z.array(safeLabel).min(1).max(25),
}).refine((policy) => {
  const checkKeys = policy.requiredChecks.map(({ name, producer }) => `${producer}/${name}`);
  const states = [...policy.openStates, ...policy.resolvedStates];
  return new Set(checkKeys).size === checkKeys.length && new Set(states).size === states.length;
});

const toolReplySchema = z.object({
  isError: z.boolean().optional(),
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]),
});

export const pullSchema = z.object({
  number: positiveInteger,
  base: z.object({ repo: z.object({ full_name: z.string().max(161) }) }),
  head: z.object({ sha: commitSha }),
});

export const checkRunSchema = z.object({
  name: safeLabel,
  app: z.object({ slug: identifier }),
  id: positiveInteger,
  head_sha: commitSha,
  status: z.string().max(40),
  conclusion: z.string().max(40).nullable(),
});

// Partial identity limits which required gates a malformed row could affect.
export const checkHintsSchema = checkRunSchema.pick({ name: true, app: true, id: true }).extend({
  name: safeLabel.optional().catch(undefined),
  app: checkRunSchema.shape.app.optional().catch(undefined),
  id: positiveInteger.optional().catch(undefined),
}).catch({});

export const checkPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(z.unknown()).max(checkPageSize),
});

export const issueSchema = z.object({ identifier: issueIdentifier, teamId: identifier, status: safeLabel });
export const issueOwnerSchema = z.object({ assignee: safeLabel.nullable() });

export type Scope = z.infer<typeof scopeSchema>;
export type Policy = z.infer<typeof policySchema>;
type CheckIdentity = z.infer<typeof checkIdentitySchema>;

export type LookupFailure = 'timeout' | 'unavailable' | 'invalid_evidence';
export type LookupResult<T> = { ok: true; value: T } | { ok: false; reason: LookupFailure };

export function parseScope(value: unknown): Scope {
  const scope = scopeSchema.safeParse(value);
  if (!scope.success) throw new Error('Invalid demo release scope.');
  return scope.data;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function decodeToolReply(reply: unknown, format: 'text' | 'json'): LookupResult<unknown> {
  if (typeof reply === 'object' && reply !== null && 'isError' in reply && reply.isError === true) {
    return { ok: false, reason: 'unavailable' };
  }

  const parsed = toolReplySchema.safeParse(reply);
  if (!parsed.success) return { ok: false, reason: 'invalid_evidence' };
  const { text } = parsed.data.content[0];
  if (Buffer.byteLength(text) > maxReplyTextBytes) return { ok: false, reason: 'invalid_evidence' };
  if (format === 'text') return { ok: true, value: text };

  const value = parseJson(text);
  return value === undefined ? { ok: false, reason: 'invalid_evidence' } : { ok: true, value };
}

function policyBlock(text: string): string | undefined {
  let inReleaseSection = false;
  let sectionSeen = false;
  let fence: { marker: string; width: number; policy: boolean } | undefined;
  let policyLines: string[] | undefined;

  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const fenceText = marker?.[1];
    const info = marker?.[2]?.trim();
    if (fence) {
      if (fenceText?.startsWith(fence.marker) && fenceText.length >= fence.width && info === '') {
        fence = undefined;
      } else if (fence.policy) {
        policyLines?.push(line);
      }
      continue;
    }

    if (fenceText) {
      const policy = inReleaseSection && info === 'release-policy';
      if (policy) {
        if (policyLines) return undefined;
        policyLines = [];
      }
      fence = { marker: fenceText.charAt(0), width: fenceText.length, policy };
    } else if (/^ {0,3}#{1,2}[ \t]+/.test(line)) {
      inReleaseSection = line.trim() === `## ${checklistSection}`;
      if (inReleaseSection) {
        if (sectionSeen) return undefined;
        sectionSeen = true;
      }
    }
  }

  return fence?.policy ? undefined : policyLines?.join('\n');
}

export function readPolicy(text: unknown, scope: Scope): { policy: Policy; digest: string } | undefined {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxPolicyBytes) return undefined;
  const json = policyBlock(text);
  if (json === undefined) return undefined;

  const parsed = policySchema.safeParse(parseJson(json));
  if (!parsed.success) return undefined;
  const policy = parsed.data;
  if (policy.releaseId !== scope.releaseId || policy.github.owner !== scope.github.owner ||
      policy.github.repo !== scope.github.repo || policy.github.pullNumber !== scope.github.pullNumber ||
      policy.linear.teamId !== scope.linear.teamId || policy.linear.issueId !== scope.linear.issueId) {
    return undefined;
  }

  return { policy, digest: createHash('sha256').update(json).digest('hex') };
}

export function classifyCheck(check: z.infer<typeof checkRunSchema>, policy: Policy) {
  if (check.status === 'completed' && check.conclusion === 'success') return 'passed';
  if (check.status === 'completed' && policy.failureConclusions.some((failure) => failure === check.conclusion)) return 'failed';
  if ((check.status === 'queued' || check.status === 'in_progress') && check.conclusion === null) return 'pending';
  return 'unverified';
}

export function checkKey({ producer, name }: CheckIdentity): string {
  return `${producer}/${name}`;
}
