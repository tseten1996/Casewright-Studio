export function browserLabel(browser = 'chromium') {
  switch (browser) {
    case 'chromium': return 'Chromium';
    case 'firefox': return 'Firefox';
    case 'webkit': return 'WebKit';
    default: throw new Error('Choose Chromium, Firefox or WebKit.');
  }
}

export function runViewport(size = 'desktop') {
  switch (size) {
    case 'desktop': return { width: 1280, height: 720 };
    case 'mobile': return { width: 390, height: 844 };
    default: throw new Error('Choose a desktop or mobile screen size.');
  }
}

export function launchError(browser: string, message: string) {
  const label = browserLabel(browser);
  const reason = /executable doesn't exist/i.test(message)
    ? label + ' is not installed or its executable is missing.'
    : label + ' could not launch.';
  const override = browser === 'chromium' ? ' or set CHROMIUM_PATH to a local Chromium executable' : '';
  return reason + ' Run npx playwright install ' + browser + override + '.';
}
