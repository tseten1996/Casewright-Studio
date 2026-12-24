import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import { openProjects } from '../src/projects.js';

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'casewright-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'projects.sqlite');
}

const titled = (title: string) => ({ ...plan, title });

test('damaged indexed entries count as skipped only when they match the request', t => {
  const file = database(t);
  const store = openProjects(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); });
  store.saveKnowledge(titled('Invoice review'));
  const receipt = store.saveKnowledge(titled('Receipt review'));
  db.exec("UPDATE knowledge SET content = json_set(content, '$.plan.steps[0].action', 'evaluate') WHERE title = 'Invoice review'");

  assert.deepEqual(store.submitRequest('receipt'),
    { received: true, matches: [{ ...receipt, title: 'Receipt review' }], skipped: undefined });
  assert.deepEqual(store.submitRequest('invoice'), { received: true, matches: [], skipped: 1 });
  assert.throws(() => store.composeDraft('invoice', [{ id: receipt.id, version: 1 }]), /current matches/);
});
