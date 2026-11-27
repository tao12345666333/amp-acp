import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FileThreadMappingStore } from '../src/thread-mapping-store.js';

const BINARY_PATH = path.resolve(__dirname, '../dist/amp-acp-test');
const MODEL_REJECTION = 'Error: Failed to create thread-actors thread: 400 {"error":{"name":"ZodError"}}';

interface JsonRpcMessage {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

let fixtureDir: string;
let fakeAmpPath: string;

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'amp-acp-v2-e2e-'));
  fakeAmpPath = path.join(fixtureDir, 'amp.mjs');
  await writeFile(fakeAmpPath, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv[2] === 'threads' && (process.argv[3] === 'list' || process.argv[3] === 'export')) {
  const thread = JSON.parse(readFileSync(process.env.FAKE_THREAD_FILE, 'utf8'));
  console.log(JSON.stringify(process.argv[3] === 'list'
    ? [{ id: thread.id, updated: thread.updated, messageCount: thread.messages.length }]
    : thread));
  process.exit(0);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (process.argv.includes('--model')) {
    process.stderr.write(${JSON.stringify(`${MODEL_REJECTION}\n`)}, () => process.exit(1));
    return;
  }
  const input = JSON.parse(line);
  const prompt = input.message.content.map((part) => part.text ?? '').join('');
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-01a03c00-e608-7007-8181-5c1cc56757be' }));
  console.log(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'v2 reply: ' + prompt }] },
  }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));
});
`);
  await chmod(fakeAmpPath, 0o755);
});

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

async function stopProcess(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) return;
  process.stdin?.end();
  process.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((resolve) => process.once('exit', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
}

function startClient(stateDir: string, env: Record<string, string | undefined> = {}) {
  const process = spawn(BINARY_PATH, [], {
    cwd: fixtureDir,
    env: {
      ...globalThis.process.env,
      AMP_ACP_PROTOCOL: undefined,
      AMP_ACP_TRANSPORT: 'cli',
      AMP_CLI_PATH: fakeAmpPath,
      AMP_API_KEY: 'test-key',
      AMP_ACP_STATE_DIR: stateDir,
      AMP_ACP_DISABLE_PLUGIN_LIST: '1',
      AMP_ACP_SYSTEM_PLUGIN_DIR: path.join(fixtureDir, 'no-plugins'),
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages: JsonRpcMessage[] = [];
  let buffer = '';
  process.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (line.trim()) messages.push(JSON.parse(line) as JsonRpcMessage);
    }
  });

  const send = (id: number, method: string, params: Record<string, unknown>): void => {
    process.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  };
  const waitFor = async (predicate: (message: JsonRpcMessage) => boolean, timeoutMs = 5000): Promise<JsonRpcMessage> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const message = messages.find(predicate);
      if (message) return message;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out waiting for ACP v2 message');
  };

  return { process, messages, send, waitFor };
}

describe('ACP v2 adapter', () => {
  it('answers initialize with protocol version 2 and streams an idle turn', async () => {
    const { process, messages, send, waitFor } = startClient(path.join(fixtureDir, 'prompt-state'));
    try {
      send(1, 'initialize', {
        protocolVersion: 2,
        info: { name: 'v2-e2e', version: '0.0.0' },
        capabilities: {},
      });
      const initialized = await waitFor((message) => message.id === 1);
      expect(initialized.result?.protocolVersion).toBe(2);
      expect(initialized.result?.info).toMatchObject({ name: 'amp-acp' });
      expect(initialized.result?.capabilities).toBeDefined();
      expect(initialized.result?.capabilities).not.toHaveProperty('_meta.amp-acp/thread-lifecycle');
      expect(initialized.result?.capabilities).not.toHaveProperty('_meta.amp-acp/steering');

      send(2, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const created = await waitFor((message) => message.id === 2);
      const sessionId = created.result?.sessionId;
      expect(typeof sessionId).toBe('string');
      const configOptions = created.result?.configOptions as Array<Record<string, unknown>>;
      expect(configOptions.every((option) => typeof option.configId === 'string')).toBe(true);

      send(3, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'hello v2' }],
      });
      const prompted = await waitFor((message) => message.id === 3);
      const messageId = prompted.result?.messageId;
      expect(typeof messageId).toBe('string');

      const userMessage = await waitFor(
        (message) =>
          message.method === 'session/update' &&
          (message.params?.update as { sessionUpdate?: string }).sessionUpdate === 'user_message_chunk',
      );
      expect((userMessage.params?.update as { messageId?: string }).messageId).toBe(messageId);

      const idle = await waitFor(
        (message) =>
          message.method === 'session/update' &&
          (message.params?.update as { sessionUpdate?: string; state?: string }).sessionUpdate === 'state_update' &&
          (message.params?.update as { state?: string }).state === 'idle',
      );
      expect((idle.params?.update as { stopReason?: string }).stopReason).toBe('end_turn');
      expect(
        messages.some(
          (message) =>
            message.method === 'session/update' &&
            (message.params?.update as { content?: { text?: string } }).content?.text === 'v2 reply: hello v2',
        ),
      ).toBe(true);
    } finally {
      await stopProcess(process);
    }
  });

  it('advertises the terminal auth method only to v2 clients that declare terminal support', async () => {
    const terminal = startClient(path.join(fixtureDir, 'auth-terminal-state'));
    try {
      terminal.send(1, 'initialize', {
        protocolVersion: 2,
        info: { name: 'v2-auth', version: '0.0.0' },
        capabilities: { auth: { terminal: {} } },
      });
      const initialized = await terminal.waitFor((message) => message.id === 1);
      expect(initialized.result?.authMethods).toEqual([
        expect.objectContaining({ type: 'terminal', methodId: 'setup', args: ['--setup'] }),
      ]);
    } finally {
      await stopProcess(terminal.process);
    }

    const plain = startClient(path.join(fixtureDir, 'auth-plain-state'));
    try {
      plain.send(1, 'initialize', {
        protocolVersion: 2,
        info: { name: 'v2-auth', version: '0.0.0' },
        capabilities: {},
      });
      const initialized = await plain.waitFor((message) => message.id === 1);
      expect(initialized.result?.authMethods).toEqual([]);
    } finally {
      await stopProcess(plain.process);
    }
  });

  it('reports a turn Amp started by itself when live follow is on', async () => {
    const threadFile = path.join(fixtureDir, 'live-thread.json');
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
    const message = (id: string, role: string, text: string) =>
      ({ protocolMessageID: id, role, createdAt: new Date().toISOString(), content: [{ type: 'text', text }] });
    const saveThread = (updated: string, state: string, messages: unknown[]) =>
      writeFile(threadFile, JSON.stringify({ id: threadId, updated, messages, meta: { lastKnownAgentState: { state } } }));
    await saveThread('1', 'idle', []);
    const { process, messages, send, waitFor } = startClient(path.join(fixtureDir, 'live-state'), {
      AMP_ACP_LIVE_FOLLOW: '1',
      AMP_ACP_FOLLOW_INTERVAL_MS: '2000',
      FAKE_THREAD_FILE: threadFile,
    });
    const updates = () => messages
      .filter((entry) => entry.method === 'session/update')
      .map((entry) => entry.params?.update as { sessionUpdate: string; state?: string; background?: unknown; content?: { text?: string } });
    try {
      send(1, 'initialize', { protocolVersion: 2, info: { name: 'v2-live', version: '0.0.0' }, capabilities: {} });
      await waitFor((entry) => entry.id === 1);
      send(2, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const sessionId = (await waitFor((entry) => entry.id === 2)).result?.sessionId;
      send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      const isIdle = (entry: JsonRpcMessage) =>
        entry.method === 'session/update' && (entry.params?.update as { state?: string }).state === 'idle';
      const idle = await waitFor(isIdle);
      expect((idle.params?.update as { background?: unknown }).background).toEqual([{ type: 'amp_thread_watch' }]);

      const before = updates().length;
      const ownMessages = messages.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await saveThread('2', 'idle', [message('m1', 'user', 'scheduled check'), message('m2', 'assistant', 'all clear')]);
      await waitFor((entry) => messages.indexOf(entry) >= ownMessages && isIdle(entry), 10_000);
      const live = updates().slice(before).filter((update) => update.sessionUpdate !== 'available_commands_update' && update.sessionUpdate !== 'session_info_update');
      expect(live.map((update) => update.state ?? update.content?.text?.trim())).toEqual([
        'running', '> **Sent to Amp outside this app**\n>\n> scheduled check', 'all clear', 'idle',
      ]);
    } finally {
      await stopProcess(process);
    }
  }, 20_000);

  it('rejects embedded binary resources before acknowledging a turn', async () => {
    const { process, messages, send, waitFor } = startClient(path.join(fixtureDir, 'binary-resource-state'));
    try {
      send(1, 'initialize', { protocolVersion: 2, info: { name: 'v2-resource-test', version: '0.0.0' }, capabilities: {} });
      expect((await waitFor((message) => message.id === 1)).result?.protocolVersion).toBe(2);

      send(2, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const created = await waitFor((message) => message.id === 2);
      const sessionId = created.result?.sessionId;
      expect(typeof sessionId).toBe('string');

      // session/new can emit available_commands_update asynchronously; only
      // turn updates matter for a rejected prompt.
      const turnUpdateCount = () => messages.filter((message) => {
        if (message.method !== 'session/update') return false;
        const params = message.params as {
          sessionId?: unknown;
          update?: { sessionUpdate?: unknown };
        } | undefined;
        return params?.sessionId === sessionId
          && (params.update?.sessionUpdate === 'user_message_chunk'
            || params.update?.sessionUpdate === 'state_update');
      }).length;
      const updatesBefore = turnUpdateCount();
      send(3, 'session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: 'summarize the attached PDF' },
          { type: 'resource', resource: { uri: 'file:///tmp/report.pdf', mimeType: 'application/pdf', blob: 'AQID' } },
        ],
      });
      const rejected = await waitFor((message) => message.id === 3);
      expect(rejected.result).toBeUndefined();
      expect(rejected.error?.code).toBe(-32602);
      expect(rejected.error?.message).toContain('Embedded binary resources are not supported');
      expect(turnUpdateCount()).toBe(updatesBefore);

      send(4, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'retry after rejection' }],
      });
      const retried = await waitFor((message) => message.id === 4);
      expect(typeof retried.result?.messageId).toBe('string');
      const idle = await waitFor(
        (message) =>
          message.method === 'session/update' &&
          (message.params?.update as { sessionUpdate?: string; state?: string }).sessionUpdate === 'state_update' &&
          (message.params?.update as { state?: string }).state === 'idle',
      );
      expect((idle.params?.update as { stopReason?: string }).stopReason).toBe('end_turn');
    } finally {
      await stopProcess(process);
    }
  });

  it('names a model Amp rejected at thread creation in the turn error', async () => {
    const { process, send, waitFor } = startClient(path.join(fixtureDir, 'model-rejection-state'));
    try {
      send(1, 'initialize', { protocolVersion: 2, info: { name: 'v2-model-test', version: '0.0.0' }, capabilities: {} });
      expect((await waitFor((message) => message.id === 1)).result?.protocolVersion).toBe(2);

      send(2, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const sessionId = (await waitFor((message) => message.id === 2)).result?.sessionId;
      expect(typeof sessionId).toBe('string');

      const model = 'google-vertex/gemini-3.5-flash';
      send(3, 'session/set_config_option', { sessionId, configId: 'amp-model', type: 'id', value: model });
      expect((await waitFor((message) => message.id === 3)).error).toBeUndefined();

      send(4, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      expect(typeof (await waitFor((message) => message.id === 4)).result?.messageId).toBe('string');

      const idle = await waitFor(
        (message) =>
          message.method === 'session/update' &&
          (message.params?.update as { sessionUpdate?: string; state?: string }).sessionUpdate === 'state_update' &&
          (message.params?.update as { state?: string }).state === 'idle',
      );
      expect(idle.params?.update).toMatchObject({
        stopReason: 'error',
        error: {
          code: -32603,
          message: `Internal error: Amp rejected the model "${model}". Choose another model.\n`
            + `Amp CLI process exited with code 1: ${MODEL_REJECTION}`,
        },
      });
    } finally {
      await stopProcess(process);
    }
  });

  it('drops never-used sessions on session/close and when stdin closes', async () => {
    const stateDir = path.join(fixtureDir, 'drop-unused-state');
    const store = new FileThreadMappingStore(stateDir);
    const { process, send, waitFor } = startClient(stateDir);
    const exited = new Promise<void>((resolve) => process.once('exit', () => resolve()));
    try {
      send(1, 'initialize', { protocolVersion: 2, info: { name: 'v2-drop-test', version: '0.0.0' }, capabilities: {} });
      expect((await waitFor((message) => message.id === 1)).result?.protocolVersion).toBe(2);

      send(2, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const closed = (await waitFor((message) => message.id === 2)).result?.sessionId as string;
      send(3, 'session/new', { cwd: fixtureDir, mcpServers: [] });
      const abandoned = (await waitFor((message) => message.id === 3)).result?.sessionId as string;
      send(4, 'session/set_config_option', { sessionId: abandoned, configId: 'permission', value: 'bypass' });
      await waitFor((message) => message.id === 4);
      expect((await readdir(path.join(stateDir, 'sessions'))).sort()).toEqual([`${abandoned}.json`, `${closed}.json`].sort());

      send(5, 'session/close', { sessionId: closed });
      await waitFor((message) => message.id === 5);
      expect(await store.load(closed)).toBeNull();
      expect(await store.load(abandoned)).not.toBeNull();

      process.stdin!.end();
      await exited;
      expect(await readdir(path.join(stateDir, 'sessions'))).toEqual([]);
    } finally {
      await stopProcess(process);
    }
  });

  it('lists persisted sessions with directory filtering, metadata, and pagination', async () => {
    const stateDir = path.join(fixtureDir, 'list-state');
    const store = new FileThreadMappingStore(stateDir);
    const sessions = Array.from({ length: 51 }, (_, index) => ({
      sessionId: `S-list-${String(index).padStart(6, '0')}`,
      threadId: null,
      cwd: fixtureDir,
      title: `Session ${index}`,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    await Promise.all(sessions.map((session) => store.save(session)));
    await store.save({ sessionId: 'S-other-000000', threadId: null, cwd: '/other-project' });

    const { process, send, waitFor } = startClient(stateDir);
    try {
      send(1, 'initialize', { protocolVersion: 2, info: { name: 'v2-list-test', version: '0.0.0' }, capabilities: {} });
      expect((await waitFor((message) => message.id === 1)).result?.protocolVersion).toBe(2);

      send(2, 'session/list', { cwd: fixtureDir });
      const firstPage = await waitFor((message) => message.id === 2);
      const expected = sessions.toReversed().map(({ threadId, ...session }) => ({ ...session, archived: false }));
      expect(firstPage.result?.sessions).toEqual(expected.slice(0, 50));
      expect(typeof firstPage.result?.nextCursor).toBe('string');

      send(3, 'session/list', { cwd: fixtureDir, cursor: firstPage.result?.nextCursor });
      expect((await waitFor((message) => message.id === 3)).result).toEqual({ sessions: expected.slice(50) });

      send(4, 'session/list', { cwd: '/other-project' });
      expect((await waitFor((message) => message.id === 4)).result).toEqual({
        sessions: [{ sessionId: 'S-other-000000', cwd: '/other-project', archived: false }],
      });

      send(5, 'session/list', { cwd: '/missing-project' });
      expect((await waitFor((message) => message.id === 5)).result).toEqual({ sessions: [] });

      send(6, 'session/list', { cursor: 'invalid!' });
      expect((await waitFor((message) => message.id === 6)).error?.code).toBe(-32602);
    } finally {
      await stopProcess(process);
    }
  });
});
