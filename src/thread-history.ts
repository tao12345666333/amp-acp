import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import { isAmpThreadId } from './amp-transport.js';
import { createAcpConversionState, toAcpNotifications, type AcpConversionState } from './to-acp.js';

export interface ExportedThreadMessage {
  role: string;
  content?: unknown;
  messageId?: unknown;
  protocolMessageID?: unknown;
}

export interface ExportedThread {
  messages: ExportedThreadMessage[];
  title?: string;
  updatedAt?: string;
  /** Amp's model id or agent mode key pinned on the thread, when exported. */
  agentMode?: string;
}

export type ThreadHistoryExporter = (
  threadId: string,
  cwd: string,
) => Promise<ExportedThreadMessage[] | ExportedThread>;

/** Summary of an Amp thread that has no ACP session in this adapter's mapping store. */
export interface AmpThreadSummary {
  threadId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
  archived?: boolean;
}

export type AmpThreadLister = (cwd?: string) => Promise<AmpThreadSummary[]>;

/** Resolve an Amp thread's `tree` value (usually a file:// URL) to a path. */
function threadTreePath(tree: unknown): string | undefined {
  if (typeof tree !== 'string' || !tree.trim()) return undefined;
  if (tree.startsWith('file://')) {
    try {
      return fileURLToPath(tree);
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(tree) ? tree : undefined;
}

function runAmpThreadsList(args: string[], cwd: string | undefined): Promise<AmpThreadSummary[]> {
  const command = process.env.AMP_CLI_PATH ?? 'amp';
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: cwd && existsSync(cwd) ? cwd : process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        const details = Buffer.concat(stderr).toString().trim();
        reject(new Error(`amp threads list exited with code ${code}${details ? `: ${details}` : ''}`));
        return;
      }
      try {
        const entries = JSON.parse(Buffer.concat(stdout).toString()) as unknown;
        if (!Array.isArray(entries)) throw new Error('output is not an array');
        const threads: AmpThreadSummary[] = [];
        for (const entry of entries) {
          if (!entry || typeof entry !== 'object') continue;
          const raw = entry as { id?: unknown; title?: unknown; updated?: unknown; tree?: unknown };
          if (!isAmpThreadId(raw.id)) continue;
          const cwdPath = threadTreePath(raw.tree);
          threads.push({
            threadId: raw.id,
            ...(cwdPath ? { cwd: cwdPath } : {}),
            ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
            ...(typeof raw.updated === 'string' ? { updatedAt: raw.updated } : {}),
          });
        }
        resolve(threads);
      } catch (e) {
        reject(new Error(`failed to parse amp threads list output: ${e}`));
      }
    });
  });
}

/** Lists Amp threads through `amp threads list --json`, marking archived ones. */
export async function listAmpThreadsFromCli(cwd?: string): Promise<AmpThreadSummary[]> {
  const [all, active] = await Promise.all([
    runAmpThreadsList(['threads', 'list', '--json', '--limit', '500', '--include-archived'], cwd),
    runAmpThreadsList(['threads', 'list', '--json', '--limit', '500'], cwd).catch(() => undefined),
  ]);
  const activeIds = new Set((active ?? all).map((thread) => thread.threadId));
  const wanted = cwd ? path.resolve(cwd) : undefined;
  const seen = new Set<string>();
  const result: AmpThreadSummary[] = [];
  for (const thread of all) {
    if (seen.has(thread.threadId)) continue;
    seen.add(thread.threadId);
    if (wanted && (!thread.cwd || path.resolve(thread.cwd) !== wanted)) continue;
    result.push({ ...thread, archived: !activeIds.has(thread.threadId) });
  }
  return result;
}

function normalizeExport(value: ExportedThreadMessage[] | ExportedThread): ExportedThread {
  if (Array.isArray(value)) return { messages: value };
  return {
    messages: Array.isArray(value.messages) ? value.messages : [],
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
    ...(typeof value.agentMode === 'string' ? { agentMode: value.agentMode } : {}),
  };
}

/**
 * Read a thread's full message history via `amp threads export <id>`.
 */
export const exportThreadHistory: ThreadHistoryExporter = (threadId, cwd) => {
  const command = process.env.AMP_CLI_PATH ?? 'amp';
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['threads', 'export', threadId], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        const details = Buffer.concat(stderr).toString().trim();
        reject(new Error(`amp threads export exited with code ${code}${details ? `: ${details}` : ''}`));
        return;
      }
      try {
        const thread = JSON.parse(Buffer.concat(stdout).toString()) as {
          messages?: ExportedThreadMessage[];
          title?: unknown;
          updatedAt?: unknown;
          agentMode?: unknown;
          meta?: { agentMode?: unknown; threadModel?: { model?: unknown } };
        };
        const agentMode = typeof thread.agentMode === 'string'
          ? thread.agentMode
          : typeof thread.meta?.agentMode === 'string'
            ? thread.meta.agentMode
            : typeof thread.meta?.threadModel?.model === 'string'
              ? thread.meta.threadModel.model
              : undefined;
        resolve({
          messages: Array.isArray(thread.messages) ? thread.messages : [],
          ...(typeof thread.title === 'string' ? { title: thread.title } : {}),
          ...(typeof thread.updatedAt === 'string' ? { updatedAt: thread.updatedAt } : {}),
          ...(agentMode ? { agentMode } : {}),
        });
      } catch (e) {
        reject(new Error(`failed to parse amp threads export output: ${e}`));
      }
    });
  });
};

/**
 * Export a thread's messages, retrying briefly when the export comes back
 * empty. Fresh threads can take a few seconds to become visible to
 * `amp threads export`, so an immediate replay after an adapter restart
 * would otherwise come back empty even though the thread is intact.
 */
export async function exportThreadDetails(
  exportThread: ThreadHistoryExporter,
  threadId: string,
  cwd: string,
  attempts = 5,
  delayMs = 2000,
): Promise<ExportedThread> {
  let latest: ExportedThread = { messages: [] };
  for (let attempt = 0; attempt < attempts; attempt++) {
    latest = normalizeExport(await exportThread(threadId, cwd));
    if (latest.messages.length > 0) return latest;
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return latest;
}

export async function exportThreadMessages(
  exportThread: ThreadHistoryExporter,
  threadId: string,
  cwd: string,
  attempts = 5,
  delayMs = 2000,
): Promise<ExportedThreadMessage[]> {
  const thread = await exportThreadDetails(exportThread, threadId, cwd, attempts, delayMs);
  return thread.messages;
}

/** Rewrite native tool results into the stream-JSON content shape. */
export function toStreamContent(content: unknown): unknown {
  return Array.isArray(content)
    ? content.flatMap((block: unknown) => {
      if (
        !block || typeof block !== 'object' ||
        !('type' in block) || block.type !== 'tool_result' || !('toolUseID' in block)
      ) return [block];
      if (typeof block.toolUseID !== 'string' || !block.toolUseID || !('run' in block)) return [];
      const run = block.run;
      if (
        !run || typeof run !== 'object' ||
        !('status' in run) || run.status !== 'done' || !('result' in run)
      ) return [];
      return [{
        type: 'tool_result',
        tool_use_id: block.toolUseID,
        content: typeof run.result === 'string' ? run.result : JSON.stringify(run.result) ?? '',
        is_error: false,
      }];
    })
    : content;
}

/**
 * Convert exported thread messages into ACP session/update notifications.
 * Native exported tool results differ from the stream-JSON content shape, and
 * export IDs use protocolMessageID or legacy messageId rather than stream id.
 */
export function historyToNotifications(
  messages: ExportedThreadMessage[],
  sessionId: string,
  state: AcpConversionState = createAcpConversionState(),
): SessionNotification[] {
  const notifications: SessionNotification[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const nativeId = typeof message.protocolMessageID === 'string' ? message.protocolMessageID.trim() : '';
    const legacyId = typeof message.messageId === 'string'
      ? message.messageId.trim()
      : typeof message.messageId === 'number' && Number.isInteger(message.messageId) && message.messageId >= 0
        ? String(message.messageId)
        : '';
    // Legacy messages without an exported id still need an id that is stable
    // across replays of the same history.
    const id = nativeId || legacyId || `replay-${index}-${message.role}`;
    const content = toStreamContent(message.content);
    notifications.push(
      ...toAcpNotifications(
        { type: message.role, message: { id, content } },
        sessionId,
        state,
      ),
    );
  }
  return notifications;
}
