import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import example from '../examples/blueprint.json' with { type: 'json' };
import studio from '../package.json' with { type: 'json' };
import { validateBlueprint } from '../src/blueprint.js';
import { buildScaffold } from '../src/scaffold.js';
import { ContractError, callTool, inputSchema } from '../src/scaffold-templates/lib/contracts.mjs';

const [contract] = example.servers;
const echo = async (id: string, input: object) => ({ id, input });
const license = { 'license-number': 'TEST-1' };

test('a contract check passes a valid read call to its handler', async () => {
  assert.deepEqual(await callTool(contract, 'check-license', license, { handle: echo }),
    { id: 'check-license', input: license });
});

test('contract checks reject unknown tools and invalid inputs before the handler', async () => {
  const typed = { id: 'typed', tools: [{ id: 'constructor', summary: 'Typed.', effect: 'read', inputs: [
    { id: 'constructor', type: 'string' }, { id: 'limit', type: 'number' }, { id: 'newest', type: 'boolean' },
  ] }] };
  const valid = { constructor: 'a', limit: 1, newest: true };
  let calls = 0;
  const handle = async () => { calls++; };
  await callTool(typed, 'constructor', valid, { handle });
  assert.equal(calls, 1);
  for (const [id, input] of [
    ['missing', valid], ['toString', valid], ['', valid],
    ...[undefined, null, 'text', [], {}, { limit: 1, newest: true },
      { ...valid, extra: 1 }, { ...valid, limit: '1' }, { ...valid, limit: NaN }, { ...valid, newest: 'true' },
      { ...valid, constructor: null }, JSON.parse('{"constructor":"a","limit":1,"newest":true,"__proto__":{}}'),
    ].map(input => ['constructor', input]),
  ] as [string, unknown][])
    await assert.rejects(callTool(typed, id, input, { handle }), ContractError, JSON.stringify([id, input]));
  assert.equal(calls, 1);
});

test('write calls are denied until an authorization function returns true', async () => {
  let calls = 0;
  const handle = async () => { calls++; };
  const denials = [undefined, () => false, () => 'yes', async () => 1, async () => undefined];
  for (const authorize of denials)
    await assert.rejects(callTool(contract, 'add-driver', license, { handle, authorize }), /not authorized/);
  assert.equal(calls, 0);

  const seen: unknown[] = [];
  const authorize = async (id: string, input: object) => { seen.push([id, input]); return true; };
  await callTool(contract, 'add-driver', license, { handle, authorize });
  assert.equal(calls, 1);
  assert.deepEqual(seen, [['add-driver', license]]);
});

test('an authorization function cannot change the input that the handler receives', async () => {
  const authorize = (_: string, input: any) => { input['license-number'] = 'CHANGED'; return true; };
  await assert.rejects(callTool(contract, 'add-driver', license, { handle: echo, authorize }), TypeError);
});

test('an input schema requires every declared input and nothing else', () => {
  assert.deepEqual(inputSchema(contract.tools[0]), {
    type: 'object', properties: { 'license-number': { type: 'string' } },
    required: ['license-number'], additionalProperties: false,
  });
});

const contents = (blueprint: unknown) =>
  new Map(buildScaffold(blueprint).files.map(({ path, content }) => [path, content]));
const template = (path: string) => readFileSync('dist/build/src/scaffold-templates/' + path, 'utf8');

test('the example always produces the same files in the same order', () => {
  const { files, digest } = buildScaffold(example);
  assert.deepEqual(files.map(({ path }) => path), [
    'package.json',
    'README.md',
    'blueprint.json',
    'agents/intake-agent.md',
    'agents/roster-agent.md',
    'skills/license-review/SKILL.md',
    'lib/contracts.mjs',
    'servers/driver-tools/contract.json',
    'servers/driver-tools/handlers.mjs',
    'servers/driver-tools/server.mjs',
    'tests/contract.test.mjs',
    'tests/protocol.test.mjs',
  ]);
  // A template, SDK pin or TypeScript change can alter this. Review the generated files before updating it.
  assert.equal(digest, '8f05cd7d581e9a935a1c26a57934aaeb0ccc3a67d2c13c68bc654c97b0e85f7b');

  const reordered = Object.fromEntries(Object.entries(example).reverse());
  assert.deepEqual(buildScaffold(reordered), { files, digest });
  assert.notEqual(buildScaffold({ ...example, title: 'Changed' }).digest, digest);
});

test('an invalid blueprint is rejected', () => {
  assert.throws(() => buildScaffold({ ...example, skills: [{ ...example.skills[0], id: '../escape' }] }), /^Error: skills\[0\]\.id must use/);
});

test('the generated package pins the MCP versions that Studio uses', () => {
  const pkg = JSON.parse(contents(example).get('package.json')!);
  assert.deepEqual(pkg.dependencies, { '@modelcontextprotocol/server': studio.dependencies['@modelcontextprotocol/server'] });
  assert.deepEqual(pkg.devDependencies, { '@modelcontextprotocol/client': studio.devDependencies['@modelcontextprotocol/client'] });
  for (const version of Object.values({ ...pkg.dependencies, ...pkg.devDependencies }) as string[])
    assert.match(version, /^\d+\.\d+\.\d+$/);
});

test('the README covers manual setup and unfinished work', () => {
  const readme = contents(example).get('README.md')!;
  assert.match(readme, /Dependencies are not installed/);
  assert.match(readme, /handlers need implementation/i);
  assert.match(readme, /## Existing servers\n[^#]*- `roster`: `list-drivers` \(read\)/);
});

const hostile = '"\'`${process.exit(1)}` */ <script>alert(1)</script> --- ](x) # {{x}} $& $1 \uFFFE \\';

test('hostile text stays in data files and leaves the template JavaScript unchanged', () => {
  const draft = structuredClone(example);
  draft.title = draft.target = hostile;
  for (const item of draft.components) item.name = item.summary = hostile;
  for (const agent of draft.agents) agent.role = hostile;
  for (const tool of draft.servers.flatMap(server => server.tools)) tool.summary = hostile;
  for (const skill of draft.skills) {
    skill.description = hostile;
    skill.instructions = '---\nname: other\n---\n' + hostile;
  }
  for (const guardrail of draft.guardrails) guardrail.rule = hostile;
  for (const seam of draft.seams) seam.given = seam.when = seam.then = hostile;

  const files = contents(draft);
  const scripts = [...files.keys()].filter(path => !/\.(?:json|md)$/.test(path));
  assert.deepEqual(scripts, ['lib/contracts.mjs', 'servers/driver-tools/handlers.mjs', 'servers/driver-tools/server.mjs',
    'tests/contract.test.mjs', 'tests/protocol.test.mjs']);
  for (const path of scripts) assert.equal(files.get(path), template(path.replace('driver-tools', 'template')), path);
  assert.deepEqual(JSON.parse(files.get('blueprint.json')!), validateBlueprint(draft));
  assert.equal(JSON.parse(files.get('package.json')!).description, hostile);

  for (const [path, name] of [['skills/license-review/SKILL.md', 'license-review'], ['agents/intake-agent.md', 'intake-agent']]) {
    const [open, nameLine, description, close] = files.get(path)!.split('\n');
    assert.deepEqual([open, nameLine, close], ['---', `name: "${name}"`, '---']);
    // JSON strings are valid YAML once the two characters that YAML forbids are escaped.
    assert.doesNotMatch(description, /[\uFFFE\uFFFF]/);
    assert.equal(JSON.parse(description.replace('description: ', '')), hostile);
  }
  assert.doesNotMatch(files.get('agents/intake-agent.md')!.split('\n---\n')[1], /(?<!\\)(?:<script|\]\(x\))/);
});

test('every path is relative, unique and portable, including ids that match template or built-in names', () => {
  const draft = structuredClone(example);
  draft.agents[0].id = draft.seams[0].covers = 'package';
  draft.skills[0].id = 'true';
  draft.agents[0].skills = ['true'];
  draft.servers[0].id = 'template';
  draft.servers.push({ ...draft.servers[0], id: 'constructor', tools: [{ ...draft.servers[0].tools[0], id: 'to-string' }] });
  const files = contents(draft);
  assert.equal(files.size, buildScaffold(draft).files.length);
  for (const path of files.keys()) {
    assert.match(path, /^(?:[A-Za-z0-9-]+\/)*[A-Za-z0-9.-]+$/);
    assert.equal(posix.normalize(path), path);
  }
  assert.match(files.get('skills/true/SKILL.md')!, /^---\nname: "true"\n/);
});

function materialize(t: TestContext, parent: string, blueprint: unknown) {
  const dir = mkdtempSync(join(parent, 'scaffold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const { path, content } of buildScaffold(blueprint).files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function runTests(dir: string, file: string) {
  // The parent test runner's context would hide the child's report.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file],
    { cwd: dir, env, encoding: 'utf8' });
  return { status, output: stdout + stderr };
}

test('the generated contract tests run without packages and leave every seam as a todo', t => {
  const dir = materialize(t, tmpdir(), example);
  const { status, output } = runTests(dir, 'tests/contract.test.mjs');
  assert.equal(status, 0, output);
  assert.match(output, /^# todo 5$/m);
  for (const { id, given, when, then } of example.seams) {
    const line = output.split('\n').find(line => line.startsWith('ok ') && line.includes(id));
    assert.match(line!, /# TODO/);
    for (const text of [given, when, then]) assert.ok(line!.includes(text), line);
  }

  const path = join(dir, 'servers/driver-tools/contract.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('"write"', '"read"'));
  assert.notEqual(runTests(dir, 'tests/contract.test.mjs').status, 0, 'A contract that drifts from the blueprint must fail');
});

// Under dist/build/ the generated imports resolve to this repository's installed SDK.
test('a generated MCP server lists only its declared tools and rejects invalid calls', async t => {
  const draft = structuredClone(example);
  // These ids are valid but match a built-in property and an array index.
  draft.servers[0].tools.push({ id: 'constructor', summary: 'Takes nothing.', effect: 'read', inputs: [] },
    { id: '7', summary: 'Takes nothing.', effect: 'read', inputs: [] });
  const dir = materialize(t, 'dist/build', draft);
  const client = new Client({ name: 'test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, 'servers/driver-tools/server.mjs')] }));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name, description, annotations }) => [name, description, annotations?.readOnlyHint]),
    draft.servers[0].tools.map(({ id, summary, effect }) => [id, summary, effect === 'read']));

  const call = async (name: string, args: Record<string, unknown>) => {
    const { isError, content } = await client.callTool({ name, arguments: args });
    assert.equal(isError, true);
    return (content as { text: string }[])[0].text;
  };
  assert.equal(await call('list-drivers', {}), 'Unknown tool.');
  assert.match(await call('check-license', {}), /is missing/);
  assert.match(await call('check-license', { 'license-number': 5 }), /must be a string/);
  assert.match(await call('check-license', { ...license, extra: 1 }), /undeclared/);
  assert.match(await call('add-driver', license), /not authorized/);
  assert.match(await call('check-license', license), /not implemented/);
  assert.match(await call('constructor', {}), /not implemented/);

  const { status, output } = runTests(dir, 'tests/protocol.test.mjs');
  assert.equal(status, 0, output);
  assert.match(output, /^# pass 1$/m);
});

test('an implemented handler returns its result and keeps its error private', async t => {
  const dir = materialize(t, 'dist/build', example);
  const path = join(dir, 'servers/driver-tools/handlers.mjs');
  const implemented = readFileSync(path, 'utf8').replace('const handlers = {};', `const handlers = {
  'check-license': async input => ({ present: input['license-number'] !== '' }),
  'add-driver': async input => { throw new Error('private ' + input['license-number']); },
};`).replace('authorize = undefined', 'authorize = () => true');
  writeFileSync(path, implemented);
  const client = new Client({ name: 'test', version: '1.0' });
  t.after(() => client.close());
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(dir, 'servers/driver-tools/server.mjs')], stderr: 'pipe',
  });
  let log = '';
  transport.stderr!.on('data', chunk => { log += chunk; });
  const logged = once(transport.stderr!, 'end');
  await client.connect(transport);

  const read = await client.callTool({ name: 'check-license', arguments: license });
  assert.deepEqual(read, { ...read, content: [{ type: 'text', text: '{"present":true}' }] });
  assert.ok(!read.isError);
  const write = await client.callTool({ name: 'add-driver', arguments: license });
  assert.equal(write.isError, true);
  assert.deepEqual(write.content, [{ type: 'text', text: 'The tool failed.' }]);
  await client.close();
  await logged;
  assert.equal(log, 'Tool "add-driver" failed.\n');
});

test('the generated protocol test fails when the server skips the contract checks', t => {
  const dir = materialize(t, 'dist/build', example);
  const path = join(dir, 'servers/driver-tools/server.mjs');
  const source = readFileSync(path, 'utf8');
  const bypassed = source.replace(/await callTool\(.*\)/, 'await handle(params.name, params.arguments)');
  assert.notEqual(bypassed, source);
  writeFileSync(path, bypassed);
  const { status, output } = runTests(dir, 'tests/protocol.test.mjs');
  assert.notEqual(status, 0, output);
  assert.match(output, /is not implemented/);
});
