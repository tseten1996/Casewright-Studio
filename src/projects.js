import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sensitive } from './importer.js';
import { validatePlan } from './plan.js';

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function snapshot(data) {
  const plan = validatePlan(data.plan);
  const { requirement, notes } = data;
  for (const [value, max] of [[requirement, 4000], [notes, 24000]]) {
    if (typeof value !== 'string' || value.length > max || !value.isWellFormed() || value.includes('\0'))
      fail('Check the requirement and notes before saving.');
  }
  const result = { plan, requirement, notes };
  const key = process.env.MODEL_API_KEY?.trim();
  const text = [plan.title, decodeURIComponent(plan.url), requirement, notes];
  for (const { action, locator, value = '' } of plan.steps) {
    text.push(locator.name, value);
    const field = ['fill', 'selectOption', 'value'].includes(action) ? locator.name : '';
    if (sensitive(field, value.trim())) fail('Remove sensitive inputs before saving.');
  }
  const secret = /\[REDACTED\]|-----BEGIN [\w ]*PRIVATE KEY|\b(?:Bearer|Basic)\s+[\w.-]+|\b(?:sk-[\w-]{12}|gh[pousr]_|github_pat_)|(?:password|token|secret|api[-_]?key)\s*[:=/]\s*\S/i;
  if (text.some(value => (key && value.includes(key)) || secret.test(value)))
    fail('Remove secrets or redacted data before saving.');
  return result;
}

function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail('Choose a valid revision.');
  return value;
}

// Keep the transaction synchronous and short. No browser or model work runs inside it.
export function openProjects(file = join(homedir(), '.casewright', 'projects.sqlite')) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA secure_delete = ON;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version === 0) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS revisions (
          id TEXT, revision INTEGER, title TEXT NOT NULL, saved TEXT NOT NULL,
          restoredFrom INTEGER, review TEXT NOT NULL, content TEXT NOT NULL,
          PRIMARY KEY (id, revision)
        ) STRICT;
        PRAGMA user_version = 1;
        COMMIT;`);
    } else if (version !== 1) fail('Unsupported project database version. Update Studio.');
  } catch (error) {
    db.close();
    throw error;
  }

  const fields = 'id, revision, title, saved, restoredFrom, review';
  function read(id, revision) {
    const row = db.prepare('SELECT * FROM revisions WHERE id = ? AND revision = ?')
      .get(id, positive(revision));
    if (!row) fail('Revision not found. Reopen Projects.', 404);
    const { content, ...metadata } = row;
    try {
      return { ...metadata, ...snapshot(JSON.parse(content)) };
    } catch {
      fail('This revision contains invalid or sensitive data. Choose another revision.');
    }
  }

  function request(action, data, review = 'Draft') {
    if (action === 'list') {
      return { projects: db.prepare(`SELECT ${fields} FROM revisions AS r
        WHERE revision = (SELECT max(revision) FROM revisions WHERE id = r.id)
        ORDER BY saved DESC, id`).all() };
    }
    const create = action === 'save' && data.id === undefined;
    const id = create ? randomUUID() : data.id;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('Choose a project.');
    if (action === 'history')
      return { revisions: db.prepare(`SELECT ${fields} FROM revisions WHERE id = ? ORDER BY revision DESC`).all(id) };
    if (action === 'read') return read(id, data.revision);
    if (!['save', 'restore', 'delete'].includes(action)) fail('Unknown project action.', 404);

    db.exec('BEGIN IMMEDIATE');
    try {
      const head = db.prepare('SELECT max(revision) AS head FROM revisions WHERE id = ?').get(id).head;
      if (!create && (!head || head !== data.base))
        fail('Project changed or was deleted. Save a copy or reopen Projects.', 409);
      let result;
      if (action === 'delete') {
        db.prepare('DELETE FROM revisions WHERE id = ?').run(id);
        result = { deleted: true };
      } else {
        const restoredFrom = action === 'restore' ? positive(data.revision) : null;
        if (restoredFrom && restoredFrom >= head) fail('Choose an earlier revision.');
        const content = snapshot(restoredFrom ? read(id, restoredFrom) : data);
        const revision = (head ?? 0) + 1;
        db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          id, revision, content.plan.title, new Date().toISOString(), restoredFrom,
          restoredFrom ? 'Draft' : review, JSON.stringify(content),
        );
        result = read(id, revision);
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { request, close: () => db.close() };
}
