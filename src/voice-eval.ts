import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type ApiRunOptions, type ApiScenarioResult, runApiScenario } from './api-runner.js';
import { evaluateAssertions, type ScenarioAssertion, validateAssertions } from './assertions.js';
import { checkSecrets } from './blueprint.js';
import { checkLocalUrl } from './local-runner.js';
import { text, validateScenario } from './scenario.js';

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
  // Runs after the last reply, and throws if the agent has sent anything more.
  finish?(): void;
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

// Lets the adapter clean up. A reply that ignores its signal may never settle, so do not wait for it.
async function release(reply: AsyncIterator<unknown>) {
  try {
    await reply.return?.();
  } catch {
    // The turn already has its result.
  }
}

async function takeTurn(
  call: VoiceCall, reply: AsyncIterator<unknown>, { maxLatencyMs, interrupt }: VoiceTurn, report: VoiceTurnReport, signal: AbortSignal,
) {
  const start = performance.now();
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
  // A cancelled run sends nothing, but still refuses checks that are unapproved or could not run. Find out before
  // the agent acts on the call.
  if (api) await runApiScenario(api.scenario, api.spec, api, AbortSignal.abort());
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
      const reply = call.speak(turn.say)[Symbol.asyncIterator]();
      await takeTurn(call, reply, turn, report, callSignal).finally(() => { release(reply); });
      const { transcript, latencyMs, stopMs, audioBytes, interrupted } = report;
      // The engine limits each call, so the persona checks must not use up what a turn may state.
      report.assertions = [spec.persona ?? [], turn.assertions ?? []].flatMap(assertions =>
        evaluateAssertions({ transcript, latencyMs, stopMs, audioBytes, interrupted }, assertions)
          .map(({ passed }, i) => ({ ...assertions[i], passed })));
      const failed = report.assertions.find(result => !result.passed);
      if (failed) return `Turn ${turns.length} failed at ${failed.path || 'the whole reply'}.`;
      report.passed = true;
    }
    call.finish?.();
    if (!spoken(turns.at(-1).transcript).includes(spoken(expected))) return 'The last reply did not speak the expected confirmation.';
  }

  try {
    const problem = await converse();
    if (problem) return { passed: false, message: problem, turns };
  } catch (error) {
    // An adapter can reject with anything, so an empty error must still fail the run.
    const message = error?.message || 'The voice agent failed.';
    return { passed: false, message: turns.length ? `Turn ${turns.length}: ${message}` : message, turns };
  } finally {
    // The agent cannot act on the call or send more once its results are being checked.
    hangUp.abort();
  }
  return { passed: true, ...(api && await runApiScenario(api.scenario, api.spec, api, signal)), turns };
}

// Answers one caller turn with chunks of text. The signal aborts when the caller interrupts or the call ends.
// A script that stops early for an interruption must yield { interrupted: true } last. Ending normally means it said everything.
export type VoiceReply = (words: string, signal: AbortSignal) => Iterable<VoiceChunk> | AsyncIterable<VoiceChunk>;
const stopSchema = z.strictObject({ interrupted: z.literal(true) });
type VoiceChunk = string | z.infer<typeof stopSchema>;

/** Runs a scripted agent in memory, without a server or audio. */
export function transcriptVoiceAdapter(reply: VoiceReply): VoiceTurnAdapter {
  return {
    async connect(_target, callSignal) {
      let interruption: AbortController;
      return {
        async *speak(words) {
          interruption = new AbortController();
          let interrupted = false;
          for await (const chunk of reply(words, AbortSignal.any([callSignal, interruption.signal]))) {
            if (interrupted) throw new Error('The agent kept talking after it said that it stopped.');
            if (typeof chunk === 'string') yield { type: 'transcript', text: chunk };
            else if (stopSchema.safeParse(chunk).success) interrupted = true;
            else throw new Error('The agent sent an unsupported frame.');
          }
          yield { type: 'end', interrupted };
        },
        interrupt: () => interruption.abort(),
      };
    },
  };
}

// 20 ms of silence as 16-bit mono PCM at 16 kHz, in place of recorded speech.
const syntheticFrame = new Uint8Array(640);

const maxMessageBytes = 32 * 1024;
const maxBacklog = 1024 * 1024;
// Charged for each waiting message besides its size, so that many small ones also reach the limit.
const messageCost = 1024;

function readFrame(data: string | ArrayBuffer): unknown {
  if (typeof data !== 'string') return { type: 'audio', bytes: data.byteLength };
  try {
    const frame = JSON.parse(data);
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
      function hangUp() {
        socket.onmessage = null;
        socket.close();
      }
      signal.addEventListener('abort', hangUp, { once: true });

      // The cost of the messages that no turn has read yet.
      let backlog = 0;
      let interruptSent = false;
      const opened = Promise.withResolvers<void>();
      const frames = new ReadableStream<{ cost: number; frame: unknown; early: boolean }>({
        start(controller) {
          function refuse(problem: string) {
            // Drops the waiting messages.
            controller.error(new Error(problem));
            socket.onclose = null;
            hangUp();
          }
          socket.onopen = () => opened.resolve();
          socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
            const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
            const cost = bytes + messageCost;
            backlog += cost;
            if (bytes > maxMessageBytes) return refuse('The agent sent a message that is too large.');
            if (backlog > maxBacklog) return refuse('The agent sent more than the caller could take in.');
            controller.enqueue({ cost, frame: readFrame(data), early: !interruptSent });
          };
          socket.onclose = () => {
            opened.reject(new Error('The voice connection could not open.'));
            controller.close();
          };
        },
      }).getReader();
      await opened.promise;

      // A waiting message would count as an instant reply to words that the agent has not heard.
      function checkSilence() {
        if (backlog) throw new Error('The agent spoke outside its turn.');
      }
      const send = (message: object) => socket.send(JSON.stringify(message));
      send({ type: 'start', persona });
      return {
        async *speak(words) {
          checkSilence();
          interruptSent = false;
          for (const _ of words.trim().split(/\s+/)) socket.send(syntheticFrame);
          send({ type: 'turn', text: words });
          while (true) {
            const { done, value } = await frames.read();
            if (done) return;
            const { cost, frame, early } = value;
            backlog -= cost;
            // Judged by when it arrived, because it can wait here until after the caller interrupts.
            if (early && (frame as { interrupted?: unknown })?.interrupted === true)
              throw new Error('The agent stopped without an interruption.');
            yield frame;
          }
        },
        interrupt() {
          interruptSent = true;
          send({ type: 'interrupt' });
        },
        finish: checkSilence,
      };
    },
  };
}
