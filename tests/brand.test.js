import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { get } from 'node:http';
import { makeServer } from '../src/server.js';

const defaultPolicy = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'";

async function workspace(t) {
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

/** Sends the Host as written. fetch() would replace it. */
async function status(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  const [response] = await once(get({ hostname, port, path, headers }), 'response');
  response.resume();
  return response.statusCode;
}

/** The path data of the one square mark in a source file, in drawing order. */
function geometry(file) {
  const marks = readFileSync(file, 'utf8').match(/<svg[^>]*viewBox="0 0 32 32"[\s\S]*?<\/svg>/g);
  assert.equal(marks?.length, 1, file);
  return Array.from(marks[0].matchAll(/\sd="([^"]+)"/g), match => match[1]);
}

test('the favicon is served as SVG under the default security headers', async t => {
  const base = await workspace(t);
  const response = await fetch(base + '/favicon.svg');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'image/svg+xml');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), defaultPolicy);
  assert.equal(await response.text(), readFileSync('web/favicon.svg', 'utf8'));
});

test('only the exact favicon path on a trusted Host is served', async t => {
  const base = await workspace(t);
  assert.equal(await status(base, '/favicon.svg?x=1'), 404);
  assert.equal(await status(base, '/favicon.svg', { Host: 'other.test' }), 403);
});

test('the favicon is self-contained basic shapes', () => {
  const svg = readFileSync('web/favicon.svg', 'utf8');
  const elements = Array.from(svg.matchAll(/<([^\s/>]+)/g), match => match[1]);
  assert.deepEqual(elements.filter(name => !['svg', 'rect', 'path'].includes(name)), []);
  assert.doesNotMatch(svg, /\s(?:on\w+|style|(?:\w+:)?href)\s*=|url\(|currentColor|var\(/i);
  assert.doesNotMatch(svg.replace('xmlns="http://www.w3.org/2000/svg"', ''), /\/\/|data:/);
});

test('Studio, Dashboard and the favicon share the mark geometry', () => {
  const paths = geometry('web/favicon.svg');
  assert.equal(paths.length, 2);
  assert.deepEqual(geometry('web/index.html'), paths);
  assert.deepEqual(geometry('dashboard/src/components/Logo.tsx'), paths);
});

test('the README, package description and roadmap share the positioning line', () => {
  const line = 'The local workbench for architecting and verifying agentic software';
  const { description } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.ok(description.startsWith(line + '. Today '), 'package.json');
  assert.doesNotMatch(description, /\n/);
  for (const file of ['README.md', 'docs/roadmap.md']) {
    assert.ok(readFileSync(file, 'utf8').includes(line), file);
  }
});

test('the roadmap ships blueprints and verified scaffolding, and puts human approval first', () => {
  const sections = readFileSync('docs/roadmap.md', 'utf8').split(/^## /m);
  for (const label of ['Agentic Blueprint', 'Verified scaffolding']) {
    const section = sections.find(text => text.startsWith(label + '\n'));
    assert.ok(section, label);
    assert.match(section, /human approval comes first/i, label);
  }
  for (const file of ['README.md', 'docs/roadmap.md', 'AGENTS.md'])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /planned:\W*verified scaffolding|scaffolding is\s+planned/i, file);
});
