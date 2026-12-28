import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BINARY_PATH = path.resolve(__dirname, '../dist/amp-acp-test');

interface JsonRpcMessage {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

let proc: ChildProcess;
let configHome = '';
let messageQueue: JsonRpcMessage[] = [];
let nextId = 1;
let buffer = '';

function sendMessage(msg: JsonRpcMessage): void {
  proc.stdin!.write(JSON.stringify(msg) + '\n');
}

function sendRequest(method: string, params: unknown = {}): number {
  const id = nextId++;
  sendMessage({ jsonrpc: '2.0', id, method, params });
  return id;
}

function waitFor(
  predicate: (msg: JsonRpcMessage) => boolean,
  timeoutMs = 2000,
): Promise<JsonRpcMessage> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;

    const check = () => {
      const idx = messageQueue.findIndex(predicate);
      if (idx !== -1) {
        const [msg] = messageQueue.splice(idx, 1);
        resolve(msg);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

function sendAndWait(
  method: string,
  params: unknown = {},
  timeoutMs = 2000,
): Promise<JsonRpcMessage> {
  const id = sendRequest(method, params);
  return waitFor((msg) => msg.id === id, timeoutMs);
}

describe('Binary integration tests', () => {
  beforeAll(() => {
    // Scrub ambient Amp credentials: these protocol tests exercise the
    // unauthenticated paths, so the binary must not inherit a developer's or
    // an orb's AMP_API_KEY. The binary also reloads a saved key from
    // XDG_CONFIG_HOME at startup, so point that at an empty directory too.
    configHome = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-binary-config-'));
    const childEnv = { ...process.env };
    delete childEnv.AMP_API_KEY;
    childEnv.XDG_CONFIG_HOME = configHome;
    proc = spawn(BINARY_PATH, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: childEnv,
    });

    proc.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line.trim()) {
          try {
            messageQueue.push(JSON.parse(line));
          } catch {}
        }
      }
    });
  });

  afterAll(() => {
    if (proc) {
      proc.kill();
    }
    if (configHome) {
      rmSync(configHome, { recursive: true, force: true });
    }
  });

  it.each([{}, { auth: { terminal: false } }, { terminal: true }])(
    'initialize returns correct capabilities and legacy auth for client capabilities %j',
    async (clientCapabilities) => {
      const resp = await sendAndWait('initialize', {
        protocolVersion: 1,
        clientCapabilities,
      });

      expect(resp.result).toBeDefined();
      expect(resp.result!.protocolVersion).toBe(1);
      const agentInfo = resp.result!.agentInfo as Record<string, unknown>;
      expect(agentInfo).toBeDefined();
      expect(agentInfo.name).toBe('amp-acp');
      expect(agentInfo.version).toBeDefined();
      const caps = resp.result!.agentCapabilities as Record<string, Record<string, boolean>>;
      expect(caps.promptCapabilities.image).toBe(true);
      expect(caps.promptCapabilities.embeddedContext).toBe(true);
      expect(caps.mcpCapabilities.http).toBe(true);
      expect(caps.mcpCapabilities.sse).toBe(true);
      expect(caps._meta).toMatchObject({
        'amp-acp/thread-lifecycle': { version: 1 },
        'amp-acp/steering': { version: 1 },
      });
      const authMethods = resp.result!.authMethods as Array<{
        id: string;
        type?: string;
        name: string;
        _meta?: { 'terminal-auth'?: { command?: string; args?: string[]; label?: string } };
      }>;
      expect(authMethods).toHaveLength(1);
      expect(authMethods[0].id).toBe('setup');
      expect(authMethods[0].type).toBeUndefined();
      expect(authMethods[0].name).toBe('Amp API Key Setup');
      const command = authMethods[0]._meta?.['terminal-auth']?.command;
      const label = authMethods[0]._meta?.['terminal-auth']?.label;
      expect(command).toBeDefined();
      expect(path.isAbsolute(command!)).toBe(true);
      expect(command!.startsWith('/$bunfs/')).toBe(false);
      expect(authMethods[0]._meta?.['terminal-auth']?.args).toEqual(['--setup']);
      expect(label).toBe('Amp API Key Setup');
    },
  );

  it('initialize advertises terminal auth when the client supports it', async () => {
    const resp = await sendAndWait('initialize', {
      protocolVersion: 1,
      clientCapabilities: { auth: { terminal: true } },
    });

    expect(resp.result).toBeDefined();
    expect(resp.result!.authMethods).toEqual([{
      id: 'setup',
      type: 'terminal',
      name: 'Amp API Key Setup',
      description: 'Run interactive setup to configure your Amp API key',
      args: ['--setup'],
    }]);
  });

  it('session/new returns sessionId and config options', async () => {
    const resp = await sendAndWait('session/new', {
      cwd: '/tmp/test',
      mcpServers: [],
    });

    expect(resp.result).toBeDefined();
    expect(resp.result!.sessionId).toBeDefined();
    expect(typeof resp.result!.sessionId).toBe('string');
    expect((resp.result!.sessionId as string).startsWith('S-')).toBe(true);
    expect(resp.result!.modes).toBeUndefined();
    expect(resp.result!.models).toBeUndefined();
    const configOptions = resp.result!.configOptions as Array<{ id: string; category?: string; currentValue?: string; options?: Array<{ value: string }> }>;
    expect(configOptions.map((option) => option.id)).toEqual([
      'execution-environment',
      'permission',
      'speed',
      'amp-model',
      'reasoning-effort',
    ]);
    expect(configOptions.map((option) => option.category)).toEqual([
      'mode',
      'mode',
      'mode',
      'model',
      'thought_level',
    ]);
    const executor = configOptions.find((option) => option.id === 'execution-environment')!;
    expect(executor.currentValue).toBe('local');
    expect(executor.options?.map((option) => option.value)).toEqual(['local', 'orb']);
    const model = configOptions.find((option) => option.id === 'amp-model')!;
    expect(model.currentValue).toBe('default');
    const effort = configOptions.find((option) => option.id === 'reasoning-effort')!;
    expect(effort.currentValue).toBe('auto');
    // Amp takes --effort only with --model, so Default offers no explicit effort.
    expect(effort.options?.map((option) => option.value)).toEqual(['auto']);
    // "Default" (Amp picks) always comes first; models discovered from the
    // installed Amp CLI and agent modes registered by plugins follow it.
    const values = model.options?.map((option) => option.value) ?? [];
    expect(values[0]).toBe('default');
  });

  it('session/set_config_option updates Model', async () => {
    const sessionResp = await sendAndWait('session/new', {
      cwd: '/tmp/test',
      mcpServers: [],
    });
    const sessionId = sessionResp.result!.sessionId as string;

    const resp = await sendAndWait('session/set_config_option', {
      sessionId,
      configId: 'amp-model',
      value: 'acp-test-model',
    });

    expect(resp.result).toBeDefined();
    const configOptions = resp.result!.configOptions as Array<{ id: string; currentValue?: string; options?: Array<{ value: string }> }>;
    const model = configOptions.find((option) => option.id === 'amp-model')!;
    expect(model.currentValue).toBe('acp-test-model');
    const values = model.options?.map((option) => option.value) ?? [];
    expect(values[0]).toBe('default');
    expect(values).toContain('acp-test-model');
  });

  it('session/set_config_option updates reasoning effort', async () => {
    const sessionResp = await sendAndWait('session/new', {
      cwd: '/tmp/test',
      mcpServers: [],
    });
    const sessionId = sessionResp.result!.sessionId as string;
    // Effort needs a provider/name model. An undiscovered one accepts every effort; Amp validates it.
    await sendAndWait('session/set_config_option', {
      sessionId,
      configId: 'amp-model',
      value: 'acme/acp-test-model',
    });

    const resp = await sendAndWait('session/set_config_option', {
      sessionId,
      configId: 'reasoning-effort',
      value: 'xhigh',
    });

    expect(resp.result).toBeDefined();
    const configOptions = resp.result!.configOptions as Array<{ id: string; currentValue?: string }>;
    const effort = configOptions.find((option) => option.id === 'reasoning-effort')!;
    expect(effort.currentValue).toBe('xhigh');
  });

  it('session/new with MCP servers returns valid sessionId', async () => {
    const resp = await sendAndWait('session/new', {
      cwd: '/tmp/test',
      mcpServers: [
        {
          type: 'http',
          name: 'exa',
          url: 'https://mcp.exa.ai/mcp',
          headers: [],
        },
        {
          name: 'local-server',
          command: 'npx',
          args: ['mcp-server'],
          env: [],
        },
      ],
    });

    expect(resp.result).toBeDefined();
    expect((resp.result!.sessionId as string).startsWith('S-')).toBe(true);
  });

  it('session/set_mode returns empty object', async () => {
    const sessionResp = await sendAndWait('session/new', {
      cwd: '/tmp/test',
      mcpServers: [],
    });
    const sessionId = sessionResp.result!.sessionId as string;

    const resp = await sendAndWait('session/set_mode', {
      sessionId,
      modeId: 'bypass',
    });

    expect(resp.result).toEqual({});
  });

  it('authenticate returns error with code -32000', async () => {
    const resp = await sendAndWait('authenticate', {
      methodId: 'oauth',
    });

    expect(resp.error).toBeDefined();
    expect(resp.error!.code).toBe(-32000);
    expect(resp.error!.message).toBe('Authentication required');
  });

  it('multiple sessions are independent', async () => {
    const resp1 = await sendAndWait('session/new', {
      cwd: '/tmp/a',
      mcpServers: [],
    });
    const resp2 = await sendAndWait('session/new', {
      cwd: '/tmp/b',
      mcpServers: [],
    });

    const id1 = resp1.result!.sessionId as string;
    const id2 = resp2.result!.sessionId as string;
    expect(id1).not.toBe(id2);
    expect(id1.startsWith('S-')).toBe(true);
    expect(id2.startsWith('S-')).toBe(true);
  });

  it('receives available_commands_update notification after session/new', async () => {
    const sessionResp = await sendAndWait('session/new', {
      cwd: '/tmp/notify-test',
      mcpServers: [],
    });
    const sessionId = sessionResp.result!.sessionId as string;

    const notification = await waitFor((msg) => {
      if (msg.method !== 'session/update' || !msg.params) return false;
      const params = msg.params as Record<string, unknown>;
      if (params.sessionId !== sessionId) return false;
      const update = params.update as Record<string, unknown> | undefined;
      return update?.sessionUpdate === 'available_commands_update';
    }, 2000);

    expect(notification).toBeDefined();
    expect(notification.method).toBe('session/update');
  });
});

describe('Binary exit cleanup', () => {
  it.each(['stdin-close', 'SIGTERM'] as const)(
    'drops a never-used session but keeps an existing one on %s',
    async (stop) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-exit-state-'));
      const sessionsDir = path.join(dir, 'sessions');
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(
        path.join(sessionsDir, 'S-existing-000000.json'),
        JSON.stringify({ sessionId: 'S-existing-000000', threadId: null, cwd: '/tmp' }),
      );
      const env = {
        ...process.env,
        AMP_ACP_STATE_DIR: dir,
        AMP_ACP_DISABLE_PLUGIN_LIST: '1',
        AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS: '1',
      };
      delete env.AMP_API_KEY;
      env.XDG_CONFIG_HOME = path.join(dir, 'config');
      const child = spawn(BINARY_PATH, [], { stdio: ['pipe', 'pipe', 'ignore'], env });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const lines: JsonRpcMessage[] = [];
      let pending = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        pending += chunk.toString();
        const parts = pending.split('\n');
        pending = parts.pop()!;
        for (const part of parts) if (part.trim()) lines.push(JSON.parse(part));
      });
      const request = async (id: number, method: string, params: unknown) => {
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const found = lines.find((line) => line.id === id);
          if (found) return found;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`no response to ${method}`);
      };

      try {
        await request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
        const created = await request(2, 'session/new', { cwd: '/tmp', mcpServers: [] });
        const sessionId = created.result!.sessionId as string;
        await request(3, 'session/set_config_option', { sessionId, configId: 'permission', value: 'bypass' });
        expect(readdirSync(sessionsDir).sort()).toEqual(['S-existing-000000.json', `${sessionId}.json`].sort());

        if (stop === 'stdin-close') child.stdin!.end();
        else child.kill('SIGTERM');
        await exited;

        expect(readdirSync(sessionsDir)).toEqual(['S-existing-000000.json']);
      } finally {
        child.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(['stdin-close', 'SIGTERM'] as const)(
    'stops Amp and its tool process before exiting mid-turn on %s',
    async (stop) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-exit-turn-'));
      const toolPidPath = path.join(dir, 'tool.pid');
      const fakeAmp = path.join(dir, 'amp.mjs');
      // Like Amp: a tool runs as a child process, and SIGTERM stops it before Amp exits.
      writeFileSync(fakeAmp, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
let tool;
process.stdin.once('data', () => {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-01a03c00-e608-7007-8181-5c1cc56757be' }));
  tool = spawn('sleep', ['60'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(toolPidPath)}, String(tool.pid));
});
process.on('SIGTERM', () => setTimeout(() => {
  if (!tool) process.exit(143);
  tool.once('exit', () => process.exit(143));
  tool.kill();
}, 300));
`);
      chmodSync(fakeAmp, 0o755);
      const env = {
        ...process.env,
        AMP_ACP_STATE_DIR: path.join(dir, 'state'),
        AMP_ACP_DISABLE_PLUGIN_LIST: '1',
        AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS: '1',
        AMP_CLI_PATH: fakeAmp,
        AMP_API_KEY: 'test-key',
        XDG_CONFIG_HOME: path.join(dir, 'config'),
      };
      const child = spawn(BINARY_PATH, [], { stdio: ['pipe', 'pipe', 'ignore'], env });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const lines: JsonRpcMessage[] = [];
      let pending = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        pending += chunk.toString();
        const parts = pending.split('\n');
        pending = parts.pop()!;
        for (const part of parts) if (part.trim()) lines.push(JSON.parse(part));
      });
      const send = (id: number, method: string, params: unknown) =>
        child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const waitFor = async (found: () => boolean, what: string) => {
        const deadline = Date.now() + 5000;
        while (!found()) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      let toolPid: number | undefined;

      try {
        send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
        await waitFor(() => lines.some((line) => line.id === 1), 'initialize');
        send(2, 'session/new', { cwd: dir, mcpServers: [] });
        await waitFor(() => lines.some((line) => line.id === 2), 'session/new');
        const sessionId = lines.find((line) => line.id === 2)!.result!.sessionId as string;
        send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run a long tool' }] });
        await waitFor(() => existsSync(toolPidPath), 'the tool process');
        toolPid = Number(readFileSync(toolPidPath, 'utf8'));

        if (stop === 'stdin-close') child.stdin!.end();
        else child.kill('SIGTERM');
        await exited;

        expect(() => process.kill(toolPid!, 0)).toThrow();
      } finally {
        child.kill('SIGKILL');
        if (toolPid) {
          try { process.kill(toolPid); } catch {}
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
