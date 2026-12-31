import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type ApiRunOptions, type ApiScenarioResult, apiSpecDigest, runApiScenario } from './api-runner.js';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';
import { checkLocalUrl } from './local-runner.js';
import { validateScenario } from './scenario.js';

// Hidden and reordering characters could make approved text differ from what a person read.
const text = z.string().max(4000)
  .refine(value => value.trim() !== '' && !/[^\P{Cc}\n\t]|[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
const milliseconds = z.int().min(1).max(60_000);

const specSchema = z.strictObject({
  format: z.literal('casewright-voice-eval/v1'),
  // Checks that every reply must pass, such as never claiming to be a person.
  persona: z.array(z.custom<ScenarioAssertion>()).optional(),
  turns: z.array(z.strictObject({
    say: text,
    // The longest wait from the end of the caller's words to the first frame of the reply.
    maxLatencyMs: milliseconds,
    // Speaks over the agent after this many frames of its reply, and limits how long it may keep talking.
    interrupt: z.strictObject({ afterFrames: z.int().min(1).max(1000), maxStopMs: milliseconds }).optional(),
    // validateAssertions checks these. Paths point into { transcript, latencyMs, stopMs, audioBytes, interrupted }.
    assertions: z.array(z.custom<ScenarioAssertion>()).optional(),
  })).min(1).max(50),
});
export type VoiceScenarioSpec = z.infer<typeof specSchema>;
type VoiceTurn = VoiceScenarioSpec['turns'][number];

const maxTranscript = 20_000;
const maxFrames = 10_000;
const connectMs = 10_000;
// The longest silence inside a reply.
const silenceMs = 10_000;

const frameSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('transcript'), text: z.string().min(1).max(maxTranscript) }),
  z.strictObject({ type: z.literal('audio'), bytes: z.int().min(1) }),
  // Ends a reply, and says whether the agent stopped early because the caller interrupted.
  z.strictObject({ type: z.literal('end'), interrupted: z.boolean() }),
]);

export interface VoiceCall {
  // Speaks one caller turn and yields the reply. Frames are untrusted, so the runner validates them.
  speak(words: string): AsyncIterable<unknown>;
  interrupt(): void;
}

export interface VoiceTurnAdapter {
  // The call ends when the signal aborts.
  connect(target: { url: string; persona: string }, signal: AbortSignal): Promise<VoiceCall>;
}

// Holds the transcript as received, so scrub it before showing or saving it.
export type VoiceTurnReport = {
  say: string; transcript: string; latencyMs?: number; stopMs?: number; audioBytes: number; interrupted: boolean; passed: boolean;
  assertions: (ScenarioAssertion & { passed: boolean })[];
};
export type VoiceScenarioResult = { passed: boolean; message?: string; turns: VoiceTurnReport[] } & Partial<Pick<ApiScenarioResult, 'steps' | 'faults'>>;

export type VoiceRunOptions = {
  adapter: VoiceTurnAdapter;
  // Take both digests from the stored human approvals. Never compute them from the input being used.
  approved: { scenario: string | undefined; spec: string | undefined };
  // Requests that check what the call left behind, after it passes. They need approvals of their own.
  api?: { scenario: unknown; spec: unknown } & ApiRunOptions;
};

export function validateVoiceSpec(input: unknown): VoiceScenarioSpec {
  const result = specSchema.safeParse(input);
  if (!result.success) {
    // Zod can quote unknown keys, so name only the known path.
    const field = ['Voice specification', result.error.issues[0].path.join('.')].filter(Boolean).join(' ');
    throw new Error(`${field} is missing, unsupported or has an unknown field.`);
  }
  const spec = result.data;
  spec.turns.forEach(({ say }, i) => checkSecrets(say, ['turns', i, 'say']));
  if (spec.persona) spec.persona = validateAssertions(spec.persona);
  for (const turn of spec.turns) if (turn.assertions) turn.assertions = validateAssertions(turn.assertions);
  return spec;
}

export function voiceSpecDigest(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(validateVoiceSpec(input))).digest('hex');
}

function checkApproved(scenarioInput: unknown, specInput: unknown, approved: VoiceRunOptions['approved']) {
  if (!approved?.scenario) throw new Error('Review and approve this scenario before running it.');
  if (!approved.spec) throw new Error('Review and approve this voice specification before running it.');
  const scenario = validateScenario(scenarioInput, approved.scenario);
  if (scenario.kind !== 'voice') throw new Error('Only a voice scenario has a call to make.');
  const spec = validateVoiceSpec(specInput);
  if (voiceSpecDigest(spec) !== approved.spec)
    throw new Error('The voice specification changed after approval. Review and approve this version.');
  return { payload: scenario.payload, spec };
}

// runApiScenario checks this too, but only after the agent may have acted on the call.
function checkApiApproved({ scenario, spec, approved }: VoiceRunOptions['api']) {
  if (!approved?.scenario || !approved.spec) throw new Error('Review and approve these API checks before running them.');
  validateScenario(scenario, approved.scenario);
  if (apiSpecDigest(spec) !== approved.spec)
    throw new Error('The API checks changed after approval. Review and approve this version.');
}

// Stops waiting at the limit or on cancellation, whatever the adapter does.
async function within<T>(work: Promise<T>, ms: number, problem: string, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(new Error('The run was cancelled.'));
  const timer = setTimeout(() => stopped.reject(new Error(problem)), ms);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([stopped.promise, work]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function takeTurn(call: VoiceCall, { say, maxLatencyMs, interrupt }: VoiceTurn, report: VoiceTurnReport, signal: AbortSignal) {
  const start = performance.now();
  const reply = call.speak(say)[Symbol.asyncIterator]();
  // Blocking work can delay a timer, so each limit is also measured when the frame arrives.
  let limit = { from: start, ms: maxLatencyMs, problem: `The agent did not start its reply within ${maxLatencyMs} ms.` };
  for (let frames = 0; frames < maxFrames; frames++) {
    const { from, ms, problem } = limit;
    const { done, value } = await within(reply.next(), from + ms - performance.now(), problem, signal);
    const now = performance.now();
    if (now - from > ms) throw new Error(problem);
    if (done) throw new Error('The agent ended the call before its reply was complete.');
    const { data: frame } = frameSchema.safeParse(value);
    if (!frame) throw new Error('The agent sent an unsupported frame.');

    const interrupting = interrupt && frames >= interrupt.afterFrames;
    if (frame.type === 'end') {
      report.interrupted = frame.interrupted;
      if (!frames) throw new Error('The agent did not reply.');
      if (interrupt && !interrupting) throw new Error('The agent finished before the caller could interrupt.');
      if (interrupting && !frame.interrupted) throw new Error('The agent finished its reply instead of stopping.');
      if (!interrupt && frame.interrupted) throw new Error('The agent stopped without an interruption.');
      if (interrupting) report.stopMs = Math.round(now - from);
      return;
    }
    if (!frames) report.latencyMs = Math.round(now - start);
    if (frame.type === 'audio') report.audioBytes += frame.bytes;
    else report.transcript += frame.text;
    if (report.transcript.length > maxTranscript) break;

    if (frames + 1 === interrupt?.afterFrames) {
      const { maxStopMs } = interrupt;
      limit = { from: now, ms: maxStopMs, problem: `The agent did not stop within ${maxStopMs} ms of the interruption.` };
      call.interrupt();
    } else if (!interrupting) limit = { from: now, ms: silenceMs, problem: 'The agent stopped in the middle of its reply.' };
  }
  throw new Error('The agent sent a reply that is too long.');
}

const spoken = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();

export async function runVoiceScenario(
  scenarioInput: unknown, specInput: unknown, { adapter, approved, api }: VoiceRunOptions, signal?: AbortSignal,
): Promise<VoiceScenarioResult> {
  const { payload, spec } = checkApproved(scenarioInput, specInput, approved);
  if (api) checkApiApproved(api);
  const { url, persona, expected } = payload;
  const hangUp = new AbortController();
  const callSignal = signal ? AbortSignal.any([signal, hangUp.signal]) : hangUp.signal;
  const turns: VoiceTurnReport[] = [];

  // Returns the reason for a failure.
  async function converse(): Promise<string | undefined> {
    const call = await within(adapter.connect({ url, persona }, callSignal), connectMs, 'The agent did not answer the call.', callSignal);
    for (const turn of spec.turns) {
      const report: VoiceTurnReport = { say: turn.say, transcript: '', audioBytes: 0, interrupted: false, passed: false, assertions: [] };
      turns.push(report);
      await takeTurn(call, turn, report, callSignal);
      const { transcript, latencyMs, stopMs, audioBytes, interrupted } = report;
      // The engine limits each call, so the persona checks must not use up what a turn may state.
      report.assertions = [spec.persona ?? [], turn.assertions ?? []].flatMap(assertions =>
        evaluateAssertions({ transcript, latencyMs, stopMs, audioBytes, interrupted }, assertions)
          .map(({ passed }, i) => ({ ...assertions[i], passed })));
      const failed = report.assertions.find(result => !result.passed);
      if (failed) return `Turn ${turns.length} failed at ${failed.path || 'the whole reply'}.`;
      report.passed = true;
    }
    if (!spoken(turns.at(-1).transcript).includes(spoken(expected))) return 'The last reply did not speak the expected confirmation.';
  }

  try {
    const message = await converse().catch((error: Error) => `${turns.length ? `Turn ${turns.length}: ` : ''}${error.message}`);
    if (message) return { passed: false, message, turns };
    return { passed: true, ...(api && await runApiScenario(api.scenario, api.spec, api, signal)), turns };
  } finally {
    hangUp.abort();
  }
}

// Answers one caller turn with chunks of text. The signal aborts when the caller interrupts.
export type VoiceReply = (words: string, interrupted: AbortSignal) => Iterable<string> | AsyncIterable<string>;

/** Runs a scripted agent in memory, without a server or audio. */
export function transcriptVoiceAdapter(reply: VoiceReply): VoiceTurnAdapter {
  return {
    async connect() {
      let interruption: AbortController;
      return {
        async *speak(words) {
          interruption = new AbortController();
          const { signal } = interruption;
          let keptTalking = false;
          for await (const text of reply(words, signal)) {
            keptTalking = signal.aborted;
            yield { type: 'transcript', text };
          }
          yield { type: 'end', interrupted: signal.aborted && !keptTalking };
        },
        interrupt: () => interruption.abort(),
      };
    },
  };
}

// 20 ms of silence as 16-bit mono PCM at 16 kHz, in place of recorded speech.
const syntheticFrame = new Uint8Array(640);

function readFrame(data: unknown): unknown {
  if (data instanceof ArrayBuffer) return { type: 'audio', bytes: data.byteLength };
  try {
    const frame = JSON.parse(String(data));
    // Only binary frames count as audio.
    return frame?.type === 'audio' ? undefined : frame;
  } catch {
    return undefined;
  }
}

/** Calls a voice agent on the local application. The origin comes from the server configuration, never from a scenario. */
export function webSocketVoiceAdapter(origin: string): VoiceTurnAdapter {
  return {
    async connect({ url, persona }, signal) {
      checkLocalUrl(url, origin);
      signal.throwIfAborted();
      const socket = new WebSocket(url.replace('http:', 'ws:'));
      socket.binaryType = 'arraybuffer';
      signal.addEventListener('abort', () => socket.close(), { once: true });

      // Frames that no turn has read yet.
      let waiting = 0;
      const opened = Promise.withResolvers<void>();
      const frames = new ReadableStream<unknown>({
        start(controller) {
          socket.onopen = () => opened.resolve();
          socket.onmessage = ({ data }) => {
            waiting++;
            controller.enqueue(readFrame(data));
          };
          socket.onclose = () => {
            opened.reject(new Error('The voice connection could not open.'));
            controller.close();
          };
        },
      }).getReader();
      await opened.promise;

      const send = (message: object) => socket.send(JSON.stringify(message));
      send({ type: 'start', persona });
      return {
        async *speak(words) {
          // An early frame would count as an instant reply to words that the agent has not heard.
          if (waiting) throw new Error('The agent spoke outside its turn.');
          for (const _ of words.trim().split(/\s+/)) socket.send(syntheticFrame);
          send({ type: 'turn', text: words });
          while (true) {
            const { done, value } = await frames.read();
            if (done) return;
            waiting--;
            yield value;
          }
        },
        interrupt: () => send({ type: 'interrupt' }),
      };
    },
  };
}
