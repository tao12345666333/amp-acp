import {
  agentProtocolRouter,
  ndJsonStream,
  type AgentConnector,
} from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { AcpV2Adapter } from './acp-v2.js';
import { createAgentApp } from './agent-app.js';
import { nodeToWebWritable, nodeToWebReadable, shutdownOnExit } from './utils.js';

export function runAcp(negotiate = true): void {
  const input = nodeToWebWritable(process.stdout);
  const output = nodeToWebReadable(process.stdin);
  const stream = ndJsonStream(
    input as unknown as WritableStream<Uint8Array>,
    output as unknown as ReadableStream<Uint8Array>,
  );
  const { app, getAgent } = createAgentApp();
  if (negotiate) {
    const adapter = new AcpV2Adapter();
    const router = agentProtocolRouter()
      // The two SDK versions use different message types over the same JSON-RPC stream.
      .withV1(app as unknown as AgentConnector)
      .withV2(adapter);
    const connection = router.connect(stream);
    shutdownOnExit(connection.closed, () => ({
      close: () => {
        getAgent()?.close();
        adapter.close();
      },
      shutdown: async () => {
        await getAgent()?.shutdown();
        await adapter.shutdown();
      },
    }));
  } else {
    const connection = app.connect(stream);
    shutdownOnExit(connection.closed, getAgent);
  }
}
