import { text } from 'node:stream/consumers';
import { fromBufferPromise } from 'yauzl';
import { locatorCandidates } from './candidates.js';

// Read only the browser event log, never extract resources or serve trace HTML.
export async function readSnapshots(stream: AsyncIterable<Uint8Array>) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 64 * 1024 * 1024) return;
    chunks.push(chunk);
  }
  const zip = await fromBufferPromise(Buffer.concat(chunks));
  if (zip.entryCount > 10000) return;
  for await (const entry of zip.eachEntry()) {
    if (!/^(?:0-)?trace\.trace$/.test(entry.fileName)) continue;
    if (entry.uncompressedSize > 16 * 1024 * 1024) return;
    return failedSnapshots(await text(await zip.openReadStreamPromise(entry)));
  }
}

// Playwright indexes new nodes in postorder per frame. References point back
// [snapshot distance, node index] and don't themselves consume an index.
function decode(html, history) {
  const nodes = [];
  function visit(node) {
    if (typeof node !== 'string') {
      if (!Array.isArray(node)) throw new Error('Invalid snapshot');
      if (Array.isArray(node[0])) {
        const [distance, index] = node[0];
        const previous = history[history.length - distance]?.[index];
        if (previous === undefined) throw new Error('Unknown snapshot node');
        return previous;
      }
      node = { tag: node[0], attributes: node[1], children: node.slice(2).map(visit) };
    }
    nodes.push(node);
    return node;
  }
  const root = visit(html);
  history.push(nodes);
  return root;
}

function outline(root) {
  const lines = [];
  let remaining = 24000, budget = 10000;
  function visit(node, depth) {
    if (--budget < 0 || remaining <= 0) return;
    const indent = '  '.repeat(Math.min(depth, 12));
    let line;
    if (typeof node === 'string') {
      line = node.trim().replace(/\s+/g, ' ');
      if (!line) return;
    } else {
      if (['HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT'].includes(node.tag)) return;
      const attrs = node.attributes ?? {};
      const label = attrs['aria-label'] || attrs.alt || attrs.placeholder;
      line = '<' + node.tag.toLowerCase() + '>' + (label ? ' ' + label : '');
    }
    lines.push((indent + line).slice(0, remaining));
    remaining -= indent.length + line.length + 1;
    for (const child of node.children ?? []) {
      if (budget <= 0 || remaining <= 0) break;
      visit(child, depth + 1);
    }
  }
  visit(root, 0);
  if (remaining <= 0 || budget <= 0) lines.push('… Snapshot truncated');
  return lines.join('\n');
}

export function failedSnapshots(log: string) {
  const frames = new Map(), snapshots = new Map(), calls = new Map();
  let failed;
  for (const line of log.split('\n')) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.type === 'before' && event.beforeSnapshot)
      calls.set(event.callId, { before: event.beforeSnapshot, selector: event.params?.selector });
    if (event.type === 'after' && event.error && event.afterSnapshot)
      failed = { ...calls.get(event.callId), after: event.afterSnapshot };
    if (event.type !== 'frame-snapshot' || !event.snapshot.isMainFrame) continue;
    const { frameId, snapshotName, html } = event.snapshot;
    if (!frames.has(frameId)) frames.set(frameId, []);
    snapshots.set(snapshotName, decode(html, frames.get(frameId)));
  }
  if (!failed?.before || !snapshots.has(failed.before) || !snapshots.has(failed.after)) return;
  const after = snapshots.get(failed.after);
  return {
    before: outline(snapshots.get(failed.before)),
    after: outline(after),
    candidates: locatorCandidates(after, failed.selector),
  };
}
