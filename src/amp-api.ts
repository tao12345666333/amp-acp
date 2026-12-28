import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  isAmpThreadId,
  type AmpApprovalDecision,
  type AmpApprovalRequest,
  type AmpExecutionRequest,
  type AmpPromptContent,
  type AmpSteerRequest,
  type AmpStreamMessage,
  type AmpTransport,
} from './amp-transport.js';
import {
  toStreamContent,
  type AmpThreadLister,
  type ExportedThreadMessage,
  type ThreadHistoryExporter,
} from './thread-history.js';

const PAGE_SIZE = 100;
const APPROVAL_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export interface ApiThread {
  id: string;
  title?: string;
  updatedAt?: string;
  archived?: boolean;
  projectID?: string;
  repositories?: { url?: string; dir?: string }[];
  agentState?: { state: string; updatedAt: string };
}

export interface ApiProject {
  id: string;
  namespace?: string;
  name?: string;
  archived?: boolean;
  owner?: { type?: string };
  repository?: { url?: string };
}

type ApiMessage = ExportedThreadMessage & { messageID?: string; createdAt?: string };

export interface ApiAttachment {
  url: string;
  filename?: string;
}

export interface ApiThreadApproval {
  toolCallID: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  context?: string;
  createdAt?: string;
}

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
  orbSandbox?: string;
  spaceID?: string;
  attachments?: ApiAttachment[];
}

export interface PostMessageOptions {
  steer?: boolean;
  attachments?: ApiAttachment[];
  messageID?: string;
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

  private async request<T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    method?: 'GET' | 'POST',
  ): Promise<T> {
    const requestMethod = method ?? (body === undefined ? 'GET' : 'POST');
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(30_000);
      const response = await this.fetcher(`${this.baseUrl}${path}`, {
        method: requestMethod,
        headers: {
          Authorization: `Bearer ${this.token()}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (response.ok) {
        if (response.status === 204) return undefined as T;
        const text = await response.text();
        if (!text) return undefined as T;
        return JSON.parse(text) as T;
      }
      const text = (await response.text()).slice(0, 500);
      // Only reads are retried: a repeated create would start a second orb.
      if (requestMethod === 'GET' && attempt < 3 && (response.status === 429 || response.status >= 500)) {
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

  postMessage(threadId: string, message: string, options: PostMessageOptions = {}, signal?: AbortSignal) {
    return this.request<{ messageID: string }>(`/threads/${threadId}/messages`, {
      message,
      ...(options.steer ? { steer: true } : {}),
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      ...(options.messageID ? { messageID: options.messageID } : {}),
    }, signal);
  }

  /** Stops the running turn; a thread with no running turn is a no-op. */
  async interrupt(threadId: string, signal?: AbortSignal): Promise<void> {
    await this.request<void>(`/threads/${threadId}/interrupt`, undefined, signal, 'POST');
  }

  resolveApproval(
    threadId: string,
    toolCallId: string,
    decision: 'approve' | 'deny',
    feedback?: string,
    signal?: AbortSignal,
  ) {
    return this.request<Record<string, unknown>>(
      `/threads/${threadId}/approvals/${encodeURIComponent(toolCallId)}`,
      { decision, ...(decision === 'deny' && feedback ? { feedback } : {}) },
      signal,
    );
  }

  /** Uploads one file through the resumable attachment endpoints and returns its message reference. */
  async uploadAttachment(
    data: Uint8Array,
    filename: string,
    mediaType: string,
    options: { personal?: boolean; signal?: AbortSignal } = {},
  ): Promise<ApiAttachment> {
    const { personal = false, signal } = options;
    const jobID = randomUUID();
    const sizeBytes = data.byteLength;
    const base = { jobID, filename, mediaType, sizeBytes, ...(personal ? { personal: true } : {}) };
    const prepared = await this.request<{ uploadURL?: string; url?: string }>(
      '/attachments/resumable',
      { action: 'prepare', ...base },
      signal,
    );
    if (prepared.url) return { url: prepared.url, filename };
    if (!prepared.uploadURL) throw new Error('Amp API did not return an attachment upload URL');
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    // The signed upload URL carries its own credentials; never send the Amp token to it.
    const upload = await this.fetcher(prepared.uploadURL, {
      method: 'PUT',
      headers: { 'Content-Type': mediaType },
      body: new Blob([new Uint8Array(data)]),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!upload.ok) {
      const text = (await upload.text()).slice(0, 500);
      throw new AmpApiError(upload.status, `Amp attachment upload failed with ${upload.status}: ${text}`);
    }
    const generation = await uploadGeneration(upload);
    if (!generation) throw new Error('Amp attachment upload did not return a generation');
    const completed = await this.request<{ url?: string }>(
      '/attachments/resumable',
      { action: 'complete', ...base, generation },
      signal,
    );
    if (!completed.url) throw new Error('Amp API did not return an attachment URL');
    return { url: completed.url, filename };
  }

  /**
   * Reads the thread's current pending approvals from its event stream. The
   * stream sends an `approvals` snapshot on connect when anything is pending,
   * then `ready`; it stays open, so stop reading as soon as either arrives.
   */
  async pendingApprovals(threadId: string, signal?: AbortSignal): Promise<ApiThreadApproval[]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Timed out reading pending approvals')), APPROVAL_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const response = await this.fetcher(`${this.baseUrl}/threads/${threadId}/events`, {
        headers: { Authorization: `Bearer ${this.token()}`, Accept: 'text/event-stream' },
        signal: combined,
      });
      if (!response.ok || !response.body) {
        const text = (await response.text().catch(() => '')).slice(0, 500);
        throw new AmpApiError(response.status, `Amp API request failed with ${response.status}: ${text}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return [];
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          for (;;) {
            const end = buffer.indexOf('\n\n');
            if (end === -1) break;
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const lines = block.split('\n');
            const eventName = lines
              .filter((line) => line.startsWith('event:'))
              .map((line) => line.slice(6).trim())
              .at(-1);
            const data = lines
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (!data) continue;
            let parsed: unknown;
            try {
              parsed = JSON.parse(data);
            } catch {
              continue;
            }
            if (Array.isArray(parsed)) {
              if (eventName === 'approvals') return parsed as ApiThreadApproval[];
              continue;
            }
            const event = (parsed && typeof parsed === 'object' ? parsed : {}) as { type?: string; approvals?: ApiThreadApproval[] };
            const type = event.type ?? eventName;
            if (type === 'approvals' && Array.isArray(event.approvals)) return event.approvals;
            if (type === 'ready') return [];
          }
        }
      } finally {
        controller.abort();
        void reader.cancel().catch(() => {});
      }
    } finally {
      clearTimeout(timeout);
    }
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

  private async userProjects(): Promise<ApiProject[]> {
    const { projects } = await this.request<{ projects?: ApiProject[] }>('/user/projects');
    return projects ?? [];
  }

  async projectForRepository(url: string): Promise<string | undefined> {
    return (await this.projectDetailsForRepository(url))?.id;
  }

  /** Project id plus whether the project belongs to the user rather than a workspace. */
  async projectDetailsForRepository(url: string): Promise<{ id: string; personal: boolean } | undefined> {
    const key = repositoryKey(url);
    const project = (await this.userProjects()).find((item) => (
      !item.archived && item.repository?.url && repositoryKey(item.repository.url) === key
    ));
    return project ? { id: project.id, personal: project.owner?.type === 'user' } : undefined;
  }

  async isPersonalProjectReference(reference: string): Promise<boolean | undefined> {
    const normalized = reference.trim().toLowerCase();
    const project = (await this.userProjects()).find((item) => (
      item.id === reference
      || (item.namespace && item.name && `${item.namespace}/${item.name}`.toLowerCase() === normalized)
    ));
    return project ? project.owner?.type === 'user' : undefined;
  }

  async isPersonalProject(projectId: string | undefined): Promise<boolean | undefined> {
    if (!projectId) return undefined;
    const project = (await this.userProjects()).find((item) => item.id === projectId);
    return project ? project.owner?.type === 'user' : undefined;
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

/** Reads the storage generation from the upload response body or provider header. */
async function uploadGeneration(response: Response): Promise<string | undefined> {
  const header = response.headers.get('x-goog-generation') ?? response.headers.get('x-amp-generation');
  if (header) return header;
  const text = await response.text().catch(() => '');
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { generation?: unknown };
    if (typeof parsed?.generation === 'string' && /^\d+$/.test(parsed.generation)) return parsed.generation;
    if (typeof parsed?.generation === 'number' && Number.isInteger(parsed.generation)) return String(parsed.generation);
  } catch {
    // Some storage responses body is the bare generation.
  }
  const trimmed = text.trim();
  return /^\d+$/.test(trimmed) ? trimmed : undefined;
}

/** ACP speed names map to Amp API speeds, which have no `pro` value. */
function apiSpeed(speed: string): 'fast' | 'plaid' | undefined {
  if (speed === 'standard') return undefined;
  if (speed === 'fast' || speed === 'plaid') return speed;
  throw new Error(`The Amp API does not support speed "${speed}" for Orb threads`);
}

/** ACP visibility names map to the Amp API's sharing values. */
function apiVisibility(visibility: string): string {
  switch (visibility) {
    case 'private': return 'private';
    case 'group': return 'group_shared';
    case 'workspace': return 'workspace_shared';
    case 'unlisted':
    case 'public': return 'public_unlisted';
    default: return visibility;
  }
}

/** The API's `spaceID` takes a T-... ID; a Space URL carries that ID in its path. */
function apiSpaceID(space: string): string {
  return space.match(/T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ?? space;
}

async function uploadImages(
  api: AmpApi,
  content: AmpPromptContent[] | undefined,
  personal: boolean | undefined,
  signal?: AbortSignal,
): Promise<ApiAttachment[]> {
  const attachments: ApiAttachment[] = [];
  let imageIndex = 0;
  for (const block of content ?? []) {
    if (block.type !== 'image') continue;
    const extension = IMAGE_EXTENSIONS[block.source.media_type] ?? 'img';
    const filename = `image-${++imageIndex}.${extension}`;
    attachments.push(await api.uploadAttachment(
      Buffer.from(block.source.data, 'base64'),
      filename,
      block.source.media_type,
      { ...(personal ? { personal: true } : {}), ...(signal ? { signal } : {}) },
    ));
  }
  return attachments;
}

function hasImages(content: AmpPromptContent[] | undefined): boolean {
  return content?.some((block) => block.type === 'image') ?? false;
}

function isInvalidAttachmentError(error: unknown): boolean {
  return error instanceof AmpApiError && error.status === 400 && /attachment/i.test(error.message);
}

/** Uploads images for the thread scope the API expects, switching scope if the first attempt is rejected. */
async function withAttachmentUpload<T>(
  api: AmpApi,
  content: AmpPromptContent[] | undefined,
  personal: boolean | undefined,
  signal: AbortSignal | undefined,
  send: (attachments: ApiAttachment[]) => Promise<T>,
): Promise<T> {
  let attachments = await uploadImages(api, content, personal, signal);
  try {
    return await send(attachments);
  } catch (error) {
    if (attachments.length === 0 || !isInvalidAttachmentError(error)) throw error;
    attachments = await uploadImages(api, content, !personal, signal);
    return send(attachments);
  }
}

function messageWithAttachments(prompt: string, attachments: ApiAttachment[]): string {
  if (prompt.trim() || attachments.length === 0) return prompt;
  return attachments.length === 1 ? 'Attached image.' : 'Attached images.';
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** Runs orb turns through the public API, for machines where the Amp CLI cannot start orbs. */
export function createApiTransport(api: AmpApi, intervalMs = 2_000): AmpTransport {
  /** Threads owned by active turns, for mid-turn steering. */
  const threads = new Map<string, string>();

  const answerApprovals = async (
    threadId: string,
    asked: Set<string>,
    onApproval: NonNullable<AmpExecutionRequest['onApproval']>,
    signal: AbortSignal,
  ): Promise<'answered' | 'unanswered' | 'failed'> => {
    const approvals = await api.pendingApprovals(threadId, signal);
    for (const approval of approvals) {
      if (asked.has(approval.toolCallID)) continue;
      asked.add(approval.toolCallID);
      const request: AmpApprovalRequest = {
        toolCallId: approval.toolCallID,
        toolName: approval.toolName,
        args: approval.args ?? {},
        ...(approval.reason ? { reason: approval.reason } : {}),
        ...(approval.context ? { context: approval.context } : {}),
      };
      let decision: AmpApprovalDecision;
      try {
        decision = await abortable(onApproval(request), signal);
      } catch (error) {
        if (signal.aborted) throw error;
        console.error('[amp] failed to ask the client for tool approval', error);
        return 'failed';
      }
      if (decision === 'unanswered') return 'unanswered';
      try {
        await api.resolveApproval(threadId, approval.toolCallID, decision);
      } catch (error) {
        console.error('[amp] failed to answer Amp tool approval', error);
        asked.delete(approval.toolCallID);
      }
    }
    return 'answered';
  };

  return {
    name: 'api',
    async *execute({ sessionId, prompt, content, options, signal, onApproval, steer }: AmpExecutionRequest): AsyncIterable<AmpStreamMessage> {
      const startedAt = Date.now();
      let threadId: string | undefined;
      let sentId: string | undefined;
      try {
        signal.throwIfAborted();
        if (typeof options.continue === 'string') {
          const activeThreadId = options.continue;
          threadId = activeThreadId;
          threads.set(sessionId, activeThreadId);
          const personal = hasImages(content)
            ? await api.isPersonalProject((await api.thread(activeThreadId, signal)).projectID)
            : undefined;
          sentId = await withAttachmentUpload(api, content, personal, signal, async (attachments) => (
            await api.postMessage(
              activeThreadId,
              messageWithAttachments(prompt, attachments),
              {
                ...(steer ? { steer: true } : {}),
                ...(attachments.length ? { attachments } : {}),
              },
              signal,
            )
          ).messageID);
        } else {
          const speed = options.speed ? apiSpeed(options.speed) : undefined;
          const remote = options.project ? undefined : await gitRemote(options.cwd);
          const model = options.model ?? options.agentMode;
          let project: string | undefined;
          let personal: boolean | undefined;
          if (options.project) {
            project = options.project;
            if (hasImages(content)) personal = await api.isPersonalProjectReference(options.project);
          } else if (remote) {
            if (hasImages(content)) {
              const details = await api.projectDetailsForRepository(remote);
              project = details?.id;
              personal = details?.personal;
            } else {
              project = await api.projectForRepository(remote);
            }
          }
          threadId = await withAttachmentUpload(api, content, personal, signal, async (attachments) => (
            await api.createThread({
              message: messageWithAttachments(prompt, attachments),
              ...(project ? { project } : {}),
              ...(model ? { model } : {}),
              ...(options.effort ? { reasoningEffort: options.effort } : {}),
              ...(speed ? { speed } : {}),
              ...(options.title ? { title: options.title } : {}),
              ...(options.labels?.length ? { labels: options.labels } : {}),
              ...(options.visibility ? { visibility: apiVisibility(options.visibility) } : {}),
              ...(options.orbSize ? { orbSize: options.orbSize } : {}),
              ...(options.orbProvider ? { orbProvider: options.orbProvider } : {}),
              ...(options.orbSandbox ? { orbSandbox: options.orbSandbox } : {}),
              ...(options.space ? { spaceID: apiSpaceID(options.space) } : {}),
              ...(attachments.length ? { attachments } : {}),
            }, signal)
          ).thread.id);
          threads.set(sessionId, threadId);
        }
        yield { type: 'system', subtype: 'init', session_id: threadId };

        const sent = new Set<string>();
        const sentResults = new Set<string>();
        const asked = new Set<string>();
        let approvalPromptUnavailable = false;
        let approvalFetchFailed = false;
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
          if (state?.state === 'awaiting_approval' && onApproval && !approvalPromptUnavailable) {
            try {
              const outcome = await answerApprovals(threadId, asked, onApproval, signal);
              approvalFetchFailed = false;
              if (outcome !== 'answered') approvalPromptUnavailable = true;
            } catch (error) {
              if (signal.aborted) throw error;
              if (!approvalFetchFailed) console.error('[amp] failed to read pending approvals', error);
              approvalFetchFailed = true;
            }
          }
          const settled = postedAt > 0 && state
            && (state.state === 'idle' || state.state === 'error')
            && time(state.updatedAt) > postedAt;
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
      } catch (error) {
        if (signal.aborted && threadId) {
          // Cancellation must stop the Orb turn, not only local polling.
          try {
            await api.interrupt(threadId);
          } catch (interruptError) {
            console.error('[amp] failed to interrupt Amp thread', interruptError);
          }
        }
        throw error;
      } finally {
        if (threadId && threads.get(sessionId) === threadId) threads.delete(sessionId);
      }
    },
    async steer({ sessionId, prompt, content }: AmpSteerRequest): Promise<void> {
      const threadId = threads.get(sessionId);
      if (!threadId) throw new Error('No active Amp API turn to steer');
      const personal = hasImages(content)
        ? await api.isPersonalProject((await api.thread(threadId)).projectID)
        : undefined;
      await withAttachmentUpload(api, content, personal, undefined, async (attachments) => {
        await api.postMessage(threadId, messageWithAttachments(prompt, attachments), {
          steer: true,
          ...(attachments.length ? { attachments } : {}),
        });
      });
    },
  };
}

/** The API client, when `AMP_ACP_API_TOKEN_FILE` names a file holding a personal access token. */
export function ampApiFromEnv(): AmpApi | undefined {
  const file = process.env.AMP_ACP_API_TOKEN_FILE?.trim();
  if (!file) return undefined;
  const base = process.env.AMP_ACP_API_BASE_URL?.trim().replace(/\/+$/, '');
  return new AmpApi(() => readFileSync(file, 'utf8').trim(), fetch, base || undefined);
}
