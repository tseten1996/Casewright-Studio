import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { GraphEdge, GraphEntity, GraphNode, GraphProvenance } from '../src/memory-store.js';
import { openProjects } from '../src/projects.js';

const file: GraphEntity = { kind: 'file', key: 'src/orders.ts' };
const symbol: GraphEntity = { kind: 'symbol', key: 'src/orders.ts#save' };
const endpoint: GraphEntity = { kind: 'api_endpoint', key: 'POST /api/orders' };
const route: GraphEntity = { kind: 'route', key: '/orders' };
const requirement: GraphEntity = { kind: 'requirement', key: 'REQ-1' };
const scenario: GraphEntity = { kind: 'scenario', key: 'save-order' };
const other: GraphEntity = { kind: 'scenario', key: 'list-orders' };
const everything = [file, symbol, endpoint, route, requirement, scenario, other];

const node = (entity: GraphEntity, source = 'code', version = 1): GraphNode => ({ ...entity, source, version });
const edge = (from: GraphEntity, to: GraphEntity, rest: Partial<GraphEdge> = {}): GraphEdge =>
  ({ from, to, source: 'code', confidence: 'verified', version: 1, ...rest });

function workspace(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'casewright-entities-'));
  const path = join(folder, 'projects.sqlite');
  let store = openProjects(path);
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  function reopen() {
    store.close();
    store = openProjects(path);
    return store.graph;
  }
  const rows = (table: 'graph_nodes' | 'graph_edges') => db.prepare(`SELECT * FROM ${table}`).all().map(row => ({ ...row }));
  return { store, graph: store.graph, db, reopen, rows };
}

test('opening an older database adds the entity tables and keeps its workflow graph', async t => {
  const { store, db, reopen, rows } = workspace(t);
  const { id } = store.saveKnowledge({ title: 'Orders', url: '/demo', steps: [{ action: 'url', path: '/orders' }] });
  await store.graph.sync();
  db.exec('DROP TABLE graph_edges; DROP TABLE graph_nodes');

  const graph = reopen();
  assert.deepEqual([rows('graph_nodes'), rows('graph_edges')], [[], []]);
  assert.deepEqual((await graph.impact({ route: '/orders' })).map(match => match.id), [id]);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
});

test('entities and edges survive a restart and a workflow sync', async t => {
  const { graph, reopen, rows } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([edge(symbol, file), edge(scenario, symbol, { confidence: 'inferred', version: 3 })]);
  const before = [rows('graph_nodes'), rows('graph_edges')];
  assert.equal(before[0].length, everything.length);
  assert.deepEqual(before[1][1], {
    from_kind: 'scenario', from_key: scenario.key, to_kind: 'symbol', to_key: symbol.key,
    source: 'code', confidence: 'inferred', version: 3,
  });
  await reopen().sync();
  assert.deepEqual([rows('graph_nodes'), rows('graph_edges')], before);
});

test('repeated upserts keep one row per source and never go back to an older version', async t => {
  const { graph, rows } = workspace(t);
  await graph.upsertNodes([node(file, 'code', 2), node(file, 'code', 1), node(file, 'model', 1), node(symbol)]);
  assert.deepEqual(rows('graph_nodes').filter(({ kind }) => kind === 'file').map(({ source, version }) => [source, version]),
    [['code', 2], ['model', 1]]);

  const stored = () => rows('graph_edges').map(({ source, confidence, version }) => [source, confidence, version]);
  await graph.upsertEdges([edge(symbol, file, { version: 2 }), edge(symbol, file, { source: 'model', confidence: 'inferred' })]);
  // An older scan, or a guess from the same scan, does not replace the verified edge.
  await graph.upsertEdges([edge(symbol, file), edge(symbol, file, { version: 2, confidence: 'inferred' })]);
  assert.deepEqual(stored(), [['code', 'verified', 2], ['model', 'inferred', 1]]);
  await graph.upsertEdges([edge(symbol, file, { version: 3, confidence: 'inferred' })]);
  assert.deepEqual(stored(), [['code', 'inferred', 3], ['model', 'inferred', 1]]);
  await graph.upsertEdges([edge(symbol, file, { version: 3 })]);
  assert.deepEqual(stored(), [['code', 'verified', 3], ['model', 'inferred', 1]]);
});

test('an invalid entry rejects its whole batch', async t => {
  const { graph, rows } = workspace(t);
  const nodes: object[] = [
    { ...node(file), kind: 'table' }, { ...node(file), key: '' }, { ...node(file), key: 'a'.repeat(2001) },
    { ...node(file), key: 'src/token=abc12345' }, { ...node(file), source: '' }, { ...node(file), version: 0 },
    { ...node(file), version: 1.5 }, { ...node(file), extra: true },
  ];
  for (const invalid of nodes)
    await assert.rejects(graph.upsertNodes([node(symbol), invalid as GraphNode]), JSON.stringify(invalid));
  assert.deepEqual(rows('graph_nodes'), []);

  await graph.upsertNodes([node(symbol), node(file)]);
  const edges: object[] = [
    { ...edge(symbol, file), confidence: 'certain' }, { ...edge(symbol, file), confidence: undefined },
    { ...edge(symbol, file), source: 'token=abc12345' }, { ...edge(symbol, file), version: 0 },
    edge(symbol, route), edge(route, file),
  ];
  for (const invalid of edges)
    await assert.rejects(graph.upsertEdges([edge(symbol, file), invalid as GraphEdge]), JSON.stringify(invalid));
  assert.deepEqual(rows('graph_edges'), []);
});

test('a change reaches scenarios through several dependencies', async t => {
  const { graph, reopen } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([
    edge(symbol, file), edge(endpoint, symbol), edge(route, endpoint), edge(scenario, route),
    edge(requirement, route), edge(other, requirement),
  ]);
  const verified = (...entities: GraphEntity[]) => entities.map(entity => ({ ...entity, confidence: 'verified' }));
  const current = reopen();
  assert.deepEqual(await current.queryDependents(file),
    verified(endpoint, requirement, route, other, scenario, symbol));
  assert.deepEqual(await current.dependentScenarios(file), verified(other, scenario));
  assert.deepEqual(await current.dependentScenarios(requirement), verified(other));
  // Edges run one way, so nothing depends on a final scenario or an unknown file.
  assert.deepEqual(await current.queryDependents(scenario), []);
  assert.deepEqual(await current.queryDependents({ kind: 'file', key: 'src/unknown.ts' }), []);
});

test('cycles, self edges and shared paths end with each dependent listed once', async t => {
  const { graph } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([
    edge(file, file), edge(symbol, file), edge(endpoint, symbol), edge(file, endpoint),
    edge(route, symbol), edge(route, endpoint), edge(scenario, route),
  ]);
  assert.deepEqual((await graph.queryDependents(file)).map(({ key }) => key),
    [endpoint.key, route.key, scenario.key, symbol.key]);
});

test('a dependent is verified only when verified edges alone reach it', async t => {
  const { graph } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([
    // The short path is a guess, and the longer one is verified.
    edge(scenario, file, { source: 'model', confidence: 'inferred' }), edge(symbol, file), edge(scenario, symbol),
    // One guess anywhere on the only path makes the result inferred.
    edge(route, file, { source: 'model', confidence: 'inferred' }), edge(other, route),
  ]);
  assert.deepEqual(await graph.dependentScenarios(file),
    [{ ...other, confidence: 'inferred' }, { ...scenario, confidence: 'verified' }]);
});

test('a query can follow edges of one confidence or one source only', async t => {
  const { graph } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([
    edge(symbol, file), edge(scenario, symbol, { source: 'traces' }),
    edge(route, file, { source: 'model', confidence: 'inferred' }), edge(other, route, { source: 'model' }),
  ]);
  const keys = async (filter: object) => (await graph.queryDependents({ ...file, ...filter })).map(({ key }) => key);
  assert.deepEqual(await keys({}), [route.key, other.key, scenario.key, symbol.key]);
  assert.deepEqual(await keys({ confidence: 'verified' }), [scenario.key, symbol.key]);
  assert.deepEqual(await keys({ confidence: 'inferred' }), [route.key]);
  assert.deepEqual(await keys({ source: 'code' }), [symbol.key]);
  assert.deepEqual(await keys({ source: 'model' }), [route.key, other.key]);
  assert.deepEqual(await keys({ source: 'model', confidence: 'verified' }), []);
  assert.deepEqual(await graph.dependentScenarios({ ...file, confidence: 'verified' }), [{ ...scenario, confidence: 'verified' }]);
  for (const filter of [{ confidence: 'certain' }, { source: '' }, { kind: 'table' }, { key: 'token=abc12345' }, { extra: true }])
    await assert.rejects(keys(filter), JSON.stringify(filter));
});

test('damaged names are left out of results and a damaged confidence is never verified', async t => {
  const { graph, db } = workspace(t);
  await graph.upsertNodes(everything.map(entity => node(entity)));
  await graph.upsertEdges([edge(symbol, file), edge(scenario, file), edge(other, file)]);
  db.exec(`UPDATE graph_edges SET from_kind = 'private' WHERE from_kind = 'symbol';
    UPDATE graph_edges SET from_key = 'token=abc12345' WHERE from_key = '${scenario.key}';
    UPDATE graph_edges SET confidence = 'private' WHERE from_key = '${other.key}';`);
  assert.deepEqual(await graph.queryDependents(file), [{ ...other, confidence: 'inferred' }]);
});

test('pruning a source removes only what its latest scan no longer reports', async t => {
  const { graph, rows } = workspace(t);
  await graph.upsertNodes([...everything.map(entity => node(entity)), node(file, 'model'), node(route, 'model')]);
  await graph.upsertEdges([
    edge(symbol, file), edge(scenario, symbol), edge(endpoint, file),
    edge(symbol, file, { source: 'model', confidence: 'inferred' }), edge(other, route, { source: 'model' }),
  ]);
  await graph.upsertNodes([node(file, 'code', 2), node(scenario, 'code', 2)]);
  await graph.upsertEdges([edge(scenario, file, { version: 2 })]);
  await graph.pruneStaleSource({ source: 'code', version: 2 });

  assert.deepEqual(rows('graph_edges').map(({ from_key, to_key, source }) => [from_key, to_key, source]).sort(), [
    [other.key, route.key, 'model'], [scenario.key, file.key, 'code'], [symbol.key, file.key, 'model'],
  ]);
  // Nodes that another source's edges still use stay, so no edge loses an end.
  assert.deepEqual(rows('graph_nodes').map(({ key, source, version }) => [key, source, version]).sort(), [
    [other.key, 'code', 1], [route.key, 'code', 1], [route.key, 'model', 1], [scenario.key, 'code', 2],
    [file.key, 'code', 2], [file.key, 'model', 1], [symbol.key, 'code', 1],
  ].sort());
  assert.deepEqual(await graph.queryDependents(file),
    [{ ...scenario, confidence: 'verified' }, { ...symbol, confidence: 'inferred' }]);

  // A late prune for an older scan keeps newer rows.
  const before = [rows('graph_nodes'), rows('graph_edges')];
  await graph.pruneStaleSource({ source: 'code', version: 1 });
  assert.deepEqual([rows('graph_nodes'), rows('graph_edges')], before);
  for (const invalid of [{ source: 'code' }, { source: '', version: 2 }, { source: 'code', version: 0 }])
    await assert.rejects(graph.pruneStaleSource(invalid as GraphProvenance), JSON.stringify(invalid));
});

test('a failed prune changes nothing', async t => {
  const { graph, db, rows } = workspace(t);
  await graph.upsertNodes([node(file), node(symbol)]);
  await graph.upsertEdges([edge(symbol, file)]);
  db.exec("CREATE TRIGGER keep_nodes BEFORE DELETE ON graph_nodes BEGIN SELECT RAISE(ABORT, 'private'); END");
  await assert.rejects(graph.pruneStaleSource({ source: 'code', version: 2 }));
  assert.equal(rows('graph_edges').length, 1);
  db.exec('DROP TRIGGER keep_nodes');
  await graph.pruneStaleSource({ source: 'code', version: 2 });
  assert.deepEqual([rows('graph_nodes'), rows('graph_edges')], [[], []]);
});

test('malformed Unicode cannot reach the rows of another key or source', async t => {
  const { graph, rows } = workspace(t);
  // SQLite text replaces a lone surrogate with U+FFFD, which would merge these two names.
  const [stored, malformed] = ['scan\uFFFD', 'scan\uD800'];
  const target: GraphEntity = { kind: 'file', key: stored };
  const lookalike: GraphEntity = { kind: 'file', key: malformed };
  await graph.upsertNodes([node(target, stored), node(symbol, stored)]);
  await graph.upsertEdges([edge(symbol, target, { source: stored })]);
  const before = [rows('graph_nodes'), rows('graph_edges')];

  await assert.rejects(graph.upsertNodes([node(lookalike)]));
  await assert.rejects(graph.upsertNodes([node(file, malformed)]));
  await assert.rejects(graph.upsertEdges([edge(symbol, lookalike)]));
  await assert.rejects(graph.upsertEdges([edge(lookalike, symbol)]));
  await assert.rejects(graph.upsertEdges([edge(symbol, target, { source: malformed })]));
  for (const query of [lookalike, { ...target, source: malformed }]) {
    await assert.rejects(graph.queryDependents(query));
    await assert.rejects(graph.dependentScenarios(query));
  }
  await assert.rejects(graph.pruneStaleSource({ source: malformed, version: 2 }));

  assert.deepEqual([rows('graph_nodes'), rows('graph_edges')], before);
  assert.deepEqual(await graph.queryDependents({ ...target, source: stored }), [{ ...symbol, confidence: 'verified' }]);
});
