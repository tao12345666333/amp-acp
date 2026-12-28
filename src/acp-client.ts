import type { SessionNotification } from '@agentclientprotocol/sdk/unstable';

export interface PermissionRequest {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  title: string;
  args: Record<string, unknown>;
  reason?: string;
}

export type PermissionDecision =
  | 'allow_once'
  | 'allow_always'
  | 'reject_once'
  | 'reject_always'
  | 'cancelled';

/**
 * The client-facing operations `AmpAcpAgent` uses. Implemented by the SDK 2
 * `AgentContext` adapter in production and by test doubles.
 */
export interface AcpClient {
  sessionUpdate(notification: SessionNotification): Promise<void>;
  notify(method: string, params: unknown): Promise<void>;
  /** Asks the client to approve a tool call; absent when the client cannot. */
  requestPermission?(request: PermissionRequest): Promise<PermissionDecision>;
}
