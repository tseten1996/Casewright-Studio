import type { DatabaseSync } from 'node:sqlite';

export type KnowledgeRow = { id: string, version: number, title: string, content: string };
export type IndexEntry = { id: string, version: number, words: Set<string> };

export const currentKnowledge = `SELECT id, version, title, content FROM knowledge AS k
  WHERE version = (SELECT max(version) FROM knowledge WHERE id = k.id)`;

export function knowledgeIndex(db: DatabaseSync) {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_index
    USING fts5(id UNINDEXED, version UNINDEXED, words, tokenize = 'ascii')`);

  function add(entries: IndexEntry[]) {
    const rows = entries.map(({ id, version, words }) => [id, version, [...words].join(' ')]);
    db.prepare(`INSERT INTO knowledge_index (id, version, words)
      SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)`).run(JSON.stringify(rows));
  }

  // Exclude only versions the index proves unrelated, so a version without an entry is still scanned.
  function candidates(terms: Set<string>) {
    const query = Array.from(terms, term => `"${term}"`).join(' OR ');
    return db.prepare(`${currentKnowledge} AND ((id, version) IN (
        SELECT id, version FROM knowledge_index
        WHERE rowid NOT IN (SELECT rowid FROM knowledge_index WHERE knowledge_index MATCH ?)
      )) IS NOT TRUE ORDER BY rowid DESC`).all(query) as KnowledgeRow[];
  }

  return { add, candidates };
}
