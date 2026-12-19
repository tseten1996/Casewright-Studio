const { realpathSync, statSync, writeFileSync } = require('node:fs');

process.once('message', ({ directory, dev, ino, name, code }) => {
  try {
    const current = statSync('.', { bigint: true });
    if (realpathSync('.') !== directory || String(current.dev) !== dev || String(current.ino) !== ino) process.exit(1);
    // Exclusive creation also refuses dangling symlinks.
    writeFileSync(name, code, { flag: 'wx', mode: 0o600 });
    process.exit(0);
  } catch (error) {
    process.exit(error.code === 'EEXIST' ? 2 : 1);
  }
});
