import test from 'node:test';
import assert from 'node:assert/strict';
import { recordCassette, replayCassette } from '../src/cassette.js';

const offline = async (): Promise<never> => { throw new Error('Replay must not call the live tool.'); };

async function recordSession() {
  const recorder = recordCassette();
  await recorder.call('llm', 'mock', { prompt: 'Find order 7' }, async () => ({ tool: 'find_order' }));
  await recorder.call('tool', 'find_order', { id: 7, open: true }, async () => ({ content: [{ type: 'text', text: 'Shipped' }] }));
  return recorder.cassette();
}

test('replays a recorded session exactly without calling the live tool', async () => {
  const cassette = await recordSession();
  assert.equal(JSON.stringify(cassette), JSON.stringify(await recordSession()));

  const replay = replayCassette(JSON.parse(JSON.stringify(cassette)));
  assert.deepEqual(await replay.call('llm', 'mock', { prompt: 'Find order 7' }, offline), { tool: 'find_order' });
  assert.deepEqual(await replay.call('tool', 'find_order', { open: true, id: 7 }, offline),
    { content: [{ type: 'text', text: 'Shipped' }] });
  replay.finish();
});

test('returns the live response while recording and replays failures', async () => {
  const recorder = recordCassette();
  const live = { ok: true };
  assert.equal(await recorder.call('tool', 'ping', {}, async () => live), live);
  await assert.rejects(recorder.call('tool', 'broken', {}, async () => { throw new Error('Not found'); }), { message: 'Not found' });

  const replay = replayCassette(recorder.cassette());
  await replay.call('tool', 'ping', {}, offline);
  await assert.rejects(replay.call('tool', 'broken', {}, offline), { message: 'Not found' });
  replay.finish();
});

test('keeps concurrent calls in the order they started', async () => {
  const recorder = recordCassette();
  let release: (value: string) => void;
  const slow = recorder.call('tool', 'slow', {}, () => new Promise<string>(resolve => { release = resolve; }));
  await recorder.call('tool', 'fast', {}, async () => 'second');
  assert.throws(() => recorder.cassette(), { message: 'Cassette has an unfinished call.' });
  release('first');
  await slow;
  assert.deepEqual(recorder.cassette().entries.map(entry => entry.name), ['slow', 'fast']);
});

test('strict replay rejects drift and stays failed', async () => {
  const cassette = await recordSession();
  const drifted: Array<[kind: 'llm' | 'tool', name: string, request: unknown]> = [
    ['llm', 'mock', { prompt: 'Find order 8' }],
    ['llm', 'other', { prompt: 'Find order 7' }],
    ['tool', 'mock', { prompt: 'Find order 7' }],
    ['tool', 'delete_order', { id: 7 }],
  ];
  for (const [kind, name, request] of drifted) {
    const replay = replayCassette(cassette);
    await assert.rejects(replay.call(kind, name, request, offline), /^Error: Cassette mismatch at call 1:/);
    await assert.rejects(replay.call('llm', 'mock', { prompt: 'Find order 7' }, offline), /mismatch at call 1/);
    assert.throws(() => replay.finish(), /mismatch at call 1/);
  }
});

test('strict replay rejects extra and missing calls', async () => {
  const empty = replayCassette(recordCassette().cassette());
  await assert.rejects(empty.call('tool', 'find_order', {}, offline), /mismatch at call 1/);
  const partial = replayCassette(await recordSession());
  await partial.call('llm', 'mock', { prompt: 'Find order 7' }, offline);
  assert.throws(() => partial.finish(), { message: 'Cassette has 1 unplayed call.' });
});
