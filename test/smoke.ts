import assert from 'node:assert/strict';

import { TerminalError } from '../src/config.ts';
import type { Evaluation } from '../src/evaluate.ts';
import { renderReport } from '../src/report.ts';
import { evaluateTerminal } from '../src/terminal.ts';

export function assertLiveSmoke(result: Evaluation): void {
  const checks = result.gates.filter(({ source }) => source === 'github');
  assert.ok(result.candidateSha && checks.length > 0 && checks.every(({ state }) => state === 'passed'),
    'Live smoke requires passing CI on the verified candidate head.');
  assert.ok(result.gates.some(({ source, state }) => source === 'linear' && state === 'open'),
    'Live smoke requires the configured Linear issue to be open.');
  assert.notEqual(result.linearAssignee, undefined, 'Live smoke requires a verified Linear owner field.');
  assert.equal(result.verdict, 'Blocked');
  assert.deepEqual(result.citations.map(({ source }) => source), ['filesystem', 'github', 'linear']);
}

async function smoke(): Promise<void> {
  if (!process.argv.includes('--live')) {
    process.stdout.write('Live smoke skipped. Run npm run smoke:live with the configured sample connectors.\n');
    return;
  }

  const result = await evaluateTerminal({ checkAccount: true });
  process.stdout.write(`${renderReport(result.evaluation)}\n`);
  if (!result.managedAccount) throw new TerminalError('Live smoke requires a Codex-managed ChatGPT session in the dedicated profile.');
  assertLiveSmoke(result.evaluation);
}

if (import.meta.main) {
  try {
    await smoke();
  } catch (error) {
    const message = error instanceof TerminalError || error instanceof assert.AssertionError
      ? error.message : 'Live smoke could not run.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
