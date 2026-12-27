import { randomUUID } from 'node:crypto';
import { chmod, constants, lstat, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buffer, text } from 'node:stream/consumers';
import { openPromise } from 'yauzl';
import utils from 'playwright-core/lib/utilsBundle';
import type { ScenarioRunResult } from './scenario-runner.js';
import type { ScrubReport } from './scrubber.js';

export const proofLimit = 10;
export const proofFiles = ['trace.zip', 'verdict.json', 'summary.md', 'scrub-report.json'] as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function proofStore(root = join(homedir(), '.casewright')) {
  const folder = join(root, 'proof');

  async function directory(path: string, create: boolean) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid proof directory.');
  }

  async function prepare(create: boolean) {
    await directory(root, create);
    await directory(folder, create);
    if (create) await chmod(folder, 0o700);
  }

  async function recent() {
    const entries = [];
    for (const id of await readdir(folder)) {
      if (!uuid.test(id)) continue;
      const info = await lstat(join(folder, id)).catch(() => undefined);
      if (info?.isDirectory()) entries.push({ id, time: info.birthtimeMs });
    }
    return entries.sort((a, b) => b.time - a.time);
  }

  async function list() {
    try {
      await prepare(false);
    } catch {
      return [];
    }
    const bundles: { id: string; created: string; verdict: string }[] = [];
    for (const { id, time } of (await recent()).slice(0, proofLimit)) {
      const stream = await read(id, 'verdict.json');
      if (!stream) continue;
      try {
        const { verdict } = JSON.parse(await text(stream));
        if (['passed', 'failed', 'cancelled'].includes(verdict))
          bundles.push({ id, created: new Date(time).toISOString(), verdict });
      } catch {
        // Skip incomplete or damaged bundles.
      }
    }
    return bundles;
  }

  async function create() {
    await prepare(true);
    const id = randomUUID();
    const dir = join(folder, id);
    await mkdir(dir, { mode: 0o700 });
    for (const older of (await recent()).filter(entry => entry.id !== id).slice(proofLimit - 1))
      await rm(join(folder, older.id), { recursive: true, force: true });
    return { id, dir };
  }

  async function resolveFile(id: string, file: string, writing: boolean) {
    const image = /^screenshots\/[0-9]{2}\.(png|jpeg)$/.test(file);
    if (!uuid.test(id) || !(image || proofFiles.some(name => name === file)))
      throw new Error('Invalid proof file.');
    await prepare(false);
    const dir = join(folder, id);
    await directory(dir, false);
    if (image) await directory(join(dir, 'screenshots'), writing);
    return join(dir, file);
  }

  async function write(id: string, file: string, data: Buffer | string) {
    await writeFile(await resolveFile(id, file, true), data, { mode: 0o600, flag: 'wx' });
  }

  // runScenario has already scrubbed the result. It uses the same files as a browser proof,
  // without a summary or trace, so the pack is listed and pruned with the others.
  async function saveRun({ scrub, ...verdict }: ScenarioRunResult) {
    const { id, dir } = await create();
    try {
      await write(id, 'scrub-report.json', JSON.stringify(scrub));
      await write(id, 'verdict.json', JSON.stringify(verdict));
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return id;
  }

  async function read(id: string, file: string) {
    try {
      const path = await resolveFile(id, file, false);
      if (!(await lstat(path)).isFile()) return;
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if ((await handle.stat()).isFile()) return handle.createReadStream();
      await handle.close();
    } catch {
      return undefined;
    }
  }

  return { create, write, saveRun, read, list };
}

// scrubText intentionally ignores short secrets. Playwright repeats even short
// fills outside action params, in API titles, log messages and DOM snapshots.
// Only repack the bounded, validated output of scrubTraceZip.
export function shortRedactor(fills: string[], secrets: string[], report: ScrubReport) {
  const values = [...new Set([...fills, ...secrets].filter(value => value && value.length < 8))];
  if (!values.length) return;
  const pattern = new RegExp(values.sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return (key: string, value: unknown) => {
    if (typeof value !== 'string') return value;
    return value.replace(pattern, match => {
      // Avoid rewriting trace protocol fields for single digits and other tiny inputs.
      if (match.length < 4 && value !== match && !['title', 'message', 'text', 'html'].includes(key)) return match;
      const kind = secrets.includes(match) ? 'env-secret' : 'fill-value';
      report.redactions[kind] = (report.redactions[kind] ?? 0) + 1;
      return '[REDACTED]';
    });
  };
}

export async function proofArchive(path: string, clean: ReturnType<typeof shortRedactor>) {
  if (!clean) return readFile(path);
  const archive = await openPromise(path, { strictFileNames: true });
  const zip = new utils.yazl.ZipFile();
  const output = buffer(zip.outputStream);
  for await (const entry of archive.eachEntry()) {
    let data = await buffer(await archive.openReadStreamPromise(entry));
    if (/\.(trace|network|stacks)$/i.test(entry.fileName)) {
      const lines = data.toString().split('\n').map(line => line && JSON.stringify(JSON.parse(line), clean));
      data = Buffer.from(lines.join('\n'));
    } else if (/\.(html|txt|css|json)$/i.test(entry.fileName)) {
      data = Buffer.from(String(clean('html', data.toString())));
    }
    zip.addBuffer(data, entry.fileName);
  }
  zip.end();
  return output;
}
