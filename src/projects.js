import { DatabaseSync } from 'node:sqlite';
import { fileName } from '../web/filename.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sensitiveWorkflowValue, checkSecret, credentialValue, hasCredential, isFieldValueAction, sensitive } from './sensitive.js';
import { compilePlan, expectedOutcome, validatePlan } from './plan.js';

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function credentialPath(rawPath) {
  const segments = decodeURIComponent(rawPath).split('/');
  const label = /^(?:access[-_]?token|token|secret|password|api[-_]?key|reset[-_]?password|magic[-_]?link)$/i;
  // Treat obfuscated credential labels conservatively even for short values.
  if (rawPath.split('/').some(part => part.includes('%') && label.test(decodeURIComponent(part))))
    return true;
  return segments.some((segment, i) => {
    if (sensitive('', segment)) return true;
    if (!segment || !label.test(segments[i - 1])) return false;
    return credentialValue(segment) || /^reset$/i.test(segments[i - 2]);
  });
}

export { checkSecret, hasCredential };

function workflowSummary(value = '') {
  if (typeof value !== 'string' || value.length > 280 || !value.isWellFormed() || value.includes('\0'))
    fail('Use valid summary text up to 280 characters.');
  const text = value.trim();
  checkSecret('Summary', text);
  const normalized = text.normalize('NFKC');
  if (hasCredential(normalized) || normalized.split(/\s+/).some(word => sensitive('', word)) ||
      /\b(?:\d[ .()-]*){9,18}\d\b|\b\d{3}-\d{2}-\d{4}\b/.test(normalized))
    fail('Remove possible credentials or personal data from the summary.');
  return text;
}

function snapshot(data) {
  const plan = validatePlan(data.plan);
  const { requirement, notes } = data;
  for (const [value, max] of [[requirement, 4000], [notes, 24000]]) {
    if (typeof value !== 'string' || value.length > max || !value.isWellFormed() || value.includes('\0'))
      fail('Check the requirement and notes before saving.');
  }
  checkSaveData(plan, requirement, notes);
  return { plan, requirement, notes };
}

export function checkSaveData(plan, requirement = '', notes = '') {
  checkSecret('Title', plan.title);
  checkSecret('Requirement', requirement);
  checkSecret('Notes', notes);
  let url;
  try {
    url = decodeURIComponent(plan.url);
  } catch {
    fail('Start URL contains invalid percent encoding. Check the address before saving.');
  }
  checkSecret('Start URL', plan.url);
  checkSecret('Start URL', url);
  const rawPath = plan.url.replace(/^https?:\/\/[^/]+/i, '');
  if (credentialPath(rawPath))
    fail('Start URL contains a possible credential. Use a test URL without secrets.');
  for (const [i, { action, locator, path, value = '' }] of plan.steps.entries()) {
    const label = 'Step ' + (i + 1);
    if (action === 'url' || action === 'request' || action === 'noRequest') {
      checkSecret(label + ' path', path);
      continue;
    }
    if (!locator) continue;
    checkSecret(label + ' locator', locator.name);
    if (locator.container) checkSecret(label + ' container', locator.container.hasText);
    checkSecret(label + ' value', value);
    const field = isFieldValueAction(action) ? locator.name : '';
    if (sensitive(field, ''))
      fail(label + ' targets a sensitive field. Saved files exclude email and phone fields even with synthetic values.');
    if (!/^(?:basic|bearer)\s/i.test(value.trim()) && sensitive('', value.trim()))
      fail(label + ' contains a sensitive value. Replace it before saving.');
  }
}

function positive(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail('Choose a valid revision.');
  return value;
}

const commonWords = new Set(
  'a an and are as at be by can check do flow for from i in is it of on or please should test that the to verify with workflow you'.split(' '),
);

function keywords(text) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(word => !commonWords.has(word)));
}

function checkWorkflowRef(id, version) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    fail('Invalid workflow identifier.');
  positive(version);
  checkSecret('Workflow identifier', id);
}

export function knowledgePlan(input) {
  const plan = validatePlan(input);
  checkSaveData(plan);
  for (const value of [plan.title, decodeURIComponent(plan.url), ...plan.steps.flatMap(
    step => [step.locator?.name ?? step.path, step.locator?.container?.hasText, step.value, step.provenance?.environment, step.provenance?.sessionId],
  )]) {
    if (!value) continue;
    checkSecret('Workflow', value);
    if (sensitiveWorkflowValue(value))
      fail('Remove possible credentials before saving this workflow.');
  }
  return plan;
}

function specRevision(code) {
  return createHash('sha256').update(code).digest('hex');
}

function decodeKnowledge(content) {
  const { plan, summary, spec, expectedOutcome, issue, runs = { clean: 0, failures: 0 } } = JSON.parse(content);
  if (specRevision(spec.code) !== spec.revision) fail('The stored spec does not match its revision.');
  return { plan: knowledgePlan(plan), summary: workflowSummary(summary), spec, expectedOutcome, issue, runs };
}

const defaultFile = join(homedir(), '.casewright', 'projects.sqlite');

// Use a separate connection so agent reads cannot initialize or migrate Studio storage.
export function readSavedWorkflows(ref, file = defaultFile) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const workflows = [];
    for (const source of ['project', 'knowledge']) {
      if (ref && source !== ref.source) continue;
      const [table, column] = source === 'project' ? ['revisions', 'revision'] : ['knowledge', 'version'];
      const rows = db.prepare(`SELECT id, ${column} AS version, title, content FROM ${table} AS w
        WHERE ${column} = (SELECT max(${column}) FROM ${table} WHERE id = w.id)
        ${ref ? 'AND id = ?' : ''} ORDER BY rowid DESC`);
      for (const { id, version, title, content } of rows.iterate(...(ref ? [ref.id] : []))) {
        if (ref && version !== ref.version) continue;
        try {
          checkWorkflowRef(id, version);
          const plan = source === 'project'
            ? knowledgePlan(snapshot(JSON.parse(/** @type {string} */ (content))).plan)
            : decodeKnowledge(content).plan;
          if (title !== plan.title) continue;
          if (ref) return { plan };
          workflows.push({ source, id, version, title });
        } catch {
          // Never include metadata or validation errors from unsafe rows.
        }
      }
    }
    if (ref) fail('Saved workflow unavailable.');
    return { workflows };
  } finally {
    db.close();
  }
}

// Keep the transaction synchronous and short. No browser or model work runs inside it.
export function openProjects(file = defaultFile) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    if (file !== ':memory:') chmodSync(file, 0o600);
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
    db.exec(`CREATE TABLE IF NOT EXISTS baselines (
      plan TEXT, environment TEXT, name TEXT, digest TEXT NOT NULL, png BLOB NOT NULL,
      PRIMARY KEY (plan, environment, name)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY, received TEXT NOT NULL, body TEXT NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS agent_history (
      id TEXT PRIMARY KEY, created TEXT NOT NULL, provider TEXT NOT NULL, kind TEXT NOT NULL,
      proposal TEXT NOT NULL, accepted INTEGER NOT NULL, digest TEXT, decision TEXT
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge (
      id TEXT, version INTEGER, title TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY (id, version)
    ) STRICT`);
  } catch (error) {
    db.close();
    throw error;
  }

  const history = {
    record(provider, kind, proposal, accepted, digest) {
      const id = randomUUID();
      const content = JSON.stringify(proposal);
      checkSecret('Provider', provider);
      if (proposal !== null) {
        for (const value of Object.values(proposal)) {
          if (typeof value === 'string') checkSecret('Proposal', value);
        }
      }
      checkSecret('Proposal', content);
      db.prepare(`INSERT INTO agent_history
        (id, created, provider, kind, proposal, accepted, digest, decision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, new Date().toISOString(), provider, kind,
          content, Number(accepted), digest ?? null, digest ? 'pending' : null);
      return id;
    },
    list() {
      return db.prepare(`SELECT id, created, provider, kind, proposal, accepted, decision
        FROM agent_history ORDER BY rowid DESC`).all().map(row => ({
        .../** @type {{id: string, created: string, provider: string, kind: string, decision: string | null}} */ (row),
        accepted: Boolean(row.accepted), proposal: JSON.parse(/** @type {string} */ (row.proposal)),
      }));
    },
    decide(id, decision) {
      if (decision !== 'added' && decision !== 'discarded') fail('Invalid review decision.');
      db.prepare(`UPDATE agent_history SET decision = ? WHERE id = ? AND
        decision IN ('pending', 'added', 'discarded')`).run(decision, id);
    },
    approve(id, digest) {
      db.prepare(`UPDATE agent_history SET decision = 'approved'
        WHERE id = ? AND digest = ? AND decision = 'added'`).run(id, digest);
    },
    delete(id) {
      db.prepare('DELETE FROM agent_history WHERE id = ?').run(id);
    },
  };

  function deleteAllBaselines() {
    db.exec('DELETE FROM baselines');
  }

  function deleteBaselines(digest) {
    db.prepare('DELETE FROM baselines WHERE plan = ?').run(digest);
  }

  function baselineHashes(digest, environment) {
    const rows = db.prepare('SELECT name, digest FROM baselines WHERE plan = ? AND environment = ?');
    return Object.fromEntries(Array.from(rows.iterate(digest, environment), ({ name, digest }) => [name, digest]));
  }

  function baselineImage(plan, environment, name, digest) {
    const row = db.prepare('SELECT png FROM baselines WHERE plan = ? AND environment = ? AND name = ? AND digest = ?')
      .get(plan, environment, name, digest);
    if (!row) fail('Baseline changed. Run again.', 409);
    return Buffer.from(/** @type {Uint8Array} */ (row.png)).toString('base64');
  }

  function replaceBaseline({ digest, environment, name, png, expected }) {
    const saved = db.prepare(`UPDATE baselines SET digest = ?, png = ?
      WHERE plan = ? AND environment = ? AND name = ? AND digest = ?`)
      .run(specRevision(png), png, digest, environment, name, expected);
    if (!saved.changes) fail('Baseline changed. Run again.', 409);
  }

  function saveBaseline({ digest, environment, name, png }) {
    const saved = db.prepare('INSERT OR IGNORE INTO baselines VALUES (?, ?, ?, ?, ?)')
      .run(digest, environment, name, specRevision(png), png);
    if (!saved.changes) fail('Baseline already saved. Run again to compare.', 409);
  }

  const fields = 'id, revision, title, saved, restoredFrom, review';
  function read(id, revision) {
    const row = db.prepare('SELECT * FROM revisions WHERE id = ? AND revision = ?')
      .get(id, positive(revision));
    if (!row) fail('Revision not found. Reopen Projects.', 404);
    const { content, ...metadata } = /** @type {Revision & {content: string}} */ (row);
    try {
      const saved = JSON.parse(content);
      return { ...metadata, ...snapshot(saved), issue: saved.issue, runs: saved.runs };
    } catch {
      fail('This revision contains invalid or sensitive data. Choose another revision.');
    }
  }

  /** @typedef {{id: string, revision: number, title: string, saved: string, restoredFrom: number | null, review: string}} Revision */
  /** @typedef {{id: string, title: string, version?: number, revision?: number, review?: string, issue?: object}} Summary */
  function summaries(sql) {
    return /** @type {Summary[]} */ (db.prepare(sql).all().map(({ issue, ...row }) =>
      issue ? { ...row, issue: JSON.parse(/** @type {string} */ (issue)) } : row));
  }

  /**
   * @overload
   * @param {'list'} action
   * @returns {{projects: Summary[]}}
   */
  /**
   * @overload
   * @param {'history'} action
   * @param {object} data
   * @returns {{revisions: Revision[]}}
   */
  /**
   * @overload
   * @param {'save' | 'read' | 'open' | 'restore'} action
   * @param {object} data
   * @param {string} [review]
   * @param {object} [issue]
   * @param {object} [runs]
   * @returns {ReturnType<typeof read>}
   */
  /**
   * @overload
   * @param {string} action
   * @param {object} data
   * @returns {object}
   */
  function request(action, data, review = 'Draft', issue, runs) {
    if (!['list', 'history', 'read', 'open', 'save', 'restore', 'delete'].includes(action))
      fail('Unknown project action.', 404);
    if (action === 'list') {
      return { projects: summaries(`SELECT ${fields}, CASE WHEN json_valid(content) THEN content -> 'issue' END AS issue FROM revisions AS r
        WHERE revision = (SELECT max(revision) FROM revisions WHERE id = r.id)
        ORDER BY saved DESC, id`) };
    }
    const create = action === 'save' && data.id === undefined;
    const id = create ? randomUUID() : data.id;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('Choose a project.');
    if (action === 'history')
      return { revisions: /** @type {Revision[]} */ (db.prepare(`SELECT ${fields} FROM revisions WHERE id = ? ORDER BY revision DESC`).all(id)) };
    if (action === 'read' || action === 'open') return read(id, data.revision);

    db.exec('BEGIN IMMEDIATE');
    try {
      const head = /** @type {number | null} */ (db.prepare('SELECT max(revision) AS head FROM revisions WHERE id = ?').get(id).head);
      if (!create && (!head || head !== data.base))
        fail('Project changed or was deleted. Save a copy or reopen Projects.', 409);
      let result;
      if (action === 'delete') {
        // A damaged revision must not block deletion or expose its contents in an error.
        const revisions = db.prepare('SELECT content FROM revisions WHERE id = ? AND json_valid(content)');
        for (const { content } of revisions.iterate(id)) {
          const plan = JSON.parse(/** @type {string} */ (content))?.plan;
          if (plan) deleteBaselines(specRevision(JSON.stringify(plan)));
        }
        db.prepare('DELETE FROM revisions WHERE id = ?').run(id);
        result = { deleted: true };
      } else {
        const restoredFrom = action === 'restore' ? positive(data.revision) : null;
        if (restoredFrom && restoredFrom >= head) fail('Choose an earlier revision.');
        const content = snapshot(restoredFrom ? read(id, restoredFrom) : data);
        if (!restoredFrom && review.startsWith('Approved'))
          content.approvedDigest = specRevision(JSON.stringify(content.plan));
        if (issue) content.issue = issue;
        if (runs) content.runs = runs;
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
  function requestText(value) {
    if (typeof value !== 'string' || !value.trim()) fail('Enter a request before submitting.');
    const text = value.trim();
    if (text.length > 1000 || !text.isWellFormed() || text.includes('\0'))
      fail('Use valid text up to 1,000 characters.');
    checkSecret('Request', text);
    if (hasCredential(text))
      fail('Remove possible credentials from the request before submitting.');
    return text;
  }

  function submitRequest(value) {
    const text = requestText(value);
    const { candidates, skipped } = searchKnowledge(text);
    const matches = candidates.map(candidate => candidate.entry);
    db.prepare('INSERT INTO requests (received, body) VALUES (?, ?)').run(new Date().toISOString(), text);
    return { received: true, matches, skipped: skipped || undefined };
  }

  function listRequests() {
    return { requests: /** @type {{id: number, received: string, body: string}[]} */ (db.prepare('SELECT id, received, body FROM requests ORDER BY id DESC').all()) };
  }

  function deleteRequest({ id, received, body }) {
    if (!Number.isSafeInteger(id) || id < 1 || typeof received !== 'string' || typeof body !== 'string')
      fail('Invalid saved request.');
    // SQLite can reuse the highest row ID after deletion. Match the displayed record too.
    const result = db.prepare('DELETE FROM requests WHERE id = ? AND received = ? AND body = ?')
      .run(id, received, body);
    if (!result.changes) fail('Request no longer available. Reopen saved requests to refresh.', 404);
    return { deleted: true };
  }

  function composeDraft(value, selected) {
    if (!Array.isArray(selected) || !selected.length) fail('Select at least one workflow.');
    const versions = new Map(selected.map(item => [item?.id, item?.version]));
    const { candidates } = searchKnowledge(requestText(value));
    const matches = candidates.filter(({ entry }) => versions.get(entry.id) === entry.version);
    if (matches.length !== selected.length)
      fail('Choose distinct, current matches. Submit the request again to refresh the list.');

    const sources = matches.map(({ entry: { id, version } }) => ({ id, version }));
    const first = matches[0].plan;
    if (matches.length === 1) return { plan: first, sources };

    const steps = [];
    for (const { plan } of matches) {
      if (plan.url !== first.url) fail('Select workflows with the same start URL.');
      if (plan.loginStatePath !== first.loginStatePath)
        fail('Select workflows with the same login state path or workflows that all omit it.');
      if (steps.length + plan.steps.length > 80) fail('Select workflows totaling at most 80 steps.');
      steps.push(...plan.steps);
    }
    // Independently named rows have no defined pairing across workflows.
    const combined = { title: first.title, url: first.url, steps };
    if (first.loginStatePath) combined.loginStatePath = first.loginStatePath;
    if (steps.some(step => step.parameter)) {
      combined.steps = steps.map(({ parameter, ...step }) => step);
      return {
        plan: knowledgePlan(combined), sources,
        warning: 'This combined draft uses original step values. Parameters and data rows remain in the source workflows.',
      };
    }
    return { plan: knowledgePlan(combined), sources };
  }

  function searchKnowledge(text) {
    const terms = keywords(text);
    const candidates = [];
    let skipped = 0;
    if (!terms.size) return { candidates, skipped };
    const rows = db.prepare(`SELECT id, version, title, content FROM knowledge AS k
      WHERE version = (SELECT max(version) FROM knowledge WHERE id = k.id)
      ORDER BY rowid DESC`);
    for (const { id, version, title, content } of rows.iterate()) {
      let plan, summary;
      try {
        checkWorkflowRef(id, version);
        ({ plan, summary } = decodeKnowledge(content));
        if (plan.title !== title) fail('Workflow title does not match its plan.');
      } catch {
        // Never return untrusted metadata or stored code for an invalid entry.
        skipped++;
        continue;
      }
      const fields = [title, summary];
      for (const step of plan.steps) {
        fields.push(step.locator?.name ?? step.path);
        if (step.action === 'text') fields.push(step.value);
      }
      const score = terms.intersection(keywords(fields.join(' '))).size;
      if (score) candidates.push({ score, plan, entry: { id, version, title } });
    }
    return { candidates: candidates.sort((a, b) => b.score - a.score), skipped };
  }

  function saveKnowledge(input, id, runs = { clean: 0, failures: 0 }, issue, summary) {
    const plan = knowledgePlan(input);
    const code = compilePlan(plan);
    const spec = {
      file: fileName(plan.title) + '.spec.ts',
      revision: specRevision(code),
      code,
    };
    const content = JSON.stringify({
      plan, summary: workflowSummary(summary), expectedOutcome: expectedOutcome(plan), spec, runs, issue,
    });
    const create = id === undefined;
    if (create) id = randomUUID();
    if (typeof id !== 'string') fail('Choose a workflow.');
    // Allocate the next version and append it in one SQLite write.
    const saved = db.prepare(`INSERT INTO knowledge (id, version, title, content)
      SELECT ?, coalesce(max(version), 0) + 1, ?, ? FROM knowledge WHERE id = ?
      HAVING ? OR count(*) > 0 RETURNING id, version`).get(id, plan.title, content, id, Number(create));
    if (!saved) fail('Workflow not found.', 404);
    return /** @type {{id: string, version: number}} */ (saved);
  }

  function updateRuns({ id, version }, runs) {
    db.prepare(`UPDATE knowledge SET content = json_set(content, '$.runs', json(?))
      WHERE id = ? AND version = ?`).run(JSON.stringify(runs), id, version);
  }

  function linkIssue({ id, version }, issue) {
    db.prepare(`UPDATE knowledge SET content = json_set(content, '$.issue', json(?))
      WHERE id = ? AND version = ?`).run(JSON.stringify(issue), id, version);
  }

  function listKnowledge() {
    return summaries(`SELECT id, version, title, content -> 'issue' AS issue FROM knowledge ORDER BY rowid DESC`);
  }

  function readKnowledge({ id, version }) {
    if (typeof id !== 'string') fail('Choose a workflow.');
    const row = db.prepare('SELECT content FROM knowledge WHERE id = ? AND version = ?')
      .get(id, positive(version));
    if (!row) fail('Workflow version not found.', 404);
    return decodeKnowledge(row.content);
  }

  // Only current heads are eligible. Re-read them for both review and confirmation.
  function approvedPlan({ id, version, source }) {
    if (typeof id !== 'string') fail('Choose a workflow.');
    const stale = () => fail('Workflow changed. Select approved workflows again.', 409);
    if (source === 'project') {
      const row = /** @type {Pick<Revision, 'revision' | 'review'> & {content: string}} */ (
        db.prepare('SELECT revision, review, content FROM revisions WHERE id = ? ORDER BY revision DESC LIMIT 1').get(id)
      );
      if (!row || row.revision !== version || !row.review.startsWith('Approved')) stale();
      const saved = JSON.parse(row.content);
      const { plan } = snapshot(saved);
      if (saved.approvedDigest !== specRevision(JSON.stringify(plan))) stale();
      return plan;
    }
    if (source !== 'knowledge') stale();
    const row = db.prepare('SELECT version, content FROM knowledge WHERE id = ? ORDER BY version DESC LIMIT 1').get(id);
    if (!row || row.version !== version) stale();
    const { plan, spec } = decodeKnowledge(row.content);
    if (compilePlan(plan) !== spec.code) stale();
    return plan;
  }

  function saveChoices() {
    const choices = [];
    const seen = new Set();
    function add(ref) {
      try {
        choices.push({ ...ref, title: approvedPlan(ref).title });
      } catch {
        // Invalid, sensitive or unverifiable revisions are never selectable.
      }
    }
    for (const { id, revision, review } of request('list').projects)
      if (review.startsWith('Approved')) add({ source: 'project', id, version: revision });
    for (const { id, version } of listKnowledge()) {
      if (!seen.has(id)) add({ source: 'knowledge', id, version });
      seen.add(id);
    }
    return choices;
  }

  return { history, baselineImage, replaceBaseline, saveBaseline, deleteAllBaselines, deleteBaselines, baselineHashes, approvedPlan, saveChoices, request, submitRequest, listRequests, deleteRequest, composeDraft, saveKnowledge, updateRuns, linkIssue, listKnowledge, readKnowledge, close: () => db.close() };
}
