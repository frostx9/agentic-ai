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

export function renderReport(result: Evaluation): string {
  const lines = [`${result.verdict} · ${result.releaseId}`, `Observed ${result.observedAt}`];
  if (result.candidateSha) lines.push(`Candidate SHA ${result.candidateSha}`);

  for (const gate of result.gates) {
    const subject = gate.source === 'github' ? `${gate.producer}/${gate.name}` : gate.issueId;
    const owner = gate.source === 'linear' && result.linearAssignee !== undefined
      ? ` (${result.linearAssignee ?? 'Unassigned'})` : '';
    lines.push(`- ${subject} — ${gate.state}${owner}`);
  }
  for (const gap of result.gaps) {
    lines.push(`- ${gap.source}${gap.gate ? ` ${gap.gate}` : ''} — ${reasonText[gap.reason]}`);
  }

  const citations = result.citations.map((citation) => {
    if (citation.source === 'filesystem') return `${citation.path} § ${citation.section}`;
    if (citation.source === 'github') return `${citation.owner}/${citation.repo} PR #${citation.pullNumber}`;
    return citation.issueId;
  });
  if (citations.length) lines.push(`Sources · ${citations.join(' · ')}`);
  return lines.join('\n');
}
