import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { impactQuery, issueRef, locatorKey, type GraphStore, type ImpactFailure } from './memory-store.js';
import type { metricsStore } from './metrics-store.js';
import type { Plan } from './plan.js';
import type { WorkflowHead } from './projects.js';

export function graphTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS graph_workflows (
    source TEXT, id TEXT, version INTEGER NOT NULL, plan_digest TEXT NOT NULL,
    PRIMARY KEY (source, id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS graph_references (
    source TEXT, id TEXT, step INTEGER, action TEXT NOT NULL, route TEXT, locator_key TEXT,
    PRIMARY KEY (source, id, step),
    FOREIGN KEY (source, id) REFERENCES graph_workflows ON DELETE CASCADE
  ) STRICT`);
}

type Reference = { step: number; action: string; route: string | null; key: string | null };

// Step 0 is the start URL. Later numbers match the failed step in a run.
function references({ url, steps }: Plan): Reference[] {
  return [
    { step: 0, action: 'start', route: url, key: null },
    ...steps.flatMap(({ action, path, locator }, index): Reference[] => {
      if (action === 'url') return [{ step: index + 1, action, route: path, key: null }];
      return locator ? [{ step: index + 1, action, route: null, key: locatorKey(locator) }] : [];
    }),
  ];
}

// The base only resolves paths. It never reaches a result.
const pathname = (route: string) => URL.parse(route, 'http://127.0.0.1')?.pathname;

// A path matches any origin. A full URL matches that start URL, or its path on a workflow with the same origin.
function sameRoute(query: string, route: string, start: string) {
  if (pathname(route) !== pathname(query)) return false;
  if (query.startsWith('/') || route === query) return true;
  return route.startsWith('/') && URL.parse(start)?.origin === new URL(query).origin;
}

const digest = (plan: Plan) => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

export function sqliteGraphStore(
  db: DatabaseSync,
  heads: (ref?: { source: string; id: string }) => Iterable<WorkflowHead>,
  { runSeries }: Pick<ReturnType<typeof metricsStore>, 'runSeries'>,
): GraphStore {
  function failuresAt(plan: Plan, steps: number[], runs: ReturnType<typeof runSeries>) {
    const planDigest = digest(plan);
    const groups = new Map<string, ImpactFailure>();
    for (const { passed, kind, cause, failedStep, planDigest: ran } of runs) {
      if (passed || ran !== planDigest || !steps.includes(failedStep)) continue;
      const key = JSON.stringify([kind, cause, failedStep]);
      const group = groups.get(key) ?? { kind, cause, failedStep, count: 0 };
      group.count++;
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  return {
    async sync() {
      db.exec('BEGIN IMMEDIATE');
      try {
        // A reference without its workflow row would block that workflow's next insert.
        db.exec(`DELETE FROM graph_references AS r WHERE NOT EXISTS
          (SELECT 1 FROM graph_workflows AS w WHERE w.source = r.source AND w.id = r.id)`);
        const missing = new Map(db.prepare(`SELECT source, id, json_array(version, plan_digest, json((
            SELECT json_group_array(json_array(step, action, route, locator_key) ORDER BY step)
            FROM graph_references AS r WHERE r.source = w.source AND r.id = w.id
          ))) AS entry FROM graph_workflows AS w`).all()
          .map(({ source, id, entry }) => [JSON.stringify([source, id]), { source, id, entry }]));
        const remove = db.prepare('DELETE FROM graph_workflows WHERE source = ? AND id = ?');
        const addWorkflow = db.prepare('INSERT INTO graph_workflows VALUES (?, ?, ?, ?)');
        const addReference = db.prepare('INSERT INTO graph_references VALUES (?, ?, ?, ?, ?, ?)');
        for (const { source, id, version, plan } of heads()) {
          const name = JSON.stringify([source, id]);
          const rows = references(plan).map(({ step, action, route, key }) => [step, action, route, key]);
          const planDigest = digest(plan);
          const stored = missing.get(name);
          missing.delete(name);
          if (stored?.entry === JSON.stringify([version, planDigest, rows])) continue;
          remove.run(source, id);
          addWorkflow.run(source, id, version, planDigest);
          for (const row of rows) addReference.run(source, id, ...row);
        }
        for (const { source, id } of missing.values()) remove.run(source, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async impact(query) {
      const { route, locator } = impactQuery.parse(query);
      const key = locator ? locatorKey(locator) : null;
      const matchesQuery = (reference: Reference, start: string) => locator
        ? reference.key === key
        : reference.route !== null && sameRoute(route, reference.route, start);
      const routes = locator ? [] : db.prepare('SELECT DISTINCT route FROM graph_references WHERE route IS NOT NULL').all()
        .map(row => row.route as string).filter(stored => pathname(stored) === pathname(route));
      const matches = db.prepare(`SELECT DISTINCT source, id FROM graph_references
        WHERE locator_key = ? OR route IN (SELECT value FROM json_each(?)) ORDER BY source, id`)
        .all(key, JSON.stringify(routes)) as { source: string; id: string }[];
      const runs = runSeries(Number.MAX_SAFE_INTEGER);
      // Graph rows only find candidates. Every returned value comes from the validated current version.
      return matches.flatMap(match => [...heads(match)].flatMap(({ source, id, version, plan, issue }) => {
        const steps = references(plan).filter(reference => matchesQuery(reference, plan.url)).map(({ step }) => step);
        // The saved version can be newer than the last successful sync.
        if (!steps.length) return [];
        return [{ source, id, version, steps, failures: failuresAt(plan, steps, runs), issue: issueRef.parse(issue) }];
      }));
    },
  };
}
