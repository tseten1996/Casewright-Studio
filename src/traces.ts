import { randomUUID } from 'node:crypto';
import { linkSync } from 'node:fs';
import { chmod, constants, lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { secretsFromEnv, type ScrubReport } from './scrubber.js';
import { scrubTraceZip } from './trace-scrub.js';

const archive = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.zip$/;
export const traceLimit = 10;

export function traceStore(root = join(homedir(), '.casewright')) {
  const reports = new Map<string, ScrubReport>();
  const folder = join(root, 'traces');
  async function prepare() {
    for (const directory of [root, folder]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid trace directory.');
    }
    await chmod(folder, 0o700);
  }

  async function save(source: string, signal?: AbortSignal) {
    await prepare();
    const name = randomUUID() + '.zip';
    const path = join(folder, name);
    const temporary = path + '.tmp';
    try {
      const { report } = await scrubTraceZip(source, temporary, { secrets: secretsFromEnv([]) });
      // Publish the complete private file exclusively under the download allowlist.
      // Check and link in one synchronous step, so a cancelled save never publishes or prunes.
      signal?.throwIfAborted();
      linkSync(temporary, path);
      reports.set(name, report);
      if (reports.size > traceLimit) reports.delete(reports.keys().next().value);
    } finally {
      await rm(temporary, { force: true });
    }
    const older = [];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name === name || !entry.isFile() || !archive.test(entry.name)) continue;
      const file = join(folder, entry.name);
      const info = await lstat(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info) older.push({ name: entry.name, file, time: info.mtimeMs });
    }
    older.sort((a, b) => b.time - a.time);
    for (const { name, file } of older.slice(traceLimit - 1)) {
      await rm(file, { force: true });
      reports.delete(name);
    }
    return name;
  }

  async function download(name: string) {
    if (!archive.test(name)) return;
    await prepare();
    const path = join(folder, name);
    if (!(await lstat(path)).isFile()) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if ((await file.stat()).isFile()) return file.createReadStream();
    await file.close();
  }

  return { save, download, scrubReport: (name: string) => reports.get(name) };
}
