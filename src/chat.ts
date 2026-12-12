import { z } from 'zod';
import { reportSchema } from './report.ts';

export const maxQuestionLength = 600;
const requestId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const view = z.enum(['summary', 'blockers', 'checks']);

export const chatRequest = z.strictObject({ requestId, question: z.string().trim().min(1).max(maxQuestionLength) });
export const chatResponse = z.strictObject({ requestId, view, report: reportSchema });
export type ChatResponse = z.infer<typeof chatResponse>;

export function selectView(question: string): z.infer<typeof view> {
  const release = /\b(release|readiness)\b/i.test(question);
  if ((release && /\b(blockers?|blocking|blocked)\b/i.test(question)) || /^(?:(?:show|list|find|any) (?:the )?)?blockers?[.!?]?$/i.test(question)) {
    return 'blockers';
  }
  if (/\b(?:ci|github)\b/i.test(question) || /\b(?:required|pending|failed|passing|release) checks?\b/i.test(question) ||
      /\bchecks?\b.*\b(?:pending|failed|passing|required)\b/i.test(question) || /^(?:(?:show|list|review) (?:the )?)?checks[.!?]?$/i.test(question)) {
    return 'checks';
  }
  return 'summary';
}
