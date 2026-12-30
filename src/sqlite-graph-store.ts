import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  dependentsQuery, edgesInput, graphDependent, impactQuery, issueRef, locatorKey, nodesInput, provenance,
  type DependentsQuery, type GraphEdge, type GraphEntity, type GraphNode, type GraphStore, type ImpactFailure,
} from './memory-store.js';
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
  ) STRICT;
  CREATE TABLE IF NOT EXISTS graph_nodes (
    kind TEXT, key TEXT, source TEXT, version INTEGER NOT NULL,
    PRIMARY KEY (kind, key, source)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS graph_edges (
    from_kind TEXT, from_key TEXT, to_kind TEXT, to_key TEXT, source TEXT,
    confidence TEXT NOT NULL, version INTEGER NOT NULL,
    PRIMARY KEY (to_kind, to_key, from_kind, from_key, source)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS graph_file_hashes (
    path TEXT PRIMARY KEY, hash TEXT NOT NULL, imports TEXT, blueprint TEXT, scan TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS graph_nodes_source ON graph_nodes (source);
  CREATE INDEX IF NOT EXISTS graph_edges_source ON graph_edges (source);
  CREATE INDEX IF NOT EXISTS graph_edges_from ON graph_edges (from_kind, from_key)`);
}

export type GraphFacts = { nodes: GraphEntity[]; edges: Pick<GraphEdge, 'from' | 'to' | 'confidence'>[] };
// The hash covers the content. Imports are JSON pairs of a relative import and the file it leads to.
// A scenario names its blueprint by digest.
export type IndexedFile = { path: string; hash: string; imports?: string; blueprint?: string };

// What the workspace indexer needs beyond the shared graph contract.
export interface GraphIndexStore {
  // The scan identifies the folder and paths that the saved imports were last resolved against.
  indexedFiles(): (IndexedFile & { scan: string })[];
  // Update the facts of the changed files and drop the removed ones, all in one transaction.
  saveFiles(changed: (IndexedFile & { facts: GraphFacts })[], removed: string[], scan: string): void;
  // Entities of one kind, each with a file that currently declares it. A node that only another source uses is left out.
  declared(kind: GraphEntity['kind']): { path: string; key: string }[];
  workflows(): Iterable<WorkflowHead>;
  // Update the links from saved scenarios. Links change with scenarios as well as with files.
  saveScenarioLinks(facts: GraphFacts): void;
}

export const fileSource = (path: string) => 'index:' + path;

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
): GraphStore & GraphIndexStore {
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

  function transaction(change: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      change();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // SQLite calls this for each edge of a query, because a limit on the rows would miss the repeated ones that UNION drops.
  let readEdge: ((length: number) => void) | undefined;
  let stopped: { error: unknown } | undefined;
  db.function('graph_read', (length: number) => {
    try {
      readEdge?.(length);
      return '1';
    } catch (error) {
      // Node.js 22 ignores an error thrown here, but text that is not JSON ends the query in every version.
      stopped = { error };
      return '';
    }
  });

  function dependents(query: DependentsQuery, onRead?: (length: number) => void) {
    const { kind, key, source = null, confidence = null } = dependentsQuery.parse(query);
    // UNION drops repeated rows, so a cycle ends the walk. Adding a depth column would break that.
    const statement = db.prepare(`WITH RECURSIVE dependents (kind, key, verified) AS (
        SELECT ?, ?, 1
        UNION
        SELECT e.from_kind, e.from_key, d.verified AND e.confidence = 'verified'
        FROM dependents AS d JOIN graph_edges AS e ON e.to_kind = d.kind AND e.to_key = d.key
        WHERE e.source = coalesce(?, e.source) AND e.confidence = coalesce(?, e.confidence)
          AND json(graph_read(length(e.from_key)))
      ) SELECT kind, key, iif(max(verified), 'verified', 'inferred') AS confidence FROM dependents
      WHERE (kind, key) <> (?, ?) GROUP BY kind, key ORDER BY kind, key`);
    readEdge = onRead;
    try {
      return statement.all(kind, key, source, confidence, kind, key)
        // Never expose raw data from a damaged row.
        .flatMap(row => graphDependent.safeParse(row).data ?? []);
    } catch (error) {
      throw stopped ? stopped.error : error;
    } finally {
      // The callback and its error can hold a whole specification.
      [readEdge, stopped] = [undefined, undefined];
    }
  }

  function addNodes(nodes: GraphNode[]) {
    const add = db.prepare(`INSERT INTO graph_nodes (kind, key, source, version) VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET version = max(version, excluded.version)`);
    for (const { kind, key, source, version } of nodes) add.run(kind, key, source, version);
  }

  function addEdges(edges: GraphEdge[]) {
    const known = db.prepare('SELECT 1 FROM graph_nodes WHERE kind = ? AND key = ?');
    // Within one version a verified edge outweighs an inferred one, whatever order they arrive in.
    const add = db.prepare(`INSERT INTO graph_edges
      (from_kind, from_key, to_kind, to_key, source, confidence, version) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET confidence = excluded.confidence, version = excluded.version
      WHERE excluded.version > version OR (excluded.version = version AND excluded.confidence = 'verified')`);
    for (const { from, to, source, confidence, version } of edges) {
      for (const { kind, key } of [from, to])
        if (!known.get(kind, key)) throw new Error('Add both nodes before their edge.');
      add.run(from.kind, from.key, to.kind, to.key, source, confidence, version);
    }
  }

  // Write only what differs, so a row keeps its version until it changes. Each source lists both ends
  // of its edges, so updating one source never leaves another's edge without an end.
  function updateSource(source: string, facts: GraphFacts) {
    const { last } = db.prepare(`SELECT max(version) AS last FROM (SELECT version FROM graph_nodes WHERE source = ?
      UNION ALL SELECT version FROM graph_edges WHERE source = ?)`).get(source, source) as { last: number | null };
    const scan = { source, version: (last ?? 0) + 1 };
    const nodes = new Map(nodesInput.parse(facts.nodes.map(node => ({ ...node, ...scan })))
      .map(node => [JSON.stringify([node.kind, node.key]), node]));
    const edges = new Map(edgesInput.parse(facts.edges.map(edge => ({ ...edge, ...scan })))
      .map(edge => [JSON.stringify([edge.from.kind, edge.from.key, edge.to.kind, edge.to.key, edge.confidence]), edge]));

    const removeEdge = db.prepare('DELETE FROM graph_edges WHERE rowid = ?');
    for (const { rowid, name } of db.prepare(`SELECT rowid, json_array(from_kind, from_key, to_kind, to_key, confidence) AS name
      FROM graph_edges WHERE source = ?`).all(source))
      if (!edges.delete(name as string)) removeEdge.run(rowid);
    const removeNode = db.prepare(`DELETE FROM graph_nodes AS n WHERE rowid = ? AND (
      EXISTS (SELECT 1 FROM graph_nodes AS o WHERE o.kind = n.kind AND o.key = n.key AND o.source <> n.source)
      OR NOT EXISTS (SELECT 1 FROM graph_edges AS e WHERE (e.to_kind = n.kind AND e.to_key = n.key)
        OR (e.from_kind = n.kind AND e.from_key = n.key)))`);
    for (const { rowid, name } of db.prepare('SELECT rowid, json_array(kind, key) AS name FROM graph_nodes WHERE source = ?').all(source))
      if (!nodes.delete(name as string)) removeNode.run(rowid);
    addNodes([...nodes.values()]);
    addEdges([...edges.values()]);
  }

  return {
    indexedFiles: () => db.prepare('SELECT path, hash, imports, blueprint, scan FROM graph_file_hashes')
      .all() as ReturnType<GraphIndexStore['indexedFiles']>,
    saveFiles(changed, removed, scan) {
      transaction(() => {
        const save = db.prepare('REPLACE INTO graph_file_hashes (path, hash, imports, blueprint, scan) VALUES (?, ?, ?, ?, ?)');
        for (const { path, hash, imports = null, blueprint = null, facts } of changed) {
          updateSource(fileSource(path), facts);
          save.run(path, hash, imports, blueprint, scan);
        }
        const forget = db.prepare('DELETE FROM graph_file_hashes WHERE path = ?');
        for (const path of removed) {
          updateSource(fileSource(path), { nodes: [], edges: [] });
          forget.run(path);
        }
        db.prepare('UPDATE graph_file_hashes SET scan = ? WHERE scan <> ?').run(scan, scan);
      });
    },
    declared: kind => db.prepare(`SELECT f.path, e.from_key AS key FROM graph_file_hashes AS f JOIN graph_edges AS e
      ON e.source = ? || f.path AND e.to_kind = 'file' AND e.to_key = f.path WHERE e.from_kind = ? ORDER BY key, f.path`)
      .all(fileSource(''), kind) as { path: string; key: string }[],
    workflows: () => heads(),
    saveScenarioLinks: facts => transaction(() => updateSource('scenarios', facts)),
    async sync() {
      transaction(() => {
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
      });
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
    async upsertNodes(input) {
      const nodes = nodesInput.parse(input);
      transaction(() => addNodes(nodes));
    },
    async upsertEdges(input) {
      const edges = edgesInput.parse(input);
      transaction(() => addEdges(edges));
    },
    async queryDependents(query, onRead) {
      return dependents(query, onRead);
    },
    async dependentScenarios(query) {
      return dependents(query).filter(({ kind }) => kind === 'scenario');
    },
    async pruneStaleSource(scan) {
      const { source, version } = provenance.parse(scan);
      transaction(() => {
        db.prepare('DELETE FROM graph_edges WHERE source = ? AND version < ?').run(source, version);
        db.prepare(`DELETE FROM graph_nodes WHERE source = ? AND version < ? AND (kind, key) NOT IN
          (SELECT from_kind, from_key FROM graph_edges UNION SELECT to_kind, to_key FROM graph_edges)`).run(source, version);
      });
    },
  };
}
