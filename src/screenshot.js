import { setTimeout as wait } from 'node:timers/promises';
import { createHash } from 'node:crypto';

// Both runners stop at the first unreviewed image. Only the server can persist it.
export async function compareScreenshot(target, expected, review) {
  const png = await stableScreenshot(target);
  if (expected && createHash('sha256').update(png).digest('hex') === expected) return;
  if (png.length <= 4 * 1024 * 1024) await review(png);
  else if (!expected) throw new Error('Screenshot too large.');
  throw new Error(expected ? 'Screenshot differs from baseline.' : 'Screenshot needs review.');
}

async function stableScreenshot(target) {
  const deadline = performance.now() + 4000;
  let previous;
  while (performance.now() < deadline) {
    const timeout = Math.max(1, Math.ceil(deadline - performance.now()));
    const current = await target.screenshot({ animations: 'disabled', caret: 'hide', timeout });
    if (previous?.equals(current)) return current;
    previous = current;
    await wait(500);
  }
  throw new Error('Screenshot did not stabilize.');
}
