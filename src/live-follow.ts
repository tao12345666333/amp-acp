import { spawn } from 'node:child_process';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { createAcpConversionState } from './to-acp.js';
import { historyToNotifications, type ExportedThreadMessage } from './thread-history.js';

/**
 * Follows an Amp thread that can wake without this client: schedules, GitHub
 * events, subagents, or messages sent from another Amp client. A cheap thread
 * listing detects changes; the full export is read only after one.
 */
export type FollowState = 'running' | 'idle' | 'requires_action';

export interface ThreadSnapshot {
  messages: ExportedThreadMessage[];
  agentState?: string;
}

export interface FollowSource {
  /** Last-changed marker per thread id. */
  probe(): Promise<Map<string, string>>;
  read(threadId: string): Promise<ThreadSnapshot>;
}

export interface FollowSink {
  update(update: SessionUpdate): Promise<void>;
  state(state: FollowState): Promise<void>;
}

const TERMINAL_RUN_STATUS = new Set(['done', 'error', 'cancelled', 'rejected-by-user']);

export function classifyAgentState(state: string | undefined): FollowState {
  if (!state || /^(idle|error|cancelled|done|complete)/i.test(state)) return 'idle';
  if (/approval|await|blocked|needs|user.?input/i.test(state)) return 'requires_action';
  return 'running';
}

function messageKey(message: ExportedThreadMessage): string | undefined {
  const id = message.protocolMessageID ?? message.messageId;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : undefined;
}

function createdAt(message: ExportedThreadMessage): number {
  const value = (message as { createdAt?: unknown }).createdAt;
  const time = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? 0 : time;
}

function isPartial(message: ExportedThreadMessage): boolean {
  if (message.role !== 'assistant') return false;
  const state = (message as { state?: { type?: unknown } }).state?.type;
  return state === 'streaming' || state === 'in_progress';
}

type Block = { type?: string; text?: string; toolUseID?: string; run?: { status?: string; result?: unknown; error?: unknown } };
const blocks = (message: ExportedThreadMessage): Block[] =>
  Array.isArray(message.content) ? (message.content as Block[]) : [];

const QUOTE_LIMIT = 1_500;

/** Clients drop user messages they did not send, so show those as a quote instead. */
export function quoteOutsideMessage(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== 'user_message_chunk' || update.content.type !== 'text') return update;
  const text = update.content.text.trim();
  const shown = text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT)}…` : text;
  const quote = ['**Sent to Amp outside this app**', '', ...shown.split('\n')].map((line) => `> ${line}`.trimEnd());
  return {
    ...update,
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `${quote.join('\n')}\n\n` },
  };
}

export class ThreadFollower {
  private readonly seen = new Set<string>();
  private readonly seenResults = new Set<string>();
  private conversion = createAcpConversionState();
  private marker: string | undefined;
  private baselined = false;
  private open: FollowState = 'idle';
  private ownTurn = false;
  private cutoff: number;
  private nextReadAt = 0;
  private settling = false;

  constructor(
    readonly threadId: string,
    private readonly source: FollowSource,
    private readonly sink: FollowSink,
    private readonly now: () => number = Date.now,
  ) {
    this.cutoff = now();
  }

  /** The client's own turn streams through the prompt path, so following pauses. */
  beginOwnTurn(): void {
    this.ownTurn = true;
    this.open = 'idle';
  }

  endOwnTurn(): void {
    this.ownTurn = false;
    this.cutoff = this.now();
    this.baselined = false;
    this.marker = undefined;
    this.nextReadAt = 0;
  }

  async tick(marker: string | undefined): Promise<void> {
    if (this.ownTurn || marker === undefined) return;
    const pending = this.open !== 'idle' || this.settling || !this.baselined;
    if (marker === this.marker && !pending) return;
    if (this.now() < this.nextReadAt) return;

    const startedAt = this.now();
    const snapshot = await this.source.read(this.threadId);
    // Large threads take seconds to export; never spend most of the time reading.
    this.nextReadAt = this.now() + Math.min(60_000, 2 * (this.now() - startedAt));
    if (this.ownTurn) return;
    this.marker = marker;

    if (!this.baselined) this.baseline(snapshot);
    const { updates, complete } = this.collect(snapshot);
    const state = classifyAgentState(snapshot.agentState);

    if ((updates.length > 0 || state !== 'idle') && this.open === 'idle') {
      this.open = 'running';
      await this.sink.state('running');
    }
    for (const update of updates) await this.sink.update(update);
    this.settling = !complete;
    if (this.open === state || (state === 'idle' && !complete)) return;
    this.open = state;
    await this.sink.state(state);
  }

  private baseline(snapshot: ThreadSnapshot): void {
    this.conversion = createAcpConversionState();
    for (const message of snapshot.messages) {
      if (createdAt(message) > this.cutoff) continue;
      const key = messageKey(message);
      if (key && !isPartial(message)) this.seen.add(key);
      for (const block of blocks(message)) {
        if (block.type === 'tool_result' && block.toolUseID) this.seenResults.add(block.toolUseID);
      }
    }
    this.baselined = true;
  }

  private collect(snapshot: ThreadSnapshot): { updates: SessionUpdate[]; complete: boolean } {
    const updates: SessionUpdate[] = [];
    for (const message of snapshot.messages) {
      const key = messageKey(message);
      if (!key) continue;
      if (isPartial(message)) return { updates, complete: false };
      const fresh = !this.seen.has(key);
      this.seen.add(key);
      const content = blocks(message).flatMap((block): Block[] => {
        if (block.type !== 'tool_result') return fresh ? [block] : [];
        const id = block.toolUseID;
        const status = block.run?.status;
        if (!id || !status || this.seenResults.has(id) || !TERMINAL_RUN_STATUS.has(status)) return [];
        this.seenResults.add(id);
        if (status === 'done') return [block];
        const error = block.run?.error ?? status;
        return [{ ...block, run: { status: 'done', result: typeof error === 'string' ? error : JSON.stringify(error) } }];
      });
      if (content.length === 0) continue;
      for (const notification of historyToNotifications([{ ...message, content }], '', this.conversion)) {
        updates.push(quoteOutsideMessage(notification.update));
      }
    }
    return { updates, complete: true };
  }
}

function runAmp(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AMP_CLI_PATH ?? 'amp', args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
    });
    const stdout: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString());
      else reject(new Error(`amp ${args.slice(0, 2).join(' ')} exited with code ${code}`));
    });
  });
}

export const ampFollowSource: FollowSource = {
  async probe() {
    const threads = JSON.parse(await runAmp(['threads', 'list', '--json', '--include-archived', '--limit', '100'], 30_000)) as
      { id: string; updated: string; messageCount?: number }[];
    return new Map(threads.map((thread) => [thread.id, `${thread.updated}:${thread.messageCount ?? ''}`]));
  },
  async read(threadId) {
    const thread = JSON.parse(await runAmp(['threads', 'export', threadId], 120_000)) as {
      messages?: ExportedThreadMessage[];
      meta?: { lastKnownAgentState?: { state?: string } };
    };
    const agentState = thread.meta?.lastKnownAgentState?.state;
    return { messages: thread.messages ?? [], ...(agentState ? { agentState } : {}) };
  },
};

export class LiveFollow {
  private readonly followers = new Map<string, ThreadFollower>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;

  constructor(
    private readonly source: FollowSource = ampFollowSource,
    private readonly intervalMs = Math.max(2_000, Number(process.env.AMP_ACP_FOLLOW_INTERVAL_MS) || 4_000),
  ) {}

  get(sessionId: string): ThreadFollower | undefined {
    return this.followers.get(sessionId);
  }

  follow(sessionId: string, threadId: string, sink: FollowSink): ThreadFollower {
    const existing = this.followers.get(sessionId);
    if (existing?.threadId === threadId) return existing;
    const follower = new ThreadFollower(threadId, this.source, sink);
    this.followers.set(sessionId, follower);
    this.schedule();
    return follower;
  }

  stop(sessionId: string): void {
    this.followers.delete(sessionId);
    if (this.followers.size === 0 && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (this.timer || this.followers.size === 0) return;
    this.timer = setTimeout(() => void this.poll(), Math.min(60_000, this.intervalMs * 2 ** this.failures));
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    try {
      const markers = await this.source.probe();
      const results = await Promise.allSettled(
        [...this.followers.values()].map((follower) => follower.tick(markers.get(follower.threadId))),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
      this.failures = 0;
    } catch (error) {
      this.failures = Math.min(this.failures + 1, 5);
      console.error('[acp-follow] could not read Amp thread state', error);
    } finally {
      this.timer = undefined;
      this.schedule();
    }
  }
}
