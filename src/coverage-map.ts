import { lintPlan } from './drift-lint.js';
import { currentRuns, staleReason, type StaleReason } from './impact-analysis.js';
import { dependentsQuery, type GraphConfidence, type GraphEntity } from './memory-store.js';
import { resolveRowSteps, type Plan, type Step } from './plan.js';
import type { openProjects, WorkflowHead } from './projects.js';

type Store = Pick<ReturnType<typeof openProjects>, 'graph' | 'metrics' | 'request'>;
type Run = ReturnType<Store['metrics']['runSeries']>[number];

type ScenarioStatus = 'passing' | 'failing' | 'lint blocker' | StaleReason;
type EdgeCase = 'negative' | 'boundary';
export type CoverageMatrix = {
  // The share of requirements with no unverified reason, or null when there are none.
  coverage: number | null;
  requirements: {
    key: string;
    scenarios: { key: string; confidence: GraphConfidence }[];
    unverified?: 'no scenario' | 'failing' | 'inferred only' | 'no current pass';
    missing: EdgeCase[];
  }[];
  // A scenario that only the graph still names has no title or version.
  scenarios: { key: string; title?: string; version?: number; status: ScenarioStatus }[];
  duplicates: [string, string][];
  dependencies: (GraphEntity & { scenarios: string[] })[];
};

const dependencyKinds = ['route', 'api_endpoint', 'db_table', 'agent', 'mcp_tool'] as const;
const scenarioKey = ({ source, id }: Pick<WorkflowHead, 'source' | 'id'>) => `${source}/${id}`;
const isBrowser = ({ scenario }: WorkflowHead) => !scenario || scenario.kind === 'browser';

function scenarioStatus(head: WorkflowHead, localRuns: Run[], now: Date): ScenarioStatus {
  const { runs, failing } = currentRuns(head, localRuns);
  if (failing) return 'failing';
  if (isBrowser(head) && lintPlan(head.plan).some(({ severity }) => severity === 'blocker')) return 'lint blocker';
  return staleReason(head, runs[0], undefined, now) ?? 'passing';
}

// The steps that run, with each data row in place of the template values.
function executedSteps({ steps, rows }: Plan): Step[] {
  return rows?.length ? rows.flatMap(({ values }) => resolveRowSteps(steps, values)) : steps;
}

function isNegativeStep({ action, value, status, locator }: Step): boolean {
  if (action === 'hidden' || action === 'noRequest' || action.startsWith('not')) return true;
  if (action === 'request') return status >= 400;
  if (action === 'count') return Number(value) === 0;
  return (action === 'visible' || action === 'text') && locator.role === 'alert';
}

// These read the structure of a scenario, not its meaning, so they only suggest what to review.
function isNegative({ plan, scenario }: WorkflowHead): boolean {
  if (scenario?.kind === 'api') return scenario.payload.status >= 400;
  if (scenario && scenario.kind !== 'browser') return scenario.kind === 'resilience';
  return executedSteps(plan).some(isNegativeStep);
}

// An empty value, zero, or a number within one of a number that the requirement names.
function isBoundary(head: WorkflowHead, requirement: string): boolean {
  if (!isBrowser(head)) return false;
  const limits = requirement.match(/\d+(?:\.\d+)?/g) ?? [];
  return executedSteps(head.plan)
    .filter(({ action }) => action === 'fill' || action === 'selectOption')
    // An empty value also converts to zero.
    .some(({ value }) => Number(value) === 0 || limits.some(limit => Math.abs(Number(value) - Number(limit)) <= 1));
}

// What a scenario checks, without its title or where its steps were recorded.
function checks(head: WorkflowHead): unknown {
  if (isBrowser(head)) {
    const { title, steps, ...rest } = head.plan;
    return { ...rest, steps: steps.map(({ provenance, ...step }) => step) };
  }
  const { kind, payload: { title, ...payload } } = head.scenario;
  return { kind, payload };
}

/** Pair each scenario with the first one listed that has the same checks. Library copies of a project are intentional. */
export function findDuplicateScenarios(heads: Iterable<WorkflowHead>): [string, string][] {
  const seen = new Map<string, string>();
  const pairs: [string, string][] = [];
  for (const head of heads) {
    const content = JSON.stringify([head.source, checks(head)]);
    const first = seen.get(content);
    if (first) pairs.push([first, scenarioKey(head)]);
    else seen.set(content, scenarioKey(head));
  }
  return pairs;
}

/** Map requirements to the scenarios that prove them, and report what is missing, stale or duplicated. */
export async function buildCoverageMatrix({ graph, metrics, request }: Store, now = new Date()): Promise<CoverageMatrix> {
  const localRuns = metrics.runSeries(Number.MAX_SAFE_INTEGER).filter(({ kind }) => kind === 'local');
  const heads = new Map<string, WorkflowHead>();
  const links = new Map<string, Map<string, GraphConfidence>>();
  for (const head of graph.workflows()) {
    const key = scenarioKey(head);
    heads.set(key, head);
    // Only a project stores a requirement.
    if (head.source !== 'project') continue;
    const requirement = request('read', { id: head.id, revision: head.version }).requirement.trim().replace(/\s+/g, ' ');
    if (requirement) links.set(requirement, (links.get(requirement) ?? new Map()).set(key, 'verified'));
  }

  // The graph can hold a damaged row, or skip a requirement that is too long to be an entity.
  const isEntity = (entity: GraphEntity) => dependentsQuery.safeParse(entity).success;
  function declared(kind: GraphEntity['kind']): GraphEntity[] {
    const keys = new Set(graph.declared(kind).map(({ key }) => key));
    return Array.from(keys, key => ({ kind, key })).filter(isEntity);
  }

  for (const { key } of declared('requirement')) if (!links.has(key)) links.set(key, new Map());
  const deleted = new Set<string>();
  for (const [key, linked] of links) {
    const entity: GraphEntity = { kind: 'requirement', key };
    if (!isEntity(entity)) continue;
    for (const scenario of await graph.dependentScenarios(entity)) {
      if (!heads.has(scenario.key)) deleted.add(scenario.key);
      // A workflow can change after it was linked, so a graph link is only a guess.
      if (!linked.has(scenario.key)) linked.set(scenario.key, 'inferred');
    }
  }

  const statuses = new Map(Array.from(heads, ([key, head]) => [key, scenarioStatus(head, localRuns, now)]));

  function describeRequirement(key: string, linked: Map<string, GraphConfidence>): CoverageMatrix['requirements'][number] {
    const current = [...linked.keys()].filter(scenario => heads.has(scenario));
    const verified = current.filter(scenario => linked.get(scenario) === 'verified');
    const cases = current.map(scenario => heads.get(scenario));
    const missing: EdgeCase[] = [];
    if (!cases.some(isNegative)) missing.push('negative');
    if (!cases.some(head => isBoundary(head, key))) missing.push('boundary');

    function unverified() {
      if (!current.length) return 'no scenario';
      if (current.some(scenario => statuses.get(scenario) === 'failing')) return 'failing';
      if (!verified.length) return 'inferred only';
      if (!verified.some(scenario => statuses.get(scenario) === 'passing')) return 'no current pass';
    }
    return { key, scenarios: Array.from(linked, ([key, confidence]) => ({ key, confidence })), unverified: unverified(), missing };
  }

  const requirements = Array.from(links, ([key, linked]) => describeRequirement(key, linked))
    .sort((a, b) => a.key < b.key ? -1 : 1);
  const dependencies: CoverageMatrix['dependencies'] = [];
  for (const entity of dependencyKinds.flatMap(declared)) {
    const reached = await graph.dependentScenarios(entity);
    dependencies.push({ ...entity, scenarios: reached.map(({ key }) => key).filter(key => heads.has(key)) });
  }
  return {
    coverage: requirements.length ? requirements.filter(({ unverified }) => !unverified).length / requirements.length : null,
    requirements,
    scenarios: [
      ...Array.from(heads, ([key, { version, plan, scenario }]) => ({
        key, title: (scenario?.payload ?? plan).title, version, status: statuses.get(key),
      })),
      ...Array.from(deleted, key => ({ key, status: 'workflow missing' as const })),
    ],
    duplicates: findDuplicateScenarios(heads.values()),
    dependencies,
  };
}
