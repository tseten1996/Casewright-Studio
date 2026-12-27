import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { buildCoverageMatrix, findDuplicateScenarios } from '../src/coverage-map.js';
import type { GraphEntity } from '../src/memory-store.js';
import { validatePlan, type Plan } from '../src/plan.js';
import { openProjects } from '../src/projects.js';

const saved: Plan = { title: 'Save an order', url: 'http://127.0.0.1:4321/orders', steps: [
  { action: 'visible', locator: { by: 'role', role: 'status', name: 'Saved' } },
] };
const titled = (title: string, steps = saved.steps): Plan => ({ ...saved, title, steps });
const day = 24 * 60 * 60 * 1000;

function workspace(t: TestContext) {
  const store = openProjects(':memory:');
  t.after(() => store.close());
  return {
    store,
    save(plan: Plan, requirement = '', scenario?: object) {
      const { id } = store.request('save', { plan, requirement, notes: '', scenario }, 'Draft');
      return 'project/' + id;
    },
    run(plan: Plan, passed = true, kind = 'local') {
      const planDigest = createHash('sha256').update(JSON.stringify(validatePlan(plan))).digest('hex');
      store.metrics.recordRun(passed ? { passed } : { passed, failedStep: 1 }, { kind, browser: 'chromium', planDigest });
    },
    async link(from: GraphEntity, to: GraphEntity) {
      await store.graph.upsertNodes([from, to].map(entity => ({ ...entity, source: 'test', version: 1 })));
      await store.graph.upsertEdges([{ from, to, confidence: 'verified', source: 'test', version: 1 }]);
    },
    /** Declare entities as the workspace indexer does for one file. */
    declare(path: string, entities: GraphEntity[]) {
      const file: GraphEntity = { kind: 'file', key: path };
      store.graph.saveFiles([{ path, hash: 'a', facts: {
        nodes: [file, ...entities], edges: entities.map(from => ({ from, to: file, confidence: 'verified' as const })),
      } }], [], 'scan');
    },
    matrix: (now?: Date) => buildCoverageMatrix(store, now),
  };
}

test('coverage is the share of requirements that a current passing scenario proves', async t => {
  const { save, run, matrix } = workspace(t);
  const failing = titled('Reject an order');
  const never = titled('Cancel an order');
  const keys = [save(saved, 'Orders can be saved.'), save(failing, 'Bad orders are rejected.'), save(never, 'Orders can be cancelled.')];
  save(titled('No requirement'));
  run(saved);
  run(failing, true);
  run(failing, false);
  run(never, true, 'demo');
  const { coverage, requirements, scenarios } = await matrix();
  assert.equal(coverage, 1 / 3);
  assert.deepEqual(new Map(requirements.map(({ key, unverified, scenarios }) => [key, [unverified, scenarios]])), new Map([
    ['Orders can be saved.', [undefined, [{ key: keys[0], confidence: 'verified' }]]],
    ['Bad orders are rejected.', ['failing', [{ key: keys[1], confidence: 'verified' }]]],
    ['Orders can be cancelled.', ['no current pass', [{ key: keys[2], confidence: 'verified' }]]],
  ]));
  assert.equal(scenarios.length, 4);
  assert.deepEqual(keys.map(key => scenarios.find(scenario => scenario.key === key).status), ['passing', 'failing', 'not run']);
});

test('no requirements means no coverage figure', async t => {
  const { matrix } = workspace(t);
  assert.deepEqual(await matrix(), { coverage: null, requirements: [], scenarios: [], duplicates: [], dependencies: [] });
});

test('scenarios share a requirement whatever its spacing, and one failure outweighs a pass', async t => {
  const { save, run, matrix } = workspace(t);
  const other = titled('Save another order');
  save(saved, 'Orders can\n be saved.');
  save(other, ' Orders can be saved. ');
  run(saved);
  let { coverage, requirements } = await matrix();
  assert.deepEqual([coverage, requirements.length, requirements[0].scenarios.length], [1, 1, 2]);
  run(other, false);
  ({ coverage, requirements } = await matrix());
  assert.deepEqual([coverage, requirements[0].unverified], [0, 'failing']);
});

test('a scenario goes stale when its plan changes, its pass ages or its checks prove nothing', async t => {
  const { store, save, run, matrix } = workspace(t);
  const key = save(saved, 'Orders can be saved.');
  run(saved);
  const status = async (now?: Date) => {
    const { coverage, scenarios } = await matrix(now);
    return [coverage, scenarios[0].status];
  };
  assert.deepEqual(await status(), [1, 'passing']);
  assert.deepEqual(await status(new Date(Date.now() + 8 * day)), [0, 'older than 7 days']);

  const revise = (base: number, plan: Plan) =>
    store.request('save', { id: key.split('/')[1], base, plan, requirement: 'Orders can be saved.', notes: '' }, 'Draft');
  revise(1, titled('Changed'));
  assert.deepEqual(await status(), [0, 'not run']);
  const rows: Plan = { ...saved, steps: [
    { action: 'fill', locator: { by: 'label', name: 'Quantity' }, value: '5', parameter: 'quantity' }, ...saved.steps,
  ], rows: ['5', '6'].map(quantity => ({ name: quantity, values: { quantity } })) };
  revise(2, rows);
  run(rows);
  assert.deepEqual(await status(), [0, 'data rows']);
});

test('a graph link alone is a guess, and a deleted scenario stays visible as stale', async t => {
  const { run, save, link, declare, matrix } = workspace(t);
  const [guessed, orphan, open]: GraphEntity[] = ['Guessed rule', 'Orphaned rule', 'Open rule'].map(key => ({ kind: 'requirement', key }));
  const key = save(saved);
  run(saved);
  declare('requirements.yaml', [guessed, orphan, open]);
  await link({ kind: 'scenario', key }, guessed);
  await link({ kind: 'scenario', key: 'project/deleted' }, orphan);
  const { coverage, requirements, scenarios } = await matrix();
  assert.equal(coverage, 0);
  assert.deepEqual(requirements.map(({ key, unverified, scenarios }) => [key, unverified, scenarios.length]), [
    ['Guessed rule', 'inferred only', 1], ['Open rule', 'no scenario', 0], ['Orphaned rule', 'no scenario', 1],
  ]);
  assert.deepEqual(scenarios.map(({ key, status }) => [key, status]), [[key, 'passing'], ['project/deleted', 'workflow missing']]);
});

test('requirements list the negative and boundary scenarios they lack', async t => {
  const { save, matrix } = workspace(t);
  const fill = (value: string): Plan['steps'][number] => ({ action: 'fill', locator: { by: 'label', name: 'Quantity' }, value });
  const rejected: Plan['steps'][number] = { action: 'visible', locator: { by: 'role', role: 'alert', name: 'Too many' } };
  const missing = async (requirement: string) =>
    (await matrix()).requirements.find(({ key }) => key === requirement).missing;

  save(titled('Typical', [fill('5'), ...saved.steps]), 'Accept at most 10 items.');
  assert.deepEqual(await missing('Accept at most 10 items.'), ['negative', 'boundary']);
  save(titled('At the limit', [fill('11'), ...saved.steps]), 'Accept at most 10 items.');
  assert.deepEqual(await missing('Accept at most 10 items.'), ['negative']);
  save(titled('Over the limit', [fill('50'), rejected]), 'Accept at most 10 items.');
  assert.deepEqual(await missing('Accept at most 10 items.'), []);

  save(titled('Blank', [fill(''), rejected]), 'Quantity is required.');
  assert.deepEqual(await missing('Quantity is required.'), []);
  save(titled('Refused'), 'Guests cannot read orders.', {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Refused', url: 'http://127.0.0.1:4321/orders', method: 'GET', status: 403 },
  });
  assert.deepEqual(await missing('Guests cannot read orders.'), ['boundary']);
});

test('data rows replace the template values when looking for missing cases', async t => {
  const { save, matrix } = workspace(t);
  const missing = async (name: string, template: [string, string], row?: [string, string]) => {
    const key = save({ ...saved, steps: [
      { action: 'fill', locator: { by: 'label', name: 'Quantity' }, value: template[0], parameter: 'quantity' },
      { action: 'count', locator: { by: 'label', name: 'Items' }, value: template[1], parameter: 'items' },
    ], ...(row && { rows: [{ name: 'Row', values: { quantity: row[0], items: row[1] } }] }) }, `${name}: Limit is 10.`);
    return (await matrix()).requirements.find(({ scenarios }) => scenarios[0].key === key).missing;
  };
  assert.deepEqual(await missing('Template', ['0', '0']), []);
  assert.deepEqual(await missing('Typical row', ['0', '0'], ['50', '20']), ['negative', 'boundary']);
  assert.deepEqual(await missing('Edge row', ['50', '20'], ['0', '0']), []);
});

test('refused requests and negated checks count as negative scenarios', async t => {
  const { save, matrix } = workspace(t);
  const field = { by: 'label', name: 'Quantity' } as const;
  const steps: Record<string, Plan['steps'][number]> = {
    Allowed: { action: 'request', method: 'GET', path: '/orders', status: 200 },
    Refused: { action: 'request', method: 'GET', path: '/orders', status: 403 },
    'Not value': { action: 'notValue', locator: field, value: '5' },
    'Not text': { action: 'notText', locator: field, value: 'Five' },
    'Not count': { action: 'notCount', locator: field, value: '5' },
  };
  for (const [name, step] of Object.entries(steps)) save(titled(name, [step]), name);
  assert.deepEqual((await matrix()).requirements.filter(({ missing }) => missing.includes('negative')).map(({ key }) => key), ['Allowed']);
});

test('a scenario that is not a browser test uses its own title and ignores the plan saved with it', async t => {
  const { save, run, matrix } = workspace(t);
  const companion = titled('Browser companion', [{ action: 'value', locator: { by: 'label', name: 'Quantity' }, value: '' }]);
  save(companion, 'Guests cannot read orders.', { format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Deny guests', url: 'http://127.0.0.1:4321/orders', method: 'GET', status: 403 } });
  run(companion);
  save(companion);
  const { scenarios } = await matrix();
  assert.deepEqual(new Map(scenarios.map(({ title, status }) => [title, status])),
    new Map([['Deny guests', 'not run'], ['Browser companion', 'lint blocker']]));
});

test('dependencies show which saved scenarios reach each indexed entity', async t => {
  const { save, link, declare, matrix } = workspace(t);
  const key = save(saved);
  const [read, write]: GraphEntity[] = ['GET /orders', 'POST /orders'].map(key => ({ kind: 'api_endpoint', key }));
  declare('openapi.yaml', [read, write]);
  await link({ kind: 'scenario', key }, read);
  await link({ kind: 'scenario', key: 'project/deleted' }, write);
  assert.deepEqual((await matrix()).dependencies, [{ ...read, scenarios: [key] }, { ...write, scenarios: [] }]);
});

test('duplicates have the same checks under another title, within one place they are saved', async t => {
  const { store, save, matrix } = workspace(t);
  const api = (title: string, status: number) => ({ format: 'casewright-scenario/v1', kind: 'api',
    payload: { title, url: 'http://127.0.0.1:4321/orders', method: 'GET', status } });
  const first = save(saved, 'Orders can be saved.');
  const recorded = validatePlan({ ...saved, title: 'Copy', steps: [{ ...saved.steps[0],
    provenance: { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', environment: 'http://127.0.0.1:4321', action: 'visible', target: 'status', targetId: 1 } }] });
  const copy = save(recorded);
  save({ ...saved, url: 'http://127.0.0.1:4321/accounts' });
  const [read, readAgain] = [save(titled('Read'), '', api('Read', 200)), save(titled('Read again'), '', api('Read again', 200))];
  save(titled('Refused'), '', api('Refused', 403));
  // Saving an approved test to the library copies it on purpose.
  store.saveKnowledge(saved);

  const { duplicates } = await matrix();
  assert.deepEqual(duplicates, findDuplicateScenarios(store.graph.workflows()));
  assert.deepEqual(new Set(duplicates.map(pair => pair.toSorted().join())),
    new Set([[first, copy], [read, readAgain]].map(pair => pair.toSorted().join())));
});
