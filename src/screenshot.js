import { setTimeout as wait } from 'node:timers/promises';
import { createHash } from 'node:crypto';

// Both runners stop at the first unreviewed image. Only the server can persist it.
export async function compareScreenshot(target, expected, review) {
  const png = await stableScreenshot(target);
  if (!expected) {
    if (png.length > 4 * 1024 * 1024) throw new Error('Screenshot too large.');
    await review(png);
    throw new Error('Screenshot needs review.');
  }
  if (createHash('sha256').update(png).digest('hex') !== expected)
    throw new Error('Screenshot differs from baseline.');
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
