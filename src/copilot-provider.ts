import { proposalInput } from './claude-provider.js';
import { parseProposal, type ProposalProvider } from './proposal.js';

interface CopilotSDK {
  CopilotClient: new (options: Record<string, unknown>) => {
    start(): Promise<void>;
    createSession(config: Record<string, unknown>): Promise<{
      sendAndWait(input: { prompt: string, responseSchema: object }, timeout: number):
        Promise<{ type: string, data: { content: string } } | undefined>;
      abort(): Promise<void>;
      disconnect(): Promise<void>;
    }>;
    stop(): Promise<Error[]>;
  };
}

export function copilotProvider(sdk: unknown, env: NodeJS.ProcessEnv): ProposalProvider {
  const { CopilotClient } = sdk as CopilotSDK;
  return {
    async propose(request, signal) {
      const { schema, prompt, instructions, jsonSchema } = proposalInput(request);
      const client = new CopilotClient({
        logLevel: 'none',
        env: {
          PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN, GITHUB_TOKEN: env.GITHUB_TOKEN,
          COPILOT_GITHUB_TOKEN: env.COPILOT_GITHUB_TOKEN, COPILOT_OTEL_ENABLED: 'false',
          OTEL_SDK_DISABLED: 'true',
        },
      });
      try {
        await client.start();
        signal.throwIfAborted();
        const session = await client.createSession({
          systemMessage: { mode: 'replace', content: instructions },
          availableTools: [], tools: [], customAgents: [], mcpServers: {},
          enableConfigDiscovery: false, skipCustomInstructions: true, customAgentsLocalOnly: true,
          enableSessionTelemetry: false, infiniteSessions: { enabled: false },
          onPermissionRequest: () => ({ kind: 'reject' }),
        });
        const abort = () => { void session.abort().catch(() => {}); };
        signal.addEventListener('abort', abort, { once: true });
        try {
          signal.throwIfAborted();
          const reply = await session.sendAndWait({ prompt, responseSchema: jsonSchema }, 30_000);
          if (reply?.type !== 'assistant.message') throw new Error('Missing Copilot proposal.');
          return parseProposal(schema, JSON.parse(reply.data.content));
        } finally {
          signal.removeEventListener('abort', abort);
          await session.disconnect();
        }
      } finally {
        await client.stop();
      }
    },
  };
}
