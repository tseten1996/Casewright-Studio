import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { checkSecrets } from './blueprint.js';

// Starts with a letter or digit, so a class can never be named __proto__.
const label = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} _./-]{0,63}$/u);
const exampleId = z.string().min(1).max(64);
const classNames = z.array(label).min(2).max(100)
  .refine(names => new Set(names).size === names.length, 'Classification dataset repeats a class.');
const version = z.int().min(1);

const datasetSchema = z.strictObject({
  format: z.literal('casewright-classification-dataset/v1'),
  name: label,
  version,
  classes: classNames,
  examples: z.array(z.strictObject({ id: exampleId, input: z.string().min(1).max(20_000), label })).min(2).max(100_000),
});
export type ClassificationDataset = z.infer<typeof datasetSchema>;

const predictionsSchema = z.array(z.discriminatedUnion('outcome', [
  z.strictObject({ id: exampleId, outcome: z.literal('classified'), label }),
  z.strictObject({ id: exampleId, outcome: z.literal('abstained') }),
  z.strictObject({ id: exampleId, outcome: z.literal('escalated') }),
])).max(100_000);
type Predictions = z.infer<typeof predictionsSchema>;

const cost = z.number().min(0).max(1_000_000_000);
const costsSchema = z.strictObject({
  format: z.literal('casewright-class-costs/v1'),
  classes: z.array(z.strictObject({
    name: label,
    // What it costs to predict each other class for an example of this one.
    errors: z.record(label, cost),
    abstained: cost,
    escalated: cost,
    // Marks a high-cost class: the most that any of its scores may worsen, where 0.05 is five points.
    maxDrop: z.number().min(0).lt(1).optional(),
  })).min(2).max(100),
}).refine(({ classes }) => {
  const gated = classes.filter(row => row.maxDrop !== undefined);
  return gated.length && gated.every(row => Math.max(row.abstained, row.escalated, ...Object.values(row.errors)) > 0);
}, 'Set maxDrop for at least one class, and give each such class an error cost.');
export type ClassCostMatrix = z.infer<typeof costsSchema>;

const rate = z.number().min(0).max(1);
const count = z.int().min(0).max(100_000);

const reportSchema = z.strictObject({
  format: z.literal('casewright-classification-report/v1'),
  dataset: z.strictObject({ name: label, version, digest: z.string().regex(/^[a-f0-9]{64}$/) }),
  total: count.min(1),
  // One row per actual class. The columns are the predicted classes, then abstained and escalated.
  confusion: z.array(z.array(count).max(102)).max(100),
  classes: z.array(z.strictObject({
    name: label, support: count.min(1), precision: rate, recall: rate, f1: rate,
    // The cost as a share of the worst possible cost, so lower is better.
    costScore: rate,
  })).min(2).max(100),
  accuracy: rate, macroF1: rate, microF1: rate, costWeightedF1: rate,
  abstentionRate: rate, escalationRate: rate,
  totalCost: z.number().min(0), costScore: rate,
});
export type ClassificationReport = z.infer<typeof reportSchema>;

function parse<T>(schema: z.ZodType<T>, input: unknown, subject: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  if (issue.code === 'custom') throw new Error(issue.message);
  // Zod can quote unknown keys, so name only the path. The keys under errors come from the caller, so stop there.
  const errors = issue.path.indexOf('errors');
  const path = errors < 0 ? issue.path : issue.path.slice(0, errors + 1);
  throw new Error(`${[subject, path.join('.')].filter(Boolean).join(' ')} is missing, unsupported or has an unknown field.`);
}

function validateDataset(input: unknown): ClassificationDataset {
  const dataset = parse(datasetSchema, input, 'Classification dataset');
  checkSecrets(dataset);
  const { classes, examples } = dataset;
  const used = new Set(examples.map(example => example.label));
  if ([...used].some(name => !classes.includes(name))) throw new Error('Classification dataset labels an example with an unknown class.');
  // A class without examples would score zero in every run, so it could never regress.
  if (used.size !== classes.length) throw new Error('Every class needs an example in the classification dataset.');
  if (new Set(examples.map(example => example.id)).size !== examples.length)
    throw new Error('Classification dataset repeats an example id.');
  return dataset;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const ratio = (part: number, whole: number) => whole ? part / whole : 0;

function countOutcomes({ classes, examples }: ClassificationDataset, predictions: Predictions): number[][] {
  const answers = new Map(predictions.map(prediction => [prediction.id, prediction]));
  if (predictions.length !== examples.length || examples.some(({ id }) => !answers.has(id)))
    throw new Error('Predictions must answer every example once.');
  const column = new Map(classes.map((name, i) => [name, i]));
  const confusion = classes.map(() => Array<number>(classes.length + 2).fill(0));
  for (const { id, label: actual } of examples) {
    const answer = answers.get(id);
    const predicted = answer.outcome === 'classified' ? column.get(answer.label)
      : classes.length + (answer.outcome === 'abstained' ? 0 : 1);
    if (predicted === undefined) throw new Error('Predictions name an unknown class.');
    confusion[column.get(actual)][predicted]++;
  }
  return confusion;
}

// Lines the costs up with the confusion matrix.
function costTable({ classes }: ClassCostMatrix, names: string[]): number[][] {
  return names.map(name => {
    const row = classes.find(entry => entry.name === name);
    const priced = row && classes.length === names.length && Object.keys(row.errors).length === names.length - 1 &&
      names.every(other => Object.hasOwn(row.errors, other) === (other !== name));
    if (!priced) throw new Error('The cost matrix must price every other class for each dataset class.');
    return [...names.map(other => other === name ? 0 : row.errors[other]), row.abstained, row.escalated];
  });
}

function measure(names: string[], confusion: number[][], costs: number[][]) {
  const size = names.length;
  const column = (i: number) => sum(confusion.map(row => row[i]));
  const worst = costs.map(row => Math.max(...row));
  const spent = confusion.map((row, i) => sum(row.map((outcomes, j) => outcomes * costs[i][j])));
  const classes = names.map((name, i) => {
    const support = sum(confusion[i]);
    const correct = confusion[i][i];
    return {
      name, support,
      precision: ratio(correct, column(i)),
      recall: ratio(correct, support),
      f1: ratio(2 * correct, column(i) + support),
      // Adding fractional costs can round to just over the maximum.
      costScore: Math.min(1, ratio(spent[i], support * worst[i])),
    };
  });
  const total = sum(classes.map(entry => entry.support));
  const correct = sum(names.map((_, i) => confusion[i][i]));
  const [abstained, escalated] = [column(size), column(size + 1)];
  const totalCost = sum(spent);
  return {
    total, confusion, classes,
    accuracy: correct / total,
    macroF1: sum(classes.map(entry => entry.f1)) / size,
    // Differs from accuracy only when some examples were left unclassified.
    microF1: ratio(2 * correct, total - abstained - escalated + total),
    // Weighted by the worst cost and not by support, so a rare expensive class still counts.
    costWeightedF1: ratio(sum(classes.map((entry, i) => entry.f1 * worst[i])), sum(worst)),
    abstentionRate: abstained / total,
    escalationRate: escalated / total,
    totalCost,
    costScore: Math.min(1, ratio(totalCost, sum(classes.map((entry, i) => entry.support * worst[i])))),
  };
}

export function validateClassificationReport(input: unknown, subject: string): ClassificationReport {
  const report = parse(reportSchema, input, subject);
  const { classes, confusion, total } = report;
  const consistent = confusion.length === classes.length && new Set(classes.map(entry => entry.name)).size === classes.length &&
    confusion.every((row, i) => row.length === classes.length + 2 && sum(row) === classes[i].support) &&
    sum(classes.map(entry => entry.support)) === total;
  if (!consistent) throw new Error(`${subject} has a confusion matrix that does not match its classes.`);
  return report;
}

const gatedMetrics = ['precision', 'recall', 'f1', 'costScore'] as const;

/** Compares two saved reports under the current costs. A high-cost class that worsens past its maxDrop fails the candidate. */
export function compareClassificationBaselines(baselineInput: unknown, candidateInput: unknown, costsInput: unknown) {
  const baseline = validateClassificationReport(baselineInput, 'Baseline report');
  const candidate = validateClassificationReport(candidateInput, 'Candidate report');
  const costs = parse(costsSchema, costsInput, 'Cost matrix');
  const names = candidate.classes.map(entry => entry.name);
  const sameClasses = baseline.classes.length === names.length &&
    baseline.classes.every(({ name, support }, i) => name === names[i] && support === candidate.classes[i].support);
  if (!isDeepStrictEqual(baseline.dataset, candidate.dataset) || !sameClasses)
    throw new Error('Compare reports of the same dataset version. Evaluate the baseline again on this one.');

  // The saved scores may be edited or use older costs, so derive them again from the counts.
  const table = costTable(costs, names);
  const before = measure(names, baseline.confusion, table);
  const after = measure(names, candidate.confusion, table);
  const regressions = names.flatMap((name, i) => {
    const { maxDrop } = costs.classes.find(entry => entry.name === name);
    if (maxDrop === undefined) return [];
    return gatedMetrics.map(metric => {
      const [from, to] = [before.classes[i][metric], after.classes[i][metric]];
      return { class: name, metric, baseline: from, candidate: to, drop: metric === 'costScore' ? to - from : from - to, maxDrop };
    }).filter(entry => {
      // Covers only floating-point rounding, so a drop of exactly the threshold passes and any real excess fails.
      const rounding = 16 * Number.EPSILON * Math.max(entry.baseline, entry.candidate);
      return entry.drop - maxDrop > rounding;
    });
  });
  return { passed: !regressions.length, accuracyChange: after.accuracy - before.accuracy, regressions };
}

export function evaluateClassification(datasetInput: unknown, predictionsInput: unknown, costsInput: unknown, baseline?: unknown) {
  const dataset = validateDataset(datasetInput);
  const predictions = parse(predictionsSchema, predictionsInput, 'Predictions');
  const costs = parse(costsSchema, costsInput, 'Cost matrix');
  const { name, version, classes } = dataset;
  // Validation rebuilds each object in schema order, so key order cannot change the digest.
  const digest = createHash('sha256').update(JSON.stringify(dataset)).digest('hex');
  const report: ClassificationReport = {
    format: 'casewright-classification-report/v1',
    dataset: { name, version, digest },
    ...measure(classes, countOutcomes(dataset, predictions), costTable(costs, classes)),
  };
  return { report, comparison: baseline === undefined ? null : compareClassificationBaselines(baseline, report, costs) };
}
