import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parsePatch } from 'diff';
import { z } from 'zod';
import { lintPlan } from './drift-lint.js';
import type { githubHistory } from './github.js';
import { issueRef, type GraphConfidence, type GraphDependent, type GraphEntity } from './memory-store.js';
import { refuseWal } from './memory-reader.js';
import { metricsStore } from './metrics-store.js';
import { defaultFile, openProjects, workflowHeads, type WorkflowHead } from './projects.js';
import { checkSecret } from './sensitive.js';
import { sqliteGraphStore } from './sqlite-graph-store.js';

type Store = Pick<ReturnType<typeof openProjects>, 'graph' | 'metrics'>;
type Run = ReturnType<Store['metrics']['runSeries']>[number];

type GapReason = 'no scenario' | 'inferred only';
export type StaleReason = 'not run' | 'data rows' | 'older than the change' | 'older than 7 days' | 'workflow missing';
export type ImpactScenario = Pick<WorkflowHead, 'source' | 'id' | 'version'> & {
  key: string; title: string; confidence: GraphConfidence; failing: boolean;
  lastRun?: { created: string; passed: boolean };
  // Lint findings that make a pass meaningless, such as an empty expected value.
  blockers: string[];
  issue?: Awaited<ReturnType<typeof githubHistory>>['issue'];
};
export type ImpactReport = {
  created: string; changedAt?: string; safe: boolean; risk: 'low' | 'medium' | 'high'; files: string[];
  dependencies: Record<GraphConfidence, GraphEntity[]>;
  scenarios: ImpactScenario[];
  // Scenario keys, with the most useful one to run first.
  regressionSuite: string[];
  unverifiedFiles: { path: string; reason: GapReason }[];
  unverifiedEntities: (GraphEntity & { reason: GapReason })[];
  staleEvidence: { scenario: string; reason: StaleReason; lastRun?: string }[];
};

const maxAgeMs = 7 * 24 * 60 * 60 * 1000;

// Match the paths the workspace indexer writes.
const changedPath = z.string().max(2000).refine(path => path.isWellFormed() && !/[\p{Cc}\\]/u.test(path) &&
  path.split('/').every(part => !['', '.', '..'].includes(part)));
// A diff names most files twice, so count each path once.
const changedPaths = z.array(changedPath).transform(paths => [...new Set(paths)].sort())
  .refine(({ length }) => length >= 1 && length <= 1000);
const changeInput = z.strictObject({
  diff: z.string().optional(), files: z.unknown().optional(), changedAt: z.iso.datetime({ offset: true }).optional(),
}).refine(({ diff, files }) => (diff === undefined) !== (files === undefined));

function diffPaths(diff: string): string[] {
  // The parser would skip a merge diff without an error and leave its files out.
  if (/^diff --(?:cc|combined) /m.test(diff)) throw new Error('Merge diffs are not supported. Compare two commits.');
  try {
    return parsePatch(diff).flatMap(({ oldFileName, newFileName }) => {
      const names = [[oldFileName, 'a/'], [newFileName, 'b/']].filter(([name]) => name !== '/dev/null');
      if (!names.length || !names.every(([name, prefix]) => name?.startsWith(prefix))) throw new Error();
      return names.map(([name]) => name.slice(2));
    });
  } catch {
    // Parser errors quote the diff.
    throw new Error('Send the unmodified output of git diff with its a/ and b/ prefixes.');
  }
}

/** Check an untrusted change before anything opens storage for it. */
export function readChange(input: unknown) {
  const change = changeInput.safeParse(input);
  if (!change.success) throw new Error('Send either a diff or a file list, with an optional ISO change time.');
  const { diff, files, changedAt } = change.data;
  const paths = changedPaths.safeParse(diff === undefined ? files : diffPaths(diff));
  if (!paths.success) throw new Error('Send 1 to 1,000 changed files as relative paths inside the repository.');
  for (const path of paths.data) checkSecret('Path', path);
  return { files: paths.data, changedAt };
}

// An older database lacks some of these. Only opening the workspace may add them.
const tables = ['revisions', 'knowledge', 'run_events', 'graph_nodes', 'graph_edges', 'graph_file_hashes'];

async function readEmpty<T>(read: (store: Store) => Promise<T>): Promise<T> {
  const empty = openProjects(':memory:');
  try {
    return await read(empty);
  } finally {
    empty.close();
  }
}

/** Read saved workflows without creating, migrating or updating their database. Missing storage reads as empty. */
export async function readStorage<T>(read: (store: Store) => Promise<T>, file = defaultFile): Promise<T> {
  if (file === ':memory:' || !existsSync(file)) return readEmpty(read);
  refuseWal(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    if (db.prepare('PRAGMA user_version').get().user_version !== 1)
      throw new Error('Unsupported project database version. Update Studio.');
    const { found } = db.prepare('SELECT count(*) AS found FROM sqlite_schema WHERE name IN (SELECT value FROM json_each(?))')
      .get(JSON.stringify(tables));
    if (found !== tables.length) return await readEmpty(read);
    const metrics = metricsStore(db);
    return await read({ metrics, graph: sqliteGraphStore(db, ref => workflowHeads(db, ref), metrics) });
  } finally {
    db.close();
  }
}

export function staleReason({ plan }: WorkflowHead, lastRun: Run | undefined, changedAt: string | undefined, now: Date): StaleReason | undefined {
  if (!lastRun) return 'not run';
  // Runs do not record their data row, so a pass says nothing about the other rows.
  if (plan.rows?.length) return 'data rows';
  // A run is saved when it ends, but it tested the application from its start.
  const started = Date.parse(lastRun.created) - (lastRun.durationMs ?? 0);
  if (changedAt && started < Date.parse(changedAt)) return 'older than the change';
  if (now.getTime() - started > maxAgeMs) return 'older than 7 days';
}

/** The local runs of a scenario's current plan, newest first, and whether the latest result is a failure. */
export function currentRuns({ plan, scenario }: WorkflowHead, localRuns: Run[]) {
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  // Only a browser scenario is proven by running the plan saved with it.
  const browser = !scenario || scenario.kind === 'browser';
  const runs = browser ? localRuns.filter(({ planDigest }) => planDigest === digest) : [];
  return { runs, failing: runs.slice(0, plan.rows?.length || 1).some(({ passed }) => !passed) };
}

function describeScenario(
  head: WorkflowHead, confidence: GraphConfidence, { runs, failing }: ReturnType<typeof currentRuns>,
): ImpactScenario {
  const { source, id, version, plan, issue } = head;
  const [lastRun] = runs;
  return {
    key: `${source}/${id}`, source, id, version, title: plan.title, confidence, failing,
    lastRun: lastRun && { created: lastRun.created, passed: lastRun.passed },
    blockers: lintPlan(plan).filter(({ severity }) => severity === 'blocker').map(({ message }) => message),
    issue: issueRef.parse(issue),
  };
}

/** Report which saved scenarios a change can affect, and every part of the change they do not prove. */
export async function analyzeImpact(change: unknown, { graph, metrics }: Store, now = new Date()): Promise<ImpactReport> {
  // An empty or invalid change has no gaps to find, so it must never reach the checks below.
  const { files, changedAt } = readChange(change);
  const heads = new Map(Array.from(graph.workflows(), head => [`${head.source}/${head.id}`, head]));
  const blueprints = graph.indexedFiles().filter(({ blueprint }) => blueprint);
  const dependents = new Map<string, GraphDependent>();

  // A workflow can change after its links were indexed. Only a blueprint link can be checked again, by the digest
  // that the current version names, so any other link from a scenario counts as a guess.
  async function currentDependents(entity: GraphEntity): Promise<GraphDependent[]> {
    const reached = await graph.queryDependents(entity);
    const verifiedFiles = new Set(reached.filter(({ kind, confidence }) => kind === 'file' && confidence === 'verified').map(({ key }) => key));
    if (entity.kind === 'file') verifiedFiles.add(entity.key);
    const digests = new Set(blueprints.filter(({ path }) => verifiedFiles.has(path)).map(({ blueprint }) => blueprint));
    return reached.map(dependent => dependent.kind !== 'scenario' || digests.has(heads.get(dependent.key)?.scenario?.blueprint?.digest)
      ? dependent : { ...dependent, confidence: 'inferred' });
  }

  // The graph can still name a deleted workflow, which covers nothing.
  function gap(reached: GraphDependent[]): GapReason | undefined {
    const scenarios = reached.filter(({ kind, key }) => kind === 'scenario' && heads.has(key));
    if (!scenarios.length) return 'no scenario';
    if (scenarios.every(({ confidence }) => confidence === 'inferred')) return 'inferred only';
  }

  const unverifiedFiles: ImpactReport['unverifiedFiles'] = [];
  const changed = new Map<string, GraphEntity>();
  for (const path of files) {
    const reached = await currentDependents({ kind: 'file', key: path });
    const reason = gap(reached);
    if (reason) unverifiedFiles.push({ path, reason });
    for (const dependent of reached) {
      const { kind, key, confidence } = dependent;
      const name = JSON.stringify([kind, key]);
      if (confidence === 'verified' || !dependents.has(name)) dependents.set(name, dependent);
      // A diff does not say which exports changed, so all exports of a changed file count. Exports of its importers do not.
      if (['api_endpoint', 'route', 'agent', 'mcp_tool'].includes(kind) || (kind === 'symbol' && key.startsWith(path + '#')))
        changed.set(name, { kind, key });
    }
  }

  const unverifiedEntities: ImpactReport['unverifiedEntities'] = [];
  for (const entity of changed.values()) {
    const reason = gap(await currentDependents(entity));
    if (reason) unverifiedEntities.push({ ...entity, reason });
  }

  const localRuns = metrics.runSeries(Number.MAX_SAFE_INTEGER).filter(({ kind }) => kind === 'local');
  const scenarios: ImpactScenario[] = [];
  const staleEvidence: ImpactReport['staleEvidence'] = [];
  for (const { kind, key, confidence } of dependents.values()) {
    if (kind !== 'scenario') continue;
    const head = heads.get(key);
    if (!head) {
      staleEvidence.push({ scenario: key, reason: 'workflow missing' });
      continue;
    }
    const evidence = currentRuns(head, localRuns);
    const [lastRun] = evidence.runs;
    const reason = staleReason(head, lastRun, changedAt, now);
    if (reason) staleEvidence.push({ scenario: key, reason, lastRun: lastRun?.created });
    scenarios.push(describeScenario(head, confidence, evidence));
  }

  const gaps = [...unverifiedFiles, ...unverifiedEntities];
  const failing = scenarios.some(scenario => scenario.failing);
  // Without a change time, no run is known to have tested the change.
  const safe = changedAt !== undefined && !gaps.length && !staleEvidence.length && !failing &&
    scenarios.every(({ blockers }) => !blockers.length);
  const high = failing || gaps.some(({ reason }) => reason === 'no scenario');
  const byConfidence = (wanted: GraphConfidence) => [...dependents.values()]
    .filter(({ confidence }) => confidence === wanted).map(({ kind, key }) => ({ kind, key }));
  const stale = new Set(staleEvidence.map(({ scenario }) => scenario));
  const rank = ({ key, failing, confidence }: ImpactScenario) =>
    (failing ? 0 : 4) + (confidence === 'verified' ? 0 : 2) + (stale.has(key) ? 0 : 1);
  return {
    created: now.toISOString(), changedAt, safe, risk: safe ? 'low' : high ? 'high' : 'medium', files,
    dependencies: { verified: byConfidence('verified'), inferred: byConfidence('inferred') },
    scenarios, regressionSuite: scenarios.toSorted((a, b) => rank(a) - rank(b)).map(({ key }) => key),
    unverifiedFiles, unverifiedEntities, staleEvidence,
  };
}

// Encode all ASCII punctuation so an untrusted name cannot form HTML, links or mentions.
const inert = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  .replace(/[!-/:-@[-`{-~]/g, character => `&#${character.charCodeAt(0)};`);

/** Render a report for a person to review. Nothing posts it. */
export function formatImpactMarkdown(report: ImpactReport): string {
  const { safe, risk, changedAt, files, dependencies, scenarios, regressionSuite, unverifiedFiles, unverifiedEntities, staleEvidence } = report;
  const section = (title: string, items: string[]) => [`### ${title}`, '', ...(items.length ? items : ['None']), ''];
  const byKey = new Map(scenarios.map(scenario => [scenario.key, scenario]));
  const suite = regressionSuite.map((key, index) => {
    const { title, confidence, failing, lastRun, blockers, issue } = byKey.get(key);
    const result = failing ? 'failing' : lastRun ? 'last run passed' : 'no run';
    const notes = [confidence, result, ...blockers, ...(issue ? [`${issue.repo} issue ${issue.number}`] : [])];
    return `${index + 1}. ${inert(title)} (${inert(key)}): ${notes.map(inert).join(', ')}`;
  });
  const entities = (confidence: GraphConfidence) =>
    dependencies[confidence].map(({ kind, key }) => `- ${confidence}: ${kind} ${inert(key)}`);
  return [
    '## Change impact', '',
    safe ? '**Safe: verified and current scenarios cover every change.**' : '**Not verified as safe.**', '',
    `Risk: ${risk}`, '',
    ...(changedAt ? [] : ['No change time was given, so recent runs may be older than the change.', '']),
    ...section('Changed files', files.map(path => `- ${inert(path)}`)),
    ...section('Regression suite', suite),
    ...section('Dependencies', [...entities('verified'), ...entities('inferred')]),
    ...section('Unverified files', unverifiedFiles.map(({ path, reason }) => `- ${inert(path)}: ${reason}`)),
    ...section('Unverified entities', unverifiedEntities.map(({ kind, key, reason }) => `- ${kind} ${inert(key)}: ${reason}`)),
    ...section('Stale evidence', staleEvidence.map(({ scenario, reason, lastRun }) =>
      `- ${inert(scenario)}: ${reason}${lastRun ? `, last run ${lastRun}` : ''}`)),
  ].join('\n');
}
