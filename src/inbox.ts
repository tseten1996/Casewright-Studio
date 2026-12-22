import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { failureCause } from './failure.js';
import type { Plan } from './plan.js';
import { knowledgePlan } from './projects.js';

export type InboxStatus = 'pending' | 'loaded' | 'approved' | 'discarded';
export type InboxSource = 'mcp';
export type RunSummary = {
  passed: boolean;
  failedStep?: number;
  cause?: string;
  durationMs?: number;
  browser?: string;
};
export type InboxItem = {
  id: string;
  created: string;
  source: InboxSource;
  status: InboxStatus;
  title: string;
  plan: Plan;
  digest?: string;
  runs: RunSummary[];
};
export type InboxSummary = Omit<InboxItem, 'plan'>;

// Strip extra report fields, especially diagnostics containing page text.
const runSummary = z.object({
  passed: z.boolean(),
  failedStep: z.int().positive().optional(),
  cause: z.enum([
    'target not unique', 'target not found', 'assertion did not match', 'timed out', 'unknown',
  ] satisfies ReturnType<typeof failureCause>[]).optional(),
  durationMs: z.number().nonnegative().optional(),
  browser: z.enum(['chromium', 'firefox', 'webkit']).optional(),
});

const transitions: Record<InboxStatus, InboxStatus[]> = {
  pending: ['loaded', 'discarded'],
  loaded: ['approved', 'discarded'],
  approved: ['approved'],
  discarded: [],
};

function summary({ plan, ...rest }: InboxItem): InboxSummary {
  return structuredClone(rest);
}

export function createInbox({ limit = 20 }: { limit?: number } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid approval inbox limit.');
  const items: InboxItem[] = [];

  function requireItem(id: string) {
    const item = items.find(item => item.id === id);
    if (!item) throw new Error('Unknown approval inbox item.');
    return item;
  }

  function transition(id: string, status: Exclude<InboxStatus, 'pending'>, digest?: string) {
    const item = requireItem(id);
    if (!transitions[item.status].includes(status))
      throw new Error('Invalid approval inbox status change.');
    if (item.status === 'approved') return summary(item);
    if (status === 'approved') {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
        throw new Error('Invalid approval digest.');
      item.digest = digest;
    }
    item.status = status;
    return summary(item);
  }

  return {
    add(input: unknown, source: InboxSource = 'mcp') {
      if (source !== 'mcp') throw new Error('Invalid approval inbox source.');
      const plan = knowledgePlan(input);
      if (Buffer.byteLength(JSON.stringify({ plan })) > 256 * 1024)
        throw new Error('Proposal exceeds 256 KiB.');
      if (items.length === limit) {
        const index = items.findIndex(item => item.status === 'discarded');
        if (index < 0) throw new Error('The approval inbox is full. Review pending drafts in Studio.');
        items.splice(index, 1);
      }
      const item: InboxItem = {
        id: randomUUID(), created: new Date().toISOString(), source,
        status: 'pending', title: plan.title, plan, runs: [],
      };
      items.push(item);
      return summary(item);
    },
    list: () => items.map(summary).reverse(),
    get: (id: string) => structuredClone(items.find(item => item.id === id)),
    next: () => structuredClone(items.find(item => item.status === 'pending')),
    markLoaded: (id: string) => transition(id, 'loaded'),
    markApproved: (id: string, digest: string) => transition(id, 'approved', digest),
    markDiscarded: (id: string) => transition(id, 'discarded'),
    recordRun(id: string, run: RunSummary) {
      const item = requireItem(id);
      if (item.status !== 'approved') throw new Error('Approve the draft before recording a run.');
      const result = runSummary.safeParse(run);
      if (!result.success) throw new Error('Invalid run summary.');
      item.runs.push(result.data);
      if (item.runs.length > 10) item.runs.shift();
      return summary(item);
    },
  };
}
