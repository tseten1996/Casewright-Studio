import { createHash } from 'node:crypto';

// Both runners stop at the first unreviewed image. Only the server can persist it.
export async function compareScreenshot(target, expected, review) {
  const png = await target.screenshot({ animations: 'disabled', caret: 'hide', timeout: 4000 });
  if (!expected) {
    if (png.length > 4 * 1024 * 1024) throw new Error('Screenshot too large.');
    await review(png);
    throw new Error('Screenshot needs review.');
  }
  if (createHash('sha256').update(png).digest('hex') !== expected)
    throw new Error('Screenshot differs from baseline.');
}
