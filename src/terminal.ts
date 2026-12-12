import { hasManagedAccount, openAppServer, startEvidenceThread } from './app-server.ts';
import { loadRuntimeConfig, prepareProfile, TerminalError } from './config.ts';
import type { RuntimeConfig } from './config.ts';
import { createConnectorTransport } from './connectors.ts';
import { createReleaseEvaluator } from './evaluate.ts';
import { renderReport } from './report.ts';

export async function evaluateTerminal({ filesystemOnly = false, checkAccount = false, runtimeConfig }: {
  filesystemOnly?: boolean; checkAccount?: boolean; runtimeConfig?: RuntimeConfig;
} = {}) {
  const config = runtimeConfig ?? await loadRuntimeConfig();
  const enabled = new Set<'filesystem' | 'github' | 'linear'>(['filesystem']);
  if (!filesystemOnly) {
    enabled.add('linear');
    enabled.add('github');
  }
  const app = await openAppServer(config, enabled);

  try {
    const threadId = await startEvidenceThread(app.client, app.cwd);
    const transport = createConnectorTransport(app.client, threadId, config.scope, config.checklistFile, enabled);
    const evaluation = await createReleaseEvaluator(config.scope, transport)();
    const managedAccount = checkAccount && await hasManagedAccount(app.client).catch(() => false);
    return { evaluation, managedAccount };
  } finally {
    await app.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--prepare') {
    const config = await loadRuntimeConfig();
    await prepareProfile(config);
    process.stdout.write('Prepared the dedicated read-only Codex profile.\n');
    return;
  }
  const filesystemOnly = args.length === 1 && args[0] === '--filesystem-only';
  if (args.length !== 0 && !filesystemOnly) throw new TerminalError('Usage: node src/terminal.ts [--prepare | --filesystem-only]');

  const result = await evaluateTerminal({ filesystemOnly });
  process.stdout.write(`${renderReport(result.evaluation)}\n`);
  if (filesystemOnly && !result.evaluation.citations.some(({ source }) => source === 'filesystem')) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof TerminalError ? error.message : 'Terminal proof could not start.'}\n`);
    process.exitCode = 1;
  }
}
