import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import plan from '../examples/sample.json' with { type: 'json' };
import type { IndexDatabase } from '../src/knowledge-index.js';
import { openProjects } from '../src/projects.js';

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'casewright-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'projects.sqlite');
}

type Fault = 'missing module' | 'failed write' | 'failed query';

// Fail only index statements, so the rest of the project database keeps working.
function faulty(fault?: Fault) {
  const statements: string[] = [];
  const queries: string[] = [];
  const wrap = (db: DatabaseSync): IndexDatabase => {
    function check(sql: string) {
      statements.push(sql);
      if (fault === 'missing module') throw new Error('no such module: fts5');
      if (fault === 'failed write' && sql.includes('INSERT')) throw new Error('database is locked');
    }
    return {
      exec(sql) {
        check(sql);
        db.exec(sql);
      },
      prepare(sql) {
        check(sql);
        const statement = db.prepare(sql);
        if (!sql.includes('MATCH')) return statement;
        const all = statement.all.bind(statement);
        return Object.assign(statement, {
          all(query: string) {
            queries.push(query);
            if (fault === 'failed query') throw new Error('database disk image is malformed');
            return all(query);
          },
        });
      },
    };
  };
  return { wrap, statements, queries };
}

const modes = [undefined, 'missing module', 'failed write', 'failed query'] as const;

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

const library = [
  ['Invoice review', 'Approve the café order'],
  ['Invoice archive', 'Approve the cafe order'],
  ['snake_case export', 'NEAR the warehouse'],
  ['Export OR import', 'NOT a draft'],
  ['請求書 承認', '請求書を確認'],
  ['請求書', 'ＡＢＣ report'],
  ['Test the workflow', ''],
];
const longRequest = Array.from({ length: 200 }, (_, i) => 'w' + i).join(' ') + ' invoice';

for (const fault of modes) {
  test('requests match and rank identically with ' + (fault ? 'a ' + fault : 'a working index'), t => {
    const index = faulty(fault);
    const store = openProjects(':memory:', index.wrap);
    t.after(() => store.close());
    for (const [title, summary] of library)
      store.saveKnowledge(titled(title), undefined, undefined, undefined, summary);

    for (const [request, ...expected] of [
      ['invoice', 'Invoice archive', 'Invoice review'],
      ['INVOICE review', 'Invoice review', 'Invoice archive'],
      ['café', 'Invoice review'],
      ['cafe\u0301', 'Invoice review'],
      ['cafe', 'Invoice archive'],
      ['snake', 'snake_case export'],
      ['case_export', 'snake_case export', 'Export OR import'],
      ['exp'],
      ['approv'],
      ['near', 'snake_case export'],
      ['NEAR NOT draft', 'Export OR import', 'snake_case export'],
      ['請求書', '請求書', '請求書 承認'],
      ['承認', '請求書 承認'],
      ['請求'],
      ['abc', '請求書'],
      ['test the workflow'],
      ['words:invoice', 'Invoice archive', 'Invoice review'],
      ['"invoice" AND archive*', 'Invoice archive', 'Invoice review'],
      ['NEAR(invoice archive, 2) NOT {id}: ^review', 'Invoice archive', 'Invoice review', 'Export OR import', 'snake_case export'],
      ["'; DROP TABLE knowledge_index; --"],
      ['"" ( ) * ^ : + - {}'],
      [longRequest, 'Invoice archive', 'Invoice review'],
    ]) {
      const result = store.submitRequest(request);
      assert.deepEqual(result.matches.map(match => match.title), expected, request);
      assert.equal(result.skipped, undefined);
    }
    assert.ok(index.queries.every(query => /^"[\p{L}\p{N}]+"(?: OR "[\p{L}\p{N}]+")*$/u.test(query)));
  });

  test('updates and drafts use the latest version with ' + (fault ? 'a ' + fault : 'a working index'), t => {
    const store = openProjects(':memory:', faulty(fault).wrap);
    t.after(() => store.close());
    const first = store.saveKnowledge(titled('Invoice review'));
    const next = store.saveKnowledge(titled('Receipt review'), first.id);
    assert.deepEqual(store.submitRequest('invoice').matches, []);
    assert.deepEqual(store.submitRequest('receipt').matches, [{ ...next, title: 'Receipt review' }]);
    assert.throws(() => store.composeDraft('review', [first]), /current matches/);
    assert.deepEqual(store.composeDraft('receipt', [next]), { plan: titled('Receipt review'), sources: [{ ...next }] });
  });
}
