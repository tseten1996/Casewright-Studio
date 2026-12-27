import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { GraphReader, ImpactFailure, LocatorHealth, MemoryReader } from './memory-store.js';
import { metricsStore } from './metrics-store.js';
import { defaultFile, workflowHeads } from './projects.js';
import { sqliteGraphStore } from './sqlite-graph-store.js';
import { sqliteMemoryStore } from './sqlite-memory-store.js';

type PlanResults = ReturnType<ReturnType<typeof metricsStore>['planResults']>;
type WorkflowRef = { source: 'project' | 'knowledge'; id: string; version: number };
export type ProjectMemory = {
  health: MemoryReader['locatorHealth'];
  impact: GraphReader['impact'];
  // Undefined when the version is missing, outdated or invalid.
  planResults(ref: WorkflowRef): PlanResults | undefined;
};

// SQLite creates -wal and -shm files beside a WAL database, even on a read-only connection.
// Bytes 18 and 19 of the file header are 2 in WAL mode, so check them before SQLite opens the file.
export function refuseWal(file: string) {
  const versions = Buffer.alloc(2);
  const descriptor = openSync(file, 'r');
  try {
    readSync(descriptor, versions, 0, 2, 18);
  } finally {
    closeSync(descriptor);
  }
  if (versions.includes(2)) throw new Error('Unsupported journal mode.');
}

// Use a separate connection so agent reads cannot initialize or migrate Studio storage.
export async function readMemory<T>(read: (memory: ProjectMemory) => Promise<T>, file = defaultFile): Promise<T> {
  refuseWal(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    if (db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Unsupported database version.');
    // An older database can lack some of these tables. Only Studio may add them.
    db.prepare('SELECT 1 FROM locator_memory, graph_references, eval_runs, run_events LIMIT 0').all();
    const metrics = metricsStore(db);
    return await read({
      health: sqliteMemoryStore(db).locatorHealth,
      impact: sqliteGraphStore(db, ref => workflowHeads(db, ref), metrics).impact,
      planResults(ref) {
        const [head] = workflowHeads(db, ref);
        if (head?.version !== ref.version) return;
        const results = metrics.planResults(createHash('sha256').update(JSON.stringify(head.plan)).digest('hex'));
        // A step the plan does not have means a tampered row. A failure can also have no recorded step.
        const failures = results.failures.filter(({ failedStep = 0 }) => failedStep <= head.plan.steps.length);
        return { ...results, failures };
      },
    });
  } finally {
    db.close();
  }
}

export function rate(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator ? numerator / denominator : null };
}

// The first observation has nothing to differ from.
export function flipRate({ passes, failures, flips }: Pick<LocatorHealth, 'passes' | 'failures' | 'flips'>) {
  return rate(flips, Math.max(0, passes + failures - 1));
}

// A cancelled evaluation never finished its k attempts. Fields that contradict the counts mean a tampered row.
function completed({ faulty, cancelled, k, passes, failures, passRate, passAtK, allPassed, flaky, causes }: PlanResults['evaluations'][number]) {
  const explained = Object.values(causes).reduce((sum, count) => sum + count, 0);
  return !faulty && !cancelled && passes + failures === k && explained === failures && passRate === passes / k &&
    passAtK === passes > 0 && allPassed === (passes === k) && flaky === (passes > 0 && failures > 0);
}

export function evaluationRates(evaluations: PlanResults['evaluations']) {
  const groups = Object.values(Object.groupBy(evaluations.filter(completed), ({ target, k }) => target + k));
  return groups.map(group => ({
    target: group[0].target, k: group[0].k,
    passAtK: rate(group.filter(({ passAtK }) => passAtK).length, group.length),
    flaky: rate(group.filter(({ flaky }) => flaky).length, group.length),
  })).sort((a, b) => a.target.localeCompare(b.target) || a.k - b.k);
}

export function countFailures(failures: PlanResults['failures']): ImpactFailure[] {
  const groups = Object.values(Object.groupBy(failures,
    ({ kind, cause, failedStep }) => JSON.stringify([kind, cause, failedStep])));
  return groups.map(group => {
    const [{ kind, cause, failedStep }] = group;
    return { kind, cause, failedStep, count: group.length };
  });
}
