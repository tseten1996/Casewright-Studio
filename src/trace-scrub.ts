import { writeFile } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { crc32, deflateRawSync } from 'node:zlib';
import { openPromise } from 'yauzl';
import { emptyReport, mergeReports, scrubHtml, scrubText, scrubTraceEvents, type ScrubOptions, type ScrubReport } from './scrubber.js';

export type TraceScrubOptions = ScrubOptions & { collectImages?: number };
export type TraceScrubResult = { report: ScrubReport; images: { path: string; data: Buffer }[] };

const entryLimit = 64 * 1024 * 1024;
const totalLimit = 256 * 1024 * 1024;

// Rebuild both headers from the cleaned payload. Never carry over extra fields or comments.
class TraceWriter {
  private total = 0;
  private files: Buffer[] = [];
  private directory: Buffer[] = [];
  private offset = 0;

  add(path: string, data: Buffer) {
    const name = Buffer.from(path);
    this.total += data.length;
    if (data.length > entryLimit || this.total > totalLimit) throw new Error('Scrubbed trace too large.');
    let compressed = deflateRawSync(data);
    // Keep repetitive redactions within the same ratio limit on a second pass.
    if (data.length > compressed.length * 200) compressed = deflateRawSync(data, { level: 0 });
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6); // UTF-8
    header.writeUInt16LE(8, 8); // DEFLATE
    header.writeUInt16LE(33, 12); // 1980-01-01
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(this.offset, 42);
    this.directory.push(record, name);
    this.files.push(header, name, compressed);
    this.offset += header.length + name.length + compressed.length;
  }

  finish() {
    const end = Buffer.alloc(22);
    const directory = Buffer.concat(this.directory);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(this.directory.length / 2, 8);
    end.writeUInt16LE(this.directory.length / 2, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.offset, 16);
    return Buffer.concat([...this.files, directory, end]);
  }
}

export async function scrubTraceZip(source: string, destination: string, options: TraceScrubOptions = {}): Promise<TraceScrubResult> {
  const limit = Math.min(20, Math.floor(options.collectImages ?? 0));
  const archive = await openPromise(source, { strictFileNames: true });
  if (archive.entryCount > 5000) {
    archive.close();
    throw new Error('Too many trace entries.');
  }
  let total = 0;
  const names = new Set<string>();
  const writer = new TraceWriter();
  const resources = emptyReport();
  const reports = [resources];
  const images: TraceScrubResult['images'] = [];
  for await (const entry of archive.eachEntry()) {
    const path = entry.fileName;
    total += entry.uncompressedSize;
    if (entry.uncompressedSize > entryLimit || total > totalLimit ||
        entry.uncompressedSize > 200 * entry.compressedSize || entry.compressedSize > totalLimit)
      throw new Error('Trace exceeds archive limits.');
    const local = await archive.readLocalFileHeaderPromise(entry);
    if (scrubText(path, resources, options) !== path || names.has(path) || !path || path.includes('\0') || entry.isEncrypted() ||
        (entry.externalFileAttributes >>> 28) === 0xa ||
        !local.fileName.equals(entry.fileNameRaw) || local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
        local.compressionMethod !== entry.compressionMethod || !entry.fileNameRaw.equals(Buffer.from(path)))
      throw new Error('Unsafe trace entry.');
    names.add(path);
    const data = await buffer(await archive.openReadStreamPromise(entry));
    if (crc32(data) !== entry.crc32) throw new Error('Corrupt trace entry.');
    if (/\.(trace|network|stacks)$/i.test(path)) {
      const cleaned = scrubTraceEvents(data.toString(), options);
      reports.push(cleaned.report);
      writer.add(path, Buffer.from(cleaned.text));
    } else if (/\.html$/i.test(path)) {
      const cleaned = scrubHtml(data.toString(), options);
      for (const flag of cleaned.report.flagged) flag.path = path;
      reports.push(cleaned.report);
      writer.add(path, Buffer.from(cleaned.html));
    } else if (/\.(json|txt|css)$/i.test(path)) {
      writer.add(path, Buffer.from(scrubText(data.toString(), resources, options)));
    } else if (/\.(jpe?g|png|gif|webp|svg|avif|bmp|ico|webm|mp4|mov|m4v|avi)$/i.test(path)) {
      const reason = /\.(webm|mp4|mov|m4v|avi)$/i.test(path) ? 'video' : 'screenshot';
      resources.flagged.push({ path, reason });
      if (images.length < limit) images.push({ path, data });
      writer.add(path, data);
    } else {
      resources.flagged.push({ path, reason: 'binary' });
    }
  }
  await writeFile(destination, writer.finish(), { mode: 0o600, flag: 'wx' });
  return { report: mergeReports(...reports), images };
}
