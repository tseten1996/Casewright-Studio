import { createHash } from 'node:crypto';
import { z } from 'zod';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';

type Param = string | number | null;
type Row = Record<string, unknown>;

export interface DbAdapter {
  // Rows must hold JSON values. Stop the query when the signal aborts, if the driver can.
  query(sql: string, params: Param[], signal?: AbortSignal): Promise<Row[]>;
}

export type DbAssertionSpec = {
  name: string;
  sql: string;
  params: Param[];
  // Paths point into { count, rows }.
  assertions: ScenarioAssertion[];
};

// Repeats the approved assertion instead of its diff. A diff can quote values and object keys from rows,
// which can be private in ways that no scrubber recognizes.
type DbAssertionResult = ScenarioAssertion & { passed: boolean };
export type DbCheck = { name: string; passed: boolean; count?: number; results: DbAssertionResult[] };
export type DbAssertionReport = { passed: boolean; message?: string; checks: DbCheck[] };

const maxRows = 1000;

// Hidden and reordering characters could make approved text differ from what a person read.
const text = (max: number) => z.string().max(max)
  .refine(value => value.trim() !== '' && !/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));

const specsSchema = z.array(z.strictObject({
  name: text(160), sql: text(4000),
  params: z.array(z.union([z.string().max(4000), z.number(), z.null()])).max(100),
  assertions: z.array(z.unknown()).min(1),
})).min(1).max(100);

const withoutIdentifiers = (sql: string) => sql.replace(/"[^"]*"/g, ' x ');

function checkSql(field: string, sql: string, confirmDisposableWrites: boolean) {
  const code = withoutIdentifiers(sql);
  // SQLite and PostgreSQL read these characters differently, so refuse them instead of parsing them.
  // A "$" may only number a parameter, because PostgreSQL also quotes text with it.
  if (/["'`[\\;]|--|\/\*|\$(?!\d)/.test(code))
    throw new Error(`${field} must be one statement without comments or text literals. Use parameters for values.`);
  const reads = /^\s*(?:select|with)\b/i.test(code) && !/\b(?:insert|update|delete|merge|into)\b/i.test(code);
  const writes = /^\s*(?:with|insert|replace|update|delete|merge|create|alter|drop|truncate)\b/i.test(code);
  // Callers can pass untyped data, so a value such as "false" must not count as a confirmation.
  if (!reads && !(confirmDisposableWrites === true && writes))
    throw new Error(`${field} must be a read-only SELECT statement.`);
}

export function validateDbAssertions(input: unknown, confirmDisposableWrites = false): DbAssertionSpec[] {
  const result = specsSchema.safeParse(input);
  if (!result.success) {
    // Zod can quote unknown keys, so name only the check.
    const [index] = result.error.issues[0].path;
    const field = typeof index === 'number' ? `dbAssertions[${index}]` : 'dbAssertions';
    throw new Error(`${field} has a missing, unsupported or unknown field.`);
  }
  return result.data.map((spec, i) => {
    const { name, sql, params } = spec;
    checkSecrets({ name, sql, params: params.filter(value => value !== null) }, ['dbAssertions', i]);
    checkSql(`dbAssertions[${i}].sql`, sql, confirmDisposableWrites);
    return { ...spec, assertions: validateAssertions(spec.assertions) };
  });
}

// The scenario digest does not cover these checks, so they need their own stored human approval.
export function dbAssertionsDigest(input: unknown, confirmDisposableWrites = false): string {
  return createHash('sha256').update(JSON.stringify(validateDbAssertions(input, confirmDisposableWrites))).digest('hex');
}

export async function runDbAssertions(input: unknown, adapter: DbAdapter, {
  confirmDisposableWrites, signal, deadline = Infinity,
}: {
  // Set this only after a person confirms that the database is disposable. The built-in adapters stay read-only.
  confirmDisposableWrites?: boolean; signal?: AbortSignal;
  // A performance.now() time after which no query starts. Blocking work can delay the signal past it.
  deadline?: number;
} = {}): Promise<DbAssertionReport> {
  const specs = validateDbAssertions(input, confirmDisposableWrites);
  const checks: DbCheck[] = [];
  let message: string | undefined;
  for (const { name, sql, params, assertions } of specs) {
    if (signal?.aborted || performance.now() >= deadline) break;
    try {
      const rows = await adapter.query(sql, params, signal);
      if (rows.length > maxRows) throw new Error('Too many rows.');
      const results = evaluateAssertions({ count: rows.length, rows }, assertions)
        .map(({ passed }, i) => ({ ...assertions[i], passed }));
      const failed = results.find(result => !result.passed);
      if (failed) message ??= `Database check "${name}" failed at ${failed.path || 'the whole result'}.`;
      checks.push({ name, passed: !failed, count: rows.length, results });
    } catch (error) {
      // Driver messages can quote rows and connection details. A code is safe.
      const code = /^\w+$/.test(error?.code ?? '') ? ` (${error.code})` : '';
      message ??= `Database check "${name}" could not run${code}.`;
      checks.push({ name, passed: false, results: [] });
    }
  }
  const passed = checks.length === specs.length && checks.every(check => check.passed);
  return { passed, ...(message && { message }), checks };
}

export function sqliteReadOnlyAdapter(file: string): DbAdapter {
  return {
    async query(sql, params) {
      // SQLite reads an unbound parameter as NULL, which would make a check for no rows pass.
      const code = withoutIdentifiers(sql);
      if (/[:@$]|\?\d/.test(code) || code.split('?').length - 1 !== params.length)
        throw new Error('Use one "?" for each parameter.');
      // Load SQLite only for a query. Node 22 prints a warning when it loads, which would end up in the output of
      // commands that never use it, such as the CI gate.
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 2000');
        const rows: Row[] = [];
        for (const row of db.prepare(sql).iterate(...params)) {
          // One row past the limit is enough for the caller to refuse the result.
          if (rows.push(row) > maxRows) break;
        }
        return rows;
      } finally {
        db.close();
      }
    },
  };
}

// The part of a connected "pg" Client that the adapter uses.
export interface PostgresClient {
  query(query: string | { text: string; values: Param[]; queryMode: 'extended' }): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
}

// Studio does not bundle a driver. Read the connection string from the environment inside connect.
export function postgresReadOnlyAdapter(connect: () => Promise<PostgresClient>): DbAdapter {
  return {
    async query(sql, params, signal) {
      const client = await connect();
      let closing: Promise<void> | undefined;
      const close = () => closing ??= client.end();
      // The caller awaits the same promise below, so this listener only starts it.
      const stop = () => { close().catch(() => {}); };
      signal?.addEventListener('abort', stop, { once: true });
      try {
        signal?.throwIfAborted();
        await client.query('BEGIN TRANSACTION READ ONLY');
        // The extended protocol refuses more than one statement. Disconnecting rolls back the transaction.
        return (await client.query({ text: sql, values: params, queryMode: 'extended' })).rows;
      } finally {
        signal?.removeEventListener('abort', stop);
        await close();
      }
    },
  };
}
