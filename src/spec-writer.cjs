const { lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { inspect, template } = require('./playwright-project.cjs');

const exclusive = { flag: 'wx', mode: 0o600 };

process.once('message', async ({ directory, dev, ino, setup, name, code, baseURL }) => {
  try {
    const current = statSync('.', { bigint: true });
    if (realpathSync('.') !== directory || String(current.dev) !== dev || String(current.ino) !== ino) process.exit(1);
    if (!isDeepStrictEqual(await inspect('.'), setup)) process.exit(3);
    if (setup.testsId && lstatSync(join('tests', name), { throwIfNoEntry: false })) process.exit(2);
    if (!setup.testsId) mkdirSync('tests', { mode: 0o700 });
    const tests = lstatSync('tests', { bigint: true });
    if (!tests.isDirectory()) process.exit(3);
    for (const file of setup.files) writeFileSync(file, template[file](baseURL), exclusive);

    // Pin the child directory too, so a swapped tests symlink cannot redirect the spec.
    process.chdir('tests');
    const pinned = statSync('.', { bigint: true });
    if (realpathSync('.') !== join(directory, 'tests') || pinned.dev !== tests.dev || pinned.ino !== tests.ino ||
        (setup.testsId && setup.testsId !== `${pinned.dev}:${pinned.ino}`)) process.exit(3);
    writeFileSync(name, code, exclusive);
    process.exit(0);
  } catch (error) {
    process.exit(error.code === 'EEXIST' ? 2 : 1);
  }
});
