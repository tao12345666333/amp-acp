import { describe, expect, it } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

const BINARY_PATH = path.resolve(__dirname, '../dist/amp-acp-test');

interface InitializeParams {
  protocolVersion: number;
  clientCapabilities?: Record<string, unknown>;
  clientInfo?: { name: string; version: string };
  info?: { name: string; version: string };
  capabilities?: Record<string, unknown>;
}

async function stopProcess(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) return;
  process.stdin?.end();
  process.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((resolve) => process.once('exit', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
}

async function initialize(
  protocol: string | undefined,
  params: InitializeParams,
  splitRequest = false,
): Promise<Record<string, unknown>> {
  const env = { ...globalThis.process.env, AMP_API_KEY: 'test-key' };
  if (protocol === undefined) delete env.AMP_ACP_PROTOCOL;
  else env.AMP_ACP_PROTOCOL = protocol;
  const process = spawn(BINARY_PATH, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let response: Record<string, unknown> | undefined;
  process.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    const newline = buffer.indexOf('\n');
    if (newline !== -1) response = JSON.parse(buffer.slice(0, newline));
  });
  const exited = new Promise<void>((resolve) => process.once('exit', () => resolve()));
  try {
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) + '\n';
    if (splitRequest) {
      const midpoint = Math.floor(line.length / 2);
      process.stdin!.write(line.slice(0, midpoint));
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.stdin!.write(line.slice(midpoint));
    } else {
      process.stdin!.write(line);
    }
    const deadline = Date.now() + 5000;
    while (!response && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(response).toBeDefined();
    return response!;
  } finally {
    await stopProcess(process);
    await exited;
  }
}

describe('ACP protocol negotiation', () => {
  it('selects v2 from initialize without AMP_ACP_PROTOCOL', async () => {
    const response = await initialize(undefined, {
      protocolVersion: 2,
      info: { name: 'negotiation-test', version: '0.0.0' },
      capabilities: {},
    });
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 2 } });
    expect(response.result).toHaveProperty('capabilities');
    expect(response.result).not.toHaveProperty('agentCapabilities');
  });

  it('selects v2 for a T3-style initialize with both v1 and v2 fields', async () => {
    const response = await initialize(undefined, {
      protocolVersion: 2,
      info: { name: 't3-code', version: '0.1.18' },
      capabilities: {},
      clientCapabilities: { terminal: true },
      clientInfo: { name: 't3-code', version: '0.1.18' },
    });
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 2 } });
    expect(response.result).toHaveProperty('capabilities');
    expect(response.result).not.toHaveProperty('agentCapabilities');
  });

  it('keeps v1 for v1 clients', async () => {
    const response = await initialize(undefined, {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
    expect(response.result).toHaveProperty('agentCapabilities');
    expect(response.result).not.toHaveProperty('capabilities');
  });

  it('honors the v1 override for a v2 initialize request', async () => {
    const response = await initialize('v1', {
      protocolVersion: 2,
      info: { name: 'negotiation-test', version: '0.0.0' },
      capabilities: {},
    });
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  });

  it('honors the v2 override', async () => {
    const response = await initialize('v2', {
      protocolVersion: 2,
      info: { name: 'negotiation-test', version: '0.0.0' },
      capabilities: {},
    });
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 2 } });
  });

  it('preserves a split initialize request during automatic negotiation', async () => {
    const response = await initialize(undefined, {
      protocolVersion: 2,
      info: { name: 'negotiation-test', version: '0.0.0' },
      capabilities: {},
    }, true);
    expect(response).toMatchObject({ id: 1, result: { protocolVersion: 2 } });
  });
});
