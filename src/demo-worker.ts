import { copyFile } from 'node:fs/promises';
import type { Plan } from './plan.js';
import { runDemo } from './runner.js';

export type DemoWorkerInput = { plan: Plan, demoOrigin: string, trace?: string };
export type DemoWorkerOutput = { report?: Awaited<ReturnType<typeof runDemo>>, error?: string };

// runDemo cannot be cancelled. Running it here lets scenario-runner.ts stop the whole process group.
process.once('message', async ({ plan, demoOrigin, trace }: DemoWorkerInput) => {
  const traces = trace && {
    async save(path: string) {
      await copyFile(path, trace);
      return trace;
    },
  };
  const output: DemoWorkerOutput = await runDemo(plan, demoOrigin, false, traces || undefined)
    .then(report => ({ report }), error => ({ error: error.message }));
  process.send(output, () => process.disconnect());
});
