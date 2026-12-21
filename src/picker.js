import { chromium } from '@playwright/test';
import { roleOf } from './candidates.js';
import { checkLocalUrl } from './local-runner.js';
import { resolveLocator, validateLocator, validateUrl } from './plan.js';
import { checkSecret } from './projects.js';
import { sensitive } from './sensitive.js';

async function pick(page, point) {
  // Inspect the hit target without dispatching any events or reading form values.
  const element = await page.evaluateHandle(({ x, y }) => {
    const hit = document.elementFromPoint(x, y);
    return hit?.closest('button,a[href],label,[role="button"]')?.control ||
      hit?.closest('button,a[href],[role="button"]') || hit;
  }, point);
  const info = await element.evaluate(el => {
    if (!el || el.isContentEditable || el.matches('input[type=password],html,body')) return null;
    const attr = key => el.getAttribute(key)?.slice(0, 513);
    const clean = text => text?.trim().replace(/\s+/g, ' ').slice(0, 513);
    const label = clean(attr('aria-label') || el.labels?.[0]?.innerText ||
      attr('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.innerText).join(' '));
    const text = el.matches('input,textarea,select') ? '' : clean(el.innerText);
    const attrs = { role: attr('role'), type: attr('type') };
    if (el.hasAttribute('href')) attrs.href = '';
    return { tag: el.tagName, attrs, label, text, testId: attr('data-testid') };
  });
  if (!info) return null;
  const { tag, attrs, label, text, testId } = info;
  const role = roleOf(tag, attrs);
  const candidates = [
    { by: 'role', role, name: label || text },
    { by: 'label', name: label },
    { by: 'testId', name: testId },
    { by: 'text', name: text },
    { by: 'role', role, name: '' },
  ];
  for (const candidate of candidates) {
    try {
      const locator = validateLocator(candidate);
      const { name } = locator;
      checkSecret('Locator', name);
      if (sensitive(name, name) || name.split(/\s+/).some(word => sensitive('', word))) continue;
      const matches = resolveLocator(page, locator);
      if (await matches.evaluateAll((nodes, hit) => nodes.length === 1 && nodes[0] === hit, element))
        return locator;
    } catch {
      // Unsupported, unsafe or invalid page metadata. Try another locator.
    }
  }
  return null;
}

export function picker() {
  let active;
  function close(session = active) {
    if (!session) return;
    if (active === session) active = undefined;
    clearTimeout(session.timer);
    void session.browser?.close().catch(() => {});
  }

  async function open(input, base, origin) {
    const demo = validateUrl(input) === '/demo';
    if (!demo) checkLocalUrl(input, origin);
    checkSecret('Page URL', input);
    const url = demo ? base + '/demo' : input;
    close();
    const session = active = { id: crypto.randomUUID() };
    session.timer = setTimeout(() => close(session), 90000);
    try {
      const browser = session.browser = await chromium.launch({
        executablePath: process.env.CHROMIUM_PATH || undefined,
        args: ['--proxy-server=http://127.0.0.1:0', '--proxy-bypass-list=<-loopback>',
          '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
          '--host-resolver-rules=MAP * ~NOTFOUND'],
      });
      if (active !== session) throw new Error();
      const context = await browser.newContext({
        viewport: { width: 960, height: 800 }, serviceWorkers: 'block', acceptDownloads: false,
      });
      await context.routeWebSocket('**/*', socket => socket.close());
      const page = session.page = await context.newPage();
      // Only fulfill GETs on the allowed origin. Never follow redirects or
      // allow a second navigation, even to another Studio endpoint.
      let opened = false;
      await context.route('**/*', async route => {
        const request = route.request();
        try {
          const address = new URL(request.url());
          const navigation = request.isNavigationRequest();
          if (request.method() === 'GET' && !address.username && !address.password &&
              (demo ? address.href === url : address.origin === origin) &&
              (!navigation || (!opened && address.href === new URL(url).href))) {
            if (navigation) opened = true;
            const response = await route.fetch({ maxRedirects: 0, timeout: 5000 });
            if (response.ok()) return await route.fulfill({ response });
          }
        } catch {
          // Keep application errors out of Studio.
        }
        await route.abort().catch(() => {});
      });
      await page.goto(url, { timeout: 8000 });
      // Keep timers from moving the target between capture and selection.
      const client = await context.newCDPSession(page);
      await client.send('Page.setWebLifecycleState', { state: 'frozen' });
      const image = await page.screenshot({ timeout: 5000 });
      return { id: session.id, image: image.toString('base64') };
    } catch {
      close(session);
      throw new Error('Could not open the page for picking.');
    }
  }

  async function finish({ id, x, y, cancel }) {
    const session = active;
    if (!session || session.id !== id) throw new Error('Picker expired. Pick again.');
    try {
      if (cancel) return {};
      const { width, height } = session.page.viewportSize();
      if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < width && y >= 0 && y < height)
        return { locator: await pick(session.page, { x, y }) };
    } catch {
      // Never return raw page errors.
    } finally {
      close(session);
    }
    return { locator: null };
  }
  return { open, finish, close };
}
