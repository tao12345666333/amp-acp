import type { AcpClient } from './acp-client.js';
import { describe, it, beforeEach, afterEach, expect, mock } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AmpExecutionOptions, AmpExecutionRequest, AmpTransport } from './amp-transport.js';
import { FileThreadMappingStore, type AmpThreadMapping } from './thread-mapping-store.js';

const capturedCalls: { options: Record<string, unknown> }[] = [];
const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
const mappings = new Map<string, AmpThreadMapping>();

mock.module('@ampcode/sdk', () => ({
  execute: ({ options }: { options: Record<string, unknown> }) => {
    capturedCalls.push({ options });
    return (async function* () {
      yield { type: 'system', subtype: 'init', session_id: threadId };
      yield { type: 'result', subtype: 'success', is_error: false };
    })();
  },
}));

const [{ AmpAcpAgent }, { createAmpTransport }] = await Promise.all([
  import('./server.js'),
  import('./amp-transport.js'),
]);

const noDiscovery = { discoverModels: () => [], discoverPluginModes: () => [] };

const mockClient = {
  sessionUpdate: async () => {},
  readTextFile: async () => ({ text: '' }),
  writeTextFile: async () => ({}),
  requestPermission: async () => ({ optionId: '' }),
  createTerminal: async () => ({ id: '' }),
  extMethod: async () => ({}),
  extNotification: async () => {},
} as unknown as AcpClient;

describe('AmpAcpAgent prompt() continue option', () => {
  let agent: InstanceType<typeof AmpAcpAgent>;
  const originalEnv = process.env.AMP_ACP_CONTINUE_LATEST;
  const originalOrbProject = process.env.AMP_ACP_ORB_PROJECT;
  const originalPluginReadyTimeout = process.env.AMP_ACP_PLUGIN_READY_TIMEOUT;

  beforeEach(async () => {
    capturedCalls.length = 0;
    mappings.clear();
    delete process.env.AMP_ACP_CONTINUE_LATEST;
    delete process.env.AMP_ACP_ORB_PROJECT;
    // Keep turns on the mocked SDK transport instead of its CLI fallback.
    process.env.AMP_ACP_PLUGIN_READY_TIMEOUT = '0';
    // Isolate from plugin modes installed on the developer machine.
    agent = new AmpAcpAgent(mockClient, createAmpTransport('sdk'), {
      threadStore: {
        load: async (sessionId) => mappings.get(sessionId) ?? null,
        save: async (mapping) => {
          mappings.set(mapping.sessionId, mapping);
        },
      },
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AMP_ACP_CONTINUE_LATEST;
    } else {
      process.env.AMP_ACP_CONTINUE_LATEST = originalEnv;
    }
    if (originalOrbProject === undefined) {
      delete process.env.AMP_ACP_ORB_PROJECT;
    } else {
      process.env.AMP_ACP_ORB_PROJECT = originalOrbProject;
    }
    if (originalPluginReadyTimeout === undefined) {
      delete process.env.AMP_ACP_PLUGIN_READY_TIMEOUT;
    } else {
      process.env.AMP_ACP_PLUGIN_READY_TIMEOUT = originalPluginReadyTimeout;
    }
  });

  it('does not set continue on first prompt when env var is unset (default)', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.continue).toBeUndefined();
    // No model or agent mode is selected by default; Amp picks.
    expect(capturedCalls[0]!.options.mode).toBeUndefined();
    expect(capturedCalls[0]!.options.model).toBeUndefined();
  });

  it('passes a selected agent mode to the SDK', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: 'grok45' });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.mode).toBe('grok45');
    expect(capturedCalls[0]!.options.model).toBeUndefined();
  });

  it('passes a selected model to the CLI transport', async () => {
    const localCalls: { options: Record<string, unknown> }[] = [];
    const localTransport = {
      name: 'cli' as const,
      async *execute({ options }: { options: Record<string, unknown> }) {
        localCalls.push({ options });
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, localTransport, {
      discoverPluginModes: () => [],
      discoverModels: () => [{ modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5' }],
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'anthropic/claude-opus-5-5',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(localCalls).toHaveLength(1);
    expect(localCalls[0]!.options.model).toBe('anthropic/claude-opus-5-5');
    expect(localCalls[0]!.options.mode).toBeUndefined();
  });

  it('restarts the CLI process after a config change', async () => {
    const transport: AmpTransport = {
      name: 'cli',
      async *execute() {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, noDiscovery);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    })).resolves.toMatchObject({ configOptions: expect.any(Array) });
    expect(agent.sessions.get(session.sessionId)?.processStarted).toBe(false);
  });

  it('refuses a model or effort change once Amp created the thread', async () => {
    const transport: AmpTransport = {
      name: 'cli',
      async *execute() {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, {
      discoverPluginModes: () => [],
      discoverModels: () => [
        { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high'] },
        { modelId: 'openai/gpt-6-sol', name: 'GPT-6 Sol', efforts: ['low', 'high'] },
      ],
    });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: 'anthropic/claude-opus-5-5' });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'reasoning-effort', value: 'low' });
    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'hello' }] });

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'openai/gpt-6-sol',
    })).rejects.toThrow('Start a new session');
    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'high',
    })).rejects.toThrow('Start a new session');
    // Re-applying the current values is not a change.
    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'low',
    })).resolves.toMatchObject({ configOptions: expect.any(Array) });
    expect(agent.sessions.get(session.sessionId)).toMatchObject({ model: 'anthropic/claude-opus-5-5', effort: 'low' });
  });

  it('refuses a model or effort change while the first turn is creating the thread', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transport: AmpTransport = {
      name: 'sdk',
      async *execute() {
        started.resolve();
        await release.promise;
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, {
      discoverPluginModes: () => [],
      discoverModels: () => [
        { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'high'] },
        { modelId: 'openai/gpt-6-sol', name: 'GPT-6 Sol', efforts: ['low', 'high'] },
      ],
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: 'anthropic/claude-opus-5-5' });
    const prompt = agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    try {
      await started.promise;
      // Amp has not reported the thread ID yet, but the turn already pinned it.
      expect(agent.sessions.get(session.sessionId)?.threadId ?? null).toBeNull();
      await expect(agent.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: 'amp-model',
        value: 'openai/gpt-6-sol',
      })).rejects.toThrow('Start a new session');
      await expect(agent.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: 'reasoning-effort',
        value: 'high',
      })).rejects.toThrow('Start a new session');
      // Rejected changes must not desync the session from the running thread.
      expect(agent.sessions.get(session.sessionId)).toMatchObject({
        model: 'anthropic/claude-opus-5-5',
        effort: 'auto',
      });
      release.resolve();
      expect((await prompt).stopReason).toBe('end_turn');
      expect(agent.sessions.get(session.sessionId)?.threadId).toBe(threadId);
    } finally {
      release.resolve();
      await prompt;
    }
  });

  it('allows config changes after cancellation before Amp reports its thread ID', async () => {
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request) {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('Amp CLI prompt was cancelled');
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, noDiscovery);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const prompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await prompt).stopReason).toBe('cancelled');

    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    })).resolves.toMatchObject({ configOptions: expect.any(Array) });
    expect(agent.sessions.get(session.sessionId)?.processStarted).toBe(false);
  });

  it('preserves rejected permission changes through cancellation and restart', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'amp-acp-config-'));
    const started = Promise.withResolvers<void>();
    const calls: AmpExecutionOptions[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request) {
        calls.push(request.options);
        yield { type: 'system', subtype: 'init', session_id: threadId };
        if (calls.length === 1) {
          started.resolve();
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI prompt was cancelled');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    const options = {
      threadStore: new FileThreadMappingStore(stateDir),
      discoverPluginModes: () => [],
      discoverModels: () => [],
    };
    agent = new AmpAcpAgent(mockClient, transport, options);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const prompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    try {
      await started.promise;
      await expect(agent.setSessionConfigOption({
        sessionId: session.sessionId, configId: 'permission', value: 'default',
      })).resolves.toMatchObject({ configOptions: expect.any(Array) });
      await expect(agent.setSessionConfigOption({
        sessionId: session.sessionId, configId: 'permission', value: 'bypass',
      })).rejects.toThrow('Session configuration cannot change while a prompt is active');
      await agent.cancel({ sessionId: session.sessionId });
      expect((await prompt).stopReason).toBe('cancelled');
      agent.close();

      agent = new AmpAcpAgent(mockClient, transport, {
        ...options, threadStore: new FileThreadMappingStore(stateDir),
      });
      const resumed = await agent.resumeSession({
        sessionId: session.sessionId, cwd: '/tmp', mcpServers: [],
      });
      expect(resumed.configOptions).toContainEqual(expect.objectContaining({
        id: 'permission', currentValue: 'default',
      }));
      await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'resume' }] });
      expect(calls[1]!.dangerouslyAllowAll).toBeUndefined();

      await agent.setSessionConfigOption({
        sessionId: session.sessionId, configId: 'permission', value: 'bypass',
      });
      await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'idle change' }] });
      expect(calls[2]!.dangerouslyAllowAll).toBe(true);
    } finally {
      await agent.cancel({ sessionId: session.sessionId });
      await prompt;
      agent.close();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('steers after cancellation before Amp reports its thread ID', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI prompt was cancelled');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, noDiscovery);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });

    expect(requests.map(({ options, steer }) => ({ continue: options.continue, steer }))).toEqual([
      { continue: undefined, steer: false },
      { continue: undefined, steer: true },
    ]);
  });

  it('does not steer after cancellation when the transport terminates the process', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      async *execute(request) {
        requests.push(request);
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI prompt was cancelled');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, noDiscovery);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (!agent.sessions.get(session.sessionId)?.active) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'try again' }],
    });

    expect(requests.map(({ steer }) => steer)).toEqual([false, false]);
  });

  it('keeps an immediate steering replacement cancellable while the old prompt unwinds', async () => {
    let releaseCancelledPrompt!: () => void;
    const cancelledPromptReleased = new Promise<void>((resolve) => {
      releaseCancelledPrompt = resolve;
    });
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        await new Promise<void>((resolve) => {
          request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (requests[0] === request) await cancelledPromptReleased;
        throw new Error('Amp CLI prompt was cancelled');
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, noDiscovery);
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    while (requests.length < 1) await Promise.resolve();
    await agent.cancel({ sessionId: session.sessionId });

    const replacementPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });
    while (requests.length < 2) await Promise.resolve();
    releaseCancelledPrompt();
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.cancel({ sessionId: session.sessionId });
    expect((await replacementPrompt).stopReason).toBe('cancelled');
  });

  it('passes selected permission config to the SDK', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'permission', value: 'bypass' });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.dangerouslyAllowAll).toBe(true);
  });

  it('streams thinking to the SDK and rejects an effort without a model', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    // Amp accepts --effort only with --model.
    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'high',
    })).rejects.toThrow('Unsupported reasoning effort');
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.effort).toBeUndefined();
    expect(capturedCalls[0]!.options.thinking).toBe(true);
  });

  it('passes reasoning effort to a CLI transport', async () => {
    const calls: AmpExecutionOptions[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      async *execute({ options }) {
        calls.push(options);
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    const cliAgent = new AmpAcpAgent(mockClient, transport, {
      threadStore: {
        load: async (sessionId) => mappings.get(sessionId) ?? null,
        save: async (mapping) => {
          mappings.set(mapping.sessionId, mapping);
        },
      },
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await cliAgent.initialize({ protocolVersion: 1, clientCapabilities: {} });

    const session = await cliAgent.newSession({ cwd: '/tmp', mcpServers: [] });
    await cliAgent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'amp-model',
      value: 'anthropic/claude-opus-5-5',
    });
    await cliAgent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'reasoning-effort',
      value: 'xhigh',
    });
    await cliAgent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe('anthropic/claude-opus-5-5');
    expect(calls[0]!.effort).toBe('xhigh');
    expect(calls[0]!.thinking).toBe(true);
  });

  it('narrows effort to the selected model and resets it when the model lacks it', async () => {
    const modelAgent = new AmpAcpAgent(mockClient, createAmpTransport('sdk'), {
      discoverPluginModes: () => [],
      discoverModels: () => [
        { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'max'] },
        { modelId: 'zhipuai/glm-5.3-flash', name: 'GLM-5.3-Flash', efforts: ['low', 'high'] },
      ],
    });
    const session = await modelAgent.newSession({ cwd: '/tmp', mcpServers: [] });
    const effortOption = (options: { id: string }[] | null | undefined) =>
      options?.find((option) => option.id === 'reasoning-effort') as
        { currentValue: string; options: { value: string }[] } | undefined;

    expect(effortOption(session.configOptions)?.options.map((option) => option.value)).toEqual(['auto']);
    // Clients such as Paseo list each model's efforts before a model is selected.
    const models = session.configOptions?.find((option) => option.id === 'amp-model') as
      { options: { value: string; _meta?: { reasoningEfforts: { id: string; label: string; description?: string; default?: boolean }[] } }[] } | undefined;
    expect(models?.options.map((option) => [option.value, option._meta?.reasoningEfforts.map((effort) => effort.id)])).toEqual([
      ['default', undefined],
      ['anthropic/claude-opus-5-5', ['auto', 'low', 'medium', 'high', 'max']],
      ['zhipuai/glm-5.3-flash', ['auto', 'low', 'high']],
    ]);
    const claudeEfforts = models?.options[1]?._meta?.reasoningEfforts;
    expect(claudeEfforts?.[0]).toMatchObject({ id: 'auto', label: 'Auto', default: true });
    expect(claudeEfforts?.[1]).toMatchObject({ id: 'low', label: 'Low', default: false });
    expect(claudeEfforts?.[1]?.description).toBeString();

    await modelAgent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: 'anthropic/claude-opus-5-5' });
    const withMax = await modelAgent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'reasoning-effort', value: 'max' });
    expect(effortOption(withMax.configOptions)).toMatchObject({ currentValue: 'max' });
    expect(effortOption(withMax.configOptions)?.options.map((option) => option.value)).toEqual(['auto', 'low', 'medium', 'high', 'max']);

    const switched = await modelAgent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: 'zhipuai/glm-5.3-flash' });
    expect(effortOption(switched.configOptions)).toMatchObject({ currentValue: 'auto' });
    expect(effortOption(switched.configOptions)?.options.map((option) => option.value)).toEqual(['auto', 'low', 'high']);
  });

  it('omits effort when auto is selected and can disable thinking', async () => {
    const saved = process.env.AMP_ACP_DISABLE_THINKING;
    process.env.AMP_ACP_DISABLE_THINKING = '1';
    try {
      const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      await agent.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]!.options.effort).toBeUndefined();
      expect(capturedCalls[0]!.options.thinking).toBe(false);
    } finally {
      if (saved === undefined) {
        delete process.env.AMP_ACP_DISABLE_THINKING;
      } else {
        process.env.AMP_ACP_DISABLE_THINKING = saved;
      }
    }
  });

  it('uses the SDK for Orb execution and omits local-only options', async () => {
    process.env.AMP_ACP_ORB_PROJECT = 'acme/widgets';
    const localTransport = {
      name: 'cli' as const,
      async *execute() {
        throw new Error('local transport should not execute an Orb prompt');
      },
    };
    agent = new AmpAcpAgent(mockClient, localTransport, {
      orbTransport: createAmpTransport('sdk'),
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({
      cwd: '/tmp',
      mcpServers: [{ name: 'local', command: 'node', args: ['server.js'], env: [] }],
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello from Orb' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options).toMatchObject({
      executor: 'orb',
      project: 'acme/widgets',
    });
    expect(capturedCalls[0]!.options.mode).toBeUndefined();
    expect(capturedCalls[0]!.options.model).toBeUndefined();
    expect(capturedCalls[0]!.options.dangerouslyAllowAll).toBeUndefined();
    expect(capturedCalls[0]!.options.mcpConfig).toBeUndefined();
  });

  it('continues the same Orb thread on subsequent prompts', async () => {
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    });

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]!.options.executor).toBe('orb');
    expect(capturedCalls[1]!.options).toMatchObject({
      executor: 'orb',
      continue: threadId,
    });
  });

  it('restarts the local CLI process before switching execution environment', async () => {
    process.env.AMP_ACP_ORB_PROJECT = 'acme/widgets';
    const localCalls: { options: Record<string, unknown> }[] = [];
    const localTransport = {
      name: 'cli' as const,
      async *execute({ options }: { options: Record<string, unknown> }) {
        localCalls.push({ options });
        yield { type: 'system', subtype: 'init', session_id: threadId };
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, localTransport, {
      orbTransport: createAmpTransport('sdk'),
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
    const session = await agent.newSession({
      cwd: '/tmp',
      mcpServers: [{ name: 'local', command: 'node', args: ['server.js'], env: [] }],
    });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'permission',
      value: 'bypass',
    });

    await agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'local' }] });
    await expect(agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    })).resolves.toMatchObject({ configOptions: expect.any(Array) });
    expect(agent.sessions.get(session.sessionId)?.processStarted).toBe(false);

    expect(localCalls).toHaveLength(1);
    expect(localCalls[0]!.options).toMatchObject({
      executor: 'local',
      dangerouslyAllowAll: true,
      mcpConfig: { local: { command: 'node', args: ['server.js'] } },
    });
    expect(capturedCalls).toHaveLength(0);
  });

  it('sets continue=true on first prompt when AMP_ACP_CONTINUE_LATEST is set', async () => {
    process.env.AMP_ACP_CONTINUE_LATEST = '1';
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });

    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.options.continue).toBe(true);
  });

  it('passes captured threadId on subsequent prompts regardless of env var', async () => {
    process.env.AMP_ACP_CONTINUE_LATEST = '1';
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'second' }],
    });

    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]!.options.continue).toBe(true);
    expect(capturedCalls[1]!.options.continue).toBe(threadId);
  });

  it('marks the prompt after cancellation as a steer into the active Amp thread', async () => {
    const requests: AmpExecutionRequest[] = [];
    const transport: AmpTransport = {
      name: 'cli',
      supportsSteering: true,
      async *execute(request) {
        requests.push(request);
        yield { type: 'system', subtype: 'init', session_id: threadId };
        if (requests.length === 1) {
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) {
              resolve();
              return;
            }
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new Error('Amp CLI process was aborted');
        }
        yield { type: 'result', subtype: 'success', is_error: false };
      },
    };
    agent = new AmpAcpAgent(mockClient, transport, {
      ...noDiscovery,
      threadStore: {
        load: async (sessionId) => mappings.get(sessionId) ?? null,
        save: async (mapping) => {
          mappings.set(mapping.sessionId, mapping);
        },
      },
    });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const firstPrompt = agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'first' }],
    });

    while (agent.sessions.get(session.sessionId)?.threadId !== threadId) {
      await Promise.resolve();
    }
    await agent.cancel({ sessionId: session.sessionId });
    expect((await firstPrompt).stopReason).toBe('cancelled');

    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'change direction' }],
    });
    await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'later follow-up' }],
    });

    expect(requests.map(({ options, steer }) => ({ continue: options.continue, steer }))).toEqual([
      { continue: undefined, steer: false },
      { continue: threadId, steer: true },
      { continue: threadId, steer: false },
    ]);
  });
});
