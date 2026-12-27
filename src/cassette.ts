import { isDeepStrictEqual } from 'node:util';

export type CassetteEntry = { kind: 'llm' | 'tool'; name: string; request: unknown } &
  ({ response: unknown } | { error: string });
export type Cassette = { format: 'casewright-cassette/v1'; entries: CassetteEntry[] };

// Recording and replay share this middleware, so callers wrap each LLM turn or tool call once.
export interface CassetteSession {
  replaying: boolean;
  call<T>(kind: CassetteEntry['kind'], name: string, request: unknown, live: () => Promise<T>): Promise<T>;
}

function toJson(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error('Cassette values must be JSON.');
  return JSON.parse(text);
}

export function recordCassette(): CassetteSession & { cassette(): Cassette } {
  const entries: Array<Partial<CassetteEntry>> = [];
  return {
    replaying: false,
    async call(kind, name, request, live) {
      // Reserve the slot before awaiting so concurrent calls keep the order they started in.
      const entry: Record<string, unknown> = { kind, name, request: toJson(request) };
      entries.push(entry);
      let response: Awaited<ReturnType<typeof live>>;
      try {
        response = await live();
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
      entry.response = toJson(response);
      return response;
    },
    cassette(): Cassette {
      if (entries.some(entry => !('response' in entry || 'error' in entry)))
        throw new Error('Cassette has an unfinished call.');
      return { format: 'casewright-cassette/v1', entries: structuredClone(entries) as CassetteEntry[] };
    },
  };
}

export function replayCassette(input: Cassette): CassetteSession & { finish(): void } {
  const { entries } = structuredClone(input);
  let played = 0;
  let mismatch: Error | undefined;
  return {
    replaying: true,
    async call<T>(kind, name, request) {
      if (mismatch) throw mismatch;
      const entry = entries[played];
      const actual = { kind, name, request: toJson(request) };
      if (!entry || !isDeepStrictEqual({ kind: entry.kind, name: entry.name, request: entry.request }, actual)) {
        const expected = entry ? entry.kind + ' ' + entry.name : 'no further calls';
        mismatch = new Error(`Cassette mismatch at call ${played + 1}: expected ${expected}, received ${kind} ${actual.name}` +
          (entry?.kind === kind && entry.name === actual.name ? ' with different arguments.' : '.'));
        throw mismatch;
      }
      played++;
      if ('error' in entry) throw new Error(entry.error);
      return entry.response as T;
    },
    finish() {
      if (mismatch) throw mismatch;
      const left = entries.length - played;
      if (left) throw new Error(`Cassette has ${left} unplayed call${left === 1 ? '' : 's'}.`);
    },
  };
}
