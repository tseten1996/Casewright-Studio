import { createHash } from 'node:crypto';
import { z } from 'zod';
import { checkSecrets } from './blueprint.js';
import { validateK } from './eval.js';

// Letters and digits, with the separators inside a number, so "1.5 days" does not contain "5 days".
function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[.,:]\p{N}+)*/gu) ?? [];
}
const phrase = (text: string) => ` ${words(text).join(' ')} `;

const label = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} _./-]{0,63}$/u);
const sourceId = z.string().min(1).max(64);
const version = z.int().min(1);
const text = z.string().min(1).max(20_000);
const quote = z.string().max(2000).refine(value => words(value).length > 0, 'Every quote in the RAG dataset needs a word.');

const caseSchema = z.strictObject({
  id: label,
  question: text,
  // A chunk is relevant when it comes from the source and holds the quote, so any chunking can be scored.
  evidence: z.array(z.strictObject({ source: sourceId, quote })).min(1).max(50),
  // Each entry lists statements that cannot all be true.
  conflicts: z.array(z.array(quote).min(2).max(10)).max(50),
});
export type RagCase = z.infer<typeof caseSchema>;

const datasetSchema = z.strictObject({
  format: z.literal('casewright-rag-dataset/v1'),
  name: label,
  version,
  // The current version of every source.
  sources: z.array(z.strictObject({ id: sourceId, version })).min(1).max(10_000),
  cases: z.array(caseSchema).min(1).max(1000),
});

const chunkSchema = z.strictObject({
  // Has no space or bracket, so an answer can cite it as [id].
  id: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:#/-]{0,127}$/u),
  source: sourceId, version, text,
});
type Chunk = z.infer<typeof chunkSchema>;

const variantsSchema = z.array(z.strictObject({
  name: label,
  // Every retrieved chunk in rank order, and the answer that the model gave from them.
  cases: z.array(z.strictObject({ id: label, retrieved: z.array(chunkSchema).max(100), answer: z.string().max(20_000) })).max(1000),
})).min(1).max(20);
type Answer = z.infer<typeof variantsSchema>[number]['cases'][number];

function parse<T>(schema: z.ZodType<T>, input: unknown, subject: string): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  if (issue.code === 'custom') throw new Error(issue.message);
  // Zod can quote unknown keys, so name only the path.
  throw new Error(`${[subject, issue.path.join('.')].filter(Boolean).join(' ')} is missing, unsupported or has an unknown field.`);
}

function checkUnique(values: string[], message: string) {
  if (new Set(values).size !== values.length) throw new Error(message);
}

function validateDataset(input: unknown) {
  const dataset = parse(datasetSchema, input, 'RAG dataset');
  checkSecrets(dataset);
  checkUnique(dataset.sources.map(source => source.id), 'The RAG dataset repeats a source.');
  checkUnique(dataset.cases.map(entry => entry.id), 'The RAG dataset repeats a case.');
  const sources = new Set(dataset.sources.map(source => source.id));
  if (dataset.cases.some(entry => entry.evidence.some(({ source }) => !sources.has(source))))
    throw new Error('The RAG dataset has evidence from an unknown source.');
  return dataset;
}

function validateVariants(input: unknown, cases: RagCase[]) {
  const variants = parse(variantsSchema, input, 'RAG variants');
  checkSecrets(variants);
  checkUnique(variants.map(variant => variant.name), 'The RAG run repeats a variant.');
  return variants.map(({ name, cases: answers }) => {
    const byId = new Map(answers.map(answer => [answer.id, answer]));
    if (answers.length !== cases.length || cases.some(({ id }) => !byId.has(id)))
      throw new Error('Each RAG variant must answer every case once.');
    for (const { retrieved } of answers) checkUnique(retrieved.map(chunk => chunk.id), 'A RAG answer repeats a chunk.');
    return { name, answers: cases.map(({ id }) => byId.get(id)) };
  });
}

const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / values.length;

function scoreRetrieval(evidence: RagCase['evidence'], retrieved: Chunk[], k: number) {
  const quotes = evidence.map(entry => ({ source: entry.source, quote: phrase(entry.quote) }));
  const found = retrieved.map(chunk => {
    const content = phrase(chunk.text);
    return quotes.map(entry => entry.source === chunk.source && content.includes(entry.quote));
  });
  const relevant = found.map(matches => matches.includes(true));
  const top = found.slice(0, k);
  return {
    precisionAtK: relevant.slice(0, k).filter(Boolean).length / k,
    recallAtK: quotes.filter((_, i) => top.some(matches => matches[i])).length / quotes.length,
    reciprocalRank: relevant.includes(true) ? 1 / (relevant.indexOf(true) + 1) : 0,
  };
}

function evaluateCase({ id, evidence }: RagCase, { retrieved }: Answer, k: number) {
  return { id, ...scoreRetrieval(evidence, retrieved, k) };
}

function summarize(cases: ReturnType<typeof evaluateCase>[]) {
  return {
    precisionAtK: mean(cases.map(entry => entry.precisionAtK)),
    recallAtK: mean(cases.map(entry => entry.recallAtK)),
    mrr: mean(cases.map(entry => entry.reciprocalRank)),
  };
}
type Scores = ReturnType<typeof summarize>;

function compare(baseline: Scores, scores: Scores) {
  return Object.fromEntries(Object.entries(scores).map(([name, value]) => [name, value - baseline[name as keyof Scores]])) as Scores;
}

/** Scores each chunking or prompt variant on the same cases and compares it with the first one. */
export async function evaluateRag(datasetInput: unknown, variantsInput: unknown, options: { k: unknown }) {
  const k = validateK(options.k);
  const dataset = validateDataset(datasetInput);
  const results = validateVariants(variantsInput, dataset.cases).map(({ name, answers }) => {
    const cases = dataset.cases.map((entry, i) => evaluateCase(entry, answers[i], k));
    return { name, scores: summarize(cases), cases };
  });
  return {
    format: 'casewright-rag-report/v1' as const,
    // Validation rebuilds each object in schema order, so key order cannot change the digest.
    dataset: { name: dataset.name, version: dataset.version, digest: createHash('sha256').update(JSON.stringify(dataset)).digest('hex') },
    k,
    variants: results.map((result, i) => ({ ...result, change: i ? compare(results[0].scores, result.scores) : null })),
  };
}
export type RagReport = Awaited<ReturnType<typeof evaluateRag>>;
