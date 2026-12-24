import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import plan from '../examples/sample.json' with { type: 'json' };
import { openProjects } from '../src/projects.js';

test('MCP tools can only read validated workflows and queue drafts, never approve, export, save or run', async t => {
  const requests = [];
  const inboxId = crypto.randomUUID();
  /** @type {{status: number, body: object}} */
  let reply = { status: 202, body: { queued: true, id: inboxId } };
  const entry = { id: inboxId, created: new Date().toISOString(), source: 'mcp', status: 'approved', title: plan.title };
  const summary = { ...entry, digest: 'a'.repeat(64), runs: [{ passed: true, browser: 'chromium' }] };
  const item = { ...summary, plan, runs: [{ ...summary.runs[0], trace: 'private', message: 'private' }] };
  let failure = 0;
  const studio = createServer(async (req, res) => {
    const body = (await req.setEncoding('utf8').toArray()).join('');
    requests.push({ method: req.method, path: req.url, body });
    const response = req.url === '/api/proposals' ? reply
      : failure ? { status: failure, body: { error: 'private' } }
      : req.url === '/api/inbox/list' ? { status: 200, body: { items: [item] } }
      : req.url === '/api/inbox/status' && JSON.parse(body).id === inboxId ? { status: 200, body: { item } }
      : { status: 404, body: { error: 'private' } };
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response.body));
  }).listen(0, '127.0.0.1');
  await once(studio, 'listening');
  t.after(() => new Promise(resolve => studio.close(resolve)));

  const dir = mkdtempSync(join(tmpdir(), 'casewright-mcp-'));
  const file = join(dir, 'projects.sqlite');
  const client = new Client({ name: 'test', version: '1.0' });
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/build/src/mcp.js'],
    env: { PORT: String(/** @type {import('node:net').AddressInfo} */ (studio.address()).port), CASEWRIGHT_DB: file, MODEL_API_KEY: 'sensitive-fixture' },
  }));
  const { tools, nextCursor } = await client.listTools();
  assert.equal(nextCursor, undefined, 'The safety test must cover every page of tools');
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['impact_graph', 'inbox_status', 'list_inbox', 'list_workflows', 'locator_health', 'propose_plan', 'read_plan', 'test_memory']);
  for (const tool of tools) assert.equal(tool.annotations.readOnlyHint, tool.name !== 'propose_plan');
  for (const tool of tools)
    assert.doesNotMatch(tool.name + ' ' + tool.description, /\b(approve|export|save|run)\b/i);
  const list = () => client.callTool({ name: 'list_workflows', arguments: {} });
  const read = ref => client.callTool({ name: 'read_plan', arguments: ref });
  assert.equal((await list()).isError, true);
  assert.deepEqual(readdirSync(dir), []);

  const projects = openProjects(file);
  const { id } = projects.request('save', { plan, requirement: 'Private', notes: 'Local notes' });
  const hidden = projects.request('save', {
    plan: { ...plan, title: 'Contains sensitive-fixture' }, requirement: '', notes: '',
  });
  const first = projects.saveKnowledge(plan);
  const latest = projects.saveKnowledge({ ...plan, title: 'Updated' }, first.id);
  const unsafe = projects.saveKnowledge(plan);
  projects.close();
  const db = new DatabaseSync(file);
  db.prepare("UPDATE knowledge SET content = json_set(content, '$.plan.title', ?), title = ? WHERE id = ?")
    .run('token=abc', 'token=abc', unsafe.id);
  db.close();

  const before = readFileSync(file);
  const modified = statSync(file).mtimeMs;
  const project = { source: 'project', id, version: 1 };
  const knowledge = { source: 'knowledge', ...latest };
  const data = result => JSON.parse(result.content[0].text);
  assert.deepEqual(data(await list()), { workflows: [
    { ...project, title: plan.title }, { ...knowledge, title: 'Updated' },
  ] });
  assert.deepEqual(data(await read(project)), { plan });
  assert.deepEqual(data(await read(knowledge)), { plan: { ...plan, title: 'Updated' } });
  for (const ref of [
    { source: 'project', id: hidden.id, version: 1 },
    { source: 'knowledge', ...first },
    { source: 'knowledge', ...unsafe },
  ]) {
    const result = await read(ref);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /token=abc|sensitive-fixture/);
  }
  const propose = args => client.callTool({ name: 'propose_plan', arguments: args });
  for (const field of [{ reviewed: true }, { approved: true }, { token: 'fake' }]) {
    assert.equal((await propose({ plan, ...field })).isError, true);
    assert.equal((await propose({ plan: { ...plan, ...field } })).isError, true);
  }
  assert.deepEqual(requests, []);
  const queued = 'Draft queued for human review in Studio.';
  const result = await propose({ plan });
  assert.ok(!result.isError);
  assert.deepEqual(result.content, [{ type: 'text', text: queued + ' Inbox id: ' + inboxId }]);
  assert.equal(requests.length, 1);
  const [{ method, path, body }] = requests;
  assert.equal(method, 'POST');
  assert.equal(path, '/api/proposals');
  assert.deepEqual(JSON.parse(body), { plan });
  for (const body of [{ queued: true }, { queued: true, id: 'untrusted text' }]) {
    reply = { status: 202, body };
    assert.deepEqual((await propose({ plan })).content, [{ type: 'text', text: queued }]);
  }

  reply = { status: 409, body: { error: 'untrusted text' } };
  const full = await propose({ plan });
  assert.equal(full.isError, true);
  assert.deepEqual(full.content, [{ type: 'text', text: 'The approval inbox is full. Review pending drafts in Studio.' }]);

  const status = id => client.callTool({ name: 'inbox_status', arguments: { id } });
  const listInbox = () => client.callTool({ name: 'list_inbox', arguments: {} });
  const count = requests.length;
  assert.equal((await status('x')).isError, true);
  assert.equal(requests.length, count);
  assert.deepEqual(data(await listInbox()), { items: [entry] });
  assert.deepEqual(data(await status(inboxId)), summary);
  assert.deepEqual((await status(crypto.randomUUID())).content, [{ type: 'text', text: 'Unknown inbox item.' }]);
  failure = 500;
  for (const result of [await listInbox(), await status(inboxId)]) {
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: 'Inbox unavailable. Check that Studio is running on the configured PORT.' }]);
  }

  assert.deepEqual(readFileSync(file), before);
  assert.equal(statSync(file).mtimeMs, modified);
  assert.deepEqual(readdirSync(dir), ['projects.sqlite']);
});
