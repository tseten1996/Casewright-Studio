import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { type evaluateClassification, validateClassificationReport } from './classification-eval.js';
import type { EvalReport } from './eval.js';
import { runSummary } from './inbox.js';
import { type RagReport, summarizeRag, validateRagSummary } from './rag-eval.js';

export function metricsTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS eval_runs (
    id INTEGER PRIMARY KEY, created TEXT NOT NULL, target TEXT NOT NULL, faulty INTEGER NOT NULL,
    k INTEGER NOT NULL, passes INTEGER NOT NULL, failures INTEGER NOT NULL, pass_rate REAL NOT NULL,
    pass_at_k INTEGER NOT NULL, flaky INTEGER NOT NULL, all_passed INTEGER NOT NULL,
    cancelled INTEGER NOT NULL, median_ms REAL, causes TEXT NOT NULL, plan_digest TEXT NOT NULL,
    workflow_id TEXT, workflow_version INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS run_events (
    id INTEGER PRIMARY KEY, created TEXT NOT NULL, kind TEXT NOT NULL, browser TEXT,
    passed INTEGER NOT NULL, cause TEXT, failed_step INTEGER, duration_ms REAL, plan_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS classification_runs (
    id INTEGER PRIMARY KEY, created TEXT NOT NULL, passed INTEGER, report TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS rag_runs (
    id INTEGER PRIMARY KEY, created TEXT NOT NULL, summary TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS k6_runs (
    id INTEGER PRIMARY KEY, created TEXT NOT NULL, script_digest TEXT NOT NULL,
    p50_ms REAL NOT NULL, p95_ms REAL NOT NULL, p99_ms REAL NOT NULL, error_rate REAL NOT NULL, requests INTEGER NOT NULL
  ) STRICT`);
}

const created = z.iso.datetime({ precision: 3 });
const target = z.enum(['demo', 'local']);
const planDigest = z.string().regex(/^[a-f0-9]{64}$/);
const scriptDigest = planDigest;
const count = z.int().min(0).max(10);
const bit = z.union([z.literal(0), z.literal(1)]).transform(Boolean);

const latencyMs = z.number().nonnegative();
// Defined here because src/load-k6.ts also loads Playwright, which readers of the store do not need.
export const k6SummarySchema = z.strictObject({
  p50Ms: latencyMs, p95Ms: latencyMs, p99Ms: latencyMs, errorRate: z.number().min(0).max(1), requests: z.int().min(1),
}).refine(({ p50Ms, p95Ms, p99Ms }) => p50Ms <= p95Ms && p95Ms <= p99Ms);
export type K6Summary = z.infer<typeof k6SummarySchema>;

function validRows<T>(rows: Record<string, unknown>[], decode: (row: Record<string, unknown>) => T): T[] {
  return rows.flatMap(row => {
    try { return [decode(row)]; }
    catch { return []; } // A damaged row must not expose raw data or hide the other results.
  });
}

export function metricsStore(db: DatabaseSync) {
  // SQLite integers can overflow JS numbers before Zod sees the row.
  function rows(sql: string, ...params: (number | string)[]) {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all(...params).map(row => Object.fromEntries(Object.entries(row).map(
      ([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value],
    )));
  }

  const evaluation = z.object({
    created, target, planDigest, faulty: z.boolean(), k: count.min(1), passes: count, failures: count,
    passRate: z.number().min(0).max(1), passAtK: z.boolean(), flaky: z.boolean(),
    allPassed: z.boolean(), cancelled: z.boolean(), medianMs: z.number().nonnegative().nullable(),
    // Zod records silently drop __proto__. Reject the entire row instead.
    causes: z.preprocess(value => typeof value === 'object' && value && Object.hasOwn(value, '__proto__') ? null : value,
      z.partialRecord(runSummary.shape.cause.unwrap(), count.min(1))),
    workflowId: z.uuid().nullable(), workflowVersion: z.int().positive().nullable(),
  }).refine(row => (row.workflowId === null) === (row.workflowVersion === null));

  const event = runSummary.extend({ created, kind: target, planDigest });

  const decodeRun = (r: Record<string, unknown>) => event.parse({
    created: r.created, kind: r.kind, browser: r.browser ?? undefined, passed: bit.parse(r.passed),
    cause: r.cause ?? undefined, failedStep: r.failed_step ?? undefined,
    durationMs: r.duration_ms ?? undefined, planDigest: r.plan_digest,
  });

  const decodeEval = (r: Record<string, unknown>) => evaluation.parse({
    ...r, faulty: bit.parse(r.faulty), passRate: r.pass_rate, passAtK: bit.parse(r.pass_at_k),
    flaky: bit.parse(r.flaky), allPassed: bit.parse(r.all_passed), cancelled: bit.parse(r.cancelled),
    medianMs: r.median_ms, causes: JSON.parse(String(r.causes)), planDigest: r.plan_digest,
    workflowId: r.workflow_id, workflowVersion: r.workflow_version,
  });

  const decodeClassification = (r: Record<string, unknown>) => ({
    created: created.parse(r.created), passed: bit.nullable().parse(r.passed),
    report: validateClassificationReport(JSON.parse(String(r.report)), 'Saved report'),
  });

  const decodeRag = (r: Record<string, unknown>) => ({
    created: created.parse(r.created), summary: validateRagSummary(JSON.parse(String(r.summary))),
  });

  const decodeK6 = (r: Record<string, unknown>) => ({
    created: created.parse(r.created), scriptDigest: scriptDigest.parse(r.script_digest),
    summary: k6SummarySchema.parse({
      p50Ms: r.p50_ms, p95Ms: r.p95_ms, p99Ms: r.p99_ms, errorRate: r.error_rate, requests: r.requests,
    }),
  });

  function prune() {
    db.exec(`DELETE FROM eval_runs WHERE id < (SELECT id FROM eval_runs ORDER BY id DESC LIMIT 1 OFFSET 499);
      DELETE FROM run_events WHERE id < (SELECT id FROM run_events ORDER BY id DESC LIMIT 1 OFFSET 1999);
      DELETE FROM classification_runs WHERE id < (SELECT id FROM classification_runs ORDER BY id DESC LIMIT 1 OFFSET 499);
      DELETE FROM rag_runs WHERE id < (SELECT id FROM rag_runs ORDER BY id DESC LIMIT 1 OFFSET 499);
      DELETE FROM k6_runs WHERE id < (SELECT id FROM k6_runs ORDER BY id DESC LIMIT 1 OFFSET 499);`);
  }

  function insert(write: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      write();
      prune();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    prune,
    repairSummary() {
      const group = z.object({
        kind: z.enum(['repair', 'check']), provider: z.enum(['mock', 'memory', 'openai', 'claude', 'copilot']),
        accepted: bit, decision: z.enum(['pending', 'added', 'discarded', 'approved']).nullable(),
        count: z.int().positive(),
      });
      const groups = validRows(rows(`SELECT kind, provider, accepted, decision, count(*) AS count
        FROM agent_history GROUP BY kind, provider, accepted, decision`), row => group.parse(row));
      return { total: groups.reduce((sum, row) => sum + row.count, 0), groups };
    },
    recordRun(summary: unknown, meta: { kind: string; browser: string; planDigest: string }) {
      const r = event.parse({ ...runSummary.parse(summary), ...meta, created: new Date().toISOString() });
      insert(() => db.prepare(`INSERT INTO run_events (created,kind,browser,passed,cause,failed_step,duration_ms,plan_digest)
        VALUES (?,?,?,?,?,?,?,?)`).run(r.created, r.kind, r.browser ?? null, +r.passed, r.cause ?? null,
          r.failedStep ?? null, r.durationMs ?? null, r.planDigest));
    },
    runSeries(limit = 500) {
      return validRows(rows('SELECT * FROM run_events ORDER BY id DESC LIMIT ?', limit), decodeRun);
    },
    recordEval(report: EvalReport, meta: {
      target: string; faulty: boolean; planDigest: string; workflow?: { id: string; version: number };
    }) {
      const r = evaluation.parse({
        ...report, ...meta, created: new Date().toISOString(), causes: report.causes,
        medianMs: report.durationMs?.median ?? null,
        workflowId: meta.workflow?.id ?? null, workflowVersion: meta.workflow?.version ?? null,
      });
      insert(() => db.prepare(`INSERT INTO eval_runs (created,target,faulty,k,passes,failures,pass_rate,pass_at_k,
        flaky,all_passed,cancelled,median_ms,causes,plan_digest,workflow_id,workflow_version)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(r.created, r.target, +r.faulty, r.k, r.passes,
          r.failures, r.passRate, +r.passAtK, +r.flaky, +r.allPassed, +r.cancelled, r.medianMs,
          JSON.stringify(r.causes), r.planDigest, r.workflowId, r.workflowVersion));
    },
    evalSeries(limit = 200) {
      return validRows(rows('SELECT * FROM eval_runs ORDER BY id DESC LIMIT ?', limit), decodeEval);
    },
    recordClassification({ report, comparison }: ReturnType<typeof evaluateClassification>) {
      const valid = validateClassificationReport(report, 'Classification report');
      insert(() => db.prepare('INSERT INTO classification_runs (created,passed,report) VALUES (?,?,?)')
        .run(new Date().toISOString(), comparison && +comparison.passed, JSON.stringify(valid)));
    },
    // Null passed means that the run had no baseline.
    classificationSeries(limit = 200) {
      return validRows(rows('SELECT * FROM classification_runs ORDER BY id DESC LIMIT ?', limit), decodeClassification);
    },
    // Drops the cases, so no chunk id or citation is stored.
    recordRag(report: RagReport) {
      const summary = JSON.stringify(summarizeRag(report));
      insert(() => db.prepare('INSERT INTO rag_runs (created,summary) VALUES (?,?)').run(new Date().toISOString(), summary));
    },
    ragSeries(limit = 200) {
      return validRows(rows('SELECT * FROM rag_runs ORDER BY id DESC LIMIT ?', limit), decodeRag);
    },
    // The digest of the script that ran shows which summaries can be compared.
    recordK6(summary: K6Summary, digest: string) {
      const { p50Ms, p95Ms, p99Ms, errorRate, requests } = k6SummarySchema.parse(summary);
      const script = scriptDigest.parse(digest);
      insert(() => db.prepare(`INSERT INTO k6_runs (created,script_digest,p50_ms,p95_ms,p99_ms,error_rate,requests)
        VALUES (?,?,?,?,?,?,?)`).run(new Date().toISOString(), script, p50Ms, p95Ms, p99Ms, errorRate, requests));
    },
    k6Series(limit = 200) {
      return validRows(rows('SELECT * FROM k6_runs ORDER BY id DESC LIMIT ?', limit), decodeK6);
    },
    // Runs with identical plans share a digest, so they share these results.
    planResults(digest: string) {
      return {
        evaluations: validRows(rows('SELECT * FROM eval_runs WHERE plan_digest = ? ORDER BY id DESC', digest), decodeEval),
        failures: validRows(rows('SELECT * FROM run_events WHERE plan_digest = ? AND passed = 0 ORDER BY id DESC', digest), decodeRun),
      };
    },
  };
}
