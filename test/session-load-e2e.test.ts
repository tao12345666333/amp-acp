import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  PROTOCOL_VERSION,
  client,
  methods,
  ndJsonStream,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';

// End-to-end coverage for session/load: after an adapter restart the client
// must receive the replayed thread history, the persisted session settings,
// and follow-up prompts must continue the exact same Amp thread.

const BINARY_PATH = path.resolve(__dirname, '../dist/amp-acp-test');
const THREAD_ID = 'T-01234567-89ab-cdef-0123-456789abcdef';
const MARKER = 'marker-alpha-4771';

let fixtureDir: string;
let stateDir: string;
let fakeAmpPath: string;
let fakeLogPath: string;
let fakeTranscriptPath: string;

interface FakeAmpInvocation {
  argv: string[];
  prompt: string | null;
}

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'amp-acp-load-e2e-'));
  stateDir = path.join(fixtureDir, 'state');
  fakeAmpPath = path.join(fixtureDir, 'amp');
  fakeLogPath = path.join(fixtureDir, 'amp-invocations.jsonl');
  fakeTranscriptPath = path.join(fixtureDir, 'amp-transcript.jsonl');
  await writeFile(fakeAmpPath, `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
const transcript = process.env.AMP_FAKE_TRANSCRIPT;
const record = (prompt) =>
  fs.appendFileSync(process.env.AMP_FAKE_LOG, JSON.stringify({ argv, prompt }) + '\\n');

if (argv[0] === 'threads' && argv[1] === 'export') {
  record(null);
  const lines = fs.existsSync(transcript)
    ? fs.readFileSync(transcript, 'utf8').split('\\n').filter((line) => line.trim())
    : [];
  const messages = lines.map((line, index) => {
    const entry = JSON.parse(line);
    return {
      role: entry.role,
      messageId: index + 1,
      ...(entry.role === 'assistant' ? { protocolMessageID: 'M-fixture-' + (index + 1) } : {}),
      content: [{ type: 'text', text: entry.text }],
    };
  });
  messages.push(
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-fixture', name: 'Read', input: { path: '/tmp/example' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseID: 'tool-fixture', run: { status: 'done', result: { output: 'example', exitCode: 0 } } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseID: 'empty-fixture', run: { status: 'done', result: '' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseID: 'pending-fixture', run: { status: 'running', result: 'partial' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseID: 'unknown-fixture', run: { status: 'unexpected', result: 'unverified' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseID: 'missing-fixture', run: { status: 'done' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'legacy-fixture', content: 'legacy failure', is_error: true }] },
  );
  console.log(JSON.stringify({ v: 101, id: argv[2], messages }));
  process.exit(0);
}

if (argv[0] === 'plugins' && argv[1] === 'show-agent-options') {
  console.log(JSON.stringify({
    models: [
      { id: 'acme/fake-model', displayName: 'Fake Model', capabilities: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
      { id: 'acme/narrow-model', displayName: 'Narrow Model', capabilities: { efforts: ['low', 'high'] } },
      { id: 'acme/bare-model', displayName: 'Bare Model' },
    ],
  }));
  process.exit(0);
}

const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const input = JSON.parse(line);
  const prompt = input.message.content.map((part) => part.text ?? '').join('');
  record(prompt);
  fs.appendFileSync(transcript, JSON.stringify({ role: 'user', text: prompt }) + '\\n');
  fs.appendFileSync(transcript, JSON.stringify({ role: 'assistant', text: 'echo:' + prompt }) + '\\n');
  console.log(JSON.stringify({
    type: 'system', subtype: 'init', session_id: '${THREAD_ID}',
  }));
  console.log(JSON.stringify({ type: 'user', message: input.message }));
  console.log(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'echo:' + prompt }] },
  }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }));
});
`);
  await chmod(fakeAmpPath, 0o755);
});

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

async function fakeAmpInvocations(): Promise<FakeAmpInvocation[]> {
  const contents = await readFile(fakeLogPath, 'utf8');
  return contents
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as FakeAmpInvocation);
}

function spawnAdapter(disableModelDiscovery = false) {
  const child = spawn(BINARY_PATH, [], {
    cwd: fixtureDir,
    env: {
      ...globalThis.process.env,
      AMP_ACP_TRANSPORT: 'cli',
      AMP_CLI_PATH: fakeAmpPath,
      AMP_ACP_STATE_DIR: stateDir,
      AMP_ACP_DISABLE_PLUGIN_LIST: '1',
      AMP_ACP_DISABLE_SHOW_AGENT_OPTIONS: disableModelDiscovery ? '1' : '0',
      AMP_FAKE_LOG: fakeLogPath,
      AMP_FAKE_TRANSCRIPT: fakeTranscriptPath,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stderr: Buffer[] = [];
  child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk));
  const stdout: Buffer[] = [];
  child.stdout!.on('data', (chunk: Buffer) => stdout.push(chunk));
  const updates: SessionNotification[] = [];
  const connection = client({ name: 'amp-acp-load-e2e-client' })
    .onNotification(methods.client.session.update, (context) => {
      updates.push(context.params);
    });
  return { process: child, updates, stdout, stderr, connection };
}

function killProcess(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) return Promise.resolve();
  process.kill('SIGKILL');
  return Promise.race([
    new Promise<void>((resolve) => process.once('exit', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
}

function streamOf(process: ChildProcess) {
  return ndJsonStream(
    Writable.toWeb(process.stdin!) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdout!) as ReadableStream<Uint8Array>,
  );
}

function stderrOf(adapter: { stderr: Buffer[] }): string {
  return Buffer.concat(adapter.stderr).toString().trim();
}

describe('session/load across adapter restarts', () => {
  it('replays history, restores settings, and continues the same Amp thread', async () => {
    const first = spawnAdapter();
    let sessionId = '';

    try {
      await first.connection.connectWith(streamOf(first.process), async (agent) => {
        const init = await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(init.agentCapabilities.loadSession).toBe(true);

        const session = await agent.request(methods.agent.session.new, {
          cwd: fixtureDir,
          mcpServers: [],
        });
        sessionId = session.sessionId;

        // Per-model efforts come from the CLI JSON payload: auto plus the model's list.
        const narrowed = await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'amp-model',
          value: 'acme/narrow-model',
        });
        const effortOptions = narrowed.configOptions?.find((option) => option.id === 'reasoning-effort');
        expect(effortOptions?.options?.map((option) => option.value)).toEqual(['auto', 'low', 'high']);
        await expect(agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'reasoning-effort',
          value: 'max',
        })).rejects.toThrow('Unsupported reasoning effort');

        await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'amp-model',
          value: 'acme/fake-model',
        });
        await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'reasoning-effort',
          value: 'xhigh',
        });

        const turn = await agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: MARKER }],
        });
        expect(turn.stopReason).toBe('end_turn');
      });
    } catch (error) {
      const logs = stderrOf(first);
      throw new Error(`${error instanceof Error ? error.message : String(error)}${logs ? `\namp-acp stderr:\n${logs}` : ''}`);
    } finally {
      await killProcess(first.process);
    }

    // Settings must have been persisted alongside the thread mapping.
    const mappingPath = path.join(stateDir, 'sessions', `${sessionId}.json`);
    const { title, updatedAt, ...mapping } = JSON.parse(await readFile(mappingPath, 'utf8')) as Record<string, unknown>;
    expect(mapping).toEqual({
      sessionId,
      threadId: THREAD_ID,
      mode: 'default',
      model: 'acme/fake-model',
      effort: 'xhigh',
      executor: 'local',
      cwd: fixtureDir,
    });
    expect(title).toBe(MARKER);
    expect(updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Discovery is unavailable after restart; the saved model must survive.
    const second = spawnAdapter(true);
    try {
      await second.connection.connectWith(streamOf(second.process), async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });

        const loaded = await agent.request(methods.agent.session.load, {
          sessionId,
          cwd: fixtureDir,
          mcpServers: [],
        });
        const byId = new Map(
          (loaded.configOptions ?? []).map((option) => [option.id, option.currentValue]),
        );
        expect(byId.get('amp-model')).toBe('acme/fake-model');
        expect(byId.get('permission')).toBe('default');
        expect(byId.get('reasoning-effort')).toBe('xhigh');

        const wireToolResults = Buffer.concat(second.stdout).toString().split('\n').slice(0, -1)
          .map((line) => JSON.parse(line))
          .filter((message) => message.method === methods.client.session.update)
          .map((message) => message.params)
          .filter((notification) => notification.update.sessionUpdate === 'tool_call_update');
        expect(wireToolResults).toEqual(second.updates.filter(
          (notification) => notification.update.sessionUpdate === 'tool_call_update',
        ));

        // The pre-restart transcript must have been replayed as updates.
        const replayed = second.updates
          .filter((update) => update.sessionId === sessionId)
          .map((update) => update.update);
        const textOf = (update: (typeof replayed)[number]): string =>
          'content' in update && update.content && 'text' in update.content
            ? String(update.content.text)
            : '';
        const userChunks = replayed.filter((u) => u.sessionUpdate === 'user_message_chunk');
        const agentChunks = replayed.filter((u) => u.sessionUpdate === 'agent_message_chunk');
        expect(userChunks.some((u) => textOf(u).includes(MARKER))).toBe(true);
        expect(agentChunks.some((u) => textOf(u).includes(`echo:${MARKER}`))).toBe(true);
        expect(userChunks.map((u) => u.messageId)).toEqual(['1']);
        expect(agentChunks.map((u) => u.messageId)).toEqual(['M-fixture-2']);
        expect(replayed.filter((u) => u.sessionUpdate === 'tool_call_update')).toEqual([
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-fixture',
            status: 'completed',
            rawOutput: '{"output":"example","exitCode":0}',
            content: [{ type: 'content', content: { type: 'text', text: '{"output":"example","exitCode":0}' } }],
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'empty-fixture',
            status: 'completed',
            rawOutput: '',
            content: [],
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'legacy-fixture',
            status: 'failed',
            rawOutput: 'legacy failure',
            content: [{ type: 'content', content: { type: 'text', text: '```\nlegacy failure\n```' } }],
          },
        ]);

        const turn = await agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'second turn' }],
        });
        expect(turn.stopReason).toBe('end_turn');

        // Unknown sessions must be rejected.
        const unknown = await agent
          .request(methods.agent.session.load, {
            sessionId: 'S-nonexistent-abc123',
            cwd: fixtureDir,
            mcpServers: [],
          })
          .then(() => null)
          .catch((error: unknown) => error);
        expect(unknown).toBeTruthy();
      });
    } catch (error) {
      const logs = stderrOf(second);
      throw new Error(`${error instanceof Error ? error.message : String(error)}${logs ? `\namp-acp stderr:\n${logs}` : ''}`);
    } finally {
      await killProcess(second.process);
    }

    // Amp pins model and effort when it creates the thread and rejects both on `threads continue`.
    const invocations = await fakeAmpInvocations();
    const executes = invocations.filter((i) => i.prompt !== null);
    expect(executes).toHaveLength(2);
    const created = executes[0]!;
    expect(created.argv).not.toContain('continue');
    expect(created.argv[created.argv.indexOf('--model') + 1]).toBe('acme/fake-model');
    expect(created.argv[created.argv.indexOf('--effort') + 1]).toBe('xhigh');
    const followUp = executes[1]!;
    expect(followUp.argv).toContain('continue');
    expect(followUp.argv).toContain(THREAD_ID);
    expect(followUp.argv).not.toContain('--model');
    expect(followUp.argv).not.toContain('--effort');
    expect(followUp.argv).not.toContain('--features');
    expect(followUp.argv).not.toContain('--mode');
    expect(followUp.argv).toContain('--stream-json-thinking');

    // The load must have exported exactly the mapped thread's history.
    const exports = invocations.filter((i) => i.argv[0] === 'threads' && i.argv[1] === 'export');
    expect(exports).toHaveLength(1);
    expect(exports[0]!.argv[2]).toBe(THREAD_ID);
  });
});
