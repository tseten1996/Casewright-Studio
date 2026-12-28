import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { metricsStore, metricsTables } from '../src/metrics-store.js';
import { evaluateRag, type RagCase, type RagJudge, verifyCitations } from '../src/rag-eval.js';

const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

const refunds: RagCase = {
  id: 'refunds', question: 'How long do refunds take?',
  evidence: [
    { source: 'refund-policy', quote: 'Refunds take 14 days' },
    { source: 'card-guide', quote: 'the bank adds 3 days' },
  ],
  conflicts: [['Refunds take 14 days', 'Refunds take 30 days']],
};
const shipping: RagCase = {
  id: 'shipping', question: 'What does shipping cost?',
  evidence: [{ source: 'shipping', quote: 'Shipping costs 5 euros' }], conflicts: [],
};
const dataset = {
  format: 'casewright-rag-dataset/v1', name: 'help-center', version: 1,
  sources: [{ id: 'refund-policy', version: 2 }, { id: 'card-guide', version: 1 }, { id: 'shipping', version: 1 }, { id: 'blog', version: 1 }],
  cases: [refunds, shipping],
};
const chunk = (id: string, source: string, text: string, version = 1) => ({ id, source, version, text });
const policy = chunk('policy-1', 'refund-policy', 'Refunds take 14 days after approval.', 2);
const card = chunk('card-1', 'card-guide', 'For card payments, the bank adds 3 days.');
const post = chunk('blog-1', 'blog', 'Our office has a new kitchen.');
const parcel = chunk('ship-1', 'shipping', 'Shipping costs 5 euros for each parcel.');

const variant = (name: string, refund = [policy, card], answer = 'Refunds take 14 days [policy-1].') => ({
  name, cases: [
    { id: 'refunds', retrieved: refund, answer },
    { id: 'shipping', retrieved: [parcel], answer: 'Shipping costs 5 euros [ship-1].' },
  ],
});

const judging = (ask: RagJudge['ask'], maxTokens = 100_000) => ({ k: 2, judge: { ask, maxTokens, maxOutputTokens: 100 } });

test('scores precision at k, recall at k and reciprocal rank against the evidence', async () => {
  const { variants: [{ cases, scores }] } = await evaluateRag(dataset, [variant('base', [post, policy, card])], { k: 2 });
  assert.deepEqual([cases[0].precisionAtK, cases[0].recallAtK, cases[0].reciprocalRank], [0.5, 0.5, 0.5]);
  // A short result list still divides by k.
  assert.deepEqual([cases[1].precisionAtK, cases[1].recallAtK, cases[1].reciprocalRank], [0.5, 1, 1]);
  assert.deepEqual([scores.precisionAtK, scores.recallAtK, scores.mrr], [0.5, 0.75, 0.75]);
});

test('scores zero when nothing relevant was retrieved', async () => {
  const elsewhere = chunk('blog-2', 'blog', 'Refunds take 14 days');
  const longer = chunk('policy-2', 'refund-policy', 'Refunds take 14 days1', 2);
  for (const retrieved of [[], [post], [elsewhere], [longer]]) {
    const { variants: [{ cases: [entry] }] } = await evaluateRag(dataset, [variant('base', retrieved)], { k: 3 });
    assert.deepEqual([entry.precisionAtK, entry.recallAtK, entry.reciprocalRank], [0, 0, 0]);
  }
});

test('compares chunking variants with the first one, in any chunk layout', async () => {
  const whole = chunk('all', 'refund-policy', 'REFUNDS take\n14  days, after approval.', 2);
  const split = [chunk('a', 'refund-policy', 'Refunds take 14', 2), chunk('b', 'refund-policy', 'days after approval.', 2)];
  const variants = [variant('whole', [whole, card]), variant('split', [...split, card])];
  const report = await evaluateRag(dataset, variants, { k: 3 });
  assert.equal(report.variants[0].change, null);
  const { cases: [entry], change } = report.variants[1];
  assert.equal(entry.recallAtK, 0.5);
  near(change.precisionAtK, -1 / 6);
  near(change.recallAtK, -0.25);
  near(change.mrr, (1 / 3 - 1) / 2);
  assert.deepEqual(await evaluateRag(dataset, variants, { k: 3 }), report);
});

test('refuses damaged input without quoting it', async () => {
  const base = variant('base');
  const [refund, ship] = base.cases;
  const run = (data: unknown, variants: unknown, k: unknown = 3) => () => evaluateRag(data, variants, { k });
  const withCase = (change: object) => [{ ...base, cases: [{ ...refund, ...change }, ship] }];
  const withGold = (change: object) => ({ ...dataset, cases: [{ ...refunds, ...change }, shipping] });
  await assert.rejects(run(dataset, [base], 0), /k must be/);
  await assert.rejects(run(dataset, []), /RAG variants/);
  await assert.rejects(run({ ...dataset, private: 1 }, [base]), /^(?!.*private).*RAG dataset/);
  await assert.rejects(run(dataset, [base, base]), /repeats a variant/);
  await assert.rejects(run(dataset, [{ ...base, cases: [refund] }]), /every case once/);
  await assert.rejects(run(dataset, [{ ...base, cases: [refund, refund] }]), /every case once/);
  await assert.rejects(run(dataset, withCase({ retrieved: [policy, policy] })), /repeats a chunk/);
  await assert.rejects(run(dataset, withCase({ answer: 'Use password=hunter2-synthetic' })), /possible secret/);
  await assert.rejects(run({ ...dataset, cases: [refunds, refunds] }, [base]), /repeats a case/);
  await assert.rejects(run({ ...dataset, sources: [...dataset.sources, dataset.sources[0]] }, [base]), /repeats a source/);
  await assert.rejects(run(withGold({ evidence: [] }), [base]), /RAG dataset cases\.0\.evidence/);
  // Without a word, a quote would match every chunk.
  await assert.rejects(run(withGold({ evidence: [{ source: 'blog', quote: '...' }] }), [base]), /needs a word/);
  await assert.rejects(run(withGold({ evidence: [{ source: 'gone', quote: 'text' }] }), [base]), /unknown source/);
});

test('maps each sentence to its cited chunks and flags bad citations', () => {
  const answer = `Refunds take 14 days. [policy-1] The bank adds 3 days [card-1]. Refunds take 30 days [policy-1].
    We refund in cash [cash-9]. Contact support.`;
  assert.deepEqual(verifyCitations(answer, [policy, card]), [
    { supported: true, citations: [{ chunk: 'policy-1', status: 'supported' }] },
    { supported: true, citations: [{ chunk: 'card-1', status: 'supported' }] },
    // Every other word matches, so only the number gives it away.
    { supported: false, citations: [{ chunk: 'policy-1', status: 'unsupported' }] },
    { supported: false, citations: [{ chunk: 'cash-9', status: 'broken' }] },
    { supported: false, citations: [] },
  ]);
});

test('checks a citation against the claim beside it', () => {
  const statuses = (answer: string) => verifyCitations(answer, [policy, card, post])
    .map(sentence => sentence.citations.map(citation => citation.status));
  assert.deepEqual(statuses('Refunds take 14 days [policy-1], and the bank adds 3 days [card-1].'), [['supported', 'supported']]);
  assert.deepEqual(statuses('Refunds take 14 days [card-1], and the bank adds 3 days [policy-1].'), [['unsupported', 'unsupported']]);
  assert.deepEqual(statuses('Refunds take 14 days [policy-1][blog-1].'), [['supported', 'unsupported']]);
  assert.deepEqual(statuses('[policy-1] Refunds take 14 days.'), [['supported']]);
  // Text after the last citation belongs to that citation.
  assert.deepEqual(statuses('Refunds take 14 days [policy-1], or 60 for cards.'), [['unsupported']]);
  // Short words such as "is" and "the" match any chunk.
  assert.deepEqual(statuses('The shop has a sale [blog-1].'), [['unsupported']]);
});

test('splits answers into sentences without losing a citation', () => {
  const count = (answer: string) => verifyCitations(answer, [policy]).map(sentence => sentence.citations.length);
  assert.deepEqual(count('1. Refunds take 14 days [policy-1]\n2. Refunds take 14 days.\n[policy-1]'), [1, 1]);
  assert.deepEqual(count('Refunds take 1.5 days, e.g. for cards [policy-1]!'), [1]);
  assert.deepEqual(count('He said "refunds take 14 days." [policy-1] Then he left.'), [1, 0]);
  assert.deepEqual(count('See [policy-1](https://example.com) and [the note].'), [0]);
  assert.deepEqual(count('[policy-1]'), [1]);
  assert.deepEqual(count(' ...\n'), []);
  const started = performance.now();
  for (const hostile of [' ', '[', '.', '[a]', '. [a', '"', '1.\n', '1. [a] ', '1. x\n', '[a] ', '[a],', ', ', '. [a], X ', '-'])
    verifyCitations(hostile.repeat(20_000 / hostile.length), [policy]);
  assert.ok(performance.now() - started < 2000);
});

test('keeps an uncited sentence apart from any group of citations before it', async () => {
  const [a, b] = ['a', 'b'].map(id => chunk(id, 'refund-policy', 'Refunds take 14 days', 2));
  const many = Array.from({ length: 12 }, () => '[a]').join(' ');
  for (const group of ['[a] [b]', '[a], [b]', '[a],[b]', '[a]; [b]', '[a][b],', many]) {
    const sent: string[][] = [];
    const { variants: [{ scores }] } = await evaluateRag({ ...dataset, cases: [refunds] },
      [{ name: 'base', cases: [{ id: 'refunds', retrieved: [a, b], answer: `Refunds take 14 days. ${group} Shipping is free.` }] }],
      judging(async ({ input }) => { sent.push(JSON.parse(input).sentences); return { supported: [true, false], tokens: 1 }; }));
    assert.deepEqual([scores.citationSupport, scores.uncitedSentences, scores.groundedness, sent[0].length], [0.5, 1, 0.5, 2], group);
  }
  assert.deepEqual(verifyCitations('Refunds take 14 days.\n[a], [b]\nShipping is free.', [a, b]).map(entry => entry.supported), [true, false]);
});

test('keeps an answer that is only a number', async () => {
  const run = async (answer: string) => {
    let sent: string[];
    const { variants: [{ scores }] } = await evaluateRag({ ...dataset, cases: [refunds] },
      [{ name: 'base', cases: [{ id: 'refunds', retrieved: [chunk('a', 'refund-policy', 'Refunds take 14 days.', 2)], answer }] }],
      judging(async ({ input }) => { sent = JSON.parse(input).sentences; return { supported: sent.map(() => true), tokens: 1 }; }));
    return [scores.citationSupport, sent];
  };
  assert.deepEqual(await run('14 [a].'), [1, ['14 [a].']]);
  assert.deepEqual(await run('14. [a]'), [1, ['14. [a]']]);
  assert.deepEqual(await run('30. [a]'), [0, ['30. [a]']]);
  assert.deepEqual(await run('1. [a], [a]'), [0, ['1. [a], [a]']]);
  assert.deepEqual(await run('14. '), [0, ['14.']]);
  // Only 1 or the next number in order starts a list item.
  assert.deepEqual(await run('14. [a] Shipping is free.'), [0.5, ['14. [a]', 'Shipping is free.']]);
  assert.deepEqual(await run('1. [a] Refunds take 14 days.\n2. Refunds take 30 days [a].\n1) Shipping is free.'),
    [1 / 3, ['[a] Refunds take 14 days.', 'Refunds take 30 days [a].', 'Shipping is free.']]);
});

test('tells opposite numbers apart in retrieval, citations and conflicts', async () => {
  const run = async (stated: string, retrieved: string) => {
    const statement = `Temperature is ${stated} degrees`;
    const cold = { ...shipping, evidence: [{ source: 'shipping', quote: statement }], conflicts: [[statement, `Temperature is ${retrieved} degrees`]] };
    const chunks = [chunk('t1', 'shipping', `Temperature is ${retrieved} degrees`), chunk('t2', 'blog', statement)];
    const { variants: [{ scores }] } = await evaluateRag({ ...dataset, cases: [cold] },
      [{ name: 'base', cases: [{ id: 'shipping', retrieved: chunks, answer: `${statement} [t1].` }] }], { k: 1 });
    return [scores.precisionAtK, scores.recallAtK, scores.mrr, scores.citationSupport, scores.unsupportedCitations, scores.conflicts];
  };
  for (const [a, b] of [['-10', '10'], ['10', '-10'], ['\u221210', '10'], ['-$10', '$10'], ['-.5', '.5']])
    assert.deepEqual(await run(a, b), [0, 0, 0, 0, 1, 1], `${a} and ${b}`);
  const supported = (answer: string, content: string) => verifyCitations(`${answer} [t].`, [{ id: 't', text: content }])[0].supported;
  assert.ok(supported('Temperature is -10 degrees', 'Temperature is \u221210 degrees'));
  assert.ok(supported('The fee is -$10', 'A fee of $-10 applies'));
  // A hyphen inside a range or a name is not a sign.
  assert.ok(supported('Refunds take 5 to 10 days', 'Refunds take 5-10 days'));
  assert.ok(supported('Refunds take 5 to 10 days', 'Refunds take 5\u201310 days'));
});

test('scores citation support for each variant and counts the problems', async () => {
  const answer = 'Refunds take 14 days [policy-1]. Refunds take 30 days [policy-1]. Paid in cash [cash-9]. Ask us.';
  const report = await evaluateRag(dataset, [variant('good'), variant('bad', undefined, answer), variant('empty', undefined, '')], { k: 2 });
  const [good, bad, empty] = report.variants;
  assert.equal(good.scores.citationSupport, 1);
  assert.deepEqual(bad.cases[0].sentences.map(sentence => sentence.supported), [true, false, false, false]);
  assert.equal(bad.scores.citationSupport, 0.625);
  assert.deepEqual([bad.scores.unsupportedCitations, bad.scores.brokenCitations, bad.scores.uncitedSentences], [1, 1, 1]);
  assert.deepEqual([bad.change.citationSupport, bad.change.brokenCitations], [-0.375, 1]);
  assert.equal(empty.scores.citationSupport, 0.5);
});

test('flags chunks from an old version or a removed source as stale', async () => {
  const old = chunk('policy-old', 'refund-policy', 'Refunds take 30 days.', 1);
  const removed = chunk('faq-1', 'faq', 'Ask the front desk.');
  const { variants: [{ cases, scores }] } = await evaluateRag(dataset, [variant('base', [old, removed, card])], { k: 1 });
  assert.deepEqual(cases[0].stale, ['policy-old', 'faq-1']);
  assert.deepEqual(cases[1].stale, []);
  assert.equal(scores.staleChunks, 2);
});

test('flags contradictory statements and mixed versions of one source', async () => {
  const claim = chunk('blog-2', 'blog', 'We heard that refunds take 30 days.');
  const old = chunk('policy-old', 'refund-policy', 'Ask the front desk.', 1);
  const conflicts = async (retrieved: typeof policy[]) => {
    const { variants: [{ cases, scores }] } = await evaluateRag(dataset, [variant('base', retrieved)], { k: 1 });
    assert.equal(scores.conflicts, cases[0].conflicts.length);
    return cases[0].conflicts;
  };
  assert.deepEqual(await conflicts([card, claim, policy]), [{ kind: 'statements', chunks: ['blog-2', 'policy-1'] }]);
  assert.deepEqual(await conflicts([policy, old]), [{ kind: 'versions', chunks: ['policy-1', 'policy-old'] }]);
  assert.deepEqual(await conflicts([policy, { ...policy, id: 'policy-2' }, card]), []);
  // One statement inside another would always match both.
  await assert.rejects(evaluateRag({ ...dataset, cases: [{ ...refunds, conflicts: [['take 14 days', 'Refunds take 14 days']] }, shipping] },
    [variant('base')], { k: 1 }), /contains another/);
});

test('runs offline and leaves groundedness out unless a judge is passed', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('The evaluator must stay offline.'));
  const report = await evaluateRag(dataset, [variant('a'), variant('b')], { k: 2 });
  assert.equal(report.judge, null);
  assert.deepEqual(report.variants.map(({ scores, change }) => [scores.groundedness, change?.groundedness]), [[null, undefined], [null, null]]);
});

test('scores groundedness with a mock judge and compares it across variants', async () => {
  const requests: Parameters<RagJudge['ask']>[0][] = [];
  const answer = 'Refunds take 14 days [policy-1]. Paid in gold.';
  const report = await evaluateRag(dataset, [variant('a'), variant('b', undefined, answer), variant('c', undefined, '')], judging(async request => {
    requests.push(request);
    const { sentences } = JSON.parse(request.input) as { sentences: string[] };
    return { supported: sentences.map(sentence => !sentence.includes('gold')), tokens: 50 };
  }));
  assert.deepEqual(report.variants.map(({ scores }) => scores.groundedness), [1, 0.75, 0.5]);
  assert.equal(report.variants[1].change.groundedness, -0.25);
  // The empty answer needs no call.
  assert.deepEqual(report.judge, { status: 'complete', tokens: 250 });
  assert.equal(requests.length, 5);
  assert.equal(requests[0].maxOutputTokens, 100);
  assert.deepEqual(JSON.parse(requests[0].input), {
    question: refunds.question, chunks: [policy.text, card.text], sentences: ['Refunds take 14 days [policy-1].'],
  });
});

test('never calls the judge when the next request could exceed the budget', async () => {
  let calls = 0;
  const ask = async () => { calls++; return { supported: [true], tokens: 900 }; };
  const offline = await evaluateRag(dataset, [variant('a')], { k: 2 });

  const refused = await evaluateRag(dataset, [variant('a')], judging(ask, 50));
  assert.equal(calls, 0);
  assert.deepEqual(refused.judge, { status: 'budget-exceeded', tokens: 0 });
  // The offline results survive.
  assert.deepEqual(refused.variants, offline.variants);

  const stopped = await evaluateRag(dataset, [variant('a'), variant('b')], judging(ask, 1400));
  assert.equal(calls, 1);
  assert.deepEqual(stopped.judge, { status: 'budget-exceeded', tokens: 900 });
  // A partly judged variant has no score.
  assert.deepEqual(stopped.variants.map(({ scores }) => scores.groundedness), [null, null]);
});

test('reports an overspent budget even when the last call caused it', async () => {
  const report = await evaluateRag(dataset, [variant('a')], judging(async () => ({ supported: [true], tokens: 3000 }), 5000));
  assert.deepEqual(report.judge, { status: 'budget-exceeded', tokens: 6000 });
  assert.equal(report.variants[0].scores.groundedness, null);
});

test('stops at the first bad judge reply and counts the reserved tokens', async () => {
  for (const reply of [null, { supported: [], tokens: 1 }, { supported: [true] }, { supported: ['yes'], tokens: 1 }, { supported: [true], tokens: -1 }, new Error('private')]) {
    let calls = 0;
    const report = await evaluateRag(dataset, [variant('a')], judging(async () => {
      calls++;
      if (reply instanceof Error) throw reply;
      return reply;
    }));
    assert.equal(calls, 1);
    assert.equal(report.judge.status, 'failed');
    assert.ok(report.judge.tokens > 100);
    assert.equal(report.variants[0].scores.groundedness, null);
    assert.doesNotMatch(JSON.stringify(report), /private/);
  }
});

test('reports a judge that throws before it returns a promise', async () => {
  const report = await evaluateRag(dataset, [variant('a')], judging(() => { throw new Error('private'); }));
  assert.equal(report.judge.status, 'failed');
});

test('refuses a judge without a budget and stops when cancelled', async () => {
  const ask = async () => ({ supported: [true], tokens: 1 });
  for (const maxTokens of [undefined, 0, Infinity, 1.5])
    await assert.rejects(evaluateRag(dataset, [variant('a')], { k: 2, judge: { ask, maxTokens, maxOutputTokens: 100 } }), /RAG judge maxTokens/);
  const controller = new AbortController();
  const cancelled = evaluateRag(dataset, [variant('a')], {
    ...judging(async () => { controller.abort(); throw new Error('stopped'); }), signal: controller.signal,
  });
  await assert.rejects(cancelled, { name: 'AbortError' });
});

function openMetrics(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  metricsTables(db);
  return { db, metrics: metricsStore(db) };
}

test('stores the scores of a run without its cases, chunks or text', async t => {
  const { db, metrics } = openMetrics(t);
  const report = await evaluateRag(dataset, [variant('a'), variant('b', [post])], judging(async () => ({ supported: [true], tokens: 10 })));
  metrics.recordRag(report);
  const [{ created, summary }] = metrics.ragSeries();
  assert.equal(new Date(created).toISOString(), created);
  const { variants, ...run } = report;
  assert.deepEqual(summary, { ...run, variants: variants.map(({ name, scores }) => ({ name, scores })) });
  assert.doesNotMatch(String(db.prepare('SELECT summary FROM rag_runs').get().summary), /policy-1|refunds|Refunds/);
});

test('the store skips damaged RAG rows and keeps the newest 500', async t => {
  const { db, metrics } = openMetrics(t);
  const report = await evaluateRag(dataset, [variant('a')], { k: 2 });
  assert.throws(() => metrics.recordRag({ ...report, k: 11 }), /RAG summary k/);
  for (let i = 0; i <= 500; i++) metrics.recordRag(report);
  assert.equal(metrics.ragSeries().length, 200);
  assert.equal(metrics.ragSeries(501).length, 500);
  db.exec(`UPDATE rag_runs SET summary = 'invalid' WHERE id = 501;
    UPDATE rag_runs SET summary = json_set(summary, '$.answer', 'private') WHERE id = 500;
    UPDATE rag_runs SET created = 'private' WHERE id = 499;`);
  assert.equal(metrics.ragSeries(501).length, 497);
});
