import type { AcpClient } from './acp-client.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { SessionNotification } from '@agentclientprotocol/sdk/unstable';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AmpExecutionOptions, AmpStreamMessage, AmpTransport } from './amp-transport.js';
import { AmpAcpAgent } from './server.js';
import { FileThreadMappingStore, type AmpThreadMapping, type ThreadMappingStore } from './thread-mapping-store.js';
import type { AmpThreadLister } from './thread-history.js';

const threadId = 'T-01234567-89ab-cdef-0123-456789abcdef';

function createClient(): AcpClient {
  return {
    sessionUpdate: async () => {},
    readTextFile: async () => ({ text: '' }),
    writeTextFile: async () => ({}),
    requestPermission: async () => ({ optionId: '' }),
    createTerminal: async () => ({ id: '' }),
    extMethod: async () => ({}),
    extNotification: async () => {},
  } as unknown as AcpClient;
}

function fastTransport(): AmpTransport {
  return {
    name: 'cli',
    async *execute(): AsyncIterable<AmpStreamMessage> {
      yield { type: 'system', subtype: 'init', session_id: threadId };
      yield { type: 'result', subtype: 'success', is_error: false };
    },
  };
}

describe('session list, delete, and close', () => {
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-state-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (originalStateDir === undefined) delete process.env.AMP_ACP_STATE_DIR;
    else process.env.AMP_ACP_STATE_DIR = originalStateDir;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function createAgent(transport = fastTransport(), threadStore?: ThreadMappingStore) {
    return new AmpAcpAgent(createClient(), transport, {
      ...(threadStore ? { threadStore } : {}),
      exportThread: async () => [],
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
  }

  it('starts new sessions on an orb when that is the configured default', async () => {
    process.env.AMP_ACP_DEFAULT_EXECUTOR = 'orb';
    try {
      const session = await createAgent().newSession({ cwd: '/tmp', mcpServers: [] });
      expect(session.configOptions?.find((option) => option.id === 'execution-environment')?.currentValue).toBe('orb');
    } finally {
      delete process.env.AMP_ACP_DEFAULT_EXECUTOR;
    }
  });

  it('lists a new session before its first prompt and after the turn completes', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const before = await agent.listSessions({ cwd: '/tmp' });
    expect(before.sessions).toHaveLength(1);
    expect(before.sessions[0]!.sessionId).toBe(session.sessionId);
    expect(before.sessions[0]!.cwd).toBe('/tmp');
    expect(before.sessions[0]!.title).toBeUndefined();

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'List this session' }],
    });

    const after = await agent.listSessions({ cwd: '/tmp' });
    expect(after.sessions[0]!.title).toBe('List this session');
    expect(after.sessions[0]!.updatedAt).toBeString();
  });

  it('lists and loads a session created before its first prompt after a restart', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });

    const second = createAgent();
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const listed = await second.listSessions({ cwd: '/tmp' });
    expect(listed.sessions.map((entry) => entry.sessionId)).toEqual([session.sessionId]);

    const loaded = await second.loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });
    expect(loaded.configOptions).toBeDefined();
    const resumed = await second.resumeSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });
    expect(resumed.configOptions).toBeDefined();
  });

  it('lists sessions across adapter restarts and filters by cwd', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Persisted listing' }],
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await first.newSession({ cwd: '/var/tmp', mcpServers: [] });

    const second = createAgent();
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });

    const filtered = await second.listSessions({ cwd: '/tmp' });
    expect(filtered.sessions.map((entry) => entry.sessionId)).toEqual([session.sessionId]);
    expect(filtered.sessions[0]!.title).toBe('Persisted listing');

    const all = await second.listSessions({});
    expect(all.sessions).toHaveLength(2);
    expect(all.sessions[0]!.cwd).toBe('/var/tmp');
  });

  it('rejects an invalid list cursor', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(agent.listSessions({ cwd: '/tmp', cursor: 'not-a-cursor' }))
      .rejects.toThrow('Invalid session list cursor');
    const trailing = Buffer.from('50trailing-garbage', 'utf8').toString('base64url');
    await expect(agent.listSessions({ cwd: '/tmp', cursor: trailing }))
      .rejects.toThrow('Invalid session list cursor');
  });

  it('merges Amp threads into session/list, dedupes local sessions, and filters by cwd and archive', async () => {
    const listAmpThreads: AmpThreadLister = async () => [
      { threadId, title: 'Duplicate external', cwd: '/tmp', updatedAt: '2026-01-04T10:00:00.000Z' },
      { threadId: 'T-11111111-1111-4111-8111-111111111111', title: 'External A', cwd: '/tmp', updatedAt: '2026-01-02T10:00:00.000Z' },
      { threadId: 'T-22222222-2222-4222-8222-222222222222', title: 'External B', cwd: '/other', updatedAt: '2026-01-03T10:00:00.000Z' },
      { threadId: 'T-33333333-3333-4333-8333-333333333333', title: 'External archived', cwd: '/tmp', updatedAt: '2026-01-01T10:00:00.000Z', archived: true },
    ];
    const agent = new AmpAcpAgent(createClient(), fastTransport(), {
      exportThread: async () => [],
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
      listAmpThreads,
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const local = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({ sessionId: local.sessionId, prompt: [{ type: 'text', text: 'Local session' }] });

    const all = await agent.listSessions({});
    expect(all.sessions.map((entry) => entry.sessionId)).toEqual([
      local.sessionId,
      'T-22222222-2222-4222-8222-222222222222',
      'T-11111111-1111-4111-8111-111111111111',
    ]);
    expect(all.sessions.find((entry) => entry.sessionId === local.sessionId)?.title).toBe('Local session');

    const cwd = await agent.listSessions({ cwd: '/tmp' });
    expect(cwd.sessions.map((entry) => entry.sessionId)).toEqual([local.sessionId, 'T-11111111-1111-4111-8111-111111111111']);

    const withArchived = await agent.listSessions({ cwd: '/tmp', archived: 'include' });
    expect(withArchived.sessions.map((entry) => entry.sessionId)).toEqual([
      local.sessionId,
      'T-11111111-1111-4111-8111-111111111111',
      'T-33333333-3333-4333-8333-333333333333',
    ]);
    expect(withArchived.sessions.find((entry) => entry.sessionId === 'T-33333333-3333-4333-8333-333333333333')?.archived).toBe(true);

    const onlyArchived = await agent.listSessions({ archived: 'only' });
    expect(onlyArchived.sessions.map((entry) => entry.sessionId)).toEqual(['T-33333333-3333-4333-8333-333333333333']);

    const failing = new AmpAcpAgent(createClient(), fastTransport(), {
      threadStore: new FileThreadMappingStore(stateDir),
      exportThread: async () => [],
      replayRetry: { attempts: 1, delayMs: 0 },
      discoverPluginModes: () => [],
      discoverModels: () => [],
      listAmpThreads: async () => { throw new Error('list failed'); },
    });
    await failing.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const fallback = await failing.newSession({ cwd: '/tmp', mcpServers: [] });
    expect((await failing.listSessions({})).sessions.map((entry) => entry.sessionId)).toContain(fallback.sessionId);
  });

  it('loads and continues a listed Amp thread directly by its thread ID', async () => {
    const externalThread = 'T-abcdef12-3456-4789-8abc-def012345678';
    const updates: SessionNotification[] = [];
    const continued: AmpExecutionOptions[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      async *execute({ options }) {
        continued.push(options);
        yield { type: 'system', subtype: 'init', session_id: externalThread };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    const agent = new AmpAcpAgent(
      { sessionUpdate: async (notification) => { updates.push(notification); }, notify: async () => {} },
      transport,
      {
        exportThread: async (threadId, cwd) => ({
          messages: [
            { role: 'user', protocolMessageID: 'm1', content: [{ type: 'text', text: 'earlier question' }] },
            { role: 'assistant', protocolMessageID: 'm2', content: [{ type: 'text', text: 'earlier answer' }] },
          ],
          title: 'External thread',
          updatedAt: '2026-12-28T14:00:00.000Z',
          agentMode: 'moelove/deepseek-v4-flash',
        }),
        replayRetry: { attempts: 1, delayMs: 0 },
        discoverPluginModes: () => [],
        discoverModels: () => [],
        listAmpThreads: async () => [{ threadId: externalThread, cwd: '/tmp', title: 'External thread', updatedAt: '2026-12-28T14:00:00.000Z' }],
      },
    );
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

    const listed = await agent.listSessions({ cwd: '/tmp' });
    expect(listed.sessions).toEqual([{
      sessionId: externalThread,
      cwd: '/tmp',
      title: 'External thread',
      updatedAt: '2026-12-28T14:00:00.000Z',
      archived: false,
    }]);

    const loaded = await agent.loadSession({ sessionId: externalThread, cwd: '/tmp', mcpServers: [] });
    expect(loaded.configOptions?.find((option) => option.id === 'amp-model')?.currentValue).toBe('moelove/deepseek-v4-flash');
    const replayed = updates
      .filter((update) => update.update.sessionUpdate === 'agent_message_chunk')
      .map((update) => (update.update as { content: { text?: string } }).content.text);
    expect(replayed).toContain('earlier answer');
    const store = new FileThreadMappingStore(stateDir);
    expect(await store.load(externalThread)).toMatchObject({
      sessionId: externalThread,
      threadId: externalThread,
      cwd: '/tmp',
      title: 'External thread',
      model: 'moelove/deepseek-v4-flash',
    });

    await agent.prompt({ sessionId: externalThread, prompt: [{ type: 'text', text: 'follow up' }] });
    expect(continued[0]?.continue).toBe(externalThread);
    expect(await agent.extMethod('amp-acp/session/native-metadata', { sessionId: externalThread }))
      .toMatchObject({ ampThreadId: externalThread });
  });

  it('reports session status without loading or changing the session', async () => {
    const updates: SessionNotification[] = [];
    const agent = new AmpAcpAgent(
      { sessionUpdate: async (notification) => { updates.push(notification); }, notify: async () => {} },
      fastTransport(),
      {
        exportThread: async () => [],
        replayRetry: { attempts: 1, delayMs: 0 },
        discoverPluginModes: () => [],
        discoverModels: () => [],
      },
    );
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    expect(await agent.sessionStatus({ sessionId: session.sessionId })).toEqual({ status: 'open' });

    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'used' }] });
    await agent.closeSession({ sessionId: session.sessionId });
    expect(agent.sessions.has(session.sessionId)).toBe(false);
    updates.length = 0;

    expect(await agent.sessionStatus({ sessionId: session.sessionId })).toEqual({ status: 'saved' });
    expect(agent.sessions.has(session.sessionId)).toBe(false);
    expect(updates).toEqual([]);
    expect((await agent.listSessions({})).sessions.map((entry) => entry.sessionId)).toContain(session.sessionId);

    await expect(agent.sessionStatus({ sessionId: 'S-unknown-000000' })).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: 'S-unknown-000000' },
    });
    await expect(agent.sessionStatus({ sessionId: 'not-a-session' })).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: 'not-a-session' },
    });
  });

  it('returns session options without creating or loading a session', async () => {
    const updates: SessionNotification[] = [];
    const saved: AmpThreadMapping[] = [];
    const persisted: AmpThreadMapping = {
      sessionId: 'S-msaved-abcdef',
      threadId,
      cwd: '/repo',
      model: 'moelove/deepseek-v4-flash',
      effort: 'high',
      speed: 'fast',
      executor: 'orb',
      mode: 'bypass',
      title: 'Saved',
    };
    const agent = new AmpAcpAgent(
      { sessionUpdate: async (notification) => { updates.push(notification); }, notify: async () => {} },
      fastTransport(),
      {
        threadStore: {
          load: async (sessionId) => sessionId === persisted.sessionId ? persisted : null,
          save: async (mapping) => { saved.push(mapping); },
          list: async () => [persisted],
        },
        exportThread: async () => [],
        replayRetry: { attempts: 1, delayMs: 0 },
        discoverPluginModes: () => [],
        discoverModels: () => [{ modelId: 'moelove/deepseek-v4-flash', name: 'MoeLove DeepSeek V4 Flash', efforts: ['high'] }],
      },
    );
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

    const fresh = await agent.sessionOptions({ cwd: '/tmp' });
    expect(agent.sessions.size).toBe(0);
    expect(updates).toEqual([]);
    expect(saved).toEqual([]);
    expect(fresh.configOptions?.find((option) => option.id === 'execution-environment')?.currentValue).toBe('local');
    expect(fresh.configOptions?.find((option) => option.id === 'permission')?.currentValue).toBe('default');
    expect(fresh.configOptions?.find((option) => option.id === 'amp-model')?.currentValue).toBe('default');
    expect(fresh.configOptions?.find((option) => option.id === 'amp-model')?.options.map((option) => option.value))
      .toContain('moelove/deepseek-v4-flash');
    expect(fresh.configOptions?.find((option) => option.id === 'reasoning-effort')?.currentValue).toBe('auto');
    expect(fresh.configOptions?.find((option) => option.id === 'speed')?.currentValue).toBe('standard');

    const savedOptions = await agent.sessionOptions({ cwd: '/repo', sessionId: persisted.sessionId });
    expect(agent.sessions.has(persisted.sessionId)).toBe(false);
    expect(updates).toEqual([]);
    expect(saved).toEqual([]);
    expect(savedOptions.configOptions?.find((option) => option.id === 'amp-model')?.currentValue).toBe('moelove/deepseek-v4-flash');
    expect(savedOptions.configOptions?.find((option) => option.id === 'reasoning-effort')?.currentValue).toBe('high');
    expect(savedOptions.configOptions?.find((option) => option.id === 'speed')?.currentValue).toBe('fast');
    expect(savedOptions.configOptions?.find((option) => option.id === 'execution-environment')?.currentValue).toBe('orb');
    expect(savedOptions.configOptions?.find((option) => option.id === 'permission')?.currentValue).toBe('bypass');

    await expect(agent.sessionOptions({ cwd: '/repo', sessionId: 'S-unknown-000000' })).rejects.toMatchObject({
      code: -32002,
      data: { sessionId: 'S-unknown-000000' },
    });

    process.env.AMP_ACP_DEFAULT_EXECUTOR = 'orb';
    try {
      const orb = await agent.sessionOptions({ cwd: '/tmp' });
      expect(orb.configOptions?.find((option) => option.id === 'execution-environment')?.currentValue).toBe('orb');
    } finally {
      delete process.env.AMP_ACP_DEFAULT_EXECUTOR;
    }
  });

  it('deletes mappings idempotently and keeps load and resume unavailable afterwards', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Delete me' }],
    });

    await agent.deleteSession({ sessionId: session.sessionId });
    await agent.deleteSession({ sessionId: session.sessionId });
    await agent.deleteSession({ sessionId: 'S-unknown-000000' });
    await agent.closeSession({ sessionId: 'S-unknown-000000' });
    await expect(agent.deleteSession({ sessionId: 'not-a-session' }))
      .rejects.toThrow('Invalid ACP session ID');

    expect((await agent.listSessions({})).sessions).toEqual([]);
    await expect(agent.loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] }))
      .rejects.toThrow('No durable Amp thread mapping');
    await expect(agent.resumeSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] }))
      .rejects.toThrow('No durable Amp thread mapping');
  });

  it('closes an in-memory session but keeps its mapping for load', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'Close keeps me' }],
    });

    await agent.closeSession({ sessionId: session.sessionId });
    await agent.closeSession({ sessionId: session.sessionId });
    expect(agent.sessions.has(session.sessionId)).toBe(false);
    expect((await agent.listSessions({})).sessions[0]!.title).toBe('Close keeps me');

    const restarted = createAgent();
    await restarted.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const loaded = await restarted.loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });
    expect(loaded.configOptions).toBeDefined();
  });

  it('drops a never-used new session on close, even after a config change', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'permission', value: 'bypass' });
    expect((await agent.listSessions({})).sessions).toHaveLength(1);

    await agent.closeSession({ sessionId: session.sessionId });

    expect((await agent.listSessions({})).sessions).toEqual([]);
    await expect(createAgent().loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] }))
      .rejects.toThrow('No durable Amp thread mapping');
  });

  it('drops only never-used sessions it created on shutdown', async () => {
    const store = new FileThreadMappingStore(stateDir);
    await store.save({ sessionId: 'S-other-000000', threadId: null, cwd: '/tmp' });

    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const unused = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const prompted = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({ sessionId: prompted.sessionId, prompt: [{ type: 'text', text: 'Keep me' }] });
    const steered = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.extMethod('_amp/session/steer', {
      sessionId: steered.sessionId,
      steerId: 'steer-1',
      prompt: [{ type: 'text', text: 'Keep me too' }],
    });
    await agent.resumeSession({ sessionId: 'S-other-000000', cwd: '/tmp', mcpServers: [] });

    await agent.shutdown();
    await agent.shutdown();

    expect(await store.load(unused.sessionId)).toBeNull();
    expect((await store.load(prompted.sessionId))?.threadId).toBe(threadId);
    expect(await store.load(steered.sessionId)).not.toBeNull();
    expect(await store.load('S-other-000000')).not.toBeNull();
  });

  it('keeps a new session that another process has used since', async () => {
    const store = new FileThreadMappingStore(stateDir);
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await store.save({ sessionId: session.sessionId, threadId, cwd: '/tmp', title: 'Used elsewhere' });

    await agent.closeSession({ sessionId: session.sessionId });
    await agent.shutdown();

    expect((await store.load(session.sessionId))?.threadId).toBe(threadId);
  });

  it('logs a failed drop instead of failing close or shutdown', async () => {
    const store = new FileThreadMappingStore(stateDir);
    const failing: ThreadMappingStore = {
      load: (sessionId) => store.load(sessionId),
      save: (mapping) => store.save(mapping),
      delete: async () => { throw new Error('disk gone'); },
    };
    const agent = createAgent(fastTransport(), failing);
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const closed = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(agent.closeSession({ sessionId: closed.sessionId })).resolves.toEqual({});
    await expect(agent.shutdown()).resolves.toBeUndefined();
  });

  it('does not let a hung drop block shutdown', async () => {
    const store = new FileThreadMappingStore(stateDir);
    const hanging: ThreadMappingStore = {
      load: () => new Promise(() => {}),
      save: (mapping) => store.save(mapping),
    };
    const agent = createAgent(fastTransport(), hanging);
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(agent.shutdown(10)).resolves.toBeUndefined();
  });

  it('cancels running turns on shutdown and waits for Amp to stop', async () => {
    let started!: () => void;
    const turnStarted = new Promise<void>((resolve) => { started = resolve; });
    let stopped!: () => void;
    const ampStopped = new Promise<void>((resolve) => { stopped = resolve; });
    const slow: AmpTransport = {
      name: 'cli',
      async *execute({ signal }): AsyncIterable<AmpStreamMessage> {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        started();
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
      closeAll: () => ampStopped,
    };
    const agent = createAgent(slow);
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const active = agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'long task' }] });
    await turnStarted;

    let shutDown = false;
    const shutdown = agent.shutdown().then(() => { shutDown = true; });
    await expect(active).resolves.toEqual({ stopReason: 'cancelled' });
    expect(shutDown).toBe(false);

    stopped();
    await shutdown;
    expect(shutDown).toBe(true);
  });

  it('cancels active and queued turns when a session is deleted', async () => {
    let started!: () => void;
    const turnStarted = new Promise<void>((resolve) => { started = resolve; });
    const slow: AmpTransport = {
      name: 'cli',
      async *execute({ signal }): AsyncIterable<AmpStreamMessage> {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        started();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      },
    };

    const agent = createAgent(slow);
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const active = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'active' }],
    });
    await turnStarted;
    const queued = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'queued' }],
    });

    await agent.deleteSession({ sessionId: session.sessionId });

    await expect(active).resolves.toEqual({ stopReason: 'cancelled' });
    await expect(queued).resolves.toEqual({ stopReason: 'cancelled' });
    expect((await agent.listSessions({})).sessions).toEqual([]);
  });

  it('keeps a busy session on resume so cancel still reaches its turn', async () => {
    let started!: () => void;
    const turnStarted = new Promise<void>((resolve) => { started = resolve; });
    const slow: AmpTransport = {
      name: 'cli',
      async *execute({ signal }): AsyncIterable<AmpStreamMessage> {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        started();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    };

    const agent = createAgent(slow);
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const active = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'active' }],
    });
    await turnStarted;
    const live = agent.sessions.get(session.sessionId);

    await agent.resumeSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });
    expect(agent.sessions.get(session.sessionId)).toBe(live);

    await agent.cancel({ sessionId: session.sessionId });
    await expect(active).resolves.toEqual({ stopReason: 'cancelled' });
  });
});
