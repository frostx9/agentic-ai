import { spawn } from 'node:child_process';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';

import { launchEnvironment, TerminalError, verifyProfile } from './config.ts';
import type { RuntimeConfig } from './config.ts';

export type RequestClient = {
  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
};

type AppServerClient = RequestClient & {
  notify(method: string): void;
  close(): void;
};

type PendingRequest = { resolve(value: unknown): void; reject(error: TerminalError): void };
const maxMessageBytes = 2 * 1024 * 1024;
const messageSchema = z.looseObject({
  id: z.union([z.number().int(), z.string().max(256)]).optional(),
  method: z.string().max(256).optional(),
});

export function createAppServerClient(input: Writable, output: Readable): AppServerClient {
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let closed: TerminalError | undefined;
  let frame = Buffer.alloc(0);

  function fail(message: string): void {
    if (closed) return;
    closed = new TerminalError(message);
    for (const request of pending.values()) request.reject(closed);
    frame = Buffer.alloc(0);
  }

  function write(message: object): void {
    input.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) fail('App Server input closed.');
    });
  }

  function dispatch(line: Buffer): void {
    if (line.length === 0) return;
    try {
      const message = messageSchema.parse(JSON.parse(line.toString('utf8')));
      const { id, method } = message;

      if (method !== undefined) {
        if (id !== undefined) write({ id, error: { code: -32601, message: 'Client request unsupported.' } });
        return;
      }
      if (typeof id !== 'number') return;
      const request = pending.get(id);
      if (!request) return;

      const hasError = Object.hasOwn(message, 'error');
      const hasResult = Object.hasOwn(message, 'result');
      if (hasError === hasResult) fail('App Server returned an invalid response.');
      else if (hasError) request.reject(new TerminalError('App Server rejected the request.'));
      else request.resolve(message.result);
    } catch {
      fail('App Server returned an invalid response.');
    }
  }

  output.on('data', (chunk: Buffer) => {
    let start = 0;
    while (!closed && start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (frame.length + end - start > maxMessageBytes) {
        fail('App Server returned an invalid response.');
        return;
      }
      frame = Buffer.concat([frame, chunk.subarray(start, end)]);
      if (newline === -1) return;

      dispatch(frame);
      frame = Buffer.alloc(0);
      start = end + 1;
    }
  });
  output.on('end', () => fail('App Server output closed.'));
  output.on('error', () => fail('App Server output closed.'));
  input.on('error', () => fail('App Server input closed.'));

  return {
    request(method, params, signal = AbortSignal.timeout(10_000)) {
      if (closed) return Promise.reject(closed);
      const timeout = new TerminalError('App Server request timed out.');
      if (signal.aborted) return Promise.reject(timeout);

      const id = nextId++;
      return new Promise((resolve, reject) => {
        const settle = () => {
          pending.delete(id);
          signal.removeEventListener('abort', abort);
        };
        const abort = () => {
          settle();
          reject(timeout);
        };

        pending.set(id, {
          resolve(value) { settle(); resolve(value); },
          reject(error) { settle(); reject(error); },
        });
        signal.addEventListener('abort', abort, { once: true });
        try {
          write({ id, method, params });
        } catch {
          fail('App Server input closed.');
        }
      });
    },
    notify(method) {
      if (closed) throw closed;
      write({ method });
    },
    close() {
      fail('App Server closed.');
      input.end();
    },
  };
}

export async function initializeAppServer(client: AppServerClient): Promise<void> {
  const reply = await client.request('initialize', {
    clientInfo: { name: 'release_readiness', title: 'Release Readiness Assistant', version: '0.1.0' },
    capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true },
  });
  if (!z.object({ userAgent: z.string().min(1) }).safeParse(reply).success) {
    throw new TerminalError('App Server did not acknowledge initialization.');
  }
  client.notify('initialized');
}

export async function openAppServer(config: RuntimeConfig, enabled: ReadonlySet<string>) {
  await verifyProfile(config);
  const cwd = await mkdtemp(join(tmpdir(), 'release-readiness-'));
  const argumentsList = ['app-server', '--listen', 'stdio://', '--strict-config'];
  for (const name of ['github', 'linear']) {
    if (!enabled.has(name)) argumentsList.push('-c', `mcp_servers.${name}.enabled=false`);
  }
  const child = spawn(config.codexExecutable, argumentsList, {
    cwd, env: launchEnvironment(config.codexHome), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const client = createAppServerClient(child.stdin, child.stdout);
  child.on('error', () => client.close());

  async function close() {
    client.close();
    const kill = setTimeout(() => child.kill(), 1000);
    try {
      await exited;
    } finally {
      clearTimeout(kill);
      await rmdir(cwd).catch(() => undefined);
    }
  }

  try {
    await initializeAppServer(client);
    return { client, cwd, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function hasManagedAccount(client: RequestClient): Promise<boolean> {
  const reply = await client.request('account/read', { refreshToken: false });
  return z.object({ account: z.object({ type: z.literal('chatgpt') }) }).safeParse(reply).success;
}

export async function startEvidenceThread(client: RequestClient, cwd: string): Promise<string> {
  const reply = await client.request('thread/start', {
    cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', serviceName: 'release_readiness',
  });
  const parsed = z.object({ thread: z.object({ id: z.string().min(1).max(200), ephemeral: z.literal(true) }) }).safeParse(reply);
  if (!parsed.success) throw new TerminalError('App Server did not start an ephemeral evidence thread.');
  return parsed.data.thread.id;
}
