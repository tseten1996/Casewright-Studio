const { constants } = require('node:fs');
const { lstat, open } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');

const template = {
  'package.json': () => JSON.stringify({
    private: true,
    scripts: { test: 'playwright test' },
    devDependencies: { '@playwright/test': '1.62.1' },
  }, null, 2) + '\n',
  'playwright.config.ts': (baseURL) => `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: { baseURL: ${JSON.stringify(baseURL)} },
});
`,
};

async function entry(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Inspect data only. Never load destination config or execute package scripts.
async function declaresPlaywright(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Cannot inspect package.json safely.');
    const pkg = JSON.parse(await file.readFile('utf8'));
    return [pkg?.dependencies, pkg?.devDependencies].some(deps => typeof deps?.['@playwright/test'] === 'string');
  } catch {
    throw new Error('Cannot inspect package.json. Choose another folder.');
  } finally {
    await file.close();
  }
}

// Treat gitfiles (linked worktrees), symlinks and repository directories alike.
// Do not ask Git to load configuration from the destination.
async function outsideRepository(directory) {
  for (let folder = resolve(directory); ; folder = dirname(folder)) {
    if (await entry(join(folder, '.git'))) return false;
    if (await entry(join(folder, 'HEAD')) && await entry(join(folder, 'objects')) &&
        await entry(join(folder, 'refs'))) return false;
    if (dirname(folder) === folder) return true;
  }
}

async function inspect(directory) {
  const tests = await entry(join(directory, 'tests'));
  if (tests && !tests.isDirectory()) throw new Error('tests must be a real directory without symbolic links.');
  let configured = false;
  for (const extension of ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs']) {
    const config = await entry(join(directory, 'playwright.config.' + extension));
    if (config && !config.isFile()) throw new Error('Expected a regular Playwright config file.');
    if (config) configured = true;
  }
  const manifest = join(directory, 'package.json');
  const pkg = await entry(manifest);
  if (pkg && !pkg.isFile()) throw new Error('Expected a regular package.json file.');
  const createProject = !configured && !(pkg && await declaresPlaywright(manifest));
  const files = createProject ? Object.keys(template).filter(name => !pkg || name !== 'package.json') : [];
  const canInitGit = createProject && await outsideRepository(directory);
  return { createProject, canInitGit, files, testsId: tests ? `${tests.dev}:${tests.ino}` : null };
}

module.exports = { inspect, template };
