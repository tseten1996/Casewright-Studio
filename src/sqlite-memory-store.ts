import type { DatabaseSync } from 'node:sqlite';
import {
  approvedRepair, healthQuery, locatorHealth, locatorKey, outcomesInput, repairInput, repairQuery,
  type ApprovedRepair, type LocatorHealth, type MemoryStore,
} from './memory-store.js';

export function memoryTables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS locator_memory (
    id INTEGER PRIMARY KEY, route TEXT NOT NULL, locator_key TEXT NOT NULL, locator TEXT NOT NULL,
    passes INTEGER NOT NULL, failures INTEGER NOT NULL, flips INTEGER NOT NULL,
    last_passed INTEGER NOT NULL, updated TEXT NOT NULL,
    UNIQUE (route, locator_key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS approved_repairs (
    id INTEGER PRIMARY KEY, route TEXT NOT NULL, before_key TEXT NOT NULL, after_key TEXT NOT NULL,
    before_locator TEXT NOT NULL, after_locator TEXT NOT NULL,
    approvals INTEGER NOT NULL, approved TEXT NOT NULL,
    UNIQUE (route, before_key, after_key)
  ) STRICT`);
}

type Row = Record<string, unknown>;

function decodeLocator(text: unknown, key: unknown) {
  const locator = JSON.parse(String(text));
  if (locatorKey(locator) !== key) throw new Error('The stored locator does not match its key.');
  return locator;
}

function decodeHealth(row: Row): LocatorHealth {
  return locatorHealth.parse({
    route: row.route, locator: decodeLocator(row.locator, row.locator_key),
    passes: row.passes, failures: row.failures, flips: row.flips,
    lastPassed: row.last_passed === 0 ? false : row.last_passed === 1 ? true : null, updated: row.updated,
  });
}

function decodeRepair(row: Row): ApprovedRepair {
  return approvedRepair.parse({
    route: row.route, before: decodeLocator(row.before_locator, row.before_key),
    after: decodeLocator(row.after_locator, row.after_key), approvals: row.approvals, approved: row.approved,
  });
}

export function sqliteMemoryStore(db: DatabaseSync): MemoryStore {
  // Count only valid rows toward the limit so a damaged row cannot hide another result.
  function read<T>(decode: (row: Row) => T, limit: number, sql: string, ...params: string[]): T[] {
    const statement = db.prepare(sql);
    // SQLite integers can overflow JS numbers before Zod sees the row.
    statement.setReadBigInts(true);
    const valid: T[] = [];
    for (const row of statement.iterate(...params)) {
      try {
        valid.push(decode(Object.fromEntries(Object.entries(row).map(
          ([key, value]) => [key, typeof value === 'bigint' ? Number(value) : value],
        ))));
      } catch {
        continue; // Never expose raw data from a damaged row.
      }
      if (valid.length === limit) break;
    }
    return valid;
  }

  function write(change: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      change();
      // Each update replaces its row with a new highest ID, so IDs follow update order.
      db.exec(`DELETE FROM locator_memory WHERE id <= (SELECT id FROM locator_memory ORDER BY id DESC LIMIT 1 OFFSET 5000);
        DELETE FROM approved_repairs WHERE id <= (SELECT id FROM approved_repairs ORDER BY id DESC LIMIT 1 OFFSET 1000);`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    async locatorHealth(query) {
      const { route = null, locators, limit } = healthQuery.parse(query);
      const keys = locators ? JSON.stringify(locators.map(locatorKey)) : null;
      return read(decodeHealth, limit, `SELECT * FROM locator_memory
        WHERE route = coalesce(?, route) AND (? IS NULL OR locator_key IN (SELECT value FROM json_each(?)))
        ORDER BY id DESC`, route, keys, keys);
    },
    async approvedRepairs(query) {
      const { route, before } = repairQuery.parse(query);
      return read(decodeRepair, Infinity, `SELECT * FROM approved_repairs
        WHERE route = ? AND before_key = ? ORDER BY id DESC`, route, locatorKey(before));
    },
    async recordOutcomes(run) {
      const { route, outcomes } = outcomesInput.parse(run);
      const updated = new Date().toISOString();
      write(() => {
        for (const { locator, passed } of outcomes) {
          const key = locatorKey(locator);
          const [previous] = read(decodeHealth, 1,
            'SELECT * FROM locator_memory WHERE route = ? AND locator_key = ?', route, key);
          const { passes, failures, flips, lastPassed } = previous ??
            { passes: 0, failures: 0, flips: 0, lastPassed: passed };
          db.prepare(`REPLACE INTO locator_memory
            (route, locator_key, locator, passes, failures, flips, last_passed, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(route, key, JSON.stringify(locator), passes + Number(passed), failures + Number(!passed),
              flips + Number(lastPassed !== passed), Number(passed), updated);
        }
      });
    },
    async recordApprovedRepair(repair) {
      const { route, before, after } = repairInput.parse(repair);
      const keys = [locatorKey(before), locatorKey(after)];
      write(() => {
        const [previous] = read(decodeRepair, 1,
          'SELECT * FROM approved_repairs WHERE route = ? AND before_key = ? AND after_key = ?', route, ...keys);
        db.prepare(`REPLACE INTO approved_repairs
          (route, before_key, after_key, before_locator, after_locator, approvals, approved) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(route, ...keys, JSON.stringify(before), JSON.stringify(after),
            (previous?.approvals ?? 0) + 1, new Date().toISOString());
      });
    },
  };
}
