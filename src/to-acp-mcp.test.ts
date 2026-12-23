import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createAcpConversionState, toAcpNotifications } from './to-acp.js';

// Recorded with `amp --execute --stream-json --mcp-config ...` against a stdio
// MCP server `probe` whose `say_hi` tool returns
// {content:[{type:"text",text:"hi"}], structuredContent:{ok:true}}.
// mcp-direct.jsonl: a plugin agent mode that excludes tool_search and code_exec.
// mcp-code-mode.jsonl: the default (code mode) agent.
function replay(fixture: string) {
  const state = createAcpConversionState();
  const lines = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf8').trim().split('\n');
  return lines
    .map((line) => JSON.parse(line))
    .filter((message) => message.type === 'assistant' || message.type === 'user')
    .flatMap((message) => toAcpNotifications(message, 'session-1', state))
    .map((notification) => notification.update)
    .filter((update) => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update');
}

describe('MCP tool calls from the Amp stream', () => {
  it('maps a direct MCP call to a tool call named after the MCP tool', () => {
    const [call, result] = replay('mcp-direct.jsonl');

    expect(call).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: 'TU-035Dv3HIh5cuEXLIvVYwPI',
      title: 'say_hi',
      kind: 'fetch',
      rawInput: { who: 'bob' },
      _meta: { amp: { mcpServer: 'probe', mcpTool: 'say_hi' } },
    });
    expect(result).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'TU-035Dv3HIh5cuEXLIvVYwPI',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hi' } }],
      rawOutput: { content: [{ type: 'text', text: 'hi' }] },
    });
  });

  it('leaves code_exec as one tool call with its summary output', () => {
    const updates = replay('mcp-code-mode.jsonl');
    const codeExec = updates.filter((update) =>
      update.sessionUpdate === 'tool_call' && update.title.startsWith('code_exec'));

    expect(codeExec).toHaveLength(1);
    expect(updates.some((update) => update.sessionUpdate === 'tool_call' && update.title === 'say_hi')).toBe(false);
    expect(updates.at(-1)).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: codeExec[0]!.toolCallId,
      status: 'completed',
      rawOutput: '- **Ok:** true',
    });
  });

  it('keeps an MCP error result as Amp sent it', () => {
    const state = createAcpConversionState();
    toAcpNotifications({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'mcp__probe__say_hi', input: {} }] },
    }, 'session-1', state);
    const [notification] = toAcpNotifications({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'boom', is_error: true }] },
    }, 'session-1', state);

    expect(notification!.update).toMatchObject({ status: 'failed', rawOutput: 'boom' });
  });
});
