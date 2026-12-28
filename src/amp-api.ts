import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAmpThreadId, type AmpExecutionRequest, type AmpStreamMessage, type AmpTransport } from './amp-transport.js';
import { toStreamContent, type AmpThreadLister, type ExportedThreadMessage, type ThreadHistoryExporter } from './thread-history.js';

const PAGE_SIZE = 100;

export interface ApiThread {
  id: string;
  title?: string;
  updatedAt?: string;
  archived?: boolean;
  projectID?: string;
  repositories?: { url?: string; dir?: string }[];
  agentState?: { state: string; updatedAt: string };
}

type ApiMessage = ExportedThreadMessage & { messageID?: string; createdAt?: string };

export interface CreateThreadBody {
  message: string;
  project?: string;
  model?: string;
  reasoningEffort?: string;
  speed?: string;
  title?: string;
  labels?: string[];
  visibility?: string;
  orbSize?: string;
  orbProvider?: string;
  spaceID?: string;
}

export class AmpApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Amp marks unfinished blocks; the rest of the adapter expects a message-level state. */
function normalize(message: ApiMessage): ExportedThreadMessage {
  const content = Array.isArray(message.content) ? message.content as { blockState?: string }[] : [];
  const partial = content.some((block) => block.blockState !== undefined && block.blockState !== 'complete');
  return {
    ...message,
    ...(message.messageID ? { protocolMessageID: message.messageID } : {}),
    ...(partial ? { state: { type: 'streaming' } } : {}),
  };
}

interface ApiUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
}

/** Rewrite the API's token counts into the stream-JSON shape the turn totals expect. */
function toStreamUsage(usage: ApiUsage) {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_creation_input_tokens: usage.cacheCreationInputTokens ?? 0,
    cache_read_input_tokens: usage.cacheReadInputTokens ?? 0,
  };
}

/** Client for Amp's public API (https://ampcode.com/api/external) using a personal access token. */
export class AmpApi {
  /** Cursors of the last two pages read per thread; undefined is the first page. */
  private readonly tailCursors = new Map<string, (string | undefined)[]>();

  constructor(
    private readonly token: () => string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly baseUrl = 'https://ampcode.com/api/v2',
  ) {}

  private async request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(30_000);
      const response = await this.fetcher(`${this.baseUrl}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${this.token()}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.ok) return await response.json() as T;
      const text = (await response.text()).slice(0, 500);
      // Only reads are retried: a repeated create would start a second orb.
      if (body === undefined && attempt < 3 && (response.status === 429 || response.status >= 500)) {
        const wait = Number(response.headers.get('retry-after')) || 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 30) * 1000));
        continue;
      }
      throw new AmpApiError(response.status, `Amp API request failed with ${response.status}: ${text}`);
    }
  }

  createThread(body: CreateThreadBody, signal?: AbortSignal) {
    return this.request<{ thread: { id: string } }>('/threads', body, signal);
  }

  postMessage(threadId: string, message: string, signal?: AbortSignal) {
    return this.request<{ messageID: string }>(`/threads/${threadId}/messages`, { message }, signal);
  }

  /** Lists the token owner's threads through `GET /user/threads`, following cursors. */
  async userThreads(signal?: AbortSignal): Promise<ApiThread[]> {
    const threads: ApiThread[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const query = `limit=${PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = await this.request<{ threads?: ApiThread[]; nextCursor?: string | null }>(
        `/user/threads?${query}`,
        undefined,
        signal,
      );
      threads.push(...(page.threads ?? []));
      cursor = page.nextCursor ?? undefined;
      if (!cursor || seenCursors.has(cursor)) return threads;
      seenCursors.add(cursor);
    }
  }

  thread(threadId: string, signal?: AbortSignal) {
    return this.request<ApiThread>(`/threads/${threadId}/metadata`, undefined, signal);
  }

  async projectForRepository(url: string): Promise<string | undefined> {
    const { projects } = await this.request<{ projects: { id: string; archived?: boolean; repository?: { url?: string } }[] }>('/user/projects');
    const key = repositoryKey(url);
    return projects.find((project) => !project.archived && project.repository?.url && repositoryKey(project.repository.url) === key)?.id;
  }

  async messages(threadId: string, signal?: AbortSignal): Promise<ExportedThreadMessage[]> {
    return (await this.pages(threadId, undefined, signal)).messages;
  }

  /**
   * Everything from the page before the last one read, so polling a long thread
   * stays cheap and late tool results are still seen. The first call reads it all.
   */
  async tail(threadId: string, signal?: AbortSignal): Promise<ExportedThreadMessage[]> {
    const start = this.tailCursors.get(threadId)?.[0];
    const { messages, cursors } = await this.pages(threadId, start, signal).catch((error: unknown) => {
      if (start !== undefined && error instanceof AmpApiError && error.status === 400) return this.pages(threadId, undefined, signal);
      throw error;
    });
    this.tailCursors.set(threadId, cursors.slice(-2));
    return messages;
  }

  private async pages(threadId: string, start: string | undefined, signal?: AbortSignal) {
    const messages: ExportedThreadMessage[] = [];
    const cursors: (string | undefined)[] = [];
    let cursor = start;
    do {
      cursors.push(cursor);
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page: { messages: ApiMessage[]; nextCursor?: string | null } =
        await this.request(`/threads/${threadId}/messages?limit=${PAGE_SIZE}${query}`, undefined, signal);
      messages.push(...page.messages.map(normalize));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return { messages, cursors };
  }
}

export function repositoryKey(url: string): string {
  return url.trim().toLowerCase()
    .replace(/^[a-z+]+:\/\//, '')
    .replace(/^[^@/]+@/, '')
    .replace(':', '/')
    .replace(/(\.git)?\/*$/, '');
}

function gitRemote(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['remote', 'get-url', 'origin'], { cwd }, (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined));
  });
}

export function createApiHistoryExporter(api: AmpApi): ThreadHistoryExporter {
  return async (threadId) => {
    const [thread, messages] = await Promise.all([api.thread(threadId), api.messages(threadId)]);
    return {
      messages,
      ...(thread.title ? { title: thread.title } : {}),
      ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}),
    };
  };
}

/** Lists Amp threads through the API, matching a cwd by its repository or project. */
export function createApiThreadLister(api: AmpApi): AmpThreadLister {
  return async (cwd) => {
    const threads = await api.userThreads();
    const valid = threads.filter((thread) => isAmpThreadId(thread.id));
    const summarize = (thread: ApiThread, threadCwd?: string) => ({
      threadId: thread.id,
      ...(threadCwd ? { cwd: threadCwd } : {}),
      ...(typeof thread.title === 'string' ? { title: thread.title } : {}),
      ...(typeof thread.updatedAt === 'string' ? { updatedAt: thread.updatedAt } : {}),
      archived: thread.archived === true,
    });
    if (!cwd) return valid.map((thread) => summarize(thread));
    const remote = await gitRemote(cwd);
    if (!remote) return [];
    const key = repositoryKey(remote);
    let projectId: string | undefined;
    try {
      projectId = await api.projectForRepository(remote);
    } catch {
      // Without the projects endpoint, repository matches still work.
    }
    return valid
      .filter((thread) => (
        thread.repositories?.some((repository) => (
          typeof repository.url === 'string' && repositoryKey(repository.url) === key
        ))
        || (projectId !== undefined && thread.projectID === projectId)
      ))
      .map((thread) => summarize(thread, cwd));
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Failed and cancelled tools carry no result; report their status so they do not look unfinished. */
function settleFailedTools(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((block: { type?: string; run?: { status?: string; error?: unknown } }) => {
    const status = block.run?.status;
    if (block.type !== 'tool_result' || !status || !['error', 'cancelled', 'rejected-by-user'].includes(status)) return block;
    return { ...block, run: { status: 'done', result: block.run?.error ?? status } };
  });
}

const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) || 0 : 0;

/** Runs orb turns through the public API, for machines where the Amp CLI cannot start orbs. */
export function createApiTransport(api: AmpApi, intervalMs = 2_000): AmpTransport {
  return {
    name: 'sdk',
    async *execute({ prompt, content, options, signal }: AmpExecutionRequest): AsyncIterable<AmpStreamMessage> {
      if (content?.some((block) => block.type === 'image')) {
        throw new Error('Images are not supported yet for orbs started through the Amp API');
      }
      const startedAt = Date.now();
      let threadId: string;
      let sentId: string | undefined;
      if (typeof options.continue === 'string') {
        threadId = options.continue;
        sentId = (await api.postMessage(threadId, prompt, signal)).messageID;
      } else {
        const remote = options.project ? undefined : await gitRemote(options.cwd);
        const project = options.project ?? (remote ? await api.projectForRepository(remote) : undefined);
        const model = options.model ?? options.agentMode;
        threadId = (await api.createThread({
          message: prompt,
          ...(project ? { project } : {}),
          ...(model ? { model } : {}),
          ...(options.effort ? { reasoningEffort: options.effort } : {}),
          ...(options.speed && options.speed !== 'standard' ? { speed: options.speed } : {}),
          ...(options.title ? { title: options.title } : {}),
          ...(options.labels?.length ? { labels: options.labels } : {}),
          ...(options.visibility ? { visibility: options.visibility } : {}),
          ...(options.orbSize ? { orbSize: options.orbSize } : {}),
          ...(options.orbProvider ? { orbProvider: options.orbProvider } : {}),
          ...(options.space ? { spaceID: options.space } : {}),
        }, signal)).thread.id;
      }
      yield { type: 'system', subtype: 'init', session_id: threadId };

      const sent = new Set<string>();
      const sentResults = new Set<string>();
      let postedAt = 0;
      let answered = false;
      for (;;) {
        const thread = await api.thread(threadId, signal);
        const messages = await api.tail(threadId, signal);
        const start = messages.findIndex((message) => sentId ? message.protocolMessageID === sentId : message.role === 'user');
        const own = messages[start] as (ExportedThreadMessage & { createdAt?: string }) | undefined;
        if (own && postedAt === 0) postedAt = time(own.createdAt);
        // A busy thread queues the prompt, so work Amp is still finishing is reported until it is answered.
        const isReply = (message: ExportedThreadMessage, index: number) => own ? index > start : postedAt > 0;
        const replies = messages.filter((message, index) =>
          isReply(message, index) || time((message as { createdAt?: string }).createdAt) > startedAt);
        let complete = true;
        for (const message of replies) {
          if ((message as { state?: unknown }).state) { complete = false; break; }
          const id = String(message.protocolMessageID);
          const blocks = toStreamContent(settleFailedTools(message.content)) as { type?: string; tool_use_id?: string }[];
          const fresh = message.role === 'assistant'
            ? sent.has(id) ? [] : blocks
            : blocks.filter((block) => block.type === 'tool_result' && block.tool_use_id && !sentResults.has(block.tool_use_id));
          for (const block of fresh) if (block.tool_use_id) sentResults.add(block.tool_use_id);
          if (message.role === 'assistant') {
            sent.add(id);
            if (isReply(message, messages.indexOf(message))) answered = true;
          }
          if (fresh.length === 0) continue;
          const usage = (message as { usage?: ApiUsage }).usage;
          yield {
            type: message.role,
            session_id: threadId,
            message: { id, content: fresh, ...(usage ? { usage: toStreamUsage(usage) } : {}) } as AmpStreamMessage['message'],
          };
        }
        const state = thread.agentState;
        const settled = postedAt > 0 && state && state.state !== 'working' && time(state.updatedAt) > postedAt;
        if (settled && state.state === 'error') {
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: threadId, error: 'Amp stopped this turn on an error. Open the thread in Amp for details.' };
          return;
        }
        if (settled && complete && answered) {
          yield { type: 'result', subtype: 'success', is_error: false, session_id: threadId };
          return;
        }
        await delay(intervalMs, signal);
      }
    },
  };
}

/** The API client, when `AMP_ACP_API_TOKEN_FILE` names a file holding a personal access token. */
export function ampApiFromEnv(): AmpApi | undefined {
  const file = process.env.AMP_ACP_API_TOKEN_FILE?.trim();
  return file ? new AmpApi(() => readFileSync(file, 'utf8').trim()) : undefined;
}
