import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AmpApi, createApiThreadLister, createApiTransport, repositoryKey } from './amp-api.js';
import type { AmpStreamMessage } from './amp-transport.js';
import { TurnUsage } from './turn-usage.js';

const T = 'T-00000000-0000-4000-8000-000000000001';
const at = (seconds: number) => new Date(1_700_000_000_000 + seconds * 1000).toISOString();
const text = (id: string, role: string, value: string, seconds: number, blockState = 'complete') =>
  ({ messageID: id, role, createdAt: at(seconds), content: [{ type: 'text', text: value, ...(role === 'assistant' ? { blockState } : {}) }] });

/** Serves one snapshot per metadata read; the last one repeats. */
function fakeApi(
  steps: { state: string; stateAt: number; messages: unknown[] }[],
  options: {
    projects?: unknown[];
    fail?: number;
    approvals?: unknown[];
    threadProjectID?: string;
    rejectAttachmentOnce?: boolean;
  } = {},
) {
  let step = -1;
  let attachmentRejections = 0;
  /** Only cursors this server handed out are accepted. */
  const issued = new Map<string, number>();
  const issue = (offset: number) => { const cursor = `opaque-${offset * 7}`; issued.set(cursor, offset); return cursor; };
  const calls: { path: string; method: string; body?: any; auth: string | null; contentType?: string | null }[] = [];
  let failures = options.fail ?? 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.hostname === 'uploads.test') {
      calls.push({
        path: parsedUrl.pathname,
        method: init.method!,
        auth: new Headers(init.headers).get('authorization'),
        contentType: new Headers(init.headers).get('content-type'),
        body: await new Response(init.body).text(),
      });
      return new Response(null, { status: 200, headers: { 'x-goog-generation': '42' } });
    }
    const { pathname, searchParams } = parsedUrl;
    const path = pathname.replace('/api/v2', '');
    calls.push({ path, method: init.method!, auth: new Headers(init.headers).get('authorization'), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (failures-- > 0) return new Response('busy', { status: 503, headers: { 'retry-after': '0.01' } });
    if (init.method === 'POST') {
      if (path === '/threads') {
        const requestBody = init.body ? JSON.parse(String(init.body)) : undefined;
        if (options.rejectAttachmentOnce && attachmentRejections === 0 && requestBody?.attachments?.length) {
          attachmentRejections += 1;
          return Response.json({ error: 'Invalid or unavailable attachment' }, { status: 400 });
        }
        return Response.json({ thread: { id: T } });
      }
      if (path === `/threads/${T}/interrupt`) return new Response(null, { status: 204 });
      if (path.startsWith(`/threads/${T}/approvals/`)) return Response.json({});
      if (path === '/attachments/resumable') {
        const body = JSON.parse(String(init.body));
        return Response.json(body.action === 'prepare' ? { uploadURL: 'https://uploads.test/u1' } : { url: `https://files.test/${body.filename}` });
      }
      return Response.json({ messageID: 'mine' });
    }
    if (path === '/user/projects') return Response.json({ projects: options.projects ?? [] });
    if (path === `/threads/${T}/events`) {
      const events = [
        ...(options.approvals?.length ? [{ type: 'approvals', approvals: options.approvals }] : []),
        { type: 'ready', cursor: 1 },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path.endsWith('/metadata')) step = Math.min(step + 1, steps.length - 1);
    const current = steps[Math.max(step, 0)]!;
    const thread = {
      id: T,
      updatedAt: at(0),
      ...(options.threadProjectID ? { projectID: options.threadProjectID } : {}),
      agentState: { state: current.state, updatedAt: at(current.stateAt) },
    };
    if (path.endsWith('/metadata')) return Response.json(thread);
    const cursor = searchParams.get('cursor');
    if (cursor && !issued.has(cursor)) return new Response('unknown cursor', { status: 400 });
    const from = cursor ? issued.get(cursor)! : 0;
    const end = from + Number(searchParams.get('limit'));
    return Response.json({ messages: current.messages.slice(from, end), nextCursor: end < current.messages.length ? issue(end) : null });
  }) as unknown as typeof fetch;
  return { api: new AmpApi(() => 'secret', fetcher), calls, issued };
}

async function run(api: AmpApi, options = {}, signal = new AbortController().signal, content?: any) {
  const out: AmpStreamMessage[] = [];
  for await (const message of createApiTransport(api, 1).execute({ sessionId: 's', prompt: 'hi', ...(content ? { content } : {}), options: { cwd: '/', ...options }, signal })) out.push(message);
  return out;
}
const said = (messages: AmpStreamMessage[]) => messages.filter((m) => m.type === 'assistant').flatMap((m) => (m.message!.content as any[]).map((b) => b.text ?? b.name));

describe('API transport', () => {
  test('starts an orb and streams the reply until Amp is idle', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'working', stateAt: 11, messages: [prompt] },
      { state: 'working', stateAt: 11, messages: [prompt, text('a1', 'assistant', 'par', 12, 'streaming')] },
      { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'partial done', 12)] },
    ]);
    const out = await run(api, { model: 'x/y', effort: 'high', project: 'me/repo' });
    expect(calls[0]).toEqual({ path: '/threads', method: 'POST', auth: 'Bearer secret', body: { message: 'hi', project: 'me/repo', model: 'x/y', reasoningEffort: 'high' } });
    expect(out[0]).toMatchObject({ type: 'system', session_id: T });
    expect(said(out)).toEqual(['partial done']);
    expect(out.at(-1)).toMatchObject({ type: 'result', is_error: false });
  });

  test('forwards thread creation speed, metadata, and Orb fields', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'done', 12)] },
    ]);
    await run(api, {
      project: 'me/repo',
      speed: 'fast',
      title: 'Clean title',
      labels: ['one', 'two'],
      visibility: 'workspace',
      orbSize: 'a1.small',
      orbProvider: 'builtin',
      orbSandbox: 'internet',
      space: 'https://ampcode.com/spaces/T-01234567-89ab-cdef-0123-456789abcdef',
    });
    expect(calls[0]).toEqual({
      path: '/threads',
      method: 'POST',
      auth: 'Bearer secret',
      body: {
        message: 'hi',
        project: 'me/repo',
        speed: 'fast',
        title: 'Clean title',
        labels: ['one', 'two'],
        visibility: 'workspace_shared',
        orbSize: 'a1.small',
        orbProvider: 'builtin',
        orbSandbox: 'internet',
        spaceID: 'T-01234567-89ab-cdef-0123-456789abcdef',
      },
    });
  });

  test('maps ACP visibility values to Amp API sharing values', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const expected: [string, string][] = [
      ['private', 'private'],
      ['group', 'group_shared'],
      ['workspace', 'workspace_shared'],
      ['unlisted', 'public_unlisted'],
      ['public', 'public_unlisted'],
    ];
    for (const [visibility, mapped] of expected) {
      const { api, calls } = fakeApi([
        { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'done', 12)] },
      ]);
      await run(api, { project: 'me/repo', visibility });
      expect(calls[0]!.body.visibility).toBe(mapped);
    }
  });

  test('rejects speed pro before starting an API Orb, since the API has no pro speed', async () => {
    const { api, calls } = fakeApi([]);
    await expect(run(api, { project: 'me/repo', speed: 'pro' })).rejects.toThrow('does not support speed "pro"');
    expect(calls).toEqual([]);
  });

  test('a follow-up ignores earlier replies and a stale idle state', async () => {
    const old = [text('u0', 'user', 'before', 1), text('a0', 'assistant', 'old answer', 2)];
    const mine = text('mine', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 3, messages: old },
      { state: 'idle', stateAt: 3, messages: [...old, mine] },
      { state: 'idle', stateAt: 3, messages: [...old, mine, text('a1', 'assistant', 'first', 11)] },
      { state: 'idle', stateAt: 13, messages: [...old, mine, text('a1', 'assistant', 'first', 11), text('a2', 'assistant', 'second', 12)] },
    ]);
    const out = await run(api, { continue: T });
    expect(calls[0]).toMatchObject({ path: `/threads/${T}/messages`, method: 'POST', body: { message: 'hi' } });
    expect(said(out)).toEqual(['first', 'second']);
  });

  test('keeps streaming after a long turn pushes the prompt out of the tail', async () => {
    const mine = text('mine', 'user', 'hi', 10);
    const many = Array.from({ length: 350 }, (_, i) => text(`a${i}`, 'assistant', `m${i}`, 11 + i));
    const { api } = fakeApi([
      { state: 'working', stateAt: 11, messages: [mine, ...many.slice(0, 150)] },
      { state: 'working', stateAt: 11, messages: [mine, ...many.slice(0, 300)] },
      { state: 'idle', stateAt: 500, messages: [mine, ...many] },
    ]);
    expect(said(await run(api, { continue: T }))).toEqual(many.map((_, i) => `m${i}`));
  });

  test('shows work Amp is still finishing while the prompt is queued', async () => {
    const now = Math.round((Date.now() - 1_700_000_000_000) / 1000);
    const old = text('a0', 'assistant', 'old answer', now - 60);
    const busy = text('a1', 'assistant', 'still busy', now + 5);
    const { api } = fakeApi([
      { state: 'working', stateAt: now - 90, messages: [old] },
      { state: 'working', stateAt: now - 90, messages: [old, busy] },
      { state: 'idle', stateAt: now + 6, messages: [old, busy] },
      { state: 'idle', stateAt: now + 8, messages: [old, busy, text('mine', 'user', 'hi', now + 7)] },
      { state: 'idle', stateAt: now + 10, messages: [old, busy, text('mine', 'user', 'hi', now + 7), text('a2', 'assistant', 'your answer', now + 9)] },
    ]);
    expect(said(await run(api, { continue: T }))).toEqual(['still busy', 'your answer']);
  });

  test('reports finished and failed tools once', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const use = { messageID: 'a1', role: 'assistant', createdAt: at(11), content: ['t1', 't2'].map((id) => ({ type: 'tool_use', id, name: id, input: {}, blockState: 'complete' })) };
    const results = (second: string) => ({ messageID: 'r1', role: 'user', createdAt: at(12), content: [
      { type: 'tool_result', toolUseID: 't1', run: { status: 'done', result: 'ok' } },
      { type: 'tool_result', toolUseID: 't2', run: { status: second, error: 'boom' } },
    ] });
    const { api } = fakeApi([
      { state: 'working', stateAt: 11, messages: [prompt, use, results('in-progress')] },
      { state: 'idle', stateAt: 15, messages: [prompt, use, results('error')] },
    ]);
    const out = await run(api);
    expect(out.filter((m) => m.type === 'user').flatMap((m) => (m.message!.content as any[]).map((b) => [b.tool_use_id, b.content]))).toEqual([['t1', 'ok'], ['t2', 'boom']]);
  });

  test('passes on the token usage of each reply', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const reply = { ...text('a1', 'assistant', 'done', 11), usage: { inputTokens: 5, outputTokens: 7, cacheCreationInputTokens: null, cacheReadInputTokens: 90 } };
    const out = await run(fakeApi([{ state: 'idle', stateAt: 12, messages: [prompt, reply] }]).api);
    const turn = new TurnUsage();
    for (const message of out) turn.add(message);
    expect(turn.toAcp()).toEqual({ inputTokens: 5, outputTokens: 7, cachedReadTokens: 90, totalTokens: 102 });
  });

  test('reports an error state, and stops when cancelled', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    expect((await run(fakeApi([{ state: 'error', stateAt: 12, messages: [prompt] }]).api)).at(-1)).toMatchObject({ is_error: true, subtype: 'error_during_execution' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const cancelled = fakeApi([{ state: 'working', stateAt: 11, messages: [prompt] }]);
    await expect(run(cancelled.api, {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled.calls).toContainEqual({ path: `/threads/${T}/interrupt`, method: 'POST', auth: 'Bearer secret' });
  });

  test('does not interrupt a thread whose turn finished normally', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'done', 12)] },
    ]);
    await run(api, { project: 'me/repo' });
    expect(calls.some((call) => call.path.endsWith('/interrupt'))).toBe(false);
  });

  test('uploads images through the resumable attachment flow and references them', async () => {
    const prompt = text('u1', 'user', 'Attached image.', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 14, messages: [prompt, text('a1', 'assistant', 'seen', 12)] },
    ]);
    const imageData = Buffer.from('png-bytes').toString('base64');
    const out = await run(api, { project: 'me/repo' }, undefined, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
    ]);
    expect(said(out)).toEqual(['seen']);
    expect(calls).toContainEqual({
      path: '/attachments/resumable',
      method: 'POST',
      auth: 'Bearer secret',
      body: { action: 'prepare', jobID: expect.any(String), filename: 'image-1.png', mediaType: 'image/png', sizeBytes: 9 },
    });
    expect(calls).toContainEqual({
      path: '/u1',
      method: 'PUT',
      auth: null,
      contentType: 'image/png',
      body: 'png-bytes',
    });
    expect(calls).toContainEqual({
      path: '/attachments/resumable',
      method: 'POST',
      auth: 'Bearer secret',
      body: { action: 'complete', jobID: expect.any(String), filename: 'image-1.png', mediaType: 'image/png', sizeBytes: 9, generation: '42' },
    });
    expect(calls.find((call) => call.path === '/threads')).toEqual({
      path: '/threads',
      method: 'POST',
      auth: 'Bearer secret',
      body: {
        message: 'hi',
        project: 'me/repo',
        attachments: [{ url: 'https://files.test/image-1.png', filename: 'image-1.png' }],
      },
    });
  });

  test('never repeats a failed create', async () => {
    const failing = fakeApi([], { fail: 1 });
    await expect(run(failing.api, { project: 'me/repo' })).rejects.toThrow('503');
    expect(failing.calls).toHaveLength(1);
  });

  test('uploads attachments as personal for a personal project and as workspace otherwise', async () => {
    const imageData = Buffer.from('png-bytes').toString('base64');
    const image = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } }];
    const personal = fakeApi([
      { state: 'idle', stateAt: 14, messages: [text('u1', 'user', 'hi', 10), text('a1', 'assistant', 'seen', 12)] },
    ], {
      projects: [{ id: 'p1', namespace: 'me', name: 'repo', owner: { type: 'user' }, repository: { url: 'https://github.com/me/repo' } }],
    });
    await run(personal.api, { project: 'me/repo' }, undefined, image);
    expect(personal.calls.filter((call) => call.path === '/attachments/resumable').map((call) => call.body.personal))
      .toEqual([true, true]);

    const workspace = fakeApi([
      { state: 'idle', stateAt: 14, messages: [text('u1', 'user', 'hi', 10), text('a1', 'assistant', 'seen', 12)] },
    ], {
      projects: [{ id: 'p1', namespace: 'me', name: 'repo', owner: { type: 'workspace' }, repository: { url: 'https://github.com/me/repo' } }],
    });
    await run(workspace.api, { project: 'me/repo' }, undefined, image);
    expect(workspace.calls.filter((call) => call.path === '/attachments/resumable').map((call) => call.body.personal))
      .toEqual([undefined, undefined]);
  });

  test('uses the thread project owner when a continued turn uploads images', async () => {
    const imageData = Buffer.from('png-bytes').toString('base64');
    const continued = fakeApi([
      { state: 'idle', stateAt: 13, messages: [text('mine', 'user', 'hi', 10), text('a1', 'assistant', 'done', 12)] },
    ], {
      threadProjectID: 'p1',
      projects: [{ id: 'p1', owner: { type: 'user' } }],
    });
    const out = await run(continued.api, { continue: T }, undefined, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
    ]);
    expect(said(out)).toEqual(['done']);
    expect(continued.calls.filter((call) => call.path === '/attachments/resumable').map((call) => call.body.personal))
      .toEqual([true, true]);
    expect(continued.calls.find((call) => call.path === `/threads/${T}/messages`)?.body).toEqual({
      message: 'hi',
      attachments: [{ url: 'https://files.test/image-1.png', filename: 'image-1.png' }],
    });
  });

  test('retries attachment uploads in the other scope when the API rejects the first attachment', async () => {
    const imageData = Buffer.from('png-bytes').toString('base64');
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 14, messages: [text('u1', 'user', 'hi', 10), text('a1', 'assistant', 'seen', 12)] },
    ], { rejectAttachmentOnce: true });
    const out = await run(api, { project: 'me/repo' }, undefined, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageData } },
    ]);
    expect(said(out)).toEqual(['seen']);
    const prepares = calls.filter((call) => call.path === '/attachments/resumable' && call.body.action === 'prepare');
    expect(prepares.map((call) => call.body.personal)).toEqual([undefined, true]);
    expect(calls.filter((call) => call.path === '/threads')).toHaveLength(2);
  });

  test('reads the upload generation from a JSON upload response body', async () => {
    const bodies: any[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      if (url.startsWith('https://uploads.test/')) return Response.json({ generation: 77 });
      if (new URL(url).pathname === '/api/v2/attachments/resumable') {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return Response.json(body.action === 'prepare' ? { uploadURL: 'https://uploads.test/u1' } : { url: 'https://files.test/a.png' });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const api = new AmpApi(() => 'secret', fetcher);
    expect(await api.uploadAttachment(new Uint8Array([1, 2]), 'a.png', 'image/png')).toEqual({
      url: 'https://files.test/a.png',
      filename: 'a.png',
    });
    expect(bodies[1].generation).toBe('77');
  });

  test('parses pending approvals from an event stream split across chunks', async () => {
    const approval = {
      toolCallID: 'TU-0123456789abcdefghijkl',
      toolName: 'shell_command',
      args: { command: 'ls' },
      reason: 'needs permission',
      context: 'thread',
      createdAt: at(1),
    };
    const sse = `data: ${JSON.stringify({ type: 'agent_state', state: 'awaiting_approval' })}\r\n\r\n`
      + `data: ${JSON.stringify({ type: 'approvals', approvals: [approval] })}\r\n\r\n`
      + `data: ${JSON.stringify({ type: 'ready', cursor: 2 })}\r\n\r\n`;
    const encoder = new TextEncoder();
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse.slice(0, 23)));
        controller.enqueue(encoder.encode(sse.slice(23)));
      },
    });
    const fetcher = (async () => new Response(chunked, { headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;
    const api = new AmpApi(() => 'secret', fetcher);
    expect(await api.pendingApprovals(T)).toEqual([approval]);
  });

  test('asks the client about pending approvals and answers them', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const toolCallId = 'TU-0123456789abcdefghijkl';
    const tool = {
      messageID: 'a1',
      role: 'assistant',
      createdAt: at(11),
      content: [{ type: 'tool_use', id: toolCallId, name: 'shell_command', input: { command: 'ls' }, blockState: 'complete' }],
    };
    const approval = {
      toolCallID: toolCallId,
      toolName: 'shell_command',
      args: { command: 'ls' },
      reason: 'needs permission',
      context: 'thread',
      createdAt: at(11),
    };
    const { api, calls } = fakeApi([
      { state: 'awaiting_approval', stateAt: 11, messages: [prompt, tool] },
      { state: 'working', stateAt: 12, messages: [prompt, tool] },
      { state: 'idle', stateAt: 15, messages: [prompt, tool, text('a2', 'assistant', 'done', 14)] },
    ], { approvals: [approval] });
    const asked: unknown[] = [];
    const out: AmpStreamMessage[] = [];
    for await (const message of createApiTransport(api, 1).execute({
      sessionId: 's',
      prompt: 'hi',
      options: { cwd: '/', project: 'me/repo' },
      signal: AbortSignal.timeout(5000),
      onApproval: async (request) => {
        asked.push(request);
        return 'approve';
      },
    })) out.push(message);
    expect(asked).toEqual([{
      toolCallId,
      toolName: 'shell_command',
      args: { command: 'ls' },
      reason: 'needs permission',
      context: 'thread',
    }]);
    expect(calls.filter((call) => call.path.startsWith(`/threads/${T}/approvals/`))).toEqual([{
      path: `/threads/${T}/approvals/${toolCallId}`,
      method: 'POST',
      auth: 'Bearer secret',
      body: { decision: 'approve' },
    }]);
    expect(out.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false });
  });

  test('does not settle an awaiting_approval turn as a successful result', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api } = fakeApi([{ state: 'awaiting_approval', stateAt: 11, messages: [prompt] }]);
    const controller = new AbortController();
    const out: AmpStreamMessage[] = [];
    const transport = createApiTransport(api, 1);
    setTimeout(() => controller.abort(), 30);
    await expect((async () => {
      for await (const message of transport.execute({
        sessionId: 's',
        prompt: 'hi',
        options: { cwd: '/', project: 'me/repo' },
        signal: controller.signal,
        onApproval: async () => 'unanswered',
      })) out.push(message);
    })()).rejects.toMatchObject({ name: 'AbortError' });
    expect(out.some((message) => message.type === 'result')).toBe(false);
  });

  test('posts a steered message into the running thread with steer: true', async () => {
    const prompt = text('u1', 'user', 'hi', 10);
    const { api, calls } = fakeApi([{ state: 'working', stateAt: 11, messages: [prompt] }]);
    const transport = createApiTransport(api, 5);
    const controller = new AbortController();
    const iterator = (async () => {
      for await (const message of transport.execute({
        sessionId: 's',
        prompt: 'hi',
        options: { cwd: '/', project: 'me/repo' },
        signal: controller.signal,
      })) void message;
    })();
    while (!calls.some((call) => call.path === '/threads' && call.method === 'POST')) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    await transport.steer!({ sessionId: 's', prompt: 'also check the log' });
    expect(calls).toContainEqual({
      path: `/threads/${T}/messages`,
      method: 'POST',
      auth: 'Bearer secret',
      body: { message: 'also check the log', steer: true },
    });
    controller.abort();
    await expect(iterator).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('passes steer: true on a steered follow-up turn', async () => {
    const mine = text('mine', 'user', 'hi', 10);
    const { api, calls } = fakeApi([
      { state: 'idle', stateAt: 13, messages: [mine, text('a1', 'assistant', 'done', 12)] },
    ]);
    const out: AmpStreamMessage[] = [];
    for await (const message of createApiTransport(api, 1).execute({
      sessionId: 's',
      prompt: 'hi',
      options: { cwd: '/', continue: T },
      signal: AbortSignal.timeout(5000),
      steer: true,
    })) out.push(message);
    expect(calls[0]).toEqual({
      path: `/threads/${T}/messages`,
      method: 'POST',
      auth: 'Bearer secret',
      body: { message: 'hi', steer: true },
    });
    expect(out.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
  });
});

describe('API thread listing', () => {
  const T1 = 'T-11111111-1111-4111-8111-111111111111';
  const T2 = 'T-22222222-2222-4222-8222-222222222222';
  const T3 = 'T-33333333-3333-4333-8333-333333333333';

  test('lists user threads with cursor paging and filters a cwd by repository or project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-api-list-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:me/repo.git'], { cwd: dir });
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
      const parsed = new URL(url);
      const requestPath = parsed.pathname.replace('/api/v2', '');
      calls.push(`${requestPath}${parsed.search}`);
      if (requestPath === '/user/threads') {
        if (parsed.searchParams.get('cursor') === 'page2') {
          return Response.json({
            threads: [
              { id: T3, title: 'Other repo', updatedAt: at(3), archived: true, repositories: [{ url: 'https://github.com/me/other' }] },
            ],
          });
        }
        return Response.json({
          nextCursor: 'page2',
          threads: [
            { id: T1, title: 'Repo thread', updatedAt: at(1), repositories: [{ url: 'https://github.com/me/repo' }] },
            { id: T2, title: 'Project thread', updatedAt: at(2), projectID: 'p1' },
            { id: 'T-bad' },
          ],
        });
      }
      if (requestPath === '/user/projects') {
        return Response.json({ projects: [{ id: 'p1', repository: { url: 'https://github.com/me/repo' } }] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;
    const api = new AmpApi(() => 'secret', fetcher);
    const lister = createApiThreadLister(api);
    try {
      expect(await lister(dir)).toEqual([
        { threadId: T1, cwd: dir, title: 'Repo thread', updatedAt: at(1), archived: false },
        { threadId: T2, cwd: dir, title: 'Project thread', updatedAt: at(2), archived: false },
      ]);
      expect(calls).toContain('/user/threads?limit=100&cursor=page2');
      expect(await lister()).toEqual([
        { threadId: T1, title: 'Repo thread', updatedAt: at(1), archived: false },
        { threadId: T2, title: 'Project thread', updatedAt: at(2), archived: false },
        { threadId: T3, title: 'Other repo', updatedAt: at(3), archived: true },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('matches a repository across remote URL styles', async () => {
  expect(repositoryKey('git@github.com:Me/Repo.git')).toBe(repositoryKey('https://github.com/me/repo'));
  const { api } = fakeApi([], { projects: [{ id: 'p1', repository: { url: 'https://github.com/me/repo' } }], fail: 1 });
  expect(await api.projectForRepository('ssh://git@github.com/me/repo.git')).toBe('p1');
});

test('reads a long thread once, then only its last pages, with cursors the API issued', async () => {
  const all = Array.from({ length: 1_000 }, (_, i) => text(`m${i}`, 'assistant', `m${i}`, i));
  const { api, calls, issued } = fakeApi([{ state: 'idle', stateAt: 1, messages: all.slice(0, 750) }, { state: 'idle', stateAt: 2, messages: all }]);
  await api.thread(T);
  expect(await api.tail(T)).toHaveLength(750);
  calls.length = 0;
  expect(await api.tail(T)).toHaveLength(150);
  expect(calls).toHaveLength(2);
  await api.thread(T);
  expect((await api.tail(T)).map((message) => message.protocolMessageID)).toEqual(all.slice(600).map((message) => message.messageID));
  issued.clear();
  expect(await api.tail(T)).toHaveLength(1_000);
});
