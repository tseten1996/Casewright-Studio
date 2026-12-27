import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { request, type ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { blueprintDigest, blueprintMarkdown, validateBlueprint } from '../src/blueprint.js';
import { buildScaffold } from '../src/scaffold.js';
import { listChecks } from '../src/scaffold-checks.js';
import { makeServer } from '../src/server.js';
import example from '../examples/blueprint.json' with { type: 'json' };
import plan from '../examples/sample.json' with { type: 'json' };

const trusted = 'https://mac.tailnet.ts.net';
const edited = { ...example, title: 'Edited after approval' };

async function studio(t: TestContext) {
  const server = makeServer(':memory:', undefined, undefined, undefined, undefined, undefined, trusted);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const host = '127.0.0.1:' + port;

  // fetch cannot set Host, so send requests directly.
  async function call(path: string, data: object, headers: Record<string, string | undefined> = {}, method = 'POST',
    signal?: AbortSignal) {
    const all = { host, origin: 'http://' + host, 'x-casewright': 'studio', 'content-type': 'application/json', ...headers };
    const sent = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
    const req = request({ host: '127.0.0.1', port, path, method, headers: sent, signal });
    req.end(method === 'GET' ? undefined : JSON.stringify(data));
    const [res] = await once(req, 'response');
    let text = '';
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode as number, body: JSON.parse(text) };
  }
  return call;
}

test('review returns the normalized blueprint, findings, digest and Markdown without a token', async t => {
  const call = await studio(t);
  const reordered = Object.fromEntries(Object.entries(example).reverse());
  const { status, body } = await call('/api/blueprint/review', { blueprint: reordered });
  assert.equal(status, 200);
  assert.equal(JSON.stringify(body.blueprint), JSON.stringify(example));
  assert.deepEqual(body, {
    blueprint: example, findings: [], digest: blueprintDigest(example), markdown: blueprintMarkdown(example),
  });
});

test('review reports findings and rejects an invalid blueprint', async t => {
  const call = await studio(t);
  const draft = await call('/api/blueprint/review', { blueprint: { ...example, seams: [] } });
  assert.equal(draft.status, 200);
  assert.ok(draft.body.findings.length > 0);
  assert.equal((await call('/api/blueprint/review', {})).status, 400);
  // Approval state inside an imported document is an unknown field.
  const smuggled = await call('/api/blueprint/review', { blueprint: { ...example, approved: true, token: 'x' } });
  assert.equal(smuggled.status, 400);
  assert.match(smuggled.body.error, /unknown field/);
  assert.equal((await call('/api/blueprint/unknown', { blueprint: example })).status, 404);
});

test('approval requires a completed review, the reviewed digest and no findings', async t => {
  const call = await studio(t);
  const digest = blueprintDigest(example);
  const approve = (data: object) => call('/api/blueprint/approve', { blueprint: example, digest, reviewed: true, ...data });
  for (const reviewed of [undefined, false, 'true']) assert.equal((await approve({ reviewed })).status, 400);
  for (const stale of [{ digest: undefined }, { digest: [digest] }, { digest: 'f'.repeat(64) }, { blueprint: edited }]) {
    const { status, body } = await approve(stale);
    assert.equal(status, 409);
    assert.deepEqual(Object.keys(body), ['error']);
  }
  const gaps = { ...example, seams: [] };
  assert.equal((await approve({ blueprint: gaps, digest: blueprintDigest(gaps) })).status, 409);

  const first = await approve({});
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body), ['token']);
  assert.match(first.body.token, /^[a-f0-9-]{36}$/);
  assert.notEqual((await approve({})).body.token, first.body.token);
});

type Call = Awaited<ReturnType<typeof studio>>;
async function approved(call: Call): Promise<string> {
  const { body: { digest } } = await call('/api/blueprint/review', { blueprint: example });
  const { status, body } = await call('/api/blueprint/approve', { blueprint: example, digest, reviewed: true });
  assert.equal(status, 200);
  return body.token;
}

test('export returns the approved JSON and Markdown only for the approved version', async t => {
  const call = await studio(t);
  const exported = (data: object) => call('/api/blueprint/export', { blueprint: example, ...data });
  const digest = blueprintDigest(example);
  // Review alone grants nothing, and neither does its digest.
  await call('/api/blueprint/review', { blueprint: example });
  for (const token of [undefined, null, digest, 'unknown'])
    assert.equal((await exported({ token, digest, reviewed: true, approved: true })).status, 403);

  const token = await approved(call);
  assert.deepEqual(await exported({ token }), {
    status: 200, body: { blueprint: example, markdown: blueprintMarkdown(example) },
  });
  const refused = await exported({ token, blueprint: edited });
  assert.equal(refused.status, 403);
  assert.deepEqual(Object.keys(refused.body), ['error']);
  assert.equal((await exported({ token: [token] })).status, 403);

  const restarted = await studio(t);
  assert.equal((await restarted('/api/blueprint/export', { blueprint: example, token })).status, 403);
});

test('the store keeps the 64 most recent approvals', async t => {
  const call = await studio(t);
  const tokens: string[] = [];
  for (let i = 0; i < 65; i++) tokens.push(await approved(call));
  const statuses = [];
  for (const token of [tokens[0], tokens[1], tokens[64]])
    statuses.push((await call('/api/blueprint/export', { blueprint: example, token })).status);
  assert.deepEqual(statuses, [403, 200, 200]);
});

test('plan and blueprint tokens are not interchangeable', async t => {
  const call = await studio(t);
  const plans = await call('/api/approve', { plan, reviewed: true });
  assert.equal(plans.status, 200);
  assert.equal((await call('/api/blueprint/export', { blueprint: example, token: plans.body.token })).status, 403);
  // Every route that acts on a plan shares this token check. This one starts no run.
  assert.deepEqual(await call('/api/local-confirm', { plan, token: await approved(call) }), {
    status: 403, body: { error: 'Review and approve this version first.' },
  });
});

const scaffold = buildScaffold(example);
const checks = listChecks(validateBlueprint(example));
const refusal = { status: 403, body: { error: 'Review and confirm these files again.' } };

async function confirmed(call: Call, token: string): Promise<string> {
  const { status, body } = await call('/api/blueprint/check-confirm', { blueprint: example, token, manifest: scaffold.digest });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), ['confirmation']);
  return body.confirmation;
}

/** Shows whether the current approval holds a pass receipt. */
async function checked(call: Call, token: string): Promise<boolean> {
  return (await call('/api/blueprint/scaffold', { blueprint: example, token })).body.checked;
}

test('the scaffold preview requires the current approval and ignores files from the browser', async t => {
  const call = await studio(t);
  const token = await approved(call);
  const preview = (data: object) => call('/api/blueprint/scaffold', { blueprint: example, token, ...data });
  assert.deepEqual(await preview({ files: [{ path: '../escape', content: 'x' }], command: 'x' }), {
    status: 200, body: { ...scaffold, checks, checked: false },
  });
  for (const data of [{ token: undefined }, { token: 'unknown' }, { blueprint: edited }]) {
    const refused = await preview(data);
    assert.equal(refused.status, 403);
    assert.deepEqual(Object.keys(refused.body), ['error']);
  }
});

test('contract checks run once for each confirmation and leave a receipt on the approval', async t => {
  const call = await studio(t);
  const token = await approved(call);
  const confirmation = await confirmed(call, token);
  const data = { blueprint: example, token, confirmation, confirm: true };
  assert.equal(await checked(call, token), false);
  assert.deepEqual(await call('/api/blueprint/check', data), { status: 200, body: {
    passed: true,
    contract: checks.contract.map(id => ({ id, outcome: 'passed' })),
    protocol: checks.protocol.map(id => ({ id, outcome: 'not-run' })),
    behavior: checks.behavior.map(id => ({ id, outcome: 'todo' })),
  } });
  assert.equal(await checked(call, token), true);
  assert.deepEqual(await call('/api/blueprint/check', data), refusal);

  // The receipt belongs to one approval, so a new one starts without it.
  assert.equal(await checked(call, await approved(call)), false);
});

test('no check starts without the approval, the previewed files and a fresh confirmation', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'casewright-gate-test-'));
  const previous = process.env.TMPDIR;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(parent, { recursive: true, force: true });
  });
  const call = await studio(t);
  process.env.TMPDIR = parent;
  const token = await approved(call), other = await approved(call);
  for (const data of [{}, { manifest: 'f'.repeat(64) }, { manifest: [scaffold.digest] }])
    assert.deepEqual(await call('/api/blueprint/check-confirm', { blueprint: example, token, ...data }), refusal);
  for (const data of [{ token: 'unknown' }, { token, blueprint: edited }])
    assert.equal((await call('/api/blueprint/check-confirm', { blueprint: example, manifest: scaffold.digest, ...data })).status, 403);

  const check = (data: object) => call('/api/blueprint/check', { blueprint: example, token, confirm: true, ...data });
  assert.deepEqual(await check({}), refusal);
  const replaced = await confirmed(call, token);
  const confirmation = await confirmed(call, token);
  for (const data of [
    { confirmation: undefined }, { confirmation: replaced }, { confirmation: [confirmation] }, { confirmation, confirm: 'true' },
    { confirmation, token: other }, { confirmation, token: undefined }, { confirmation, blueprint: edited },
  ]) assert.equal((await check(data)).status, 403, JSON.stringify(data));
  assert.equal(await checked(call, token), false);
  const restarted = await studio(t);
  assert.equal((await restarted('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true })).status, 403);
  // Only a started check creates a staging folder.
  assert.deepEqual(readdirSync(parent).filter(name => name.startsWith('casewright-scaffold-')), []);
});

/** Starts workers that never report, so a run lasts until it is cancelled. Returns a function that restores Node. */
function stallWorkers(t: TestContext) {
  const { execPath } = process;
  const bin = mkdtempSync(join(tmpdir(), 'casewright-slow-'));
  const restore = () => { process.execPath = execPath; };
  t.after(() => {
    restore();
    rmSync(bin, { recursive: true, force: true });
  });
  process.execPath = join(bin, 'node');
  writeFileSync(process.execPath, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  return restore;
}

/** Attempts an unconfirmed check, which returns 409 while a run holds the lock and 403 once it is free. */
async function lockStatus(call: Call, token: string, expected: 403 | 409) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const last = await call('/api/blueprint/check', { blueprint: example, token, confirm: true });
    if (last.status === expected) return;
    if (Date.now() > deadline) assert.fail(`Expected ${expected}. Last response: ${JSON.stringify(last)}`);
    await delay(5);
  }
}

async function pass(call: Call, token: string) {
  const confirmation = await confirmed(call, token);
  const { status, body } = await call('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true });
  assert.equal(status, 200);
  assert.equal(body.passed, true);
}

function saveFolder(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-save-api-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'parent');
  mkdirSync(folder);
  return { root, folder };
}

const name = 'driver-entry-assistant';
const unchecked = { status: 403, body: { error: 'Run and pass the contract checks for these files first.' } };
const unreviewed = { status: 403, body: { error: 'Review and confirm the destination again.' } };

test('a checked scaffold is saved once to the reviewed folder with the previewed bytes', async t => {
  const { folder } = saveFolder(t);
  const call = await studio(t);
  const token = await approved(call);
  await pass(call, token);
  const request = { blueprint: example, token };
  assert.deepEqual(await call('/api/blueprint/folders', { ...request, folder }), {
    status: 200, body: { directory: folder, parent: join(folder, '..'), children: [] },
  });
  const review = await call('/api/blueprint/save-path', { ...request, manifest: scaffold.digest, folder });
  const { confirmation, ...shown } = review.body;
  const path = join(folder, name);
  assert.deepEqual(shown, { path, files: scaffold.files.map(file => file.path) });
  assert.deepEqual(readdirSync(folder), []);

  const save = { ...request, confirmation, confirm: true };
  // Files, names and paths from the browser are ignored.
  const saved = await call('/api/blueprint/save', { ...save, files: [{ path: 'x', content: 'x' }], name: 'x', path: '/x', folder: '/x' });
  assert.deepEqual(saved, { status: 200, body: { path } });
  assert.deepEqual(readdirSync(folder), [name]);
  for (const file of scaffold.files) assert.deepEqual(readFileSync(join(path, file.path)), Buffer.from(file.content), file.path);
  assert.deepEqual(await call('/api/blueprint/save', save), unreviewed);
  assert.equal((await call('/api/blueprint/save-path', { ...request, manifest: scaffold.digest, folder })).status, 409);
});

test('no scaffold is saved without the approval, a pass and a fresh destination review', async t => {
  const { folder } = saveFolder(t);
  const call = await studio(t);
  const token = await approved(call), other = await approved(call);
  const review = (data: object) => call('/api/blueprint/save-path',
    { blueprint: example, token, manifest: scaffold.digest, folder, ...data });
  const save = (data: object) => call('/api/blueprint/save', { blueprint: example, token, confirm: true, ...data });
  for (const path of ['folders', 'save-path', 'save'])
    assert.deepEqual(await call('/api/blueprint/' + path, { blueprint: example, token, folder }), unchecked);

  await pass(call, token);
  for (const path of ['folders', 'save-path', 'save']) for (const data of [{ token: undefined }, { blueprint: edited }]) {
    const refused = await call('/api/blueprint/' + path, { blueprint: example, token, folder, ...data });
    assert.deepEqual(refused, { status: 403, body: { error: 'Review and approve this version first.' } });
  }
  for (const manifest of [undefined, 'f'.repeat(64), [scaffold.digest]]) assert.equal((await review({ manifest })).status, 403);
  assert.deepEqual(await save({}), unreviewed);

  const replaced = (await review({})).body.confirmation, { confirmation } = (await review({})).body;
  for (const data of [{ confirmation: undefined }, { confirmation: replaced }, { confirmation: [confirmation] },
    { confirmation, confirm: 'true' }]) assert.deepEqual(await save(data), unreviewed);
  assert.equal((await save({ confirmation, blueprint: edited })).status, 403);
  assert.deepEqual(await save({ confirmation, token: other }), unchecked);
  await pass(call, other);
  assert.deepEqual(await save({ confirmation, token: other }), unreviewed);
  // A check confirmation cannot authorize a save.
  assert.deepEqual(await save({ confirmation: await confirmed(call, token) }), unreviewed);

  // Starting another check withdraws the pass, even with a reviewed destination.
  const restore = stallWorkers(t);
  const run = call('/api/blueprint/check', { blueprint: example, token, confirmation: await confirmed(call, token), confirm: true });
  await lockStatus(call, token, 409);
  assert.deepEqual(await save({ confirmation }), unchecked);
  await call('/api/cancel', { token });
  await run;
  restore();
  assert.deepEqual(readdirSync(folder), []);
});

test('a save refuses unsafe folders and a destination that changed after review', async t => {
  const { root, folder } = saveFolder(t);
  const call = await studio(t);
  const token = await approved(call);
  await pass(call, token);
  const review = (data: object = {}) => call('/api/blueprint/save-path',
    { blueprint: example, token, manifest: scaffold.digest, folder, ...data });
  const save = (confirmation: string) => call('/api/blueprint/save', { blueprint: example, token, confirmation, confirm: true });
  symlinkSync(folder, join(root, 'link'));
  for (const unsafe of [undefined, 'relative', folder + '/../parent', join(root, 'link'), join(root, 'missing')])
    assert.equal((await review({ folder: unsafe })).status, 400, unsafe);

  const occupied = (await review()).body.confirmation;
  mkdirSync(join(folder, name));
  assert.equal((await save(occupied)).status, 409);
  assert.deepEqual(readdirSync(join(folder, name)), []);
  rmSync(join(folder, name), { recursive: true });
  // The failed attempt used its confirmation.
  assert.deepEqual(await save(occupied), unreviewed);

  const moved = (await review()).body.confirmation;
  renameSync(folder, join(root, 'original'));
  mkdirSync(folder);
  assert.equal((await save(moved)).status, 409);
  assert.deepEqual([readdirSync(folder), readdirSync(join(root, 'original'))], [[], []]);
});

test('one check runs at a time and only its own token cancels it', async t => {
  const call = await studio(t);
  const token = await approved(call), other = await approved(call);
  await call('/api/blueprint/check', { blueprint: example, token, confirmation: await confirmed(call, token), confirm: true });
  assert.equal(await checked(call, token), true);

  const confirmation = await confirmed(call, token), waiting = await confirmed(call, other);
  const plans = await call('/api/approve', { plan, reviewed: true });
  const restore = stallWorkers(t);
  const run = call('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true });
  await lockStatus(call, other, 409);
  const cancelled = await call('/api/cancel', { token: other });
  assert.equal(cancelled.status, 409);
  const [busy, demo] = await Promise.all([
    call('/api/blueprint/check', { blueprint: example, token: other, confirmation: waiting, confirm: true }),
    call('/api/run', { plan, token: plans.body.token }),
  ]);
  for (const { status, body } of [busy, demo]) {
    assert.equal(status, 409);
    assert.equal(body.error, 'A test is already running.');
  }
  assert.deepEqual(await call('/api/cancel', { token }), { status: 200, body: { cancelled: true } });
  assert.deepEqual(await run, { status: 400, body: { error: 'Contract checks cancelled.' } });
  restore();
  // A run that did not finish replaces the earlier pass.
  assert.equal(await checked(call, token), false);
  // A refused run keeps its confirmation, and the lock is free again.
  assert.equal((await call('/api/blueprint/check', { blueprint: example, token: other, confirmation: waiting, confirm: true })).status, 200);
});

test('blueprint routes keep the existing request boundary', async t => {
  const call = await studio(t);
  const token = await approved(call);
  const digest = blueprintDigest(example);
  await pass(call, token);
  const { folder } = saveFolder(t);
  const data = { blueprint: example, digest, reviewed: true, token, folder, manifest: scaffold.digest };
  const { host } = new URL(trusted);
  for (const action of ['review', 'approve', 'export', 'scaffold', 'folders', 'save-path']) {
    const path = '/api/blueprint/' + action;
    for (const headers of [
      { host: 'other.example.test' }, { origin: 'https://evil.test' }, { origin: undefined },
      { 'x-casewright': undefined }, { 'content-type': 'text/plain' },
      { host }, { origin: trusted }, { host, origin: 'https://evil.test' },
    ]) assert.equal((await call(path, data, headers)).status, 403, action + JSON.stringify(headers));
    // Studio answers GET for unknown pages with 404, as it does for its other POST routes.
    assert.equal((await call(path, {}, {}, 'GET')).status, 404);
    assert.equal((await call(path, data, {}, 'PUT')).status, 405);
    assert.equal((await call(path, { blueprint: 'x'.repeat(256 * 1024) })).status, 413);
    assert.equal((await call(path, data, { host, origin: trusted })).status, 200);
  }
});

test('the view module and example are served on exact paths under the default policy', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  for (const [path, type] of [['/blueprint.js', 'text/javascript'], ['/blueprint-sample.json', 'application/json']]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type);
    assert.equal(response.headers.get('content-security-policy'),
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'");
    const body = await response.text();
    if (path === '/blueprint-sample.json') assert.deepEqual(JSON.parse(body), example);
    assert.equal((await fetch(base + path + '?x=1')).status, 404);
  }
});

test('closing the page stops the check and frees the run lock', async t => {
  const call = await studio(t);
  const token = await approved(call);
  const confirmation = await confirmed(call, token);
  stallWorkers(t);
  const page = new AbortController();
  const run = call('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true }, {}, 'POST', page.signal);
  await lockStatus(call, token, 409);
  page.abort();
  await assert.rejects(run);
  await lockStatus(call, token, 403);
  assert.equal(await checked(call, token), false);
});

/** Holds the removal of staging folders, which happens after a worker has already passed. */
function holdCleanup(t: TestContext) {
  const started = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  const { rm } = fs;
  const mock = t.mock.method(fs, 'rm', async (...args: Parameters<typeof rm>) => {
    if (String(args[0]).includes('casewright-scaffold-')) {
      started.resolve();
      await released.promise;
    }
    return rm(...args);
  });
  // Named imports of a built-in module follow its default export only after this call.
  syncBuiltinESMExports();
  t.after(() => {
    released.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return { started: started.promise, release: released.resolve };
}

test('cancelling during cleanup leaves no receipt and frees the run lock', { timeout: 20_000 }, async t => {
  const call = await studio(t);
  const token = await approved(call);
  const confirmation = await confirmed(call, token);
  const cleanup = holdCleanup(t);
  const run = call('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true });
  await cleanup.started;
  assert.deepEqual(await call('/api/cancel', { token }), { status: 200, body: { cancelled: true } });
  cleanup.release();
  assert.deepEqual(await run, { status: 400, body: { error: 'Contract checks cancelled.' } });
  assert.equal(await checked(call, token), false);
  await lockStatus(call, token, 403);
});

test('closing the page during cleanup leaves no receipt and frees the run lock', { timeout: 20_000 }, async t => {
  const call = await studio(t);
  const token = await approved(call);
  const confirmation = await confirmed(call, token);
  const cleanup = holdCleanup(t);
  const responses: ServerResponse[] = [];
  const track = (message: unknown) => responses.push((message as { response: ServerResponse }).response);
  subscribe('http.server.request.start', track);
  t.after(() => unsubscribe('http.server.request.start', track));
  const page = new AbortController();
  const run = call('/api/blueprint/check', { blueprint: example, token, confirmation, confirm: true }, {}, 'POST', page.signal);
  await cleanup.started;
  // Release only after the server has seen the disconnect.
  const closed = once(responses[0], 'close');
  page.abort();
  await assert.rejects(run);
  await closed;
  cleanup.release();
  await lockStatus(call, token, 403);
  assert.equal(await checked(call, token), false);
});
