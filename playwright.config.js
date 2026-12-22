import { defineConfig } from '@playwright/test';

const port = Number(process.env.CASEWRIGHT_TEST_PORT || 4387);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  retries: 0,
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL,
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || undefined },
  },
  webServer: {
    command: 'node src/server.js',
    url: baseURL,
    env: { COMPOSIO_API_KEY: '', CASEWRIGHT_COMPOSIO_USER_ID: '', CASEWRIGHT_AGENT_PROVIDER: '', CASEWRIGHT_GITHUB_REPO: '', CASEWRIGHT_GITHUB_TOKEN: '', CASEWRIGHT_APP_ORIGIN: '', CASEWRIGHT_DB: ':memory:', PORT: String(port), MODEL_BASE_URL: '', MODEL_NAME: '', MODEL_API_KEY: '' },
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
    reuseExistingServer: false,
  },
});
