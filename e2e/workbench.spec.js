import { EventEmitter, once } from 'node:events';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { makeServer } from '../src/server.js';

test.use({ contextOptions: { reducedMotion: 'reduce' }, viewport: { width: 1440, height: 900 } });

const dark = 'oklch(0.15 0.005 285)', light = 'oklch(0.98 0.002 250)';
const html = page => page.locator('html');
const themeToggle = page => page.getByRole('button', { name: 'Light theme', exact: true });
const railToggle = page => page.getByRole('button', { name: 'Sidebar', exact: true });

async function open(page, url = '/') {
  await page.goto(url);
  await expect(page.locator('#preview')).toContainText('toHaveCount');
}

async function approve(page) {
  await page.locator('#approve').click();
  await page.locator('#reviewed').check();
  await page.locator('#submit').click();
  await expect(page.locator('#badge')).toHaveText('Approved');
}

test.describe('themes', () => {
  for (const colorScheme of /** @type {const} */ (['light', 'dark'])) {
    test(`a first visit uses Dark IDE when the system prefers ${colorScheme}`, async ({ page }) => {
      await page.emulateMedia({ colorScheme });
      await open(page);
      await expect(html(page)).toHaveAttribute('data-theme', 'dark');
      await expect(html(page)).toHaveCSS('background-color', dark);
      await expect(html(page)).toHaveCSS('color-scheme', 'dark');
      await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'false');
    });
  }

  test('Crisp Daylight persists and applies before the app script runs', async ({ page }) => {
    await open(page);
    await themeToggle(page).focus();
    await page.keyboard.press('Space');
    await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(html(page)).toHaveCSS('background-color', light);
    await expect(html(page)).toHaveCSS('color-scheme', 'light');
    expect(await page.evaluate(() => localStorage.getItem('casewright-theme'))).toBe('light');

    await page.route('**/app.js', route => route.abort());
    await page.reload();
    await expect(html(page)).toHaveCSS('background-color', light);
    await page.unroute('**/app.js');
    await open(page);
    await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'true');
    await themeToggle(page).click();
    await page.reload();
    await expect(html(page)).toHaveCSS('background-color', dark);
  });

  test('an unknown stored theme falls back to Dark IDE', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('casewright-theme', 'sepia'));
    await open(page);
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    await page.evaluate(() => window.casewrightTheme.set('sepia'));
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('casewright-theme'))).toBe('sepia');
  });

  test('the toggle works in memory when storage is blocked', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Blocked', 'SecurityError'); },
    }));
    await open(page);
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    await themeToggle(page).click();
    await expect(html(page)).toHaveCSS('background-color', light);
    await expect(themeToggle(page)).toHaveAttribute('aria-pressed', 'true');
  });

  test('another window follows a valid choice and ignores an invalid one', async ({ page, context }) => {
    await open(page);
    const other = await context.newPage();
    await open(other);
    await themeToggle(page).click();
    await expect(html(other)).toHaveAttribute('data-theme', 'light');
    await expect(themeToggle(other)).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => {
      localStorage.setItem('casewright-theme', 'sepia');
      localStorage.setItem('casewright-theme-done', '1');
    });
    await other.waitForFunction(() => localStorage.getItem('casewright-theme-done') === '1');
    await expect(html(other)).toHaveAttribute('data-theme', 'light');
  });

  test('Dashboard stays dark after a daylight choice', async ({ page }) => {
    await open(page);
    await themeToggle(page).click();
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();
    await expect(page.locator('body')).toHaveCSS('background-color', dark);
  });
});
