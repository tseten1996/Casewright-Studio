import { DatabaseSync } from 'node:sqlite';
import { metricsTables, metricsStore } from '../src/metrics-store.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openProjects } from '../src/projects.js';
import { runEval } from '../src/eval.js';

const planDigest = 'a'.repeat(64);
const meta = { target: 'demo', faulty: false, planDigest };
const evaluate = () => runEval(2, async i => i === 1 ? { passed: true, durationMs: 4 }
  : { passed: false, durationMs: 6, cause: 'timed out' }, new AbortController().signal);

test('eval metrics retain only scrubbed aggregate fields', async t => {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  const { metrics } = projects;
  const report = await evaluate();
  metrics.recordEval(report, meta);
  const [{ created, ...row }] = metrics.evalSeries();
  assert.equal(new Date(created).toISOString(), created);
  assert.deepEqual(row, { ...meta, k: 2, passes: 1, failures: 1, passRate: 0.5,
    passAtK: true, allPassed: false, flaky: true, cancelled: false, medianMs: 5,
    causes: { 'timed out': 1 }, workflowId: null, workflowVersion: null });
  assert.throws(() => metrics.recordEval(report, { ...meta, planDigest: 'bad' }));
  assert.throws(() => metrics.recordEval({ ...report, causes: { private: 1 } }, meta));
});

const run = { kind: 'local', browser: 'chromium', planDigest };
test('run metrics strip diagnostics and reject unrecognized values', t => {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  const { metrics } = projects;
  const summary = { passed: false, cause: 'timed out', failedStep: 2, durationMs: 9 };
  metrics.recordRun({ ...summary, message: 'private' }, run);
  const [{ created, ...row }] = metrics.runSeries();
  assert.deepEqual(row, { ...run, ...summary });
  assert.throws(() => metrics.recordRun({ ...summary, cause: 'private' }, run));
  assert.throws(() => metrics.recordRun(summary, { ...run, browser: 'private' }));
  assert.throws(() => metrics.recordRun(summary, { ...run, planDigest: 'bad' }));
});

test('inserts retain the newest 500 evals and 2000 runs with smaller default windows', async t => {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  const { metrics } = projects;
  const report = await evaluate();
  for (let i = 0; i <= 500; i++) metrics.recordEval(report, { ...meta, faulty: i === 0 });
  for (let i = 0; i <= 2000; i++) metrics.recordRun({ passed: true, durationMs: i }, run);
  assert.equal(metrics.evalSeries().length, 200);
  assert.equal(metrics.runSeries().length, 500);
  assert.equal(metrics.evalSeries(501).length, 500);
  assert.ok(metrics.evalSeries(501).every(row => !row.faulty));
  assert.equal(metrics.runSeries(2001).length, 2000);
  assert.equal(metrics.runSeries(2001).at(-1).durationMs, 1);
});

test('repair totals omit proposals and unrecognized dimensions', t => {
  const projects = openProjects(':memory:');
  t.after(projects.close);
  const id = projects.history.record('mock', 'repair', { text: 'private' }, true, planDigest);
  projects.history.decide(id, 'added');
  projects.history.record('memory', 'repair', { choice: 0 }, true, planDigest);
  projects.history.record('private', 'repair', null, false, null);
  assert.deepEqual(projects.metrics.repairSummary(), { total: 2, groups: [
    { kind: 'repair', provider: 'memory', accepted: true, decision: 'pending', count: 1 },
    { kind: 'repair', provider: 'mock', accepted: true, decision: 'added', count: 1 },
  ] });
});

test('tampered rows are skipped independently on read', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  metricsTables(db);
  const metrics = metricsStore(db);
  const report = await evaluate();
  for (let i = 0; i < 4; i++) {
    metrics.recordEval(report, meta);
    metrics.recordRun({ passed: true }, run);
  }
  db.exec(`UPDATE eval_runs SET causes = '{"private":1}' WHERE id = 2;
    UPDATE eval_runs SET causes = 'invalid' WHERE id = 3;
    UPDATE eval_runs SET causes = '{"__proto__":1}' WHERE id = 4;
    UPDATE run_events SET cause = 'private' WHERE id = 4;
    UPDATE run_events SET browser = 'private' WHERE id = 2;
    UPDATE run_events SET failed_step = 9223372036854775807 WHERE id = 3;`);
  assert.equal(metrics.evalSeries().length, 1);
  assert.equal(metrics.runSeries().length, 1);
});
