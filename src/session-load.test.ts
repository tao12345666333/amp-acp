import type { AcpClient } from './acp-client.js';
import { describe, it, beforeEach, afterEach, expect, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileThreadMappingStore } from './thread-mapping-store.js';
import type { AmpModel as DiscoveredAmpModel } from './agent-models.js';

const capturedCalls: { options: Record<string, unknown> }[] = [];

mock.module('@ampcode/sdk', () => ({
  execute: ({ options }: { options: Record<string, unknown> }) => {
    capturedCalls.push({ options });
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'T-01234567-89ab-cdef-0123-456789abcdef' };
      yield { type: 'result', subtype: 'success', is_error: false };
    })();
  },
}));

const [{ AmpAcpAgent }, { createAmpTransport }] = await Promise.all([
  import('./server.js'),
  import('./amp-transport.js'),
]);

const mockClient = {
  sessionUpdate: async () => {},
  readTextFile: async () => ({ text: '' }),
  writeTextFile: async () => ({}),
  requestPermission: async () => ({ optionId: '' }),
  createTerminal: async () => ({ id: '' }),
  extMethod: async () => ({}),
  extNotification: async () => {},
} as unknown as AcpClient;

const noHistory = async () => [];

function createAgent(
  discoverModels: () => DiscoveredAmpModel[] = () => [{ modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5' }],
): InstanceType<typeof AmpAcpAgent> {
  return new AmpAcpAgent(mockClient, createAmpTransport('sdk'), {
    orbTransport: {
      name: 'sdk',
      async *execute({ options }) {
        capturedCalls.push({ options: { ...options } });
        yield { type: 'system', subtype: 'init', session_id: 'T-01234567-89ab-cdef-0123-456789abcdef' };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    },
    exportThread: noHistory,
    replayRetry: { attempts: 1, delayMs: 0 },
    discoverPluginModes: () => [],
    discoverModels,
  });
}

describe('AmpAcpAgent session/load', () => {
  let stateDir: string;
  const originalStateDir = process.env.AMP_ACP_STATE_DIR;
  const originalPluginReadyTimeout = process.env.AMP_ACP_PLUGIN_READY_TIMEOUT;

  beforeEach(() => {
    capturedCalls.length = 0;
    // Keep turns on the mocked SDK transport instead of its CLI fallback.
    process.env.AMP_ACP_PLUGIN_READY_TIMEOUT = '0';
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-acp-state-'));
    process.env.AMP_ACP_STATE_DIR = stateDir;
  });

  afterEach(() => {
    if (originalStateDir === undefined) delete process.env.AMP_ACP_STATE_DIR;
    else process.env.AMP_ACP_STATE_DIR = originalStateDir;
    if (originalPluginReadyTimeout === undefined) delete process.env.AMP_ACP_PLUGIN_READY_TIMEOUT;
    else process.env.AMP_ACP_PLUGIN_READY_TIMEOUT = originalPluginReadyTimeout;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('advertises the loadSession capability', async () => {
    const agent = createAgent();
    const response = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    expect(response.agentCapabilities?.loadSession).toBe(true);
  });

  it('rejects loading an unknown session', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });

    await expect(
      agent.loadSession({ sessionId: 'S-unknown-000000', cwd: '/tmp', mcpServers: [] }),
    ).rejects.toThrow('Invalid params');
  });

  it('resumes the Amp thread across agent restarts', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.continue).toBeUndefined();

    // Simulate a fresh amp-acp process: new agent instance, empty session map.
    const second = createAgent();
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const loaded = await second.loadSession({
      sessionId: session.sessionId,
      cwd: '/tmp',
      mcpServers: [],
    });
    expect(loaded.configOptions).toBeDefined();

    await second.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'continue please' }],
    });

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[1]!.options.continue).toBe('T-01234567-89ab-cdef-0123-456789abcdef');
  });

  it('restores persisted permission mode, Model, reasoning effort, and execution environment', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'anthropic/claude-opus-5-5',
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'xhigh',
    });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    });

    const second = createAgent();
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const loaded = await second.loadSession({
      sessionId: session.sessionId,
      cwd: '/tmp',
      mcpServers: [],
    });

    const byId = new Map(loaded.configOptions?.map((option) => [option.id, option]));
    expect(byId.get('amp-model')?.currentValue).toBe('anthropic/claude-opus-5-5');
    expect(byId.get('permission')?.currentValue).toBe('bypass');
    expect(byId.get('reasoning-effort')?.currentValue).toBe('xhigh');
    expect(byId.get('execution-environment')?.currentValue).toBe('orb');

    await second.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'continue' }],
    });
    const lastCall = capturedCalls.at(-1)!;
    expect(lastCall.options.mode).toBeUndefined();
    expect(lastCall.options.thinking).toBe(true);
    expect(lastCall.options.executor).toBe('orb');
    // Explicit models retain their settings for the SDK's CLI fallback.
    expect(lastCall.options.model).toBe('anthropic/claude-opus-5-5');
    expect(lastCall.options.effort).toBe('xhigh');
    // Local-only options stay off Orb prompts even though bypass was persisted.
    expect(lastCall.options.dangerouslyAllowAll).toBeUndefined();
  });

  it('keeps a persisted effort that the current discovery no longer lists', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'anthropic/claude-opus-5-5',
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'xhigh',
    });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    // A later process discovers a shorter effort list for the same model.
    const narrowed = createAgent(() => [
      { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high'] },
    ]);
    await narrowed.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const loaded = await narrowed.loadSession({
      sessionId: session.sessionId,
      cwd: '/tmp',
      mcpServers: [],
    });

    const byId = new Map(loaded.configOptions?.map((option) => [option.id, option]));
    expect(byId.get('reasoning-effort')?.currentValue).toBe('xhigh');
    // Loading must not overwrite the saved choice with the narrowed value.
    const store = new FileThreadMappingStore(stateDir);
    expect((await store.load(session.sessionId))?.effort).toBe('xhigh');
  });

  it('replays thread history as session/update notifications on load', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    const updates: unknown[] = [];
    const capturingClient = {
      ...mockClient,
      sessionUpdate: async (notification: unknown) => {
        updates.push(notification);
      },
    } as unknown as AcpClient;

    const exportedThreads: string[] = [];
    const fakeExport = async (threadId: string) => {
      exportedThreads.push(threadId);
      return [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'pondering' }, { type: 'text', text: 'hi there' }] },
        { role: 'info', content: [{ type: 'summary', summary: 'skip me' }] },
      ];
    };

    const second = new AmpAcpAgent(capturingClient, createAmpTransport('sdk'), {
      exportThread: fakeExport,
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await second.loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });

    expect(exportedThreads).toEqual(['T-01234567-89ab-cdef-0123-456789abcdef']);
    const kinds = (updates as { update: { sessionUpdate: string } }[]).map((u) => u.update.sessionUpdate);
    expect(kinds).toEqual([
      'user_message_chunk',
      'agent_thought_chunk',
      'agent_message_chunk',
      'session_info_update',
    ]);
    const texts = (updates as { update: { content?: { text?: string } } }[])
      .map((u) => u.update.content?.text)
      .filter(Boolean);
    expect(texts).toEqual(['hello', 'pondering', 'hi there']);
  });

  it('still loads the session when history export fails', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    const failingExport = async () => {
      throw new Error('export unavailable');
    };
    const second = new AmpAcpAgent(mockClient, createAmpTransport('sdk'), {
      exportThread: failingExport,
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const loaded = await second.loadSession({ sessionId: session.sessionId, cwd: '/tmp', mcpServers: [] });
    expect(loaded.configOptions).toBeDefined();
  });

  it('keeps sessions loadable before the first prompt completes', async () => {
    const agent = createAgent();
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    // In-memory sessions without a thread yet are still valid to load.
    const loaded = await agent.loadSession({
      sessionId: session.sessionId,
      cwd: '/tmp',
      mcpServers: [],
    });
    expect(loaded.configOptions).toBeDefined();
  });

  it('restores persisted settings on session/resume too', async () => {
    const first = createAgent();
    await first.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await first.newSession({ cwd: '/tmp', mcpServers: [] });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await first.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'anthropic/claude-opus-5-5',
    });
    await first.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    const second = createAgent();
    await second.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const resumed = await second.resumeSession({
      sessionId: session.sessionId,
      cwd: '/tmp',
      mcpServers: [],
    });

    const byId = new Map(resumed.configOptions?.map((option) => [option.id, option]));
    expect(byId.get('amp-model')?.currentValue).toBe('anthropic/claude-opus-5-5');
  });
});
