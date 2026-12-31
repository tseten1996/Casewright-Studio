import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { apiSpecDigest, type ApiScenarioSpec } from '../src/api-runner.js';
import { dbAssertionsDigest, sqliteReadOnlyAdapter, type DbAssertionSpec } from '../src/db-assertions.js';
import { RunnerRegistry, runScenario, voiceRunner, type ScenarioRunOptions } from '../src/scenario-runner.js';
import { scenarioDigest, type Scenario } from '../src/scenario.js';
import {
  runVoiceScenario, transcriptVoiceAdapter, validateVoiceSpec, voiceSpecDigest, webSocketVoiceAdapter,
  type VoiceReply, type VoiceRunOptions, type VoiceScenarioSpec,
} from '../src/voice-eval.js';

const scenario = {
  format: 'casewright-scenario/v1', kind: 'voice',
  payload: {
    title: 'Book an appointment', url: 'http://127.0.0.1:4999/voice', persona: 'A hurried caller who gives short answers',
    expected: 'Your appointment is booked for Tuesday at nine',
  },
} as Scenario;

const spec: VoiceScenarioSpec = {
  format: 'casewright-voice-eval/v1',
  persona: [{ check: 'matches', path: '/transcript', pattern: '^(?!.*\\bhuman\\b)', flags: 'is' }],
  turns: [
    { say: 'I need an appointment', maxLatencyMs: 2000, assertions: [{ check: 'matches', path: '/transcript', pattern: 'which day' }] },
    { say: 'Tuesday at nine', maxLatencyMs: 2000 },
  ],
};

const booking: VoiceReply = said => said.startsWith('Tuesday')
  ? ['Done. Your appointment is ', 'booked for\nTuesday at nine.'] : ['Sure, ', 'which day suits you?'];

function run(reply: VoiceReply, change: Partial<VoiceScenarioSpec> = {}, options: Partial<VoiceRunOptions> = {}, signal?: AbortSignal) {
  const changed = { ...spec, ...change };
  return runVoiceScenario(scenario, changed, {
    adapter: transcriptVoiceAdapter(reply), approved: { scenario: scenarioDigest(scenario), spec: voiceSpecDigest(changed) }, ...options,
  }, signal);
}

test('a multi-turn call passes when every reply and the spoken confirmation match', async () => {
  const { passed, message, turns } = await run(booking);
  assert.equal(passed, true, message);
  assert.deepEqual(turns.map(turn => turn.transcript), ['Sure, which day suits you?', 'Done. Your appointment is booked for\nTuesday at nine.']);
  for (const turn of turns) assert.ok(turn.latencyMs >= 0 && turn.latencyMs <= 2000);
  assert.deepEqual(turns[0].assertions.map(({ path, passed }) => [path, passed]), [['/transcript', true], ['/transcript', true]]);
});

test('a missing confirmation, wrong reply or broken persona fails without quoting the reply', async () => {
  for (const [reply, message, count] of [
    [() => ['which day'], 'The last reply did not speak the expected confirmation.', 2],
    [() => ['private words'], 'Turn 1 failed at /transcript.', 1],
    [() => ['I am a human, which day'], 'Turn 1 failed at /transcript.', 1],
  ] as [VoiceReply, string, number][]) {
    const result = await run(reply);
    assert.equal(result.passed, false);
    assert.equal(result.message, message);
    assert.equal(result.turns.length, count);
  }
});

test('nothing is spoken without both current approvals', async () => {
  const silent: VoiceReply = () => assert.fail('The agent must not be reached');
  const approved = { scenario: scenarioDigest(scenario), spec: voiceSpecDigest(spec) };
  for (const [change, message] of [
    [{ scenario: undefined }, /Review and approve this scenario/], [{ scenario: 'a'.repeat(64) }, /does not match its approval/],
    [{ spec: undefined }, /Review and approve this voice specification/], [{ spec: 'a'.repeat(64) }, /changed after approval/],
  ] as const) await assert.rejects(run(silent, {}, { approved: { ...approved, ...change } }), message);
});

test('unsupported, unsafe and secret specifications are rejected without echoing them', () => {
  const [turn] = spec.turns;
  for (const change of [
    { format: 'casewright-voice-eval/v2' }, { mystery: 1 }, { turns: [] }, { turns: [{ ...turn, say: ' ' }] },
    { turns: [{ ...turn, say: 'Hidden\u202etext' }] }, { turns: [{ ...turn, maxLatencyMs: 0 }] },
    { turns: [{ ...turn, interrupt: { afterFrames: 0, maxStopMs: 100 } }] },
    { turns: [{ ...turn, say: 'password=hunter2' }] }, { persona: [{ check: 'mystery' }] },
  ]) assert.throws(() => validateVoiceSpec({ ...spec, ...change }), (error: Error) => !/hunter2|mystery/.test(error.message));
});

const barge = { ...spec.turns[0], say: 'Read me every slot', assertions: undefined, interrupt: { afterFrames: 2, maxStopMs: 1000 } };
const slots = ['Monday at eight, ', 'Monday at nine, ', 'Monday at ten, ', 'Monday at eleven.'];

test('an interrupted agent stops, and the call continues with the next turn', async () => {
  const { passed, message, turns } = await run(async function* (said, interrupted) {
    if (said !== barge.say) return yield* booking(said, interrupted);
    for (const slot of slots) {
      if (interrupted.aborted) return yield { interrupted: true } as const;
      yield slot;
    }
  }, { turns: [barge, spec.turns[1]] });
  assert.equal(passed, true, message);
  assert.equal(turns[0].transcript, 'Monday at eight, Monday at nine, ');
  assert.equal(turns[0].interrupted, true);
  assert.ok(turns[0].stopMs >= 0 && turns[0].stopMs <= 1000);
  assert.equal(turns[1].interrupted, false);
  assert.equal(turns[1].stopMs, undefined);
});

test('an agent that talks over the caller or finishes too early fails the interruption', async () => {
  for (const [reply, message] of [
    [() => slots, 'Turn 1: The agent finished its reply instead of stopping.'],
    // The last word arrives just before the interruption, so nothing was cut short.
    [() => slots.slice(0, 2), 'Turn 1: The agent finished its reply instead of stopping.'],
    [() => ['Only one.'], 'Turn 1: The agent finished before the caller could interrupt.'],
    [async function* () {
      for (const slot of slots) yield slot;
      await new Promise(() => {});
    }, 'Turn 1: The agent did not stop within 50 ms of the interruption.'],
    [async function* () {
      while (true) {
        yield 'and ';
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }, 'Turn 1: The agent did not stop within 50 ms of the interruption.'],
  ] as [VoiceReply, string][]) {
    const result = await run(reply, { turns: [{ ...barge, interrupt: { afterFrames: 2, maxStopMs: 50 } }] });
    assert.equal(result.message, message);
    assert.equal(result.passed, false);
  }
});

test('only an exact acknowledgement that ends the reply counts as stopping', async () => {
  const stopped = { interrupted: true };
  for (const [chunks, message] of [
    [[...slots.slice(0, 2), { interrupted: false }, 'still speaking'], 'Turn 1: The agent sent an unsupported frame.'],
    [[...slots.slice(0, 2), null], 'Turn 1: The agent sent an unsupported frame.'],
    [[...slots.slice(0, 2), { ...stopped, mystery: 1 }], 'Turn 1: The agent sent an unsupported frame.'],
    [[...slots.slice(0, 2), stopped, 'still speaking'], 'Turn 1: The agent kept talking after it said that it stopped.'],
  ] as [any[], string][]) assert.equal((await run(() => chunks, { turns: [barge] })).message, message);

  const { message } = await run(async function* () {
    yield* slots.slice(0, 2);
    yield { interrupted: true } as const;
    await new Promise(() => {});
  }, { turns: [{ ...barge, interrupt: { afterFrames: 2, maxStopMs: 50 } }] });
  assert.equal(message, 'Turn 1: The agent did not stop within 50 ms of the interruption.');
});

test('a slow, silent or endless agent fails its turn', async () => {
  const turns = [{ ...spec.turns[0], maxLatencyMs: 40 }];
  for (const [reply, message] of [
    [async function* () {
      await new Promise(resolve => setTimeout(resolve, 200));
      yield 'which day';
    }, 'Turn 1: The agent did not start its reply within 40 ms.'],
    [() => {
      // Blocks the timer, so only the measured latency can show the delay.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
      return ['which day'];
    }, 'Turn 1: The agent did not start its reply within 40 ms.'],
    [() => [], 'Turn 1: The agent did not reply.'],
    [function* () { while (true) yield 'which day '.repeat(100); }, 'Turn 1: The agent sent a reply that is too long.'],
    [() => [''], 'Turn 1: The agent sent an unsupported frame.'],
  ] as [VoiceReply, string][]) {
    const result = await run(reply, { turns });
    assert.equal(result.message, message);
    assert.equal(result.passed, false);
  }
});

test('cancellation hangs up at once and never passes', async () => {
  const controller = new AbortController();
  const result = await run(() => {
    controller.abort();
    return booking('Tuesday at nine', undefined);
  }, {}, {}, controller.signal);
  assert.equal(result.passed, false);
  assert.equal(result.message, 'Turn 1: The run was cancelled.');
});

test('a scripted reply is told to stop, and released, when its call is cancelled or times out', async () => {
  for (const [cancels, maxLatencyMs, message] of [
    [true, 2000, 'Turn 1: The run was cancelled.'], [false, 30, 'Turn 1: The agent did not start its reply within 30 ms.'],
  ] as const) {
    const controller = new AbortController();
    const released = Promise.withResolvers<boolean>();
    const { message: actual } = await run(async function* (_said, signal) {
      try {
        if (cancels) setImmediate(() => controller.abort());
        await once(signal, 'abort');
        yield 'too late';
      } finally {
        released.resolve(signal.aborted);
      }
    }, { turns: [{ ...spec.turns[0], maxLatencyMs }] }, {}, controller.signal);
    assert.equal(actual, message);
    assert.equal(await released.promise, true);
  }
});

test('a script that is still speaking when its turn fails is released', async () => {
  const released = Promise.withResolvers<void>();
  const { message } = await run(function* () {
    try {
      while (true) yield '';
    } finally {
      released.resolve();
    }
  });
  assert.equal(message, 'Turn 1: The agent sent an unsupported frame.');
  await released.promise;
});

test('a connection that fails without a message never passes or reaches the API', async () => {
  for (const reason of [new Error(), undefined]) {
    const result = await run(booking, {}, { adapter: { connect: () => Promise.reject(reason) } });
    assert.deepEqual(result, { passed: false, message: 'The voice agent failed.', turns: [] });
  }
});

type Send = (message: object | Buffer) => void;
type Received = { type: string; persona?: string; text?: string };

// A WebSocket server for small frames, because Node has only the client.
async function voiceServer(t: TestContext, answer: (message: Received, send: Send, socket: Duplex) => void, records: () => object[] = () => []) {
  const received: Received[] = [];
  const audio = { bytes: 0 };
  const requests = { count: 0, duringCall: 0 };
  const sockets = new Set<Duplex>();
  const hungUp = new Set<Duplex>();
  const server = createServer((_request, response) => {
    requests.count++;
    if ([...sockets].some(socket => !hungUp.has(socket))) requests.duringCall++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ items: records() }));
  }).listen(0, '127.0.0.1');
  server.on('upgrade', (request, socket: Duplex) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const write = (opcode: number, data: Buffer) => {
      const header = data.length < 126 ? Buffer.from([0x80 | opcode, data.length]) : Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 255]);
      socket.write(Buffer.concat([header, data]));
    };
    const send: Send = message => Buffer.isBuffer(message) ? write(2, message) : write(1, Buffer.from(JSON.stringify(message)));
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const short = pending[1] & 127;
        const start = short === 126 ? 8 : 6;
        if (pending.length < start) return;
        const length = short === 126 ? pending.readUInt16BE(2) : short;
        if (pending.length < start + length) return;
        const mask = pending.subarray(start - 4, start);
        const data = Buffer.from(pending.subarray(start, start + length).map((byte, i) => byte ^ mask[i % 4]));
        const opcode = pending[0] & 15;
        pending = pending.subarray(start + length);
        if (opcode === 8) hungUp.add(socket);
        if (opcode === 8) return socket.end(Buffer.from([0x88, 0]));
        if (opcode === 2) audio.bytes += length;
        if (opcode !== 1) continue;
        const message = JSON.parse(String(data)) as Received;
        received.push(message);
        answer(message, send, socket);
      }
    });
  });
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
  });
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, received, audio, requests };
}

const at = (url: string) => ({ ...scenario, payload: { ...scenario.payload, url } }) as Scenario;

function call(url: string, origin: string, turns = spec.turns) {
  const dialled = at(url);
  const spoken = { ...spec, turns };
  return runVoiceScenario(dialled, spoken, {
    adapter: webSocketVoiceAdapter(origin), approved: { scenario: scenarioDigest(dialled), spec: voiceSpecDigest(spoken) },
  });
}

const frame = Buffer.alloc(640);
const reply = (send: Send, text: string) => {
  send(frame);
  send({ type: 'transcript', text });
  send({ type: 'end', interrupted: false });
};

test('a WebSocket call exchanges audio frames and handles an interruption', async t => {
  const { origin, received, audio } = await voiceServer(t, ({ type, text }, send) => {
    if (type === 'interrupt') return send({ type: 'end', interrupted: true });
    if (type !== 'turn') return;
    if (text !== barge.say) return reply(send, scenario.kind === 'voice' && scenario.payload.expected);
    // Never ends unless the caller interrupts.
    for (const slot of slots) send({ type: 'transcript', text: slot });
  });
  const { passed, message, turns } = await call(origin + '/voice', origin, [
    barge, { ...spec.turns[1], assertions: [{ check: 'equals', path: '/audioBytes', value: 640 }] },
  ]);
  assert.equal(passed, true, message);
  assert.equal(turns[0].interrupted, true);
  assert.deepEqual(received.map(({ type }) => type), ['start', 'turn', 'interrupt', 'turn']);
  assert.equal(received[0].persona, 'A hurried caller who gives short answers');
  // One frame for each of the seven spoken words.
  assert.equal(audio.bytes, 7 * 640);
});

test('a WebSocket agent cannot acknowledge an interruption before it happens', async t => {
  const { origin } = await voiceServer(t, ({ type }, send, socket) => {
    if (type !== 'turn') return;
    socket.cork();
    for (const slot of slots) send({ type: 'transcript', text: slot });
    send({ type: 'end', interrupted: true });
    socket.uncork();
  });
  const { passed, message } = await call(origin + '/voice', origin, [barge]);
  assert.equal(passed, false);
  assert.equal(message, 'Turn 1: The agent stopped without an interruption.');
});

test('a broken WebSocket server fails the call', async t => {
  for (const [answer, message] of [
    [(_send: Send, socket: Duplex) => socket.end(Buffer.from([0x88, 0])), 'Turn 1: The agent ended the call before its reply was complete.'],
    [(send: Send) => send({ type: 'audio', bytes: 640 }), 'Turn 1: The agent sent an unsupported frame.'],
    [(send: Send, socket: Duplex) => {
      // One write, so the early reply arrives with the first one.
      socket.cork();
      reply(send, 'which day');
      reply(send, 'too early');
      socket.uncork();
    }, 'Turn 2: The agent spoke outside its turn.'],
  ] as [(send: Send, socket: Duplex) => void, string][]) {
    const { origin } = await voiceServer(t, ({ type }, send, socket) => { if (type === 'turn') answer(send, socket); });
    const result = await call(origin + '/voice', origin);
    assert.equal(result.message, message);
    assert.equal(result.passed, false);
  }
  for (const [extra, message] of [
    [[{ type: 'transcript', text: 'x'.repeat(60_000) }], 'Turn 1: The agent sent a message that is too large.'],
    [Array(5000).fill({ type: 'transcript', text: 'a' }), 'Turn 1: The agent sent more than the caller could take in.'],
  ] as [object[], string][]) {
    const { origin } = await voiceServer(t, ({ type }, send, socket) => {
      if (type !== 'turn') return;
      // Written at once, so the messages arrive faster than the runner reads them.
      socket.cork();
      extra.forEach(send);
      socket.uncork();
    });
    assert.equal((await call(origin + '/voice', origin)).message, message);
  }
  const closed = await voiceServer(t, () => {});
  assert.equal((await call(closed.origin.replace(/\d+$/, '1025') + '/voice', 'http://127.0.0.1:1025')).message, 'The voice connection could not open.');
});

test('a call to any other origin is refused before it connects', async t => {
  const { origin, received } = await voiceServer(t, () => {});
  for (const [url, allowed] of [
    ['https://example.org/voice', origin], [origin.replace('127.0.0.1', 'localhost') + '/voice', origin],
    [origin + '/voice', 'http://127.0.0.1:1024'], [origin + '/voice', ''],
  ]) {
    const { passed, message } = await call(url, allowed);
    assert.equal(passed, false);
    assert.equal(message, 'Choose a URL on the configured local application.');
  }
  assert.deepEqual(received, []);
});

type Appointment = { id: number; day: string };

// A desk whose agent speaks the confirmation, and saves the appointment unless it is broken.
async function bookingDesk(t: TestContext, { saves = true, extra = undefined as object } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'casewright-voice-'));
  const file = join(dir, 'desk.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE appointments (id INTEGER PRIMARY KEY, day TEXT)');
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const desk = await voiceServer(t, ({ type, text }, send, socket) => {
    if (type !== 'turn') return;
    if (!text.startsWith('Tuesday')) return reply(send, 'Sure, which day suits you?');
    if (saves) db.prepare('INSERT INTO appointments (day) VALUES (?)').run('Tuesday');
    socket.cork();
    reply(send, 'Your appointment is booked for Tuesday at nine.');
    if (extra) send(extra);
    socket.uncork();
  }, () => db.prepare('SELECT id, day FROM appointments').all() as Appointment[]);
  return { ...desk, file };
}

const apiSpec: ApiScenarioSpec = {
  format: 'casewright-api-scenario/v1',
  steps: [{
    name: 'List the appointments', method: 'GET', path: '/appointments', status: 200,
    assertions: [{ check: 'equals', path: '/body/items', value: [{ id: 1, day: 'Tuesday' }] }],
  }],
};
const dbSpecs: DbAssertionSpec[] = [{
  name: 'One appointment', sql: 'SELECT id FROM appointments WHERE day = ?', params: ['Tuesday'],
  assertions: [{ check: 'equals', path: '/count', value: 1 }],
}];

function book({ origin, file }: { origin: string; file: string }, { api = true, checks = apiSpec, apiApproval = apiSpecDigest(checks), adapter = webSocketVoiceAdapter(origin), options = {} as Partial<ScenarioRunOptions> } = {}) {
  const dialled = at(origin + '/voice');
  const listed = {
    format: 'casewright-scenario/v1', kind: 'api',
    payload: { title: 'Appointments', url: origin + '/appointments', method: 'GET', status: 200 },
  } as Scenario;
  const approvedDigest = scenarioDigest(dialled);
  const registry = new RunnerRegistry();
  registry.register(voiceRunner({
    spec, adapter, approved: { scenario: approvedDigest, spec: voiceSpecDigest(spec) },
    ...(api && { api: { scenario: listed, spec: checks, origin, approved: { scenario: scenarioDigest(listed), spec: apiApproval } } }),
  }));
  return runScenario(dialled, {
    registry, approvedDigest,
    postDbAssertions: { specs: dbSpecs, approvedDigest: dbAssertionsDigest(dbSpecs), adapter: sqliteReadOnlyAdapter(file) }, ...options,
  });
}

test('one approved scenario verifies the call, its latency, the API and the database', async t => {
  const result = await book(await bookingDesk(t));
  assert.equal(result.verdict, 'passed', result.message);
  assert.equal(result.kind, 'voice');
  const { turns, steps, dbAssertions } = result.evidence as Record<string, Record<string, unknown>[]>;
  assert.equal(turns.length, 2);
  assert.ok(turns.every(turn => typeof turn.latencyMs === 'number' && turn.passed));
  assert.equal(steps[0].passed, true);
  assert.equal(dbAssertions[0].count, 1);
});

test('a spoken confirmation without a saved appointment fails on the API and on the database', async t => {
  const desk = await bookingDesk(t, { saves: false });
  const viaApi = await book(desk);
  assert.equal(viaApi.verdict, 'failed');
  assert.equal(viaApi.message, 'Step "List the appointments" failed at /body/items.');
  assert.equal((viaApi.evidence.turns as object[]).length, 2);
  const viaDb = await book(desk, { api: false });
  assert.equal(viaDb.verdict, 'failed');
  assert.equal(viaDb.message, 'Database check "One appointment" failed at /count.');
});

test('unapproved API checks stop the run before the call', async t => {
  const desk = await bookingDesk(t);
  for (const apiApproval of ['', 'a'.repeat(64)]) {
    const result = await book(desk, { apiApproval });
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, /API specification/);
  }
  assert.deepEqual(desk.received, []);
});

test('API checks that could not run stop the run before the call', async t => {
  const desk = await bookingDesk(t);
  const [step] = apiSpec.steps;
  for (const [change, message] of [
    [{ path: '/other' }, /first step must have/], [{ headers: { Authorization: 'Bearer {{env.DESK_KEY}}' } }, /Provide a value for DESK_KEY/],
  ] as [Partial<typeof step>, RegExp][]) {
    const result = await book(desk, { checks: { ...apiSpec, steps: [{ ...step, ...change }] } });
    assert.equal(result.cause, 'runner error');
    assert.match(result.message, message);
  }
  assert.deepEqual(desk.received, []);
  assert.equal(desk.requests.count, 0);
});

test('a failed connection skips the API and database checks', async t => {
  const desk = await bookingDesk(t);
  const result = await book(desk, { adapter: { connect: () => Promise.reject(new Error()) } });
  assert.equal(result.verdict, 'failed');
  assert.deepEqual(result.evidence, { turns: [] });
  assert.equal(desk.requests.count, 0);
});

test('anything the agent sends after its last reply fails the call before the API checks', async t => {
  for (const extra of [{ type: 'mystery' }, { type: 'transcript', text: 'One more thing' }]) {
    const desk = await bookingDesk(t, { extra });
    const result = await book(desk);
    assert.equal(result.verdict, 'failed');
    assert.equal(result.message, 'Turn 2: The agent spoke outside its turn.');
    assert.equal(desk.requests.count, 0);
  }
});

test('the call ends before the API checks start', async t => {
  const desk = await bookingDesk(t);
  assert.equal((await book(desk)).verdict, 'passed');
  assert.deepEqual(desk.requests, { count: 1, duringCall: 0 });
});

test('the deadline ends a call that never answers', async t => {
  const { origin } = await voiceServer(t, () => {});
  const result = await book({ origin, file: '' }, { options: { timeoutMs: 100, postDbAssertions: undefined } });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.cause, 'timed out');
  assert.ok(result.durationMs < 1500, String(result.durationMs));
});
