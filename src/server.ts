import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chatRequest, chatResponse, selectView } from './chat.ts';
import { loadRuntimeConfig, TerminalError, verifyProfile } from './config.ts';
import type { Evaluation } from './evaluate.ts';
import { describeReport } from './report.ts';
import { evaluateTerminal } from './terminal.ts';

const loopback = '127.0.0.1';
const maxBodyBytes = 4096;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sessionMarker = '__RELEASE_SESSION__';
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const assetTypes = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' } as const;
const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

async function loadClient(session: string) {
  const html = await readFile(join(dist, 'index.html'), 'utf8');
  if (!html.includes(sessionMarker)) throw new TerminalError('Run npm run build to prepare the chat UI.');

  const assetDir = join(dist, 'assets');
  const assets = new Map<string, { content: Buffer; type: string }>();
  for (const entry of await readdir(assetDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[\w.-]+\.(js|css)$/.test(entry.name)) continue;
    const extension = entry.name.endsWith('.js') ? '.js' : '.css';
    assets.set(`/assets/${entry.name}`, { content: await readFile(join(assetDir, entry.name)), type: assetTypes[extension] });
  }
  return { html: html.replace(sessionMarker, session), assets };
}

function sendJson(response: ServerResponse, status: number, payload: object): void {
  if (response.destroyed || response.writableEnded) return;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  if (status >= 400) response.setHeader('Connection', 'close');
  response.writeHead(status).end(JSON.stringify(payload));
}

async function readChatRequest(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0]?.toLowerCase() !== 'application/json') {
    return { ok: false, status: 415, message: 'Send a JSON chat request.' } as const;
  }

  const tooLarge = { ok: false, status: 413, message: 'The chat request is too large.' } as const;
  if (Number(request.headers['content-length']) > maxBodyBytes) return tooLarge;

  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) break;
    length += chunk.length;
    if (length > maxBodyBytes) return tooLarge;
    chunks.push(chunk);
  }

  try {
    const parsed = chatRequest.safeParse(JSON.parse(utf8.decode(Buffer.concat(chunks, length))));
    if (parsed.success) return { ok: true, value: parsed.data } as const;
  } catch {
    // The body stays private, including malformed values.
  }
  return { ok: false, status: 400, message: 'Enter a valid release readiness question.' } as const;
}

export async function startChatServer({ evaluate, port = 4173 }: { evaluate: () => Promise<Evaluation>; port?: number }) {
  const session = randomBytes(32).toString('hex');
  const sessionBytes = Buffer.from(session);
  const { html, assets } = await loadClient(session);
  let pending: Promise<Evaluation> | undefined;
  let authority = '';
  let origin = '';

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    for (const [header, value] of Object.entries(securityHeaders)) response.setHeader(header, value);
    if (request.headersDistinct.host?.length !== 1 || request.headers.host !== authority || request.headers['sec-fetch-site'] === 'cross-site') {
      sendJson(response, 403, { message: 'This request could not be verified.' });
      return;
    }

    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
      return;
    }
    const asset = request.method === 'GET' && request.url ? assets.get(request.url) : undefined;
    if (asset) {
      response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'public, max-age=31536000, immutable' }).end(asset.content);
      return;
    }
    if (request.method !== 'POST' || request.url !== '/api/chat') {
      sendJson(response, 404, { message: 'Route not found.' });
      return;
    }

    const token = request.headers['x-release-session'];
    if (request.headersDistinct.origin?.length !== 1 || request.headers.origin !== origin ||
        typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(token), sessionBytes)) {
      sendJson(response, 403, { message: 'This request could not be verified.' });
      return;
    }

    const body = await readChatRequest(request);
    if (!body.ok) {
      sendJson(response, body.status, { message: body.message });
      return;
    }

    pending ??= Promise.resolve().then(evaluate).finally(() => { pending = undefined; });
    const report = describeReport(await pending);
    const data = chatResponse.parse({ requestId: body.value.requestId, view: selectView(body.value.question), report });
    sendJson(response, 200, data);
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000 }, (request, response) => {
    void handle(request, response).catch(() => sendJson(response, 503, { message: 'The release evidence could not be loaded. Try again.' }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Unexpected loopback listener address.');
      authority = `${loopback}:${address.port}`;
      origin = `http://${authority}`;
      resolve();
    });
  });

  return { origin, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

if (import.meta.main) {
  try {
    const runtimeConfig = await loadRuntimeConfig();
    await verifyProfile(runtimeConfig);
    const server = await startChatServer({ evaluate: async () => (await evaluateTerminal({ runtimeConfig })).evaluation });
    process.stdout.write(`Release Readiness is running at ${server.origin}\n`);
  } catch (error) {
    const message = error instanceof TerminalError ? error.message : 'The loopback chat could not start. Build the UI and check that port 4173 is free.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
