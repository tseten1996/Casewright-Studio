import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validateLocator, type PlanLocator, type Step } from './plan.js';
import { knowledgePlan } from './projects.js';
import { checkSecret, sensitive } from './sensitive.js';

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

export type ImpactFailure = { kind: 'demo' | 'local'; cause?: string; failedStep: number; count: number };
export type WorkflowImpact = {
  source: 'project' | 'knowledge'; id: string; version: number;
  steps: number[]; failures: ImpactFailure[]; issue?: { repo: string; number: number };
};

export interface GraphReader {
  // Send a route or a locator. Failures cover only the matching steps, and step 0 is the start URL.
  impact(query: { route: string } | { locator: PlanLocator }): Promise<WorkflowImpact[]>;
}

const entityKinds = [
  'file', 'symbol', 'route', 'api_endpoint', 'db_table', 'agent', 'mcp_tool', 'requirement', 'scenario',
] as const;
export type GraphEntity = { kind: typeof entityKinds[number]; key: string };
// The source names what reported a fact, and the version is that source's scan number.
export type GraphProvenance = { source: string; version: number };
export type GraphConfidence = 'verified' | 'inferred';
export type GraphNode = GraphEntity & GraphProvenance;
// An edge points from a dependent to what it depends on.
export type GraphEdge = GraphProvenance & { from: GraphEntity; to: GraphEntity; confidence: GraphConfidence };
// The filters limit which edges a query follows. Every other edge is ignored.
export type DependentsQuery = GraphEntity & { source?: string; confidence?: GraphConfidence };
// A dependent is verified when a path of only verified edges reaches it.
export type GraphDependent = GraphEntity & { confidence: GraphConfidence };

export interface GraphStore extends GraphReader {
  // Workflow rows are derived from saved workflows, so any failed sync can be repeated.
  sync(): Promise<void>;
  // Each batch is saved as a whole or not at all. Both ends of an edge must already be nodes.
  upsertNodes(nodes: GraphNode[]): Promise<void>;
  upsertEdges(edges: GraphEdge[]): Promise<void>;
  // Everything that depends on the entity, directly or through other entities.
  // The callback gets the length of each key that the query reads, before it follows it. An error from it ends the query.
  queryDependents(query: DependentsQuery, onRead?: (length: number) => void): Promise<GraphDependent[]>;
  dependentScenarios(query: DependentsQuery): Promise<GraphDependent[]>;
  // Remove the source's rows from scans before this version. A node stays while any edge uses it.
  pruneStaleSource(scan: GraphProvenance): Promise<void>;
}

// Reuse the saved-workflow rules so memory never accepts data a workflow would reject.
export function routeKey(url: unknown): string {
  return knowledgePlan({ title: 'Route', url, steps: [{ action: 'url', path: '/' }] }).url;
}

// A page check stores a plain path instead of a start URL.
function routeOrPath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/')) return routeKey(value);
  return knowledgePlan({ title: 'Path', url: '/demo', steps: [{ action: 'url', path: value }] }).steps[0].path;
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
export const impactQuery = z.strictObject({
  route: z.unknown().transform(routeOrPath).optional(), locator: locator.optional(),
}).refine(query => (query.route === undefined) !== (query.locator === undefined), 'Send a route or a locator.');

// SQLite replaces malformed Unicode, so two different names could share a row.
const entityText = z.string().min(1).max(2000).refine(value => value.isWellFormed(), 'Use valid Unicode text.').superRefine((value, context) => {
  try {
    checkSecret('Graph entry', value);
  } catch (error) {
    context.addIssue({ code: 'custom', message: error.message });
  }
});
const graphEntity = z.strictObject({ kind: z.enum(entityKinds), key: entityText });
export const provenance = z.strictObject({ source: entityText, version: z.int().positive() });
const confidence = z.enum(['verified', 'inferred']);

export const nodesInput = z.array(graphEntity.extend(provenance.shape));
export const edgesInput = z.array(provenance.extend({ from: graphEntity, to: graphEntity, confidence }));
export const dependentsQuery = graphEntity.extend({ source: entityText.optional(), confidence: confidence.optional() });
export const graphDependent = graphEntity.extend({ confidence });

function safeRepo(repo: string): boolean {
  try {
    checkSecret('Repository', repo);
    return !repo.split('/').some(part => sensitive('', part));
  } catch {
    return false;
  }
}

// A damaged or sensitive link must not hide its workflow.
export const issueRef = z.object({
  repo: z.string().regex(/^[\w-]+\/[\w.-]+$/).refine(safeRepo), number: z.int().positive(),
}).optional().catch(undefined);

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
