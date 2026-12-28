import type { AcpClient } from './acp-client.js';
import { afterEach, describe, expect, it } from 'bun:test';
import type { ClientCapabilities, PromptResponse, SessionNotification } from '@agentclientprotocol/sdk/unstable';
import type { AmpStreamMessage, AmpTransport } from './amp-transport.js';
import type { AmpThreadMapping } from './thread-mapping-store.js';
import { AmpAcpAgent } from './server.js';
import {
  contextWindowSize,
  isMcpProblemStatus,
  mcpStatusReports,
  permissionDenialNames,
  stopReasonFromAssistant,
} from './turn-events.js';

const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';

function fakeTransport(messages: AmpStreamMessage[]): AmpTransport {
  return {
    name: 'cli',
    async *execute() {
      for (const message of messages) yield message;
    },
  };
}

interface RunResult {
  response: PromptResponse;
  updates: SessionNotification[];
  agent: AmpAcpAgent;
  sessionId: string;
}

async function runPrompt(
  messages: AmpStreamMessage[],
  clientCapabilities: ClientCapabilities = {},
): Promise<RunResult> {
  const updates: SessionNotification[] = [];
  const mappings = new Map<string, AmpThreadMapping>();
  const client = {
    sessionUpdate: async (notification: SessionNotification) => {
      updates.push(notification);
    },
  } as unknown as AcpClient;
  const agent = new AmpAcpAgent(client, fakeTransport(messages), {
    threadStore: {
      load: async (sessionId) => mappings.get(sessionId) ?? null,
      save: async (mapping) => {
        mappings.set(mapping.sessionId, mapping);
      },
    },
    discoverPluginModes: () => [],
    discoverModels: () => [],
  });
  await agent.initialize({ protocolVersion: 1, clientCapabilities });
  const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
  const response = await agent.prompt({
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'hello' }],
  });
  return { response, updates, agent, sessionId: session.sessionId };
}

const updateKinds = (updates: SessionNotification[], kind: string) =>
  updates.filter((notification) => notification.update.sessionUpdate === kind).map((notification) => notification.update);

describe('prompt usage, stop reason, and notices', () => {
  const originalSize = process.env.AMP_ACP_CONTEXT_WINDOW_SIZE;

  afterEach(() => {
    if (originalSize === undefined) {
      delete process.env.AMP_ACP_CONTEXT_WINDOW_SIZE;
    } else {
      process.env.AMP_ACP_CONTEXT_WINDOW_SIZE = originalSize;
    }
  });

  it('sends usage updates for the latest model call and deduplicates unchanged values', async () => {
    delete process.env.AMP_ACP_CONTEXT_WINDOW_SIZE;
    const { response, updates } = await runPrompt([
      { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
      {
        type: 'assistant',
        session_id: threadId,
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: 'a' }],
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900 },
          stop_reason: 'end_turn',
        },
      },
      {
        type: 'assistant',
        session_id: threadId,
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: 'b' }],
          usage: { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 900 },
          stop_reason: 'end_turn',
        },
      },
      {
        type: 'assistant',
        session_id: threadId,
        message: {
          id: 'msg_2',
          content: [{ type: 'text', text: 'c' }],
          usage: { input_tokens: 30, output_tokens: 20, cache_creation_input_tokens: 200 },
          stop_reason: 'end_turn',
        },
      },
      { type: 'result', subtype: 'success', session_id: threadId, is_error: false },
    ]);

    const usages = updateKinds(updates, 'usage_update') as Array<{ used: number; size: number }>;
    expect(usages.map((usage) => usage.used)).toEqual([915, 950, 250]);
    expect(usages.every((usage) => usage.size === 200_000)).toBe(true);
    expect(response).toEqual({
      stopReason: 'end_turn',
      usage: {
        inputTokens: 40,
        outputTokens: 60,
        cachedReadTokens: 900,
        cachedWriteTokens: 200,
        totalTokens: 1200,
      },
    });
  });

  it('reports max_tokens from the final assistant response', async () => {
    const { response } = await runPrompt([
      { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
      {
        type: 'assistant',
        session_id: threadId,
        message: {
          id: 'msg_1',
          content: [{ type: 'text', text: 'cut off' }],
          stop_reason: 'max_tokens',
        },
      },
      { type: 'result', subtype: 'success', session_id: threadId, is_error: false },
    ]);
    expect(response.stopReason).toBe('max_tokens');
  });

  it('reports max_turn_requests from an error_max_turns result', async () => {
    const { response } = await runPrompt([
      { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
      { type: 'result', subtype: 'error_max_turns', session_id: threadId, is_error: true, error: 'max turns' },
    ]);
    expect(response.stopReason).toBe('max_turn_requests');
  });

  it.each(['execution unavailable', 'Request was aborted by the model provider'])(
    'rejects a prompt when Amp returns an execution error: %s',
    async (error) => {
      await expect(runPrompt([
        { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
        { type: 'result', subtype: 'error_during_execution', session_id: threadId, is_error: true, error },
      ])).rejects.toThrow(error);
    },
  );

  it('keeps user cancellation when Amp subsequently reports an execution error', async () => {
    const started = Promise.withResolvers<void>();
    const transport: AmpTransport = {
      name: 'cli',
      async *execute({ signal }) {
        yield { type: 'system', subtype: 'init', session_id: threadId };
        started.resolve();
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        yield {
          type: 'result', subtype: 'error_during_execution', is_error: true,
          error: 'Request was aborted by the model provider',
        };
      },
    };
    const agent = new AmpAcpAgent({ sessionUpdate: async () => {}, notify: async () => {} }, transport, {
      threadStore: { load: async () => null, save: async () => {} },
      discoverPluginModes: () => [],
      discoverModels: () => [],
    });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const prompt = agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'cancel me' }] });
    try {
      await started.promise;
      await agent.cancel({ sessionId: session.sessionId });
      expect(await prompt).toEqual({ stopReason: 'cancelled' });
    } finally {
      await agent.cancel({ sessionId: session.sessionId });
      await prompt;
      agent.close();
    }
  });

  it('preserves authentication errors in execution results', async () => {
    await expect(runPrompt([
      { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
      { type: 'result', subtype: 'error_during_execution', session_id: threadId, is_error: true, error: 'Unauthorized' },
    ])).rejects.toMatchObject({ code: -32000 });
  });

  describe('model rejected at thread creation', () => {
    const model = 'google-vertex/gemini-3.5-flash';
    const rejection = 'Amp CLI process exited with code 1: Error: Failed to create thread-actors thread: '
      + '400 {"error":{"name":"ZodError","message":"[{\\"code\\":\\"invalid_union\\"}]"}}';

    async function promptWithError(error: string, selection?: string) {
      const transport: AmpTransport = {
        name: 'cli',
        async *execute() {
          throw new Error(error);
        },
      };
      const agent = new AmpAcpAgent({ sessionUpdate: async () => {}, notify: async () => {} }, transport, {
        threadStore: { load: async () => null, save: async () => {} },
        discoverPluginModes: () => [],
        discoverModels: () => [],
      });
      const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      if (selection) {
        await agent.setSessionConfigOption({ sessionId: session.sessionId, configId: 'amp-model', value: selection });
      }
      return agent.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    }

    it('names the selected model before the original error', async () => {
      const detail = `Amp rejected the model "${model}". Choose another model.\n${rejection}`;
      await expect(promptWithError(rejection, model)).rejects.toMatchObject({
        code: -32603,
        message: `Internal error: ${detail}`,
        data: { details: detail },
      });
    });

    it.each([
      ['no model is selected', rejection, undefined],
      ['an agent mode is selected', rejection, 'acp-flash'],
      ['the error is not a rejected thread creation', 'Amp CLI process exited with code 1: model overloaded', model],
    ])('leaves the error unchanged when %s', async (_case, error, selection) => {
      await expect(promptWithError(error, selection)).rejects.toMatchObject({
        code: -32603,
        message: `Internal error: ${error}`,
        data: { details: error },
      });
    });

    it('keeps authentication errors as auth required', async () => {
      await expect(promptWithError('Unauthorized', model)).rejects.toMatchObject({ code: -32000 });
    });
  });

  it('falls back to an agent message when the client does not support notices', async () => {
    const { updates } = await runPrompt([
      {
        type: 'system',
        subtype: 'init',
        session_id: threadId,
        mcp_servers: [{ name: 'github', status: 'failed' }],
      },
      { type: 'result', subtype: 'success', session_id: threadId, is_error: false },
    ]);

    expect(updateKinds(updates, 'notice')).toHaveLength(0);
    expect(
      updateKinds(updates, 'agent_message_chunk').some(
        (update) => update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          update.content.text.includes('MCP server unavailable'),
      ),
    ).toBe(true);
  });

  it('sends MCP notices only when the client advertises support', async () => {
    const { updates } = await runPrompt(
      [
        {
          type: 'system',
          subtype: 'init',
          session_id: threadId,
          mcp_servers: [{ name: 'github', status: 'failed' }],
        },
        { type: 'result', subtype: 'success', session_id: threadId, is_error: false },
      ],
      { session: { notices: {} } },
    );

    const notices = updateKinds(updates, 'notice') as Array<{ severity: string; title: string; description?: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.severity).toBe('error');
    expect(notices[0]!.title).toBe('MCP server unavailable');
    expect(notices[0]!.description).toContain('github: failed');
  });

  it('sends one notice for a permission denial result', async () => {
    const { updates } = await runPrompt(
      [
        { type: 'system', subtype: 'init', session_id: threadId, mcp_servers: [] },
        {
          type: 'result',
          subtype: 'success',
          session_id: threadId,
          is_error: false,
          permission_denials: [{ tool_name: 'shell_command' }, { tool_name: 'edit_file' }],
        },
      ],
      { session: { notices: {} } },
    );

    const notices = updateKinds(updates, 'notice') as Array<{ severity: string; title: string; description?: string }>;
    expect(notices).toHaveLength(1);
    expect(notices[0]!.severity).toBe('warning');
    expect(notices[0]!.description).toContain('shell_command, edit_file');
  });

  async function runApprovalPrompt(
    client: AcpClient,
  ): Promise<{ response: PromptResponse; updates: SessionNotification[]; decisions: unknown[] }> {
    const updates: SessionNotification[] = [];
    const decisions: unknown[] = [];
    const recordingClient: AcpClient = {
      sessionUpdate: async (notification) => {
        updates.push(notification);
        await client.sessionUpdate(notification);
      },
      notify: (method, params) => client.notify(method, params),
      ...(client.requestPermission ? { requestPermission: (request) => client.requestPermission!(request) } : {}),
    };
    const transport: AmpTransport = {
      name: 'api',
      async *execute(request) {
        decisions.push(await request.onApproval!({
          toolCallId: 'TU-0123456789abcdefghijkl',
          toolName: 'shell_command',
          args: { command: 'ls' },
          reason: 'needs approval',
          context: 'thread',
        }));
        yield { type: 'result', subtype: 'success', is_error: false, session_id: threadId };
      },
    };
    const agent = new AmpAcpAgent(recordingClient, fakeTransport([]), {
      orbTransport: transport,
      discoverPluginModes: () => [],
      discoverModels: () => [],
      threadStore: {
        load: async () => null,
        save: async () => {},
      },
    });
    await agent.initialize({ protocolVersion: 1, clientCapabilities: { session: { notices: {} } } });
    const session = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await agent.setSessionConfigOption({
      sessionId: session.sessionId,
      configId: 'execution-environment',
      value: 'orb',
    });
    const response = await agent.prompt({
      sessionId: session.sessionId,
      prompt: [{ type: 'text', text: 'hello' }],
    });
    return { response, updates, decisions };
  }

  it('asks the client to approve an Amp tool call and returns its decision', async () => {
    const asked: unknown[] = [];
    const client = {
      sessionUpdate: async () => {},
      notify: async () => {},
      requestPermission: async (request: unknown) => {
        asked.push(request);
        return 'allow_once' as const;
      },
    } as AcpClient;
    const { response, decisions } = await runApprovalPrompt(client);
    expect(response.stopReason).toBe('end_turn');
    expect(decisions).toEqual(['approve']);
    expect(asked).toEqual([{
      sessionId: expect.stringMatching(/^S-/),
      toolCallId: 'TU-0123456789abcdefghijkl',
      toolName: 'shell_command',
      title: 'shell_command: needs approval',
      args: { command: 'ls' },
      reason: 'needs approval',
    }]);
  });

  it('sends a notice when the client cannot request approval', async () => {
    const client = {
      sessionUpdate: async () => {},
      notify: async () => {},
    } as AcpClient;
    const { updates, decisions } = await runApprovalPrompt(client);
    expect(decisions).toEqual(['unanswered']);
    const notices = updateKinds(updates, 'notice') as Array<{ severity: string; title: string; description?: string }>;
    expect(notices).toEqual([{
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'Amp needs approval to run shell_command',
      description: 'needs approval\nApprove or deny this tool call in Amp to continue.',
    }]);
  });
});

describe('turn event helpers', () => {
  it('validates the context window override', () => {
    expect(contextWindowSize({})).toBe(200_000);
    expect(contextWindowSize({ AMP_ACP_CONTEXT_WINDOW_SIZE: '1000000' })).toBe(1_000_000);
    expect(contextWindowSize({ AMP_ACP_CONTEXT_WINDOW_SIZE: '0' })).toBe(200_000);
    expect(contextWindowSize({ AMP_ACP_CONTEXT_WINDOW_SIZE: 'nope' })).toBe(200_000);
  });

  it('parses MCP status reports and problem states', () => {
    expect(mcpStatusReports([
      { name: 'github', status: 'failed' },
      { id: 'docs', state: 'blocked_by_registry' },
      { name: 'missing-status' },
    ])).toEqual([
      { name: 'github', status: 'failed' },
      { name: 'docs', status: 'blocked_by_registry' },
    ]);
    expect(isMcpProblemStatus('blocked_by_registry')).toBe(true);
    expect(isMcpProblemStatus('reconnecting')).toBe(true);
    expect(isMcpProblemStatus('connected')).toBe(false);
  });

  it('extracts permission denial names', () => {
    expect(permissionDenialNames([{ tool_name: 'a' }, { toolName: 'b' }, { tool: 'c' }, {}])).toEqual(['a', 'b', 'c', 'tool 4']);
  });

  it('maps only known assistant stop reasons', () => {
    expect(stopReasonFromAssistant('max_tokens')).toBe('max_tokens');
    expect(stopReasonFromAssistant('end_turn')).toBe('end_turn');
    expect(stopReasonFromAssistant('stop_sequence')).toBeNull();
  });
});
