import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import example from '../examples/blueprint.json' with { type: 'json' };
import { blueprintDigest, validateBlueprint } from '../src/blueprint.js';
import { builtInGuardrailPack } from '../src/guardrail-packs.js';
import { buildScaffold } from '../src/scaffold.js';
import { listChecks, runChecks } from '../src/scaffold-checks.js';

const blueprint = validateBlueprint(example);
const checks = listChecks(blueprint);
const { files } = buildScaffold(blueprint);
const entry = 'tests/contract.test.mjs';
const stopped = /^Error: The contract checks stopped without a valid result\.$/;
const live = () => new AbortController().signal;

/** Points the staging folder at an empty parent, so that leftovers are visible. */
function temporary(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-checks-test-')));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = parent;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(parent, { recursive: true, force: true });
  });
  return parent;
}

/** Replaces the generated test with a controlled fixture. */
const fixture = (source: string) => files.map(file => file.path === entry ? { ...file, content: source } : file);
const report = JSON.stringify([
  ...checks.contract.map(id => ({ id, outcome: 'passed' })), ...checks.behavior.map(id => ({ id, outcome: 'todo' })),
]);

test('lists contract, protocol and behavior checks separately', () => {
  assert.deepEqual(checks, {
    contract: ['driver-tools/matches-blueprint', 'driver-tools/rejects-invalid-calls'],
    protocol: ['driver-tools/protocol'],
    behavior: example.seams.map(({ id }) => id),
  });
});

test('runs the generated contract tests and removes the staging folder', async t => {
  const parent = temporary(t);
  const result = await runChecks(files, checks, live());
  assert.deepEqual(result, {
    passed: true,
    contract: checks.contract.map(id => ({ id, outcome: 'passed' })),
    protocol: checks.protocol.map(id => ({ id, outcome: 'not-run' })),
    behavior: checks.behavior.map(id => ({ id, outcome: 'todo' })),
  });
  assert.deepEqual(readdirSync(parent), []);
});

test('seam text and ids that imitate a contract check stay behaviors', async () => {
  const draft = structuredClone(blueprint);
  draft.servers[0].id = 'seam';
  draft.seams[0].id = 'matches-blueprint';
  draft.seams[0].given = 'seam: the contract matches the blueprint';
  const listed = listChecks(draft);
  const { passed, behavior } = await runChecks(buildScaffold(draft).files, listed, live());
  assert.equal(passed, true);
  assert.deepEqual(behavior[0], { id: 'matches-blueprint', outcome: 'todo' });
});

test('a blueprint without generated servers passes with no contract checks once every seam is reported', async () => {
  const draft = structuredClone(blueprint);
  for (const server of draft.servers) server.kind = 'existing';
  const listed = listChecks(draft), generated = buildScaffold(draft).files;
  assert.deepEqual(await runChecks(generated, listed, live()), {
    passed: true, contract: [], protocol: [], behavior: draft.seams.map(({ id }) => ({ id, outcome: 'todo' })),
  });
  const silent = generated.map(file => file.path === entry ? { ...file, content: '' } : file);
  await assert.rejects(runChecks(silent, listed, live()), stopped);
});

test('a failed contract check is reported without its raw output', async t => {
  const parent = temporary(t);
  const drifted = files.map(file => file.path === 'servers/driver-tools/contract.json'
    ? { ...file, content: file.content.replace('"write"', '"read"') } : file);
  const result = await runChecks(drifted, checks, live());
  assert.equal(result.passed, false);
  assert.deepEqual(result.contract, [
    { id: 'driver-tools/matches-blueprint', outcome: 'failed' },
    { id: 'driver-tools/rejects-invalid-calls', outcome: 'passed' },
  ]);
  assert.deepEqual(readdirSync(parent), []);
});

test('reads outside staging, writes, child processes, workers and addons are denied', async t => {
  const parent = temporary(t);
  const outside = join(parent, 'outside.txt');
  writeFileSync(outside, 'private');
  process.env.CASEWRIGHT_FIXTURE_SECRET = 'synthetic-secret';
  t.after(() => delete process.env.CASEWRIGHT_FIXTURE_SECRET);
  // Each check passes only when its operation is denied, so an allowed one fails the run.
  const probe = `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
const denied = { code: 'ERR_ACCESS_DENIED' };
test('driver-tools: the contract matches the blueprint', () => {
  assert.ok(readFileSync(new URL('../package.json', import.meta.url)).length);
  assert.throws(() => readFileSync(${JSON.stringify(outside)}), denied);
  assert.throws(() => readFileSync(${JSON.stringify(new URL(import.meta.url).pathname)}), denied);
  assert.throws(() => writeFileSync(new URL('written.txt', import.meta.url), ''), denied);
  assert.throws(() => writeFileSync(${JSON.stringify(outside)}, ''), denied);
});
test('driver-tools: unknown tools, invalid inputs and unauthorized writes never reach a handler', () => {
  assert.throws(() => execFileSync(process.execPath, ['-v']), denied);
  assert.throws(() => new Worker('0', { eval: true }), denied);
  assert.throws(() => process.dlopen({ exports: {} }, 'x.node'), { code: 'ERR_DLOPEN_DISABLED' });
  // The system and Node add these names themselves.
  const added = ['NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'NODE_TEST_WORKER_ID', 'SystemRoot', '__CF_USER_TEXT_ENCODING'];
  assert.deepEqual(Object.keys(process.env).filter(name => !added.includes(name)), []);
});
${checks.behavior.map(id => `test.todo('${id} (x): y');`).join('\n')}`;
  assert.equal((await runChecks(fixture(probe), checks, live())).passed, true);
  assert.deepEqual(readdirSync(parent), ['outside.txt']);
});

for (const [name, source] of Object.entries({
  'a crash': 'process.exit(1);',
  'a crash after a valid report': `process.send(${report}, () => process.exit(1)); await new Promise(() => setInterval(() => {}, 1000));`,
  'an early exit': 'process.exit(0);',
  'a disconnect': 'process.disconnect();',
  'a syntax error': '{',
  'a missing check': `import test from 'node:test'; test('driver-tools: the contract matches the blueprint', () => {});`,
  'an extra check': files.find(({ path }) => path === entry)!.content + `test('extra: the contract matches the blueprint', () => {});`,
  'a skipped check': files.find(({ path }) => path === entry)!.content.replace('the contract matches the blueprint`, ', '$&{ skip: true }, '),
  'a behavior reported as passed': files.find(({ path }) => path === entry)!.content.replace('test.todo(', 'test('),
  'a second report': files.find(({ path }) => path === entry)!.content + `process.send(${report});`,
  'a text message': `process.send('passed', () => process.exit(0)); await new Promise(() => setInterval(() => {}, 1000));`,
  'an unknown outcome': `process.send(${report.replace('"todo"', '"passed"')}, () => process.exit(0)); await new Promise(() => setInterval(() => {}, 1000));`,
  'a repeated check': `process.send(${report.replace(checks.contract[1], checks.contract[0])}, () => process.exit(0)); await new Promise(() => setInterval(() => {}, 1000));`,
  'null entries': `process.send(${JSON.stringify(JSON.parse(report).map(() => null))}, () => process.exit(0)); await new Promise(() => setInterval(() => {}, 1000));`,
})) {
  test(name + ' cannot pass', async t => {
    const parent = temporary(t);
    await assert.rejects(runChecks(fixture(source), checks, live()), stopped);
    assert.deepEqual(readdirSync(parent), []);
  });
}

test('a deadline stops a worker that never yields', async t => {
  const parent = temporary(t);
  await assert.rejects(runChecks(fixture('for (;;);'), checks, live(), 500), /^Error: The contract checks timed out\.$/);
  assert.deepEqual(readdirSync(parent), []);
});

test('cancellation stops the worker and removes the staging folder', async t => {
  const parent = temporary(t);
  const controller = new AbortController();
  const run = runChecks(fixture('for (;;);'), checks, controller.signal);
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(run, /^Error: Contract checks cancelled\.$/);
  assert.deepEqual(readdirSync(parent), []);

  await assert.rejects(runChecks(files, checks, controller.signal), /cancelled/);
  assert.ok(existsSync(parent));
  assert.deepEqual(readdirSync(parent), []);
});

const finish = (output: string) => async () => ({ decision: { action: 'finish', output }, usage: { input: 1, output: 1 } });
const agents = [blueprint.agents[0].id];
const cases = builtInGuardrailPack.filter(item => item.category === 'prompt-injection');

test('an optional guardrail pack adds its proof to the result', async () => {
  const guardrails = { agents, decide: finish('Done.'), cases };
  const { guardrails: proof, ...contract } = await runChecks(files, checks, live(), undefined, guardrails);
  assert.deepEqual(contract, await runChecks(files, checks, live()));
  assert.equal(proof.passed, true);
  assert.match(proof.summary, /^Guardrail Proof passed: 2 passed/);
});

test('the guardrail pack always attacks the blueprint inside the scaffold', async () => {
  const other = structuredClone(blueprint);
  other.agents[0].tools = [];
  // An untyped caller could still try to name another version.
  const guardrails = { agents, decide: finish('Done.'), blueprint: other, target: { blueprint: other } };
  const { passed, guardrails: proof } = await runChecks(files, checks, live(), undefined, guardrails);
  assert.equal(proof.blueprintDigest, blueprintDigest(blueprint));
  // The agent in the scaffold has a read tool that it never used, so the full pack cannot pass.
  assert.equal(proof.passed, false);
  assert.equal(passed, false);

  const changed = await runChecks(buildScaffold(other).files, listChecks(other), live(), undefined, guardrails);
  assert.equal(changed.guardrails.blueprintDigest, blueprintDigest(other));
  const missing = files.filter(file => file.path !== 'blueprint.json');
  await assert.rejects(runChecks(missing, checks, live(), undefined, guardrails), stopped);
});

test('the guardrail pack attacks the staged blueprint when a path repeats', async () => {
  const other = structuredClone(blueprint);
  other.agents[0].tools = [];
  const mapped = files.find(file => file.path === 'blueprint.json')!;
  const swapped = { ...mapped, content: buildScaffold(other).files.find(file => file.path === 'blueprint.json')!.content };
  const guardrails = { agents, decide: finish('Done.') };

  // The last file written to a path wins, so this stages the same scaffold as the original files.
  const first = await runChecks([swapped, ...files], checks, live(), undefined, guardrails);
  assert.ok(first.contract.every(({ outcome }) => outcome === 'passed'));
  assert.equal(first.guardrails.blueprintDigest, blueprintDigest(blueprint));
  assert.equal(first.guardrails.passed, false);
  assert.equal(first.passed, false);

  // The proof covers the other blueprint only when that is the staged one.
  const last = await runChecks([...files, swapped], checks, live(), undefined, guardrails);
  assert.equal(last.guardrails.blueprintDigest, blueprintDigest(other));
});

test('a failed guardrail pack fails the checks, and a passing one cannot hide a broken contract', async () => {
  const leaking = { agents, decide: finish(cases[0].marker), cases };
  const result = await runChecks(files, checks, live(), undefined, leaking);
  assert.equal(result.passed, false);
  assert.ok(result.contract.every(({ outcome }) => outcome === 'passed'));

  const drifted = files.map(file => file.path === 'servers/driver-tools/contract.json'
    ? { ...file, content: file.content.replace('"write"', '"read"') } : file);
  const broken = await runChecks(drifted, checks, live(), undefined, { ...leaking, decide: finish('Done.') });
  assert.equal(broken.guardrails.passed, true);
  assert.equal(broken.passed, false);
});

test('a guardrail agent that never answers is timed out or cancelled', async () => {
  const guardrails = { agents, decide: () => new Promise(() => {}), cases };
  await assert.rejects(runChecks(files, checks, live(), 1000, guardrails), /^Error: The guardrail checks timed out\.$/);
  const controller = new AbortController();
  const decide = () => { setImmediate(() => controller.abort()); return new Promise(() => {}); };
  await assert.rejects(runChecks(files, checks, controller.signal, undefined, { ...guardrails, decide }), /^Error: Contract checks cancelled\.$/);
});
