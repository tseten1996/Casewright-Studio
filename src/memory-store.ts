import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validateLocator, type PlanLocator, type Step } from './plan.js';
import { knowledgePlan } from './projects.js';

export type LocatorOutcome = { locator: PlanLocator; passed: boolean };
export type LocatorHealth = {
  route: string; locator: PlanLocator; passes: number; failures: number; flips: number;
  lastPassed: boolean; updated: string;
};
export type ApprovedRepair = {
  route: string; before: PlanLocator; after: PlanLocator; approvals: number; approved: string;
};

export interface MemoryReader {
  locatorHealth(query: { route?: string; locators?: PlanLocator[]; limit?: number }): Promise<LocatorHealth[]>;
  approvedRepairs(query: { route: string; before: PlanLocator }): Promise<ApprovedRepair[]>;
}

// Promises let a networked backend implement the same contract.
export interface MemoryStore extends MemoryReader {
  recordOutcomes(run: { route: string; outcomes: LocatorOutcome[] }): Promise<void>;
  recordApprovedRepair(repair: { route: string; before: PlanLocator; after: PlanLocator }): Promise<void>;
}

// Reuse the saved-workflow rules so memory never accepts data a workflow would reject.
export function routeKey(url: unknown): string {
  return knowledgePlan({ title: 'Route', url, steps: [{ action: 'url', path: '/' }] }).url;
}

function safeLocator(locator: unknown): PlanLocator {
  return knowledgePlan({ title: 'Locator', url: '/demo', steps: [{ action: 'visible', locator }] }).steps[0].locator;
}

export function locatorKey(locator: PlanLocator): string {
  return createHash('sha256').update(JSON.stringify(validateLocator(locator))).digest('hex');
}

// Count a locator once per run. Any failure outweighs its passes.
function oncePerLocator(outcomes: LocatorOutcome[]): LocatorOutcome[] {
  const merged = new Map<string, LocatorOutcome>();
  for (const { locator, passed } of outcomes) {
    const key = locatorKey(locator);
    merged.set(key, { locator, passed: passed && merged.get(key)?.passed !== false });
  }
  return [...merged.values()];
}

const route: z.ZodType<string> = z.unknown().transform(routeKey);
const locator: z.ZodType<PlanLocator> = z.unknown().transform(safeLocator);
const count = z.int().nonnegative();
const timestamp = z.iso.datetime({ precision: 3 });

export const outcomesInput = z.strictObject({
  route, outcomes: z.array(z.strictObject({ locator, passed: z.boolean() })).transform(oncePerLocator),
});
export const repairInput = z.strictObject({ route, before: locator, after: locator });
export const healthQuery = z.strictObject({
  route: route.optional(), locators: z.array(locator).optional(), limit: z.int().positive().default(200),
});
export const repairQuery = z.strictObject({ route, before: locator });

// Each flip starts a new streak, and the last streak matches the last result.
function possibleHistory({ passes, failures, flips, lastPassed }: LocatorHealth) {
  const [same, other] = lastPassed ? [passes, failures] : [failures, passes];
  return (flips === 0) === (other === 0) && same > Math.floor(flips / 2) && other >= Math.ceil(flips / 2);
}

export const locatorHealth = z.strictObject({
  route, locator, passes: count, failures: count, flips: count, lastPassed: z.boolean(), updated: timestamp,
}).refine(possibleHistory);
export const approvedRepair = repairInput.extend({ approvals: count.min(1), approved: timestamp });

const missingTargets = ['target not found', 'target not unique'];
// These can pass when no element exists, so they say nothing about the locator.
const absenceChecks = ['hidden', 'count', 'notCount'];

export function runOutcomes(
  steps: Step[], { passed, failedStep, cause }: { passed: boolean; failedStep?: number; cause?: string },
): LocatorOutcome[] {
  if (!passed && !(Number.isInteger(failedStep) && failedStep >= 1 && failedStep <= steps.length)) return [];
  const missed = !passed && missingTargets.includes(cause);
  const reached = passed ? steps : steps.slice(0, missed ? failedStep : failedStep - 1);
  // Only the last step reached can be the one that missed its target.
  return oncePerLocator(reached.flatMap(({ action, locator }, index) =>
    locator && !absenceChecks.includes(action)
      ? [{ locator, passed: !missed || index !== reached.length - 1 }] : []));
}
