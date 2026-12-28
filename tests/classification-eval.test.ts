import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { compareClassificationBaselines, evaluateClassification } from '../src/classification-eval.js';
import { metricsStore, metricsTables } from '../src/metrics-store.js';

const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

const dataset = {
  format: 'casewright-classification-dataset/v1', name: 'support-intent', version: 1, classes: ['fraud', 'billing', 'other'],
  examples: [
    { id: 'f1', input: 'I did not make this payment', label: 'fraud' }, { id: 'f2', input: 'Someone used my card', label: 'fraud' },
    { id: 'f3', input: 'Unknown charge', label: 'fraud' }, { id: 'f4', input: 'Stolen account', label: 'fraud' },
    { id: 'b1', input: 'Send my invoice', label: 'billing' }, { id: 'b2', input: 'Change my plan', label: 'billing' },
    { id: 'o1', input: 'Hello', label: 'other' }, { id: 'o2', input: 'Opening hours', label: 'other' },
  ],
};
const costs = {
  format: 'casewright-class-costs/v1',
  classes: [
    { name: 'fraud', errors: { billing: 50, other: 100 }, abstained: 10, escalated: 5, maxDrop: 0.05 },
    { name: 'billing', errors: { fraud: 4, other: 10 }, abstained: 2, escalated: 2 },
    { name: 'other', errors: { fraud: 2, billing: 1 }, abstained: 1, escalated: 2 },
  ],
};
const classified = (id: string, label: string) => ({ id, outcome: 'classified', label });
const predictions = [
  classified('f1', 'fraud'), classified('f2', 'fraud'), classified('f3', 'other'), { id: 'f4', outcome: 'escalated' },
  classified('b1', 'billing'), { id: 'b2', outcome: 'abstained' },
  classified('o1', 'other'), classified('o2', 'fraud'),
];

test('counts every outcome in the confusion matrix and derives the scores from it', () => {
  const { report, comparison } = evaluateClassification(dataset, predictions, costs);
  assert.equal(comparison, null);
  // Rows are actual classes. Columns are predicted classes, then abstained and escalated.
  assert.deepEqual(report.confusion, [[2, 0, 1, 0, 1], [0, 1, 0, 1, 0], [1, 0, 1, 0, 0]]);
  assert.deepEqual([report.total, report.accuracy, report.abstentionRate, report.escalationRate], [8, 0.5, 0.125, 0.125]);

  const [fraud, billing, other] = report.classes;
  assert.deepEqual([fraud.name, fraud.support, fraud.recall], ['fraud', 4, 0.5]);
  near(fraud.precision, 2 / 3);
  near(fraud.f1, 4 / 7);
  near(fraud.costScore, 105 / 400);
  assert.deepEqual([billing.precision, billing.recall], [1, 0.5]);
  near(billing.f1, 2 / 3);
  assert.deepEqual([other.precision, other.recall, other.f1], [0.5, 0.5, 0.5]);

  near(report.macroF1, (4 / 7 + 2 / 3 + 1 / 2) / 3);
  // 4 correct, 2 wrong and 2 without a class.
  near(report.microF1, 8 / 14);
  near(report.costWeightedF1, (100 * 4 / 7 + 10 * 2 / 3 + 2 / 2) / 112);
  assert.equal(report.totalCost, 109);
  near(report.costScore, 109 / 424);
});

test('scores zero, not NaN, for a class that is never predicted', () => {
  const { report } = evaluateClassification(dataset, dataset.examples.map(({ id }) => classified(id, 'other')), costs);
  const [fraud] = report.classes;
  assert.deepEqual([fraud.precision, fraud.recall, fraud.f1, fraud.costScore], [0, 0, 0, 1]);
});

test('the report names the dataset version and copies no example text or ids', () => {
  const { report } = evaluateClassification(dataset, predictions, costs);
  assert.equal(report.dataset.name, 'support-intent');
  assert.equal(report.dataset.version, 1);
  assert.match(report.dataset.digest, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(report), /payment|f1":?\s*"|"o2"/);
  const edited = { ...dataset, examples: dataset.examples.map(example => ({ ...example, input: `${example.input}.` })) };
  assert.notEqual(evaluateClassification(edited, predictions, costs).report.dataset.digest, report.dataset.digest);
});

test('rejects a dataset that is malformed, ambiguous or incomplete', () => {
  const [first, ...rest] = dataset.examples;
  const cases: [object, RegExp][] = [
    [{ format: 'casewright-classification-dataset/v2' }, /dataset format/],
    [{ version: 0 }, /dataset version/],
    [{ note: 'private' }, /^(?!.*private).*unknown field/],
    [{ classes: ['fraud'] }, /dataset classes/],
    [{ classes: ['fraud', 'billing', 'other', 'other'] }, /repeats a class/],
    [{ classes: ['fraud', 'billing', 'other', '__proto__'] }, /dataset classes\.3/],
    [{ classes: [...dataset.classes, 'unused'] }, /every class needs an example/i],
    [{ examples: [{ ...first, label: 'private' }, ...rest] }, /^(?!.*private).*unknown class/],
    [{ examples: [first, ...dataset.examples] }, /repeats an example/],
    [{ examples: [{ ...first, input: 'password: hunter2-synthetic' }, ...rest] }, /possible secret/],
  ];
  for (const [change, message] of cases)
    assert.throws(() => evaluateClassification({ ...dataset, ...change }, predictions, costs), message);
});

test('rejects predictions that do not answer each example once with a known class', () => {
  const message = /answer every example once/;
  for (const input of [predictions.slice(1), [...predictions, predictions[0]], [...predictions.slice(1), classified('x', 'fraud')]])
    assert.throws(() => evaluateClassification(dataset, input, costs), message);
  assert.throws(() => evaluateClassification(dataset, [classified('f1', 'private'), ...predictions.slice(1)], costs), /^(?!.*private).*unknown class/);
  assert.throws(() => evaluateClassification(dataset, [{ id: 'f1', outcome: 'abstained', label: 'fraud' }, ...predictions.slice(1)], costs), /Predictions 0/);
});

test('rejects a cost matrix that leaves an error unpriced or gates nothing', () => {
  const [fraud, billing, other] = costs.classes;
  const cases: [object[], RegExp][] = [
    [[fraud, billing], /price every/],
    [[fraud, billing, billing], /price every/],
    [[{ ...fraud, errors: { billing: 50 } }, billing, other], /price every/],
    [[{ ...fraud, errors: { ...fraud.errors, fraud: 1 } }, billing, other], /price every/],
    [[{ ...fraud, abstained: -1 }, billing, other], /classes\.0\.abstained/],
    [[{ ...fraud, maxDrop: 1 }, billing, other], /classes\.0\.maxDrop/],
    [[{ ...fraud, maxDrop: undefined }, billing, other], /maxDrop for at least one class/],
    [[{ ...fraud, errors: { billing: 0, other: 0 }, abstained: 0, escalated: 0 }, billing, other], /maxDrop.*cost/],
  ];
  for (const [classes, message] of cases) assert.throws(() => evaluateClassification(dataset, predictions, { ...costs, classes }), message);
});

test('a cost matrix error never repeats the supplied class key', () => {
  const [fraud, ...rest] = costs.classes;
  for (const errors of [{ '!private': 1 }, { private: -1 }, { private: 'free' }])
    assert.throws(() => evaluateClassification(dataset, predictions, { ...costs, classes: [{ ...fraud, errors }, ...rest] }),
      /^(?!.*private).*classes\.0\.errors is missing/);
});

// 20 fraud and 80 other examples, of which the first `fraud` and `other` are answered correctly.
const large = {
  format: 'casewright-classification-dataset/v1', name: 'fraud-screen', version: 3, classes: ['fraud', 'other'],
  examples: Array.from({ length: 100 }, (_, i) => ({ id: `e${i}`, input: `Example ${i}`, label: i < 20 ? 'fraud' : 'other' })),
};
const largeCosts = (maxDrop: number) => ({
  format: 'casewright-class-costs/v1',
  classes: [
    { name: 'fraud', errors: { other: 100 }, abstained: 10, escalated: 5, maxDrop },
    { name: 'other', errors: { fraud: 1 }, abstained: 1, escalated: 1 },
  ],
});
const answers = (fraud: number, other: number, miss: object = { outcome: 'classified', label: 'other' }) => large.examples.map(({ id }, i) => {
  if (i < 20) return i < fraud ? classified(id, 'fraud') : { id, ...miss };
  return classified(id, i - 20 < other ? 'other' : 'fraud');
});

test('blocks a high-cost class that drops 10 points while accuracy rises 2 points', () => {
  const costs = largeCosts(0.05);
  const baseline = evaluateClassification(large, answers(18, 72), costs).report;
  const { report, comparison } = evaluateClassification(large, answers(16, 76), costs, JSON.parse(JSON.stringify(baseline)));
  near(report.accuracy - baseline.accuracy, 0.02);
  assert.equal(comparison.passed, false);
  near(comparison.accuracyChange, 0.02);
  const recall = comparison.regressions.find(entry => entry.metric === 'recall');
  assert.deepEqual([recall.class, recall.baseline, recall.candidate, recall.maxDrop], ['fraud', 0.9, 0.8, 0.05]);
  near(recall.drop, 0.1);
});

test('passes a drop of exactly the threshold and any drop in a class without one', () => {
  const costs = largeCosts(0.1);
  // 0.8 - 0.7 is slightly more than 0.1 in floating point.
  const baseline = evaluateClassification(large, answers(16, 80), costs).report;
  assert.deepEqual(evaluateClassification(large, answers(14, 80), costs, baseline).comparison.regressions, []);
  assert.equal(evaluateClassification(large, answers(13, 80), costs, baseline).comparison.passed, false);

  const [fraud, other] = costs.classes;
  const gateOther = { ...costs, classes: [{ ...fraud, maxDrop: undefined }, { ...other, maxDrop: 0.5 }] };
  assert.equal(evaluateClassification(large, answers(10, 80), gateOther, baseline).comparison.passed, true);
});

test('passes exact threshold drops at every size', () => {
  for (let support = 2; support <= 60; support++) {
    const sized = { ...large, examples: large.examples.slice(0, 2).concat(large.examples.slice(20, 20 + support))
      .map((example, i) => ({ ...example, label: i < 2 ? 'fraud' : 'other' })) };
    const run = (missed: number) => sized.examples.map(({ id, label }, i) => i >= 2 && i < 2 + missed ? { id, outcome: 'abstained' } : classified(id, label));
    for (let missed = 1; missed < support; missed++) {
      const costs = { format: 'casewright-class-costs/v1', classes: [
        { name: 'fraud', errors: { other: 1 }, abstained: 1, escalated: 1 },
        { name: 'other', errors: { fraud: 0.3 }, abstained: 0.3, escalated: 0.1, maxDrop: missed / support },
      ] };
      const baseline = evaluateClassification(sized, run(0), costs).report;
      assert.deepEqual(evaluateClassification(sized, run(missed), costs, baseline).comparison.regressions, [], `${missed} of ${support}`);
    }
  }
});

test('blocks a cost increase that is tiny beside the worst cost', () => {
  const many = { ...large, examples: Array.from({ length: 1001 }, (_, i) => ({ id: `e${i}`, input: 'Example', label: i < 1000 ? 'fraud' : 'other' })) };
  const costs = { format: 'casewright-class-costs/v1', classes: [
    { name: 'fraud', errors: { other: 1_000_000 }, abstained: 1, escalated: 0, maxDrop: 0 },
    { name: 'other', errors: { fraud: 1 }, abstained: 1, escalated: 1 },
  ] };
  const run = (outcome: string) => many.examples.map(({ id, label }, i) => i ? classified(id, label) : { id, outcome });
  const baseline = evaluateClassification(many, run('escalated'), costs).report;
  const { comparison } = evaluateClassification(many, run('abstained'), costs, baseline);
  assert.equal(comparison.passed, false);
  assert.deepEqual(comparison.regressions.map(entry => entry.metric), ['costScore']);
  assert.equal(evaluateClassification(many, run('escalated'), costs, baseline).comparison.passed, true);
});

test('blocks a costlier kind of error even when precision, recall and F1 hold', () => {
  const costs = largeCosts(0.05);
  const baseline = evaluateClassification(large, answers(18, 80, { outcome: 'escalated' }), costs).report;
  const { comparison } = evaluateClassification(large, answers(18, 80), costs, baseline);
  assert.deepEqual(comparison.regressions.map(entry => entry.metric), ['costScore']);
  near(comparison.regressions[0].drop, 0.095);
});

test('recomputes the scores of both reports, so an edited score cannot hide a regression', () => {
  const costs = largeCosts(0.05);
  const baseline = evaluateClassification(large, answers(18, 72), costs).report;
  const candidate = evaluateClassification(large, answers(16, 76), costs).report;
  const lowered = { ...baseline, classes: baseline.classes.map(entry => ({ ...entry, precision: 0, recall: 0, f1: 0, costScore: 1 })) };
  assert.equal(compareClassificationBaselines(lowered, candidate, costs).passed, false);
});

test('refuses a baseline that is damaged or from another dataset version', () => {
  const costs = largeCosts(0.05);
  const baseline = evaluateClassification(large, answers(18, 72), costs).report;
  const older = evaluateClassification({ ...large, version: 2 }, answers(18, 72), costs).report;
  const compare = (saved: unknown) => () => evaluateClassification(large, answers(18, 72), costs, saved);
  assert.throws(compare(older), /same dataset version/);
  for (const change of [{ name: 'renamed' }, { version: 4 }, { digest: 'a'.repeat(64) }])
    assert.throws(compare({ ...baseline, dataset: { ...baseline.dataset, ...change } }), /same dataset version/);
  assert.throws(compare({ ...baseline, classes: [...baseline.classes].reverse() }), /confusion matrix/);
  assert.throws(compare({ ...baseline, confusion: [[1, 2]] }), /confusion matrix/);
  assert.throws(compare({ ...baseline, confusion: [[0, 1, 0, 0], [0, 80, 0, 0]] }), /confusion matrix/);
  assert.throws(compare({ ...baseline, classes: [baseline.classes[0], { ...baseline.classes[1], name: 'fraud' }] }), /confusion matrix/);
  assert.throws(compare({ ...baseline, note: 'private' }), /^(?!.*private).*unknown field/);
  assert.throws(compare(null), /Baseline/);
});

function openMetrics(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  metricsTables(db);
  return { db, metrics: metricsStore(db) };
}

test('a saved report can be read back and used as the baseline', t => {
  const { metrics } = openMetrics(t);
  const costs = largeCosts(0.05);
  const first = evaluateClassification(large, answers(18, 72), costs);
  metrics.recordClassification(first);
  const [saved] = metrics.classificationSeries();
  assert.equal(new Date(saved.created).toISOString(), saved.created);
  assert.deepEqual([saved.passed, saved.report], [null, first.report]);

  const second = evaluateClassification(large, answers(16, 76), costs, saved.report);
  metrics.recordClassification(second);
  assert.deepEqual(metrics.classificationSeries().map(row => row.passed), [false, null]);
});

test('the store refuses extra report fields, skips damaged rows and keeps the newest 500', t => {
  const { db, metrics } = openMetrics(t);
  const result = evaluateClassification(dataset, predictions, costs);
  assert.throws(() => metrics.recordClassification({ ...result, report: { ...result.report, input: 'private' } as typeof result.report }), /unknown field/);
  for (let i = 0; i <= 500; i++) metrics.recordClassification(result);
  assert.equal(metrics.classificationSeries().length, 200);
  assert.equal(metrics.classificationSeries(501).length, 500);
  db.exec(`UPDATE classification_runs SET report = 'invalid' WHERE id = 501;
    UPDATE classification_runs SET report = json_set(report, '$.total', 9) WHERE id = 500;
    UPDATE classification_runs SET passed = 2 WHERE id = 499;
    UPDATE classification_runs SET created = 'private' WHERE id = 498;`);
  assert.equal(metrics.classificationSeries(501).length, 496);
});
