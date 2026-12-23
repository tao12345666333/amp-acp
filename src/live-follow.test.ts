import { describe, expect, test } from 'bun:test';
import { classifyAgentState, quoteOutsideMessage, ThreadFollower, type ThreadSnapshot } from './live-follow.js';

const at = (ms: number) => new Date(ms).toISOString();
const text = (id: string, role: string, value: string, ms: number, extra = {}) =>
  ({ protocolMessageID: id, role, createdAt: at(ms), content: [{ type: 'text', text: value }], ...extra });

function setup(initial: ThreadSnapshot, start = 1_000) {
  let clock = start;
  let reads = 0;
  let snapshot = initial;
  const log: string[] = [];
  const follower = new ThreadFollower('T-1', {
    probe: async () => new Map(),
    read: async () => { reads++; return snapshot; },
  }, {
    update: async (u) => {
      const c = (u as { content?: { text?: string } }).content;
      log.push(`${u.sessionUpdate}:${c?.text ?? (u as { toolCallId?: string }).toolCallId ?? ''}`);
    },
    state: async (s) => { log.push(`state:${s}`); },
  }, () => clock);
  return {
    follower, log,
    reads: () => reads,
    set: (next: ThreadSnapshot) => { snapshot = next; },
    advance: (ms: number) => { clock += ms; },
  };
}

const old = [text('m1', 'user', 'old question', 10), text('m2', 'assistant', 'old answer', 20)];

describe('ThreadFollower', () => {
  test('stays silent for existing history and does not re-read an unchanged thread', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    await t.follower.tick('a');
    expect(t.log).toEqual([]);
    expect(t.reads()).toBe(1);
  });

  test('reports a turn Amp started: running, messages once, then idle', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    const woke = [...old, text('m3', 'user', 'scheduled run', 2_000)];
    t.set({ messages: woke, agentState: 'streaming' });
    await t.follower.tick('b');
    t.set({ messages: [...woke, text('m4', 'assistant', 'all clear', 3_000)], agentState: 'idle' });
    await t.follower.tick('c');
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> scheduled run\n\n', 'agent_message_chunk:all clear', 'state:idle']);
  });

  test('a turn that finished between polls still opens and closes a run', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.set({ messages: [...old, text('m3', 'assistant', 'quick', 2_000)], agentState: 'idle' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:quick', 'state:idle']);
  });

  test('keeps reading while running even when the listing marker is unchanged', async () => {
    const t = setup({ messages: old, agentState: 'streaming' });
    await t.follower.tick('a');
    t.set({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    expect(t.log).toEqual(['state:running', 'state:idle']);
  });

  test('holds a partial assistant message until it is complete', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.set({ messages: [...old, text('m3', 'assistant', 'hal', 2_000, { state: { type: 'streaming' } })], agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running']);
    t.set({ messages: [...old, text('m3', 'assistant', 'half no more', 2_000, { state: { type: 'complete' } })], agentState: 'idle' });
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:half no more', 'state:idle']);
  });

  test('reports a tool result once, when it finishes, including failures', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    const call = { protocolMessageID: 'm3', role: 'assistant', createdAt: at(2_000), content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'ls' } }] };
    const result = (run: unknown) => ({ protocolMessageID: 'm4', role: 'user', createdAt: at(2_100), content: [{ type: 'tool_result', toolUseID: 'tool1', run }] });
    t.set({ messages: [...old, call, result({ status: 'in-progress' })], agentState: 'running-tools' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'tool_call:tool1']);
    t.set({ messages: [...old, call, result({ status: 'error', error: { message: 'boom' } })], agentState: 'idle' });
    await t.follower.tick('c');
    await t.follower.tick('d');
    expect(t.log).toEqual(['state:running', 'tool_call:tool1', 'tool_call_update:tool1', 'state:idle']);
  });

  test('surfaces an approval and then continues', async () => {
    const t = setup({ messages: old, agentState: 'awaiting-approval' });
    await t.follower.tick('a');
    t.set({ messages: old, agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual(['state:running', 'state:requires_action', 'state:running']);
  });

  test('does not repeat the client\'s own turn, but keeps work that starts right after it', async () => {
    const t = setup({ messages: old, agentState: 'idle' });
    await t.follower.tick('a');
    t.follower.beginOwnTurn();
    const own = [...old, text('m3', 'user', 'mine', 2_000), text('m4', 'assistant', 'reply', 2_500)];
    t.set({ messages: own, agentState: 'streaming' });
    await t.follower.tick('b');
    expect(t.log).toEqual([]);
    t.advance(2_000);
    t.follower.endOwnTurn();
    t.set({ messages: [...own, text('m5', 'user', 'github event', 4_000)], agentState: 'streaming' });
    await t.follower.tick('c');
    expect(t.log).toEqual(['state:running', 'agent_message_chunk:> **Sent to Amp outside this app**\n>\n> github event\n\n']);
  });

  test('ignores a thread missing from the listing', async () => {
    const t = setup({ messages: old, agentState: 'streaming' });
    await t.follower.tick(undefined);
    expect(t.reads()).toBe(0);
  });
});

test('classifies agent states', () => {
  expect(classifyAgentState(undefined)).toBe('idle');
  expect(classifyAgentState('idle')).toBe('idle');
  expect(classifyAgentState('streaming')).toBe('running');
  expect(classifyAgentState('running-tools')).toBe('running');
  expect(classifyAgentState('awaiting-approval')).toBe('requires_action');
});

test('shortens a very long outside message', () => {
  const update = quoteOutsideMessage({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'x'.repeat(5_000) } });
  const { text: shown } = (update as { content: { text: string } }).content;
  expect(shown.length).toBeLessThan(1_600);
  expect(shown).toContain('…');
});
