import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  exportThreadDetails,
  exportThreadHistory,
  exportThreadMessages,
  historyToNotifications,
  listAmpThreadsFromCli,
  type ExportedThreadMessage,
} from './thread-history.js';

const MESSAGE: ExportedThreadMessage = { role: 'user', content: [{ type: 'text', text: 'hi' }] };

describe('exportThreadMessages', () => {
  it('returns messages from the first attempt without retrying', async () => {
    let calls = 0;
    const messages = await exportThreadMessages(async () => {
      calls++;
      return [MESSAGE];
    }, 'T-01234567-89ab-cdef-0123-456789abcdef', '/tmp', 5, 0);
    expect(messages).toEqual([MESSAGE]);
    expect(calls).toBe(1);
  });

  it('retries while the export comes back empty', async () => {
    let calls = 0;
    const messages = await exportThreadMessages(async () => {
      calls++;
      return calls < 3 ? [] : [MESSAGE];
    }, 'T-01234567-89ab-cdef-0123-456789abcdef', '/tmp', 5, 0);
    expect(messages).toEqual([MESSAGE]);
    expect(calls).toBe(3);
  });

  it('returns an empty list after exhausting all attempts', async () => {
    let calls = 0;
    const messages = await exportThreadMessages(async () => {
      calls++;
      return [];
    }, 'T-01234567-89ab-cdef-0123-456789abcdef', '/tmp', 3, 0);
    expect(messages).toEqual([]);
    expect(calls).toBe(3);
  });

  it('preserves exported title and timestamp', async () => {
    const thread = await exportThreadDetails(async () => ({
      messages: [MESSAGE],
      title: 'Amp exported title',
      updatedAt: '2026-10-31T12:00:00.000Z',
    }), 'T-01234567-89ab-cdef-0123-456789abcdef', '/tmp', 5, 0);

    expect(thread).toEqual({
      messages: [MESSAGE],
      title: 'Amp exported title',
      updatedAt: '2026-10-31T12:00:00.000Z',
    });
  });

  it('propagates export errors without retrying', async () => {
    let calls = 0;
    await expect(exportThreadMessages(async () => {
      calls++;
      throw new Error('export failed');
    }, 'T-01234567-89ab-cdef-0123-456789abcdef', '/tmp', 5, 0)).rejects.toThrow('export failed');
    expect(calls).toBe(1);
  });
});

describe('listAmpThreadsFromCli', () => {
  const T_ACTIVE = 'T-11111111-1111-4111-8111-111111111111';
  const T_ARCHIVED = 'T-22222222-2222-4222-8222-222222222222';
  const T_OTHER = 'T-33333333-3333-4333-8333-333333333333';

  function withFakeCli(body: string): () => void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amp-cli-list-'));
    const script = path.join(dir, 'amp');
    fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const previous = process.env.AMP_CLI_PATH;
    process.env.AMP_CLI_PATH = script;
    return () => {
      if (previous === undefined) delete process.env.AMP_CLI_PATH;
      else process.env.AMP_CLI_PATH = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    };
  }

  it('reads Amp threads, marks archived ones, filters by tree, and skips invalid entries', async () => {
    const all = JSON.stringify([
      { id: T_ACTIVE, title: 'Active', updated: '2026-12-28T12:00:00.000Z', tree: 'file:///tmp/project', messageCount: 2 },
      { id: T_ARCHIVED, title: 'Archived', updated: '2026-12-28T10:00:00.000Z', tree: 'file:///tmp/project', messageCount: 1 },
      { id: T_OTHER, title: 'Other', updated: '2026-12-28T11:00:00.000Z', tree: 'file:///tmp/other', messageCount: 1 },
      { id: 'not-a-thread', title: 'Ignored' },
    ]);
    const active = JSON.stringify([
      { id: T_ACTIVE, title: 'Active', updated: '2026-12-28T12:00:00.000Z', tree: 'file:///tmp/project', messageCount: 2 },
      { id: T_OTHER, title: 'Other', updated: '2026-12-28T11:00:00.000Z', tree: 'file:///tmp/other', messageCount: 1 },
      { id: 'not-a-thread', title: 'Ignored' },
    ]);
    const restore = withFakeCli(`case "$*" in *--include-archived*) cat <<'JSON'\n${all}\nJSON\n;; *) cat <<'JSON'\n${active}\nJSON\n;; esac`);
    try {
      expect(await listAmpThreadsFromCli('/tmp/project')).toEqual([
        { threadId: T_ACTIVE, cwd: '/tmp/project', title: 'Active', updatedAt: '2026-12-28T12:00:00.000Z', archived: false },
        { threadId: T_ARCHIVED, cwd: '/tmp/project', title: 'Archived', updatedAt: '2026-12-28T10:00:00.000Z', archived: true },
      ]);
      expect((await listAmpThreadsFromCli()).map((thread) => [thread.threadId, thread.archived])).toEqual([
        [T_ACTIVE, false],
        [T_ARCHIVED, true],
        [T_OTHER, false],
      ]);
    } finally {
      restore();
    }
  });

  it('surfaces CLI failures', async () => {
    const restore = withFakeCli('echo "boom" >&2; exit 2');
    try {
      await expect(listAmpThreadsFromCli('/tmp')).rejects.toThrow('amp threads list exited with code 2: boom');
    } finally {
      restore();
    }
  });

  it('reads the thread model from exported Amp threads', async () => {
    const exported = JSON.stringify({
      messages: [],
      title: 'Exported',
      updatedAt: '2026-12-28T12:00:00.000Z',
      meta: { threadModel: { model: 'moelove/deepseek-v4-flash' } },
    });
    const restore = withFakeCli(`cat <<'JSON'\n${exported}\nJSON`);
    try {
      expect(await exportThreadHistory('T-11111111-1111-4111-8111-111111111111', '/tmp')).toEqual({
        messages: [],
        title: 'Exported',
        updatedAt: '2026-12-28T12:00:00.000Z',
        agentMode: 'moelove/deepseek-v4-flash',
      });
    } finally {
      restore();
    }
  });
});

describe('historyToNotifications', () => {
  it('gives legacy messages without exported ids a stable replay messageId', () => {
    const messages: ExportedThreadMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    ];
    const ids = (input: ExportedThreadMessage[]) => historyToNotifications(input, 'S-session-000001')
      .map((notification) => (notification.update as { messageId?: string }).messageId);

    expect(ids(messages)).toEqual(['replay-0-user', 'replay-1-assistant']);
    expect(ids(messages)).toEqual(ids(messages));
  });
});
