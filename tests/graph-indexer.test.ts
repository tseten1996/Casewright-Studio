import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { Session } from 'node:inspector';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { blueprintDigest } from '../src/blueprint.js';
import { indexBlueprint, indexFile, indexOpenApi, indexWorkspace } from '../src/graph-indexer.js';
import { openProjects } from '../src/projects.js';

function workspace(t: TestContext, files: Record<string, string> = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-indexer-')));
  const root = join(folder, 'repo');
  mkdirSync(root);
  const database = join(folder, 'projects.sqlite');
  const store = openProjects(database);
  const db = new DatabaseSync(database);
  t.after(() => {
    db.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  function write(path: string, text: string | Uint8Array) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  for (const [path, text] of Object.entries(files)) write(path, text);
  const nodes = (kind: string) =>
    db.prepare('SELECT DISTINCT key FROM graph_nodes WHERE kind = ? ORDER BY key').all(kind).map(row => row.key);
  const edges = (from: string, to: string) =>
    db.prepare('SELECT from_key, to_key, confidence FROM graph_edges WHERE from_kind = ? AND to_kind = ? ORDER BY 1, 2')
      .all(from, to).map(row => [row.from_key, row.to_key, row.confidence]);
  const rows = (source: string) => ['graph_nodes', 'graph_edges'].map(table =>
    db.prepare(`SELECT * FROM ${table} WHERE source = ?`).all(source).map(row => ({ ...row })));
  return { folder, root, store, graph: store.graph, db, write, nodes, edges, rows, index: () => indexWorkspace(root, store.graph) };
}

// The compiler's exports are read-only, so count its real calls with the engine instead of a stub.
function compilerCalls(t: TestContext) {
  const session = new Session();
  session.connect();
  t.after(() => session.disconnect());
  session.post('Profiler.enable');
  session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  return () => {
    const calls = { preProcessFile: 0, createSourceFile: 0, resolveModuleName: 0 };
    // Each reading resets the counters. Session calls back before post returns.
    session.post('Profiler.takePreciseCoverage', (error, coverage) => {
      assert.ifError(error);
      const compiler = coverage.result.find(({ url }) => url.endsWith('/typescript/lib/typescript.js'));
      for (const { functionName, ranges } of compiler?.functions ?? [])
        // The export getters share these names but are only a few characters long.
        if (functionName in calls && ranges[0].endOffset - ranges[0].startOffset > 100) calls[functionName as keyof typeof calls] += ranges[0].count;
    });
    return calls;
  };
}

const code = {
  'src/orders.ts': "import { db } from './db.js';\nexport function save() { return db; }\nconst hidden = 1;\n",
  'src/db.ts': 'export const db = {};\n',
  'src/index.ts': "import { z } from 'zod';\nexport * from './orders.js';\nexport default z;\n",
};

test('indexing a workspace stores exported symbols and local imports', async t => {
  const { index, nodes, edges, graph } = workspace(t, {
    ...code,
    'src/shapes.tsx': `export const { a, b: [c] } = source, d = 1; export class E {} export interface F {} export type G = 1;
      export enum H { x } export namespace I {} const j = 1; export { j as k }; export { l } from './db'; export * as m from './db';
      export default function named() {}`,
    'lib/tool.cjs': "const db = require('../src/db'); import('../src/orders.js');",
    'node_modules/zod/index.ts': 'export const z = 1;',
    '.cache/generated.ts': 'export const generated = 1;',
    'README.md': 'export const text = 1;',
  });
  assert.deepEqual(await index(), { indexed: 5, unchanged: 0, removed: 0, rejected: [] });
  assert.deepEqual(nodes('file'), ['lib/tool.cjs', 'src/db.ts', 'src/index.ts', 'src/orders.ts', 'src/shapes.tsx']);
  assert.deepEqual(nodes('symbol'), [
    'src/db.ts#db', 'src/index.ts#default', 'src/orders.ts#save',
    ...['E', 'F', 'G', 'H', 'I', 'a', 'c', 'd', 'default', 'k', 'l', 'm'].map(name => 'src/shapes.tsx#' + name),
  ]);
  assert.deepEqual(edges('file', 'file'), [
    ['lib/tool.cjs', 'src/db.ts', 'verified'], ['lib/tool.cjs', 'src/orders.ts', 'verified'],
    ['src/index.ts', 'src/orders.ts', 'verified'], ['src/orders.ts', 'src/db.ts', 'verified'],
    ['src/shapes.tsx', 'src/db.ts', 'verified'],
  ]);
  assert.deepEqual((await graph.queryDependents({ kind: 'file', key: 'src/orders.ts' })).map(({ key }) => key),
    ['lib/tool.cjs', 'src/index.ts', 'src/index.ts#default', 'src/orders.ts#save']);
});

test('a second run skips unchanged files and updates only the modified file', async t => {
  const { index, write, nodes, rows } = workspace(t, code);
  await index();
  const others = () => ['src/db.ts', 'src/index.ts'].map(path => rows('index:' + path));
  const before = others();
  assert.deepEqual(await index(), { indexed: 0, unchanged: 3, removed: 0, rejected: [] });

  write('src/orders.ts', 'export function list() {}\n');
  assert.deepEqual(await index(), { indexed: 1, unchanged: 2, removed: 0, rejected: [] });
  assert.deepEqual(nodes('symbol'), ['src/db.ts#db', 'src/index.ts#default', 'src/orders.ts#list']);
  // The file's own row did not change, so only its new symbol has a new version.
  assert.deepEqual(rows('index:src/orders.ts').map(entries => entries.map(({ version }) => version)), [[1, 2], [2]]);
  assert.deepEqual(others(), before);
});

test('a deleted file leaves the graph with its symbols and imports', async t => {
  const { root, index, write, nodes, edges, db, graph } = workspace(t, code);
  await index();
  // An edge from another source still needs its end.
  const symbol = { kind: 'symbol', key: 'src/db.ts#db' } as const, requirement = { kind: 'requirement', key: 'REQ-1' } as const;
  await graph.upsertNodes([{ ...requirement, source: 'model', version: 1 }]);
  await graph.upsertEdges([{ from: requirement, to: symbol, source: 'model', confidence: 'inferred', version: 1 }]);
  rmSync(join(root, 'src/orders.ts'));
  // The importer is read again because its import no longer resolves.
  assert.deepEqual(await index(), { indexed: 1, unchanged: 1, removed: 1, rejected: [] });
  assert.deepEqual(nodes('file'), ['src/db.ts', 'src/index.ts']);
  assert.deepEqual(nodes('symbol'), ['src/db.ts#db', 'src/index.ts#default']);
  assert.deepEqual(edges('file', 'file'), []);
  assert.deepEqual(db.prepare('SELECT path FROM graph_file_hashes ORDER BY path').all().map(row => row.path), ['src/db.ts', 'src/index.ts']);

  write('src/orders.ts', code['src/orders.ts']);
  assert.deepEqual(await index(), { indexed: 2, unchanged: 1, removed: 0, rejected: [] });
  assert.deepEqual(edges('file', 'file'), [['src/index.ts', 'src/orders.ts', 'verified'], ['src/orders.ts', 'src/db.ts', 'verified']]);

  rmSync(join(root, 'src/db.ts'));
  await index();
  assert.deepEqual(edges('requirement', 'symbol'), [['REQ-1', 'src/db.ts#db', 'inferred']]);
  assert.deepEqual(nodes('file'), ['src/index.ts', 'src/orders.ts']);
});

const spec = {
  openapi: '3.1.0', info: { title: 'Orders', version: '1' }, servers: [{ url: 'https://api.example.test/v1/' }],
  paths: { '/orders': { summary: 'Orders', get: {}, post: {} }, '/order notes': { trace: {} }, '/orders/{id}': { parameters: [] as object[], delete: {} }, 'x-notes': 'internal' },
};

test('OpenAPI JSON and YAML and server routes add API endpoints', async t => {
  const { index, nodes, edges } = workspace(t, {
    'openapi.json': JSON.stringify(spec),
    'legacy.yaml': "swagger: '2.0'\nbasePath: /legacy\nx-shared: &shared\n  get: {}\npaths:\n  /items: *shared\n  /merged:\n    <<: *shared\n",
    'src/server.ts': `app.get('/health', handler); router.post(\`/orders/:id/notes\`, check, handler);
      app.get('title'); app.get('/setting'); axios.post('/elsewhere', body); app.use('/static', handler); app.get(path, handler);`,
    'package.json': '{"name":"sample"}', 'tsconfig.json': '{ // comment\n}', 'deploy.yml': 'kind: [',
    'swagger-settings.json': '{"tools":{"swagger":"2.0"}}',
  });
  assert.deepEqual(await index(), { indexed: 3, unchanged: 0, removed: 0, rejected: [] });
  assert.deepEqual(edges('api_endpoint', 'file'), [
    ['DELETE /v1/orders/{id}', 'openapi.json', 'verified'], ['GET /health', 'src/server.ts', 'inferred'],
    ['GET /legacy/items', 'legacy.yaml', 'verified'], ['GET /legacy/merged', 'legacy.yaml', 'verified'],
    ['GET /v1/orders', 'openapi.json', 'verified'], ['POST /orders/{id}/notes', 'src/server.ts', 'inferred'],
    ['POST /v1/orders', 'openapi.json', 'verified'], ['TRACE /v1/order notes', 'openapi.json', 'verified'],
  ]);
  assert.deepEqual(nodes('file'), ['legacy.yaml', 'openapi.json', 'src/server.ts']);
});

const plan = (title: string, url: string, ...checks: object[]) =>
  ({ title, url, steps: [{ action: 'click', locator: { by: 'role', role: 'button', name: 'Save' } }, ...checks] });

test('blueprint agents, tools and API endpoints link to the saved scenarios that use them', async t => {
  const blueprint = JSON.parse(readFileSync(new URL('../examples/blueprint.json', import.meta.url), 'utf8'));
  const { store, index, write, nodes, edges, graph } = workspace(t, {
    'design/blueprint.json': JSON.stringify(blueprint), 'openapi.json': JSON.stringify(spec),
    'src/routes.ts': "import { list } from './list.js';\nrouter.get('/orders', list);\n", 'src/list.ts': 'export const list = 1;\n',
  });
  const browser = store.saveKnowledge(plan('Save order', 'http://localhost:4000/orders',
    { action: 'request', method: 'DELETE', path: '/v1/orders/42', status: 204 }));
  const unrelated = store.saveKnowledge(plan('Other', 'http://localhost:4000/other', { action: 'url', path: '/other' }));
  const save = (title: string, scenario: object) => store.request('save', {
    plan: plan(title, '/demo', { action: 'url', path: '/demo' }), requirement: '', notes: '',
    scenario: { format: 'casewright-scenario/v1', ...scenario },
  }).id;
  const agent = save('Agent', { kind: 'agent', blueprint: { digest: blueprintDigest(blueprint) }, payload: { title: 'Agent', prompt: 'Add a driver', expected: 'It asks first' } });
  const api = save('Api', { kind: 'api', payload: { title: 'Api', url: 'http://localhost:4000/v1/orders', method: 'POST', status: 201 } });
  const load = save('Load', { kind: 'load', payload: { title: 'Load', url: 'http://localhost:4000/v1/orders/7', users: 1, seconds: 1, maxMs: 100 } });

  assert.deepEqual(await index(), { indexed: 4, unchanged: 0, removed: 0, rejected: [] });
  const id = (name: string) => 'design/blueprint.json#' + name;
  assert.deepEqual(nodes('agent'), [id('intake-agent'), id('roster-agent')]);
  assert.deepEqual(edges('agent', 'mcp_tool'), [
    [id('intake-agent'), id('add-driver'), 'verified'], [id('intake-agent'), id('check-license'), 'verified'],
    [id('roster-agent'), id('list-drivers'), 'verified'],
  ]);
  assert.deepEqual(edges('scenario', 'file'), [['project/' + agent, 'design/blueprint.json', 'verified']]);
  assert.deepEqual(edges('scenario', 'agent'), ['intake-agent', 'roster-agent'].map(name => ['project/' + agent, id(name), 'inferred']));
  assert.deepEqual(edges('scenario', 'api_endpoint'), [
    ['knowledge/' + browser.id, 'DELETE /v1/orders/{id}', 'inferred'], ['knowledge/' + browser.id, 'GET /orders', 'inferred'],
    ['project/' + api, 'POST /v1/orders', 'inferred'], ['project/' + load, 'DELETE /v1/orders/{id}', 'inferred'],
  ].sort());
  assert.ok(!nodes('scenario').includes('knowledge/' + unrelated.id));
  assert.deepEqual(await graph.dependentScenarios({ kind: 'file', key: 'src/list.ts' }),
    [{ kind: 'scenario', key: 'knowledge/' + browser.id, confidence: 'inferred' }]);

  // Unchanged files still link to new and deleted scenarios.
  store.request('delete', { id: agent, base: 1 });
  const later = save('Later', { kind: 'api', payload: { title: 'Later', url: 'http://localhost:4000/orders', method: 'GET', status: 200 } });
  save('Prefix', { kind: 'load', payload: { title: 'Prefix', url: 'http://localhost:4000/v1/order', users: 1, seconds: 1, maxMs: 100 } });
  assert.deepEqual(await index(), { indexed: 0, unchanged: 4, removed: 0, rejected: [] });
  assert.ok(!edges('scenario', 'api_endpoint').some(([, key]) => key === 'TRACE /v1/order notes'));
  assert.ok(nodes('scenario').includes('project/' + later) && !nodes('scenario').includes('project/' + agent));

  // An endpoint that no file declares any more keeps no row through a scenario link.
  write('openapi.json', JSON.stringify({ ...spec, paths: {} }));
  await index();
  assert.deepEqual(nodes('api_endpoint'), ['GET /orders']);
});

test('a malformed file is reported and removed without stopping the others', async t => {
  const { index, write, nodes, edges, db } = workspace(t, { ...code, 'openapi.json': JSON.stringify(spec) });
  await index();
  const bomb = 'openapi: 3.1.0\na: &a [x, x, x, x, x, x, x, x, x, x]\n' +
    [...'bcdefgh'].map((name, i) => `${name}: &${name} [${Array(10).fill('*' + 'abcdefg'[i]).join(', ')}]\n`).join('');
  const broken: Record<string, string | Uint8Array> = {
    'openapi.json': '{"openapi":"3.1.0","private marker',
    'src/db.ts': 'export const = "private marker',
    'src/latin.ts': new Uint8Array([0x2f, 0x2f, 0xe9]),
    'src/large.ts': '//' + 'x'.repeat(2 * 1024 * 1024),
    'api/list.yaml': 'openapi: 3.1.0\npaths: [private marker]\n',
    'api/item.yaml': 'openapi: 3.1.0\npaths:\n  /private-marker: text\n',
    'api/servers.yaml': 'openapi: 3.1.0\nservers: [{ url: 5 }]\npaths: {}\n',
    'api/bomb.yaml': bomb,
    'blueprint.json': '{"format":"casewright-blueprint/v1","private marker":1}',
    'deep.json': '{"openapi":' + '['.repeat(200_000),
    'src/secret.ts': "const a = 1; export { a as 'token=abc12345' };",
    'secret.yaml': 'openapi: 3.1.0\npaths:\n  /reset/token=abc12345:\n    get: {}\n',
  };
  for (const [path, text] of Object.entries(broken)) write(path, text);
  const report = await index();
  assert.deepEqual(report.rejected.map(({ path }) => path), Object.keys(broken).sort());
  assert.deepEqual({ ...report, rejected: [] }, { indexed: 0, unchanged: 2, removed: 2, rejected: [] });
  assert.doesNotMatch(JSON.stringify(report.rejected.map(({ reason }) => reason)), /private|abc12345/);
  assert.deepEqual(nodes('api_endpoint'), []);
  assert.deepEqual(nodes('symbol'), ['src/index.ts#default', 'src/orders.ts#save']);
  // The importer still names the file, so the graph knows what the broken file affects.
  assert.deepEqual(edges('file', 'file').at(-1), ['src/orders.ts', 'src/db.ts', 'verified']);
  assert.deepEqual(await index(), { ...report, removed: 0 });

  write('src/db.ts', code['src/db.ts']);
  assert.equal((await index()).indexed, 1);
  assert.ok(nodes('symbol').includes('src/db.ts#db'));
  assert.doesNotMatch(JSON.stringify(['graph_nodes', 'graph_edges', 'graph_file_hashes']
    .map(table => db.prepare('SELECT * FROM ' + table).all())), /private marker|abc12345/);
});

test('links, traversal and imports cannot reach outside the workspace', async t => {
  const { folder, root, index, store, write, nodes, edges } = workspace(t, {
    ...code, 'etc/hosts.ts': 'export const hosts = 1;',
    'src/escape.ts': "import '../../outside/private.ts'; import '../../../../../../../../etc/hosts.ts'; import '/etc/hosts.ts'; import '../../repo/src/db';",
    'src/effects.ts': "import { writeFileSync } from 'node:fs'; writeFileSync(new URL('./ran.txt', import.meta.url), 'ran'); process.exit(1);",
  });
  const outside = join(folder, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'private.ts'), 'export const outside = 1;');
  symlinkSync(outside, join(root, 'linked'), 'junction');
  symlinkSync(join(outside, 'private.ts'), join(root, 'src/private.ts'));
  symlinkSync(root, join(folder, 'alias'), 'junction');

  const report = await index();
  assert.deepEqual(report, { indexed: 6, unchanged: 0, removed: 0, rejected: ['linked', 'src/private.ts']
    .map(path => ({ path, reason: 'Symbolic links are not followed.' })) });
  assert.doesNotMatch(nodes('symbol').join(), /outside/);
  assert.deepEqual(edges('file', 'file').filter(([from]) => from === 'src/escape.ts'), [['src/escape.ts', 'src/db.ts', 'verified']]);
  await assert.rejects(readFile(join(root, 'src/ran.txt')));

  write('src/unused.txt', '');
  for (const path of ['../outside/private.ts', 'src/../../outside/private.ts', 'src/../src/db.ts', join(outside, 'private.ts'),
    'linked/private.ts', 'src/private.ts', 'src', '', 'src/missing.ts'])
    await assert.rejects(indexFile(root, path), /outside|links|read/, path);
  assert.equal(await indexFile(root, 'src/unused.txt'), undefined);
  assert.equal((await indexFile(root, 'src/db.ts')).facts.nodes.length, 2);
  for (const invalid of [join(folder, 'alias'), join(root, 'src/db.ts'), 'repo', root + '/../outside'])
    await assert.rejects(indexWorkspace(invalid, store.graph));
  assert.equal(nodes('file').length, 6);
});

test('parsed blueprints and specifications are validated on their own', () => {
  for (const invalid of [null, [], 'text', { paths: [] }, { paths: { '/a': null } }, { servers: [{}], paths: {} }])
    assert.throws(() => indexOpenApi('openapi.json', invalid), JSON.stringify(invalid));
  assert.throws(() => indexBlueprint('blueprint.json', { format: 'casewright-blueprint/v1' }));
  assert.deepEqual(indexOpenApi('openapi.json', { openapi: '3.1.0', webhooks: {} }).edges, []);
  const keys = (url: string) => indexOpenApi('openapi.json', { servers: [{ url }, { url }], paths: { '/a': { get: {} } } }).nodes.slice(1).map(({ key }) => key);
  for (const url of ['v1', './v1/', '//example.test/v1', '{scheme}://{host}:{port}/v1//']) assert.deepEqual(keys(url), ['GET /v1/a'], url);
  const servers = Array.from({ length: 200 }, (_, i) => ({ url: '/v' + i }));
  const paths = Object.fromEntries(servers.map(({ url }) => [url, { get: {} }]));
  assert.throws(() => indexOpenApi('openapi.json', { servers, paths }), /too many/);
});

test('unchanged files need no compiler work and changed paths only resolve cached imports', async t => {
  const { index, write, edges, root } = workspace(t, { ...code, 'src/late.ts': "import './missing.js';\n", 'src/broken.ts': 'const = 1;' });
  await index();
  rmSync(join(root, 'src/broken.ts'));
  await index();
  const calls = compilerCalls(t);
  assert.equal((await index()).unchanged, 4);
  assert.deepEqual(calls(), { preProcessFile: 0, createSourceFile: 0, resolveModuleName: 0 });

  // Only the new file and the file whose import now leads to it are parsed.
  write('src/missing.ts', 'export const found = 1;');
  assert.deepEqual(await index(), { indexed: 2, unchanged: 3, removed: 0, rejected: [] });
  const { preProcessFile, createSourceFile } = calls();
  assert.deepEqual([preProcessFile, createSourceFile], [1, 2]);
  assert.deepEqual(edges('file', 'file').filter(([from]) => from === 'src/late.ts'), [['src/late.ts', 'src/missing.ts', 'verified']]);
  await index();
  assert.deepEqual(calls(), { preProcessFile: 0, createSourceFile: 0, resolveModuleName: 0 });
});

test('an import of a rejected file is dropped when that file is deleted', async t => {
  const { root, index, edges } = workspace(t, { 'a.ts': "import './b.js';", 'b.ts': 'const = 1;' });
  await index();
  assert.deepEqual(edges('file', 'file'), [['a.ts', 'b.ts', 'verified']]);
  rmSync(join(root, 'b.ts'));
  await index();
  assert.deepEqual(edges('file', 'file'), []);
});

test('switching to a folder with the same files matches a fresh index of it', async t => {
  const files = { 'db.ts': 'export const db = 1;', 'entry.ts': "import '../one/db.js';" };
  const { root, store, edges } = workspace(t, Object.fromEntries(['one', 'two'].flatMap(folder =>
    Object.entries(files).map(([path, text]) => [`${folder}/${path}`, text]))));
  await indexWorkspace(join(root, 'one'), store.graph);
  assert.deepEqual(edges('file', 'file'), [['entry.ts', 'db.ts', 'verified']]);

  // The import leads back into the first folder, but out of the second.
  const two = join(root, 'two');
  assert.deepEqual(await indexWorkspace(two, store.graph), { indexed: 1, unchanged: 1, removed: 0, rejected: [] });
  const fresh = workspace(t);
  await indexWorkspace(two, fresh.graph);
  assert.deepEqual(edges('file', 'file'), fresh.edges('file', 'file'));
  assert.deepEqual(edges('file', 'file'), []);
  assert.deepEqual(await indexWorkspace(two, store.graph), { indexed: 0, unchanged: 2, removed: 0, rejected: [] });
});

test('scenario links that did not change keep their rows', async t => {
  const { store, index, write, rows, nodes } = workspace(t, { ...code, 'src/routes.ts': "app.get('/orders', list);" });
  const saved = store.saveKnowledge(plan('Orders', 'http://localhost:4000/orders', { action: 'url', path: '/orders' }));
  await index();
  const before = rows('scenarios');
  assert.deepEqual(before.map(entries => entries.length), [2, 1]);
  await index();
  assert.deepEqual(rows('scenarios'), before);
  write('src/db.ts', 'export const db = 2;\n');
  assert.equal((await index()).indexed, 1);
  assert.deepEqual(rows('scenarios'), before);

  const added = store.request('save', { plan: plan('More', 'http://localhost:4000/orders', { action: 'url', path: '/orders' }), requirement: '', notes: '' });
  await index();
  const [scenarioRows, linkRows] = rows('scenarios');
  assert.deepEqual(linkRows.map(({ from_key, version }) => [from_key, version]).sort(), [['knowledge/' + saved.id, 1], ['project/' + added.id, 2]]);
  assert.equal(scenarioRows.length, 3);
  store.request('delete', { id: added.id, base: 1 });
  await index();
  assert.deepEqual(rows('scenarios'), before);
  write('src/routes.ts', '');
  await index();
  assert.deepEqual([rows('scenarios'), nodes('scenario'), nodes('api_endpoint')], [[[], []], [], []]);
});

test('a retired endpoint kept by another source gains no scenario links', async t => {
  const { store, graph, index, write, nodes, edges } = workspace(t, { 'src/routes.ts': "app.get('/old', list);" });
  await index();
  const requirement = { kind: 'requirement', key: 'REQ-1' } as const, old = { kind: 'api_endpoint', key: 'GET /old' } as const;
  await graph.upsertNodes([{ ...requirement, source: 'model', version: 1 }]);
  await graph.upsertEdges([{ from: requirement, to: old, source: 'model', confidence: 'inferred', version: 1 }]);
  write('src/routes.ts', "app.get('/new', list);");
  store.saveKnowledge(plan('Old', 'http://localhost:4000/old', { action: 'url', path: '/old' }));
  await index();
  assert.deepEqual(nodes('api_endpoint'), ['GET /new', 'GET /old']);
  assert.deepEqual(graph.declared('api_endpoint').map(entry => ({ ...entry })), [{ path: 'src/routes.ts', key: 'GET /new' }]);
  assert.deepEqual(edges('scenario', 'api_endpoint'), []);
  assert.deepEqual(edges('requirement', 'api_endpoint'), [['REQ-1', 'GET /old', 'inferred']]);
});

test('malformed OpenAPI operations and servers are rejected beside a valid file', async t => {
  const malformed = {
    'null.json': '{"openapi":"3.1.0","paths":{"/a":{"get":null}}}',
    'list.json': '{"openapi":"3.1.0","paths":{"/a":{"get":[]}}}',
    'empty.yaml': 'openapi: 3.1.0\npaths:\n  /a:\n    get:\n',
    'text.yaml': 'openapi: 3.1.0\npaths:\n  /a:\n    post: later\n',
    'paths.yaml': 'openapi: 3.1.0\npaths:\n',
    'server.yaml': 'openapi: 3.1.0\nservers: [text]\npaths: {}\n',
    'servers.json': '{"openapi":"3.1.0","servers":{"url":"/v1"},"paths":{}}',
    'base.json': '{"swagger":"2.0","basePath":null,"paths":{}}',
  };
  const { index, nodes } = workspace(t, { ...malformed, 'valid.json': JSON.stringify(spec) });
  const { indexed, rejected } = await index();
  assert.deepEqual([indexed, rejected.map(({ path }) => path)], [1, Object.keys(malformed).sort()]);
  assert.deepEqual(nodes('file'), ['valid.json']);
  assert.ok(nodes('api_endpoint').includes('GET /v1/orders'));
});

test('a possible secret in a path or import stays out of the report and the database', async t => {
  const { root, index, db } = workspace(t, {
    'token=abc12345.ts': 'export const a = 1;', 'token=abc12345/broken.ts': 'const = 1;',
    'src/import.ts': "import './token=abc12345.js';", 'src/broken.ts': 'const = 1;',
  });
  symlinkSync(join(root, 'src'), join(root, 'token=abc12345-link'), 'junction');
  const report = await index();
  assert.deepEqual(report.rejected.map(({ path }) => path), ['src/broken.ts', 'src/import.ts', ...Array(3).fill('[path withheld]')]);
  assert.doesNotMatch(JSON.stringify(report), /abc12345/);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM graph_file_hashes').all()), /abc12345/);
});
