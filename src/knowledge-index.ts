import type { DatabaseSync } from 'node:sqlite';

export type IndexDatabase = Pick<DatabaseSync, 'exec' | 'prepare'>;
export type KnowledgeRow = { id: string, version: number, title: string, content: string };
export type IndexEntry = { id: string, version: number, words: Set<string> };

export const currentKnowledge = `SELECT id, version, title, content FROM knowledge AS k
  WHERE version = (SELECT max(version) FROM knowledge WHERE id = k.id)`;

export function knowledgeIndex(db: IndexDatabase) {
  let failed = false;

  // The index only narrows a scan, so no failure here may reach a save or request.
  // After any error the index stays off until the database reopens and backfills it.
  function attempt<T>(work: () => T): T | undefined {
    if (failed) return undefined;
    try {
      return work();
    } catch {
      failed = true;
      return undefined;
    }
  }

  attempt(() => db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_index
    USING fts5(id UNINDEXED, version UNINDEXED, words, tokenize = 'ascii')`));

  function add(entries: IndexEntry[]) {
    const rows = entries.map(({ id, version, words }) => [id, version, [...words].join(' ')]);
    attempt(() => db.prepare(`INSERT INTO knowledge_index (id, version, words)
      SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)`).run(JSON.stringify(rows)));
  }

  // Exclude only versions the index proves unrelated. Returns undefined after an index error, when the caller must scan.
  function candidates(terms: Set<string>) {
    const query = Array.from(terms, term => `"${term}"`).join(' OR ');
    return attempt(() => db.prepare(`${currentKnowledge} AND ((id, version) IN (
        SELECT id, version FROM knowledge_index
        WHERE rowid NOT IN (SELECT rowid FROM knowledge_index WHERE knowledge_index MATCH ?)
      )) IS NOT TRUE ORDER BY rowid DESC`).all(query) as KnowledgeRow[]);
  }

  // Current versions with no entry. Empty after an index error.
  function unindexed() {
    return attempt(() => db.prepare(`${currentKnowledge}
      AND ((id, version) IN (SELECT id, version FROM knowledge_index)) IS NOT TRUE`).all() as KnowledgeRow[]) ?? [];
  }

  return { add, candidates, unindexed };
}
