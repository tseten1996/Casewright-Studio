import { EventEmitter, once } from 'node:events';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from '@playwright/test';
import { makeServer } from '../src/server.js';
import { approve, contrast } from './helpers.js';

test.use({ contextOptions: { reducedMotion: 'reduce' }, viewport: { width: 1440, height: 900 } });

const dark = 'oklch(0.15 0.005 285)', light = 'oklch(0.98 0.002 250)';
const html = page => page.locator('html');
const themeToggle = page => page.getByRole('button', { name: 'Light theme', exact: true });
const railToggle = page => page.getByRole('button', { name: 'Sidebar', exact: true });

async function open(page, url = '/') {
  await page.goto(url);
  await expect(page.locator('#preview')).toContainText('toHaveCount');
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

const box = locator => locator.evaluate(element => {
  const { left, top, right, bottom, width } = element.getBoundingClientRect();
  return { left, top, right, bottom, width };
});

test.describe('shell', () => {
  test('the bar, rail and panes meet edge to edge at 1440px', async ({ page }) => {
    await open(page);
    const [bar, rail, scenario, code] = await Promise.all(
      ['.bar', '.rail', '.scenario', '.code'].map(selector => box(page.locator(selector))));
    expect(bar).toMatchObject({ left: 0, top: 0, right: 1440 });
    expect(bar.bottom).toBeLessThanOrEqual(56);
    expect(rail).toMatchObject({ left: 0, top: bar.bottom, bottom: 900 });
    expect(scenario).toMatchObject({ left: rail.right, top: bar.bottom, bottom: 900 });
    expect(code).toMatchObject({ left: scenario.right, top: bar.bottom, right: 1440, bottom: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(900);
    // Only a pane's own hairlines separate its sections. No section is a rounded or boxed card.
    expect(await page.locator('.rail, .pane, .rail section, .pane section, .pane form, .editor').evaluateAll(elements =>
      elements.filter(element => {
        const { borderRadius, borderTopWidth, borderLeftWidth, borderRightWidth } = getComputedStyle(element);
        return borderRadius !== '0px' || [borderTopWidth, borderLeftWidth, borderRightWidth].every(width => width !== '0px');
      }).map(element => element.className))).toEqual([]);
  });

  test('the bar fits on one row from 1152px and shows where the person is', async ({ page }) => {
    await open(page);
    await page.setViewportSize({ width: 1152, height: 768 });
    expect((await box(page.locator('.bar'))).bottom).toBeLessThanOrEqual(56);
    const bar = page.getByRole('banner');
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(bar.getByText('Workspace', { exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(bar.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(bar.locator('#badge')).toHaveText('Draft');
  });

  test('the bar names the current connection whether or not a model is configured', async ({ page }) => {
    const trusted = 'https://studio.example.test';
    const server = makeServer(':memory:', undefined, undefined, undefined, undefined, undefined, trusted)
      .listen(0, '127.0.0.1');
    await once(server, 'listening');
    const local = 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    let enabled = false;
    try {
      // Stands in for the private HTTPS proxy, which keeps the Host the browser sent.
      await page.route('**/*', async route => {
        const { host, pathname } = new URL(route.request().url());
        const response = await route.fetch({ url: local + pathname, headers: { ...route.request().headers(), host } });
        if (pathname !== '/api/info') return route.fulfill({ response });
        await route.fulfill({ response, json: { ...await response.json(), provider: {
          enabled, model: 'synthetic', origin: 'https://model.example.test',
        } } });
      });
      for (enabled of [false, true]) for (const [origin, label] of [[local, 'Loopback'], [trusted, 'Private HTTPS']]) {
        await open(page, origin);
        await expect(page.locator('#access')).toHaveText(label);
        await expect(page.locator('#access')).toBeVisible();
        await expect(page.locator('#mode')).toHaveText(enabled ? 'Model configured' : 'Local mode');
      }
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      server.close();
    }
  });

  test('the bar makes no connection claim before the server answers', async ({ page }) => {
    await page.route('**/api/info', route => route.abort());
    await page.goto('/');
    await expect(page.locator('#preview')).toContainText('Start the local server');
    await expect(page.locator('#access')).toBeHidden();
    await expect(page.getByRole('banner')).not.toContainText(/Loopback|HTTPS/);
  });

  test('panes scroll on their own, and a short window scrolls the page', async ({ page }) => {
    await open(page);
    await page.locator('.code').evaluate(pane => { pane.scrollTop = 50; });
    expect(await page.locator('.code').evaluate(pane => pane.scrollTop)).toBe(50);
    expect(await page.locator('.scenario').evaluate(pane => pane.scrollTop)).toBe(0);
    await page.setViewportSize({ width: 1440, height: 480 });
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(480);
    await expect(page.locator('.code')).toHaveCSS('overflow-y', 'visible');
  });

  test('narrow windows stack the rail and panes without horizontal scroll', async ({ page }) => {
    await open(page);
    for (const width of [799, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const [rail, scenario, code] = await Promise.all(
        ['.rail', '.scenario', '.code'].map(selector => box(page.locator(selector))));
      expect(scenario.top).toBeGreaterThanOrEqual(rail.bottom);
      expect(code.top).toBeGreaterThanOrEqual(scenario.bottom);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
  });

  test('a long project title keeps its revision and save state visible', async ({ page }) => {
    await page.route('**/api/projects/save', route => route.fulfill({
      json: { id: 'p1', revision: 7, plan: route.request().postDataJSON().plan },
    }));
    await open(page);
    await page.locator('#name').fill('Long '.repeat(31));
    await expect(page.locator('#save-revision')).toBeEnabled();
    await page.locator('#save-revision').click();
    await page.locator('#submit').click();
    const status = page.locator('#project-status');
    await expect(status).toContainText('v7 · Saved');
    await page.locator('#name').pressSequentially('x');
    await expect(status).toContainText('v7 · Unsaved changes');
    for (const width of [1440, 1152, 390]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await status.evaluate(element => element.scrollWidth <= element.clientWidth), String(width)).toBe(true);
      expect((await box(status)).right).toBeLessThanOrEqual((await box(page.locator('#badge'))).left);
      if (width > 390) expect((await box(page.locator('.bar'))).bottom).toBeLessThanOrEqual(56);
    }
  });

  for (const width of [1440, 390]) for (const theme of ['dark', 'light']) {
    test(`the ${theme} workbench has no axe violations at ${width}px`, async ({ page }) => {
      await page.addInitScript(theme => localStorage.setItem('casewright-theme', theme), theme);
      await page.setViewportSize({ width, height: 900 });
      await open(page);
      const expectAccessible = async () => {
        const { violations } = await new AxeBuilder({ page }).analyze();
        expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }))).toEqual([]);
      };
      await expectAccessible();
      await page.locator('#scenario-details summary').click();
      await approve(page);
      await expectAccessible();
      await railToggle(page).click();
      await expectAccessible();
      await page.locator('#guide').click();
      await expectAccessible();
    });
  }
});

test('text, controls and focus keep their contrast in both themes', async ({ page }) => {
  await open(page);
  /** Contrast between two color tokens in the current theme. */
  const tokenContrast = async (...names) => contrast(page, ...await page.evaluate(names => {
    const style = getComputedStyle(document.documentElement);
    return names.map(name => style.getPropertyValue(name));
  }, names));
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => window.casewrightTheme.set(theme), theme);
    for (const surface of ['--ground', '--panel', '--deep']) {
      for (const text of ['--ink', '--ink-2', '--muted', '--accent', '--cool', '--ok', '--bad'])
        expect(await tokenContrast(text, surface), `${theme} ${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      for (const mark of ['--control', '--focus'])
        expect(await tokenContrast(mark, surface), `${theme} ${mark} on ${surface}`).toBeGreaterThanOrEqual(3);
    }
    for (const [text, fill] of [['--accent-ink', '--accent'], ['--accent', '--accent-soft'], ['--cool', '--cool-soft'],
      ['--ok', '--ok-soft'], ['--bad', '--bad-soft']])
      expect(await tokenContrast(text, fill), `${theme} ${text} on ${fill}`).toBeGreaterThanOrEqual(4.5);
  }
});

test.describe('rail', () => {
  const names = [/^Active scenario/, /^Approval inbox \d+$/, 'Agent history', 'Knowledge base', 'Projects'];

  test('collapses to named icons from the keyboard and keeps the inbox count', async ({ page }) => {
    await open(page);
    const rail = page.locator('.rail');
    await expect(railToggle(page)).toHaveAttribute('aria-controls', 'rail');
    await expect(rail).toContainText('Human approval');
    const wide = await box(rail);
    await railToggle(page).focus();
    await page.keyboard.press('Enter');
    await expect(railToggle(page)).toHaveAttribute('aria-expanded', 'false');
    expect((await box(rail)).width).toBeLessThan(wide.width / 3);
    await expect(page.locator('#workflow-list')).toBeHidden();
    await expect(page.locator('#inbox-count')).toBeInViewport({ ratio: 1 });
    for (const name of names) {
      await page.keyboard.press('Tab');
      await expect(rail.getByRole('button', { name })).toBeFocused();
    }
    await railToggle(page).focus();
    await page.keyboard.press('Space');
    await expect(railToggle(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#workflow-list')).toBeVisible();
  });

  test('dialogs return focus to the rail in both states', async ({ page }) => {
    await open(page);
    for (const expanded of ['true', 'false']) {
      if (expanded === 'false') await railToggle(page).click();
      await expect(railToggle(page)).toHaveAttribute('aria-expanded', expanded);
      for (const id of ['knowledge', 'projects']) {
        const control = page.locator('#' + id);
        await control.focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('#dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(control).toBeFocused();
        await expect(control).toHaveCSS('outline-style', 'solid');
        await expect(control).toBeInViewport({ ratio: 1 });
      }
    }
  });

  test('collapsing moves focus from a hidden workflow to the toggle', async ({ page }) => {
    await page.route('**/api/projects/list', route => route.fulfill({
      json: { projects: [{ id: 'p1', title: 'Drivers', review: 'Draft', revision: 1 }] },
    }));
    await open(page);
    await page.locator('#workflow-list button').first().focus();
    await railToggle(page).evaluate(toggle => /** @type {HTMLElement} */ (toggle).click());
    await expect(railToggle(page)).toBeFocused();
  });

  test('Active scenario names the current test as text and focuses its name', async ({ page }) => {
    await open(page);
    const active = page.locator('#active-scenario');
    await expect(active).toContainText('Reject a blank license number');
    await page.locator('#name').fill('<b>Drivers</b>');
    await expect(active).toContainText('<b>Drivers</b>');
    await page.locator('#name').fill('');
    await expect(active).toContainText('Untitled test');
    await active.press('Enter');
    await expect(page.locator('#name')).toBeFocused();
  });
});

test.describe('scenario disclosure', () => {
  test('summarizes its state, opens for a new test and stays open while editing', async ({ page }) => {
    await open(page);
    const details = page.locator('#scenario-details'), summary = details.locator('summary');
    await expect(details).not.toHaveAttribute('open');
    await expect(page.locator('#name')).toBeVisible();
    await expect(summary).toContainText('/demo · No login state · Requirement set');
    await page.locator('#new').click();
    await page.locator('#submit').click();
    await expect(details).toHaveAttribute('open');
    await expect(summary).toContainText('No start URL · No login state · No requirement');
    await page.locator('#target').pressSequentially('/demo');
    await page.locator('#login-state').fill('playwright/.auth/reviewer.json');
    await expect(summary).toContainText('/demo · Login state set · No requirement');
    await expect(details).toHaveAttribute('open');
  });

  test('the request form is the last section and approval sits with the code', async ({ page }) => {
    await open(page);
    expect(await page.locator('.scenario').evaluate(pane => pane.lastElementChild.id)).toBe('request-form');
    const code = page.locator('.code');
    await expect(code.locator('#approve')).toBeInViewport({ ratio: 1 });
    await approve(page);
    for (const id of ['save', 'save-knowledge', 'save-spec', 'export'])
      await expect(code.locator('#' + id)).toBeInViewport({ ratio: 1 });
  });
});

test.describe('recording lock', () => {
  /** Visible controls a person can still reach. */
  const reachable = page => page.evaluate(() => Array.from(document.querySelectorAll(
    'a[href], button, input, select, textarea, summary, [tabindex="0"]'))
    .filter(control => control.checkVisibility() && !control.closest('[inert]') && !control.closest('dialog'))
    .map(control => control.textContent.trim() || control.id));

  for (const outcome of ['success', 'cancellation', 'failure']) {
    test(`locks every other control, then restores them after ${outcome}`, async ({ page }) => {
      /** @type {EventEmitter & {kill?: (signal: string) => void}} */
      const child = new EventEmitter();
      child.kill = () => queueMicrotask(() => child.emit('close', 0));
      const started = Promise.withResolvers();
      const server = makeServer(':memory:', undefined, undefined, (_, args) => {
        started.resolve(args[args.indexOf('-o') + 1]);
        return child;
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      let file;
      try {
        await open(page, 'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port);
        const before = await reachable(page);
        await page.locator('#record').click();
        await page.locator('#submit').click();
        file = await started.promise;
        const cancel = page.getByRole('button', { name: 'Cancel recording' });
        await expect(cancel).toBeFocused();
        expect(await reachable(page)).toEqual(['Cancel recording']);
        await writeFile(file, await readFile('examples/recording.txt'));
        if (outcome === 'cancellation') await cancel.click();
        else child.emit('close', outcome === 'success' ? 0 : 1);
        await expect(page.locator('#record-status')).toHaveText('Not recording');
        await expect(page.locator('[data-recording-lock][inert]')).toHaveCount(0);
        if (outcome === 'failure') {
          await expect(page.locator('#error')).not.toBeEmpty();
          await page.locator('#cancel').click();
        }
        await expect(page.locator('#record')).toBeFocused();
        if (outcome !== 'success') expect(await reachable(page)).toEqual(before);
      } finally {
        child.emit('close', 1);
        server.close();
        if (file) await unlink(file).catch(() => {});
      }
    });
  }
});
