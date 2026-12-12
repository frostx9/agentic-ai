import { z } from 'zod';
import type { Evaluation } from './evaluate.ts';

const reasonText: Record<Evaluation['gaps'][number]['reason'], string> = {
  timeout: 'timed out', unavailable: 'unavailable', invalid_evidence: 'evidence could not be verified',
  invalid_policy: 'release policy could not be verified', scope_mismatch: 'source identity differs from the demo scope',
  head_changed: 'PR head changed during the check', incomplete_checks: 'the check snapshot is incomplete',
  missing_check: 'required check missing', wrong_sha: 'required check belongs to another commit',
  ambiguous_check: 'more than one run matches the required check', unmapped_check: 'check status has no policy mapping',
  pending: 'required check pending', unmapped_status: 'Linear workflow state has no policy mapping',
  invalid_owner: 'Linear owner could not be verified',
};

const source = z.enum(['filesystem', 'github', 'linear']);
export const reportSchema = z.strictObject({
  releaseId: z.string(),
  observedAt: z.iso.datetime(),
  verdict: z.enum(['Ready', 'Blocked', 'Unknown']),
  candidateSha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  gates: z.array(z.strictObject({
    source: z.enum(['github', 'linear']), label: z.string(), owner: z.string().optional(),
    state: z.enum(['passed', 'failed', 'pending', 'unverified', 'open', 'resolved']),
  })),
  gaps: z.array(z.strictObject({ source, gate: z.string().optional(), message: z.string() })),
  citations: z.array(z.strictObject({
    source, label: z.string(),
    href: z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/pull\/[1-9]\d*$/).optional(),
  })),
});

export function describeReport(result: Evaluation): z.infer<typeof reportSchema> {
  return {
    releaseId: result.releaseId,
    observedAt: result.observedAt,
    verdict: result.verdict,
    ...(result.candidateSha && { candidateSha: result.candidateSha }),
    gates: result.gates.map((gate) => ({
      source: gate.source,
      label: gate.source === 'github' ? `${gate.producer}/${gate.name}` : gate.issueId,
      state: gate.state,
      ...(gate.source === 'linear' && result.linearAssignee !== undefined && { owner: result.linearAssignee ?? 'Unassigned' }),
    })),
    gaps: result.gaps.map(({ source: origin, reason, gate }) => ({
      source: origin, ...(gate && { gate }), message: reasonText[reason],
    })),
    citations: result.citations.map((citation) => {
      if (citation.source === 'filesystem') return { source: citation.source, label: `${citation.path} § ${citation.section}` };
      if (citation.source === 'github') {
        return {
          source: citation.source, label: `${citation.owner}/${citation.repo} PR #${citation.pullNumber}`,
          href: `https://github.com/${citation.owner}/${citation.repo}/pull/${citation.pullNumber}`,
        };
      }
      return { source: citation.source, label: citation.issueId };
    }),
  };
}

export function renderReport(result: Evaluation): string {
  const report = describeReport(result);
  const lines = [`${report.verdict} · ${report.releaseId}`, `Observed ${report.observedAt}`];
  if (report.candidateSha) lines.push(`Candidate SHA ${report.candidateSha}`);

  for (const gate of report.gates) lines.push(`- ${gate.label} — ${gate.state}${gate.owner ? ` (${gate.owner})` : ''}`);
  for (const gap of report.gaps) lines.push(`- ${gap.source}${gap.gate ? ` ${gap.gate}` : ''} — ${gap.message}`);

  const citations = report.citations.map(({ label }) => label);
  if (citations.length) lines.push(`Sources · ${citations.join(' · ')}`);
  return lines.join('\n');
}
