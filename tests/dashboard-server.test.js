import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { makeServer } from '../src/server.js';

test('connections are local, read-only and make no outbound requests', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/dashboard/connections';
  async function read(headers = {}, method = 'GET') {
    const req = request(url, { headers, method });
    req.end();
    const [res] = await once(req, 'response');
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body };
  }
  const response = await read();
  assert.equal(response.status, 200);
  const data = JSON.parse(response.body);
  assert.deepEqual(Object.keys(data), ['connections']);
  assert.equal(data.connections.length, 10);
  assert.equal(data.connections.find(row => row.id === 'storage').reason, 'in-memory');
  assert.equal((await read({}, 'POST')).status, 405);
  assert.equal((await read({ Host: 'foreign.test' })).status, 403);
  assert.equal((await read({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(outbound.mock.callCount(), 0);
});

test('coverage names saved requirements and scenarios, and rejects every write', async t => {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const url = origin + '/api/dashboard/coverage';
  const headers = { origin, 'x-casewright': 'studio', 'content-type': 'application/json' };
  const plan = { title: 'List drivers', url: '/demo', steps: [
    { action: 'visible', locator: { by: 'role', role: 'list', name: 'Drivers' } },
  ] };
  const saved = await fetch(origin + '/api/projects/save', { method: 'POST', headers,
    body: JSON.stringify({ plan, requirement: 'Drivers are listed.', notes: 'private note' }) });
  assert.equal(saved.status, 200);

  const response = await fetch(url);
  assert.equal(response.status, 200);
  const body = await response.text();
  const { coverage, requirements, scenarios, duplicates, dependencies } = JSON.parse(body);
  assert.deepEqual([coverage, duplicates, dependencies], [0, [], []]);
  assert.deepEqual(requirements.map(({ key, unverified }) => [key, unverified]), [['Drivers are listed.', 'no current pass']]);
  assert.deepEqual(scenarios.map(({ title, status }) => [title, status]), [['List drivers', 'not run']]);
  assert.doesNotMatch(body, /private note|locator/);

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const rejected = await fetch(url, { method, headers, body: '{}' });
    assert.equal(rejected.status, 405, method);
    assert.deepEqual(await rejected.json(), { error: 'Method not allowed.' });
  }
  assert.equal((await fetch(url, { headers: { origin: 'http://foreign.test' } })).status, 403);
  assert.equal(await (await fetch(url)).text(), body);
});
