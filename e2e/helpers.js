import { expect } from '@playwright/test';

/** Opens the Start URL, login state and requirement fields if they are collapsed. */
export async function openScenario(page) {
  const disclosure = page.locator('#scenario-details');
  if (!await disclosure.evaluate(details => details.open)) await disclosure.locator('summary').click();
}

/** Opens the replay, proof, baseline and evaluation controls if they are collapsed. */
export async function openMoreRuns(page) {
  const disclosure = page.locator('#more-runs');
  if (!await disclosure.evaluate(details => details.open)) await disclosure.locator('summary').click();
}

/** Approves the current version after its review. */
export async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Approved');
}

/** Contrast between two opaque computed colors. */
export function contrast(page, ...colors) {
  return page.evaluate(colors => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Canvas unavailable');
    const [light, dark] = colors.map(color => {
      // Chromium returns oklch() as written, so let the canvas convert it to sRGB.
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }).sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  }, colors);
}

/**
 * Box of each element, all read at the same moment. The rail collapses just after the window narrows,
 * so separate reads can fall on either side of that move.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator[]} locators
 */
export async function sameFrameBoxes(page, locators) {
  const elements = await Promise.all(locators.map(locator => locator.elementHandle()));
  return page.evaluate(elements => elements.map(element => {
    const { x, y, width, height, left, right, top, bottom } = element.getBoundingClientRect();
    return { x, y, width, height, left, right, top, bottom };
  }), elements);
}
