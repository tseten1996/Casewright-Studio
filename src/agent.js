import { Agent, Runner, Usage } from '@openai/agents-core';
import { z } from 'zod';
import { missingCheck } from './harness.js';
import { comparisonObservation } from './observations.js';
import { validatePlan } from './plan.js';
import { checkSaveData } from './projects.js';

// The model chooses an operation, never code, locators, values or permissions.
const proposal = z.strictObject({
  operation: z.enum(['appendEmptyDriverCheck', 'refuse']),
});

export function mockProvider(reply = { operation: 'appendEmptyDriverCheck' }) {
  return {
    async getResponse() {
      return {
        usage: new Usage(),
        output: [{
          type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(reply) }],
        }],
      };
    },
    async *getStreamedResponse() {
      throw new Error('Streaming is disabled.');
    },
  };
}

// The provider is injected only by host code. No client-selected models or tools.
export async function proposeCheck(input, signal, { provider = mockProvider(), onRequest } = {}) {
  signal.throwIfAborted();
  const plan = validatePlan(input);
  checkSaveData(plan);
  const assertion = missingCheck(plan);
  if (!assertion) throw new Error('Use the demo sample without its last check.');

  const agent = new Agent({
    name: 'Demo reviewer',
    instructions: 'Propose the missing empty driver list assertion or refuse.',
    model: provider,
    outputType: proposal,
  });
  const runner = new Runner({ tracingDisabled: true, traceIncludeSensitiveData: false });
  let operation;
  try {
    onRequest?.();
    const result = await runner.run(agent, comparisonObservation(plan.steps), { maxTurns: 1, signal });
    operation = proposal.parse(result.finalOutput).operation;
  } catch {
    signal.throwIfAborted();
    throw new Error('The agent did not return a valid proposal.');
  }
  signal.throwIfAborted();
  if (operation === 'refuse') return { status: 'refused' };
  const draft = validatePlan({ ...plan, steps: [...plan.steps, assertion] });
  return { status: 'draft', plan: draft };
}
