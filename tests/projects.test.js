import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import { openProjects } from '../src/projects.js';

const initial = { plan, requirement: 'No drivers', notes: 'Synthetic' };

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'casewright-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'projects.sqlite');
}

test('saved revisions survive restart, rollback preserves later work and stale tabs cannot write', t => {
  const file = database(t);
  const first = openProjects(file);
  const { id } = first.request('save', initial);
  first.close();
  const db = openProjects(file);
  const other = openProjects(file);
  t.after(() => { db.close(); other.close(); });
  const edit = { ...initial, id, base: 1, requirement: 'Changed', notes: '', plan: { ...plan, title: 'Second' } };
  db.request('save', edit);
  for (const action of ['save', 'restore', 'delete'])
    assert.throws(() => other.request(action, { ...edit, revision: 1 }), { status: 409 });
  assert.throws(() => db.request('restore', { id, base: 2, revision: 9 }));
  const restored = db.request('restore', { id, base: 2, revision: 1 });
  assert.equal(restored.review, 'Draft');
  assert.equal(restored.restoredFrom, 1);
  assert.equal(restored.revision, 3);
  assert.deepEqual(restored.plan, plan);
  assert.equal(restored.notes, initial.notes);
  assert.equal(restored.requirement, initial.requirement);
  assert.equal(db.request('read', { id, revision: 2 }).requirement, 'Changed');
  assert.deepEqual(db.request('history', { id }).revisions.map(r => r.revision), [3, 2, 1]);
  const copy = db.request('save', initial);
  db.request('delete', { id, base: 3 });
  assert.deepEqual(db.request('list').projects.map(p => p.id), [copy.id]);
  assert.throws(() => db.request('read', { id, revision: 1 }), { status: 404 });
  assert.throws(() => db.request('save', { ...edit, base: 3 }), { status: 409 });
});

test('invalid and sensitive snapshots never enter history', t => {
  const db = openProjects(':memory:');
  t.after(db.close);
  for (const patch of [
    { notes: 'a'.repeat(24001) }, { requirement: 'Bearer synthetic' },
    { plan: { ...plan, url: 'https://example.org/reset/token/abc' } },
    { plan: { ...plan, steps: [] } },
    { plan: { ...plan, steps: [
      { action: 'fill', locator: { by: 'label', name: 'Password' }, value: 'synthetic' },
      plan.steps.at(-1),
    ] } },
  ]) assert.throws(() => db.request('save', { ...initial, ...patch }));
  assert.deepEqual(db.request('list').projects, []);
});

test('rejects corrupt stored plans and refuses future schemas without overwriting them', t => {
  const file = database(t);
  const db = openProjects(file);
  const saved = db.request('save', initial);
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("UPDATE revisions SET content = '{}'");
  raw.close();
  const reopened = openProjects(file);
  assert.throws(() => reopened.request('read', saved), /invalid/);
  reopened.close();
  const newer = new DatabaseSync(file);
  newer.exec('PRAGMA user_version = 2');
  assert.throws(() => openProjects(file), /Unsupported/);
  assert.equal(newer.prepare('PRAGMA user_version').get().user_version, 2);
  newer.close();
});
