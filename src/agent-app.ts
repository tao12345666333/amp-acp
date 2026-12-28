import {
  agent,
  methods,
  type AgentApp,
  type AgentContext,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpClient } from './acp-client.js';
import { AmpAcpAgent } from './server.js';

export function toAcpClient(client: AgentContext): AcpClient {
  return {
    sessionUpdate: (notification) => client.notify(methods.client.session.update, notification),
    notify: (method, params) => client.notify(method, params),
    requestPermission: async (request) => {
      const response = await client.request(methods.client.session.requestPermission, {
        sessionId: request.sessionId,
        toolCall: {
          toolCallId: request.toolCallId,
          name: request.toolName,
          title: request.title,
        },
        options: [
          { optionId: 'approve', name: 'Approve', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      if (response.outcome.outcome !== 'selected') return 'cancelled';
      return response.outcome.optionId === 'approve' ? 'allow_once' : 'reject_once';
    },
  };
}

export function createAgentApp(
  createAgent: (client: AcpClient) => AmpAcpAgent = (client) => new AmpAcpAgent(client),
): { app: AgentApp; getAgent: () => AmpAcpAgent | undefined } {
  let agentInstance: AmpAcpAgent | undefined;
  const app = agent()
    .onConnect((connection) => {
      agentInstance = createAgent(toAcpClient(connection.client));
    })
    .onRequest(methods.agent.initialize, ({ params }) => agentInstance!.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => agentInstance!.authenticate(params))
    .onRequest(methods.agent.session.new, ({ params }) => agentInstance!.newSession(params))
    .onRequest(methods.agent.session.load, ({ params }) => agentInstance!.loadSession(params))
    .onRequest(methods.agent.session.list, ({ params }) => agentInstance!.listSessions(params))
    .onRequest(methods.agent.session.delete, ({ params }) => agentInstance!.deleteSession(params))
    .onRequest(methods.agent.session.resume, ({ params }) => agentInstance!.resumeSession(params))
    .onRequest(methods.agent.session.close, ({ params }) => agentInstance!.closeSession(params))
    .onRequest(methods.agent.session.archive, ({ params }) => agentInstance!.archiveSession(params))
    .onRequest(methods.agent.session.unarchive, ({ params }) => agentInstance!.unarchiveSession(params))
    .onRequest(methods.agent.session.status, ({ params }) => agentInstance!.sessionStatus(params))
    .onRequest(methods.agent.session.options, ({ params }) => agentInstance!.sessionOptions(params))
    .onRequest(methods.agent.session.setTitle, ({ params }) => agentInstance!.setSessionTitle(params))
    .onRequest(methods.agent.session.setMode, ({ params }) => agentInstance!.setSessionMode(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => agentInstance!.setSessionConfigOption(params))
    .onRequest(methods.agent.session.prompt, ({ params }) => agentInstance!.prompt(params))
    .onNotification(methods.agent.session.cancel, ({ params }) => agentInstance!.cancel(params))
    .onRequest('*', ({ method, params }) =>
      agentInstance!.extMethod(method, params as Record<string, unknown>));

  return { app, getAgent: () => agentInstance };
}
