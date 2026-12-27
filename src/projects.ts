import { currentKnowledge, knowledgeIndex, type IndexDatabase, type KnowledgeRow } from './knowledge-index.js';
import { metricsStore, metricsTables } from './metrics-store.js';
import { graphTables, sqliteGraphStore } from './sqlite-graph-store.js';
import { memoryTables, sqliteMemoryStore } from './sqlite-memory-store.js';
import { DatabaseSync } from 'node:sqlite';
import { fileName } from '../web/filename.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sensitiveWorkflowValue, checkSecret, credentialValue, hasCredential, isFieldValueAction, sensitive } from './sensitive.js';
import { type Plan, compilePlan, expectedOutcome, validatePlan } from './plan.js';
import { type Scenario, validateScenario } from './scenario.js';

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function credentialPath(rawPath: string) {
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
  const saved: { plan: Plan, requirement: string, notes: string, scenario?: Scenario } = { plan, requirement, notes };
  if (data.scenario !== undefined) {
    const scenario = validateScenario(data.scenario);
    if (scenario.kind === 'browser' && JSON.stringify(scenario.payload) !== JSON.stringify(plan))
      fail('The scenario does not match the plan saved with it.');
    saved.scenario = scenario;
  }
  return saved;
}

export function checkSaveData(plan: Plan, requirement = '', notes = '') {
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

function keywords(text: string) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.filter(word => !commonWords.has(word)));
}

function checkWorkflowRef(id, version) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    fail('Invalid workflow identifier.');
  positive(version);
  checkSecret('Workflow identifier', id);
}

export function knowledgePlan(input: unknown) {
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

function specRevision(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

function decodeKnowledge(content) {
  const { plan, summary, spec, expectedOutcome, issue, runs = { clean: 0, failures: 0 } } = JSON.parse(content);
  if (specRevision(spec.code) !== spec.revision) fail('The stored spec does not match its revision.');
  return { plan: knowledgePlan(plan), summary: workflowSummary(summary), spec, expectedOutcome, issue, runs };
}

function workflowWords({ title, steps }: Plan, summary: string) {
  const fields = [title, summary];
  for (const step of steps) {
    fields.push(step.locator?.name ?? step.path);
    if (step.action === 'text') fields.push(step.value);
  }
  return keywords(fields.join(' '));
}

function currentWorkflow({ id, version, title, content }: KnowledgeRow) {
  checkWorkflowRef(id, version);
  const { plan, summary } = decodeKnowledge(content);
  if (plan.title !== title) fail('Workflow title does not match its plan.');
  return { plan, words: workflowWords(plan, summary) };
}

export const defaultFile = join(homedir(), '.casewright', 'projects.sqlite');

export type WorkflowHead = {
  source: 'project' | 'knowledge', id: string, version: number, plan: Plan, issue?: unknown, scenario?: Scenario,
};

export function* workflowHeads(db: DatabaseSync, ref?: { source: string, id: string }): Generator<WorkflowHead> {
  for (const source of ['project', 'knowledge'] as const) {
    if (ref && source !== ref.source) continue;
    const [table, column] = source === 'project' ? ['revisions', 'revision'] : ['knowledge', 'version'];
    const rows = db.prepare(`SELECT id, ${column} AS version, title, content FROM ${table} AS w
      WHERE ${column} = (SELECT max(${column}) FROM ${table} WHERE id = w.id)
      ${ref ? 'AND id = ?' : ''} ORDER BY rowid DESC`);
    // Reading an oversized version as a JS number would end the scan and hide every other workflow.
    rows.setReadBigInts(true);
    for (const row of rows.iterate(...(ref ? [ref.id] : []))) {
      const { id, title, content } = row as { id: string, title: string, content: string };
      const version = Number(row.version);
      let plan: Plan, issue: unknown, scenario: Scenario | undefined;
      try {
        checkWorkflowRef(id, version);
        if (source === 'project') {
          const saved = JSON.parse(content);
          ({ plan, scenario } = snapshot(saved));
          plan = knowledgePlan(plan);
          issue = saved.issue;
        } else {
          ({ plan, issue } = decodeKnowledge(content));
        }
      } catch {
        continue; // Never include metadata or validation errors from unsafe rows.
      }
      if (title === plan.title) yield { source, id, version, plan, issue, scenario };
    }
  }
}

// Use a separate connection so agent reads cannot initialize or migrate Studio storage.
export function readSavedWorkflows(ref?: { source: string, id: string, version: number }, file = defaultFile) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const workflows = [];
    for (const { source, id, version, plan } of workflowHeads(db, ref)) {
      if (!ref) workflows.push({ source, id, version, title: plan.title });
      else if (version === ref.version) return { plan };
    }
    if (ref) fail('Saved workflow unavailable.');
    return { workflows };
  } finally {
    db.close();
  }
}

// Keep the transaction synchronous and short. No browser or model work runs inside it.
export function openProjects(file = defaultFile, indexDatabase = (db: DatabaseSync): IndexDatabase => db) {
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
    metricsTables(db);
    memoryTables(db);
    graphTables(db);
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

  const index = knowledgeIndex(indexDatabase(db));
  const missing = [];
  for (const row of index.unindexed()) {
    try {
      missing.push({ ...row, words: currentWorkflow(row).words });
    } catch {
      // Leave damaged rows out so each search still scans and counts them.
    }
  }
  if (missing.length) index.add(missing);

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
        ...(row as {id: string, created: string, provider: string, kind: string, decision: string | null}),
        accepted: Boolean(row.accepted), proposal: JSON.parse(row.proposal as string),
      }));
    },
    decide(id, decision) {
      if (decision !== 'added' && decision !== 'discarded') fail('Invalid review decision.');
      db.prepare(`UPDATE agent_history SET decision = ? WHERE id = ? AND
        decision IN ('pending', 'added', 'discarded')`).run(decision, id);
    },
    approve(id, digest) {
      const { changes } = db.prepare(`UPDATE agent_history SET decision = 'approved'
        WHERE id = ? AND digest = ? AND decision = 'added'`).run(id, digest);
      return changes > 0;
    },
    delete(id) {
      db.prepare('DELETE FROM agent_history WHERE id = ?').run(id);
    },
  };

  function deleteAllBaselines() {
    db.exec('DELETE FROM baselines');
  }

  function deleteBaselines(digest: string) {
    db.prepare('DELETE FROM baselines WHERE plan = ?').run(digest);
  }

  function baselineHashes(digest: string, environment: string) {
    const rows = db.prepare('SELECT name, digest FROM baselines WHERE plan = ? AND environment = ?');
    return Object.fromEntries(Array.from(rows.iterate(digest, environment), ({ name, digest }) => [name, digest]));
  }

  function baselineImage(plan, environment, name, digest) {
    const row = db.prepare('SELECT png FROM baselines WHERE plan = ? AND environment = ? AND name = ? AND digest = ?')
      .get(plan, environment, name, digest);
    if (!row) fail('Baseline changed. Run again.', 409);
    return Buffer.from(row.png as Uint8Array).toString('base64');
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
    const { content, ...metadata } = (row as Revision & {content: string});
    try {
      const saved = JSON.parse(content);
      return { ...metadata, ...snapshot(saved), issue: saved.issue, runs: saved.runs };
    } catch {
      fail('This revision contains invalid or sensitive data. Choose another revision.');
    }
  }

  type Revision = {id: string, revision: number, title: string, saved: string, restoredFrom: number | null, review: string};
  type Summary = {id: string, title: string, version?: number, revision?: number, review?: string, issue?: object};
  function summaries(sql: string) {
    return (db.prepare(sql).all().map(({ issue, ...row }) =>
      issue ? { ...row, issue: JSON.parse(issue as string) } : row) as Summary[]);
  }

  function request(action: 'list'): { projects: Summary[] };
  function request(action: 'history', data: object): { revisions: Revision[] };
  function request(action: 'save' | 'read' | 'open' | 'restore', data: object, review?: string, issue?: object, runs?: object): ReturnType<typeof read>;
  function request(action: string, data: object, review?: string, issue?: object, runs?: object): object;
  function request(action: string, data?, review = 'Draft', issue?: object, runs?: object) {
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
      return { revisions: (db.prepare(`SELECT ${fields} FROM revisions WHERE id = ? ORDER BY revision DESC`).all(id) as Revision[]) };
    if (action === 'read' || action === 'open') return read(id, data.revision);

    db.exec('BEGIN IMMEDIATE');
    try {
      const head = (db.prepare('SELECT max(revision) AS head FROM revisions WHERE id = ?').get(id).head as number | null);
      if (!create && (!head || head !== data.base))
        fail('Project changed or was deleted. Save a copy or reopen Projects.', 409);
      let result;
      if (action === 'delete') {
        // A damaged revision must not block deletion or expose its contents in an error.
        const revisions = db.prepare('SELECT content FROM revisions WHERE id = ? AND json_valid(content)');
        for (const { content } of revisions.iterate(id)) {
          const plan = JSON.parse(content as string)?.plan;
          if (plan) deleteBaselines(specRevision(JSON.stringify(plan)));
        }
        db.prepare('DELETE FROM revisions WHERE id = ?').run(id);
        result = { deleted: true };
      } else {
        const restoredFrom = action === 'restore' ? positive(data.revision) : null;
        if (restoredFrom && restoredFrom >= head) fail('Choose an earlier revision.');
        const content: ReturnType<typeof snapshot> & { approvedDigest?: string, issue?: object, runs?: object } = snapshot(restoredFrom ? read(id, restoredFrom) : data);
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
  function requestText(value: unknown) {
    if (typeof value !== 'string' || !value.trim()) fail('Enter a request before submitting.');
    const text = value.trim();
    if (text.length > 1000 || !text.isWellFormed() || text.includes('\0'))
      fail('Use valid text up to 1,000 characters.');
    checkSecret('Request', text);
    if (hasCredential(text))
      fail('Remove possible credentials from the request before submitting.');
    return text;
  }

  function submitRequest(value: unknown): {
    received: boolean, matches: { id: string, version: number, title: string }[], skipped?: number, draft?: never,
  } {
    const text = requestText(value);
    const { candidates, skipped } = searchKnowledge(text);
    const matches = candidates.map(candidate => candidate.entry);
    db.prepare('INSERT INTO requests (received, body) VALUES (?, ?)').run(new Date().toISOString(), text);
    return { received: true, matches, skipped: skipped || undefined };
  }

  function listRequests() {
    return { requests: (db.prepare('SELECT id, received, body FROM requests ORDER BY id DESC').all() as {id: number, received: string, body: string}[]) };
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
    const combined: Plan = { title: first.title, url: first.url, steps };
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

  function searchKnowledge(text: string) {
    const terms = keywords(text);
    const candidates = [];
    let skipped = 0;
    if (!terms.size) return { candidates, skipped };
    const rows = index.candidates(terms) ??
      db.prepare(currentKnowledge + ' ORDER BY rowid DESC').iterate() as Iterable<KnowledgeRow>;
    for (const row of rows) {
      let workflow;
      try {
        workflow = currentWorkflow(row);
      } catch {
        // Never return untrusted metadata or stored code for an invalid entry.
        skipped++;
        continue;
      }
      const { id, version, title } = row;
      const score = terms.intersection(workflow.words).size;
      if (score) candidates.push({ score, plan: workflow.plan, entry: { id, version, title } });
    }
    return { candidates: candidates.sort((a, b) => b.score - a.score), skipped };
  }

  function saveKnowledge(input: unknown, id?: string, runs = { clean: 0, failures: 0 }, issue?: object, summary?: string) {
    const plan = knowledgePlan(input);
    const code = compilePlan(plan);
    const spec = {
      file: fileName(plan.title) + '.spec.ts',
      revision: specRevision(code),
      code,
    };
    const text = workflowSummary(summary);
    const content = JSON.stringify({
      plan, summary: text, expectedOutcome: expectedOutcome(plan), spec, runs, issue,
    });
    const create = id === undefined;
    if (create) id = randomUUID();
    if (typeof id !== 'string') fail('Choose a workflow.');
    // Allocate the next version and append it in one SQLite write.
    const saved = db.prepare(`INSERT INTO knowledge (id, version, title, content)
      SELECT ?, coalesce(max(version), 0) + 1, ?, ? FROM knowledge WHERE id = ?
      HAVING ? OR count(*) > 0 RETURNING id, version`)
      .get(id, plan.title, content, id, Number(create)) as { id: string, version: number };
    if (!saved) fail('Workflow not found.', 404);
    index.add([{ ...saved, words: workflowWords(plan, text) }]);
    return saved;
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
  function approvedPlan({ id, version, source }: { id: string, version: number, source?: string }) {
    if (typeof id !== 'string') fail('Choose a workflow.');
    const stale = () => fail('Workflow changed. Select approved workflows again.', 409);
    if (source === 'project') {
      const row = db.prepare('SELECT revision, review, content FROM revisions WHERE id = ? ORDER BY revision DESC LIMIT 1')
        .get(id) as Pick<Revision, 'revision' | 'review'> & { content: string };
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

  const metrics = metricsStore(db);
  const graph = sqliteGraphStore(db, ref => workflowHeads(db, ref), metrics);
  // Include workflows saved before the graph existed. The next successful sync repairs a failure here.
  graph.sync().catch(() => {});

  return { metrics, memory: sqliteMemoryStore(db), graph, history, baselineImage, replaceBaseline, saveBaseline, deleteAllBaselines, deleteBaselines, baselineHashes, approvedPlan, saveChoices, request, submitRequest, listRequests, deleteRequest, composeDraft, saveKnowledge, updateRuns, linkIssue, listKnowledge, readKnowledge, close: () => db.close() };
}
