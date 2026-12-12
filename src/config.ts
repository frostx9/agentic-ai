import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { checklistPath, parseScope } from './evidence.ts';
import type { Scope } from './evidence.ts';

export const codexVersion = '0.173.0';
export const filesystemVersion = '2.4.1';
export const linearEndpoint = 'https://mcp.linear.app/mcp/readonly';
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const legacyGithubProfile = [
  'url = "https://api.githubcopilot.com/mcp/"',
  'bearer_token_env_var = "RELEASE_READINESS_GITHUB_READ_TOKEN"',
  'http_headers = { "X-MCP-Readonly" = "true", "X-MCP-Tools" = "pull_request_read" }',
].join('\n');

const localConfig = z.strictObject({
  scope: z.unknown(),
  codexExecutable: z.string().min(1).max(1024),
  filesystemNodeExecutable: z.string().min(1).max(1024),
});

export type RuntimeConfig = Readonly<{
  scope: Scope;
  codexExecutable: string;
  codexHome: string;
  checklistFile: string;
  profile: string;
  legacyProfile: string;
}>;

export class TerminalError extends Error {}

export function launchEnvironment(codexHome?: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  if (codexHome) environment.CODEX_HOME = codexHome;
  return environment;
}

function verifyVersion(executable: string, expected: RegExp, label: string): void {
  try {
    const version = execFileSync(executable, ['--version'], {
      encoding: 'utf8', env: launchEnvironment(), timeout: 5000, maxBuffer: 4096,
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (expected.test(version.trim())) return;
  } catch {
    // Command output may contain local paths or diagnostics.
  }
  throw new TerminalError(`${label} version could not be verified.`);
}

async function nativeExecutable(path: string, name: string): Promise<string> {
  if (!isAbsolute(path) || !path.toLowerCase().endsWith(`\\${name}.exe`)) {
    throw new TerminalError(`Specify the absolute path to the native ${name}.exe in config/demo.local.json.`);
  }
  const canonical = await realpath(path);
  if (!(await lstat(canonical)).isFile()) throw new TerminalError(`The configured ${name}.exe is unavailable.`);
  return canonical;
}

function profileText(filesystemNode: string, filesystemEntry: string, fixtureRoot: string, githubProfile: string): string {
  return [
    'cli_auth_credentials_store = "keyring"',
    'mcp_oauth_credentials_store = "keyring"',
    'forced_login_method = "chatgpt"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'web_search = "disabled"',
    '[analytics]',
    'enabled = false',
    '[mcp_servers.filesystem]',
    `command = ${JSON.stringify(filesystemNode)}`,
    `args = ${JSON.stringify([filesystemEntry, '--read-only', '--confine-roots', fixtureRoot])}`,
    'enabled_tools = ["read_text_file"]',
    'startup_timeout_sec = 10',
    'tool_timeout_sec = 5',
    '[mcp_servers.github]',
    githubProfile,
    'enabled_tools = ["pull_request_read"]',
    'startup_timeout_sec = 10',
    'tool_timeout_sec = 5',
    '[mcp_servers.linear]',
    `url = ${JSON.stringify(linearEndpoint)}`,
    'enabled_tools = ["get_issue"]',
    'startup_timeout_sec = 10',
    'tool_timeout_sec = 5',
    '',
  ].join('\n');
}

async function readLocalConfig() {
  const configPath = join(projectRoot, 'config', 'demo.local.json');
  let input: unknown;
  try {
    const metadata = await lstat(configPath);
    if (!metadata.isFile() || metadata.size > 8192) throw new Error('Invalid config file');
    input = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new TerminalError('Create config/demo.local.json from the example with your sample source IDs and native executable paths.');
  }
  const parsed = localConfig.safeParse(input);
  if (!parsed.success) throw new TerminalError('Invalid demo configuration.');
  return { ...parsed.data, scope: parseScope(parsed.data.scope) };
}

export async function loadGithubScope(): Promise<Scope['github']> {
  return (await readLocalConfig()).scope.github;
}

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const local = await readLocalConfig();

  const root = await realpath(projectRoot);
  const fixtureRoot = join(root, 'demo-docs');
  const checklistFile = resolve(root, checklistPath);
  if (!(await lstat(fixtureRoot)).isDirectory() || await realpath(fixtureRoot) !== fixtureRoot ||
      !(await lstat(checklistFile)).isFile() || await realpath(checklistFile) !== checklistFile) {
    throw new TerminalError('The checklist and its directory must be ordinary paths under the local fixture root.');
  }

  const codexExecutable = await nativeExecutable(local.codexExecutable, 'codex');
  const filesystemNode = await nativeExecutable(local.filesystemNodeExecutable, 'node');
  verifyVersion(codexExecutable, /^codex-cli 0\.173\.0$/, `Codex ${codexVersion}`);
  verifyVersion(filesystemNode, /^v24\.\d+\.\d+$/, 'Node.js 24 for filesystem MCP');

  const stateRoot = join(root, '.release-readiness');
  const filesystemPackage = join(stateRoot, 'runtime', 'node_modules', '@modelcontextprotocol', 'server-filesystem');
  const filesystemEntry = join(filesystemPackage, 'dist', 'index.js');
  try {
    const metadata = z.object({ name: z.literal('@modelcontextprotocol/server-filesystem'), version: z.literal(filesystemVersion) });
    metadata.parse(JSON.parse(await readFile(join(filesystemPackage, 'package.json'), 'utf8')));
    if (!(await lstat(filesystemEntry)).isFile() || await realpath(filesystemEntry) !== filesystemEntry) {
      throw new Error('Invalid entry point');
    }
  } catch {
    throw new TerminalError(`Install filesystem MCP ${filesystemVersion} in .release-readiness/runtime using Node.js 24.`);
  }

  const githubProfile = [
    `command = ${JSON.stringify(filesystemNode)}`,
    `args = ${JSON.stringify([join(root, 'src', 'github-mcp.ts')])}`,
  ].join('\n');
  return {
    scope: local.scope, codexExecutable, codexHome: join(stateRoot, 'codex'), checklistFile,
    profile: profileText(filesystemNode, filesystemEntry, fixtureRoot, githubProfile),
    legacyProfile: profileText(filesystemNode, filesystemEntry, fixtureRoot, legacyGithubProfile),
  };
}

async function checkedProfilePath(config: RuntimeConfig): Promise<string> {
  if (!(await lstat(config.codexHome)).isDirectory() || await realpath(config.codexHome) !== config.codexHome) {
    throw new TerminalError('The dedicated Codex home must be a local directory without redirects.');
  }
  return join(config.codexHome, 'config.toml');
}

export async function verifyProfile(config: RuntimeConfig): Promise<void> {
  try {
    const path = await checkedProfilePath(config);
    const metadata = await lstat(path);
    if (metadata.isFile() && metadata.size < 8192 && await readFile(path, 'utf8') === config.profile) return;
  } catch {
    // Report a fixed recovery message without copying config contents.
  }
  throw new TerminalError('The dedicated Codex profile is missing or differs from the generated read-only profile.');
}

export async function prepareProfile(config: RuntimeConfig): Promise<void> {
  await mkdir(config.codexHome, { recursive: true });
  const path = await checkedProfilePath(config);
  try {
    await writeFile(path, config.profile, { flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    const metadata = await lstat(path);
    if (metadata.isFile() && metadata.size < 8192 && await readFile(path, 'utf8') === config.legacyProfile) {
      const suffix = randomUUID();
      const backup = `${path}.${suffix}.bak`;
      const pending = `${path}.${suffix}.new`;
      await writeFile(backup, config.legacyProfile, { flag: 'wx' });
      await writeFile(pending, config.profile, { flag: 'wx' });
      try {
        if (await readFile(path, 'utf8') !== config.legacyProfile) throw new TerminalError('The Codex profile changed during preparation.');
        await rename(pending, path);
      } finally {
        await unlink(pending).catch(() => undefined);
      }
    }
  }
  await verifyProfile(config);
}
