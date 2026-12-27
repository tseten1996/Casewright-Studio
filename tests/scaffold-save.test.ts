import assert from 'node:assert/strict';
import childProcess, { fork } from 'node:child_process';
import { once } from 'node:events';
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import example from '../examples/blueprint.json' with { type: 'json' };
import { buildScaffold } from '../src/scaffold.js';
import { reviewDestination, saveScaffold } from '../src/scaffold-save.js';

const { files } = buildScaffold(example);
const changed = { status: 409, message: 'The destination changed. Review the folder again.' };
const occupied = { status: 409, message: 'This folder already exists. Nothing was overwritten.' };
const failed = { message: 'Could not save. Check the folder and its permissions.' };

function temporary(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'casewright-save-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'parent');
  mkdirSync(parent);
  writeFileSync(join(parent, 'unrelated.txt'), 'keep');
  return { root, parent };
}

function assertUntouched(parent: string) {
  assert.deepEqual(readdirSync(parent), ['unrelated.txt']);
  assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
}

const listFiles = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)).sort();

const windows = process.platform === 'win32';
const noHelper = { skip: windows && 'Windows renames an open handle instead' };
const stagedFolder = (parent: string) => join(parent, readdirSync(parent).find(name => name.endsWith('.tmp')) ?? 'missing');

test('the review proposes a new folder named from the title and writes nothing', async t => {
  const { parent } = temporary(t);
  const target = await reviewDestination(parent, '../../Driver assistant');
  const { dev, ino } = statSync(parent, { bigint: true });
  assert.deepEqual(target, {
    directory: parent, name: 'driver-assistant', path: join(parent, 'driver-assistant'), dev: String(dev), ino: String(ino),
  });
  assertUntouched(parent);
});

test('the review refuses traversal, links, files, missing parents and existing destinations', async t => {
  const { root, parent } = temporary(t);
  symlinkSync(parent, join(root, 'link'));
  for (const folder of ['relative', parent + '/../parent', join(root, 'link'), join(root, 'missing'),
    join(parent, 'unrelated.txt'), parent + '\n', undefined, [parent]])
    await assert.rejects(reviewDestination(folder, 'New'), String(folder));
  mkdirSync(join(root, 'folder'));
  writeFileSync(join(root, 'file'), '');
  symlinkSync(join(root, 'missing'), join(root, 'dangling'));
  for (const title of ['folder', 'file', 'dangling']) await assert.rejects(reviewDestination(root, title), occupied);
});

test('the saved folder holds exactly the previewed bytes', async t => {
  const { parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  await saveScaffold(target, files);
  assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
  assert.deepEqual(listFiles(target.path), files.map(({ path }) => join(target.path, path)).sort());
  for (const { path, content } of files) assert.deepEqual(readFileSync(join(target.path, path)), Buffer.from(content), path);
});

test('a destination that appears after the review is never changed', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const target = await reviewDestination(parent, 'New');
  for (const occupy of [
    () => mkdirSync(target.path), () => writeFileSync(target.path, 'mine'),
    () => symlinkSync(outside, target.path), () => symlinkSync(join(root, 'missing'), target.path),
  ]) {
    occupy();
    await assert.rejects(saveScaffold(target, files), occupied);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    rmSync(target.path, { recursive: true });
  }
  assert.deepEqual(readdirSync(outside), []);
});

test('a parent replaced after the review is refused', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  const target = await reviewDestination(parent, 'New');
  renameSync(parent, join(root, 'original'));
  await assert.rejects(saveScaffold(target, files), failed);
  mkdirSync(parent);
  await assert.rejects(saveScaffold(target, files), changed);
  assert.deepEqual(readdirSync(parent), []);
  rmSync(parent, { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, parent);
  await assert.rejects(saveScaffold(target, files), changed);
  assert.deepEqual(readdirSync(outside), []);
  assertUntouched(join(root, 'original'));
});

test('a failure or an unsafe path partway through leaves no folder behind', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // package.json is already a file when the last entry needs it as a folder.
  for (const path of ['package.json/child', '../escape.txt', 'lib/../../escape.txt', '/escape.txt', 'lib//escape.txt', '..']) {
    await assert.rejects(saveScaffold(target, [...files, { path, content: 'x' }]), path);
    assertUntouched(parent);
  }
  await assert.rejects(saveScaffold({ ...target, name: '../escape' }, files), failed);
  assert.deepEqual(readdirSync(root), ['parent']);
});

/** Runs the real writer after a preload that interferes with one of its file system calls. */
async function interfere(root: string, target: Awaited<ReturnType<typeof reviewDestination>>, source: string) {
  const preload = join(root, 'preload.cjs');
  writeFileSync(preload, `const fs = require('node:fs');\nconst { directory, path } = ${JSON.stringify(target)};\n${source}`);
  const child = fork(new URL('../src/scaffold-writer.cjs', import.meta.url), [], {
    cwd: target.directory, env: {}, execArgv: ['--require', preload],
  });
  child.send({ ...target, files });
  const [status] = await once(child, 'exit');
  return status;
}

/**
 * Preload source that runs changes in another process, straight before and after the writer publishes. Publication starts
 * when the writer creates the destination and ends with its last file, or spans the rename helper on Windows.
 */
const publishing = ({ before = '', after = '' }) => `
  const processes = require('node:child_process');
  const { execFileSync } = processes, { mkdirSync, writeFileSync } = fs, scaffold = ${files.length};
  const change = (source, cwd = '.') => source && execFileSync(process.execPath, ['-e', \`
    const fs = require('node:fs'), { directory, path } = \${JSON.stringify({ directory, path })};
    const temp = fs.readdirSync('.').find(name => name.endsWith('.tmp'));
    const inner = temp + '/' + fs.readdirSync(temp)[0];
    \${source}\`], { cwd, stdio: 'inherit' });
  const before = ${JSON.stringify(before)}, after = ${JSON.stringify(after)};
  if (${windows}) processes.execFileSync = (...args) => {
    change(before);
    execFileSync(...args);
    change(after);
  };
  else {
    let writes = 0;
    fs.mkdirSync = (name, ...rest) => {
      if (name === 'new') change(before);
      mkdirSync(name, ...rest);
    };
    fs.writeFileSync = (...args) => {
      writeFileSync(...args);
      if (++writes !== 2 * scaffold || !after) return;
      const depth = require('node:path').relative(path, process.cwd()).split(/[\\\\/]/).filter(Boolean).length + 1;
      change(after, '../'.repeat(depth));
    };
  }`;

test('a full disk partway through leaves no final or temporary folder', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { writeFileSync } = fs;
    let writes = 0;
    fs.writeFileSync = (...args) => {
      if (++writes === 6) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      writeFileSync(...args);
    };`), 1);
  assertUntouched(parent);
});

test('a full disk partway through a file removes the partial file and keeps added entries', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { writeFileSync } = fs;
    let writes = 0;
    fs.writeFileSync = (file, content, ...rest) => {
      if (++writes < ${files.length}) return writeFileSync(file, content, ...rest);
      const temp = directory + '/' + fs.readdirSync(directory).find(name => name.endsWith('.tmp'));
      const root = temp + '/' + fs.readdirSync(temp)[0];
      writeFileSync(directory + '/../partial', String(fs.writeSync(file, content.slice(0, 5))));
      writeFileSync(temp + '/beside.txt', 'beside');
      writeFileSync(root + '/unrelated.txt', 'added');
      writeFileSync(root + '/lib/unrelated.txt', 'added below');
      writeFileSync(root + '/package.json', 'edited');
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    };`), 1);
  assert.equal(readFileSync(join(root, 'partial'), 'utf8'), '5');
  const staged = stagedFolder(parent);
  assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
  const inner = join(staged, readdirSync(staged).find(name => name !== 'beside.txt')!);
  const kept = {
    [join(staged, 'beside.txt')]: 'beside', [join(inner, 'unrelated.txt')]: 'added',
    [join(inner, 'lib', 'unrelated.txt')]: 'added below', [join(inner, 'package.json')]: 'edited',
  };
  assert.deepEqual(listFiles(staged), Object.keys(kept).sort());
  for (const [path, content] of Object.entries(kept)) assert.equal(readFileSync(path, 'utf8'), content, path);
  // The request's own empty folders are gone too.
  assert.deepEqual(readdirSync(inner).sort(), ['lib', 'package.json', 'unrelated.txt']);
});

test('a parent replaced during the write is refused and the original is cleaned', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { writeFileSync } = fs;
    let writes = 0;
    fs.writeFileSync = (...args) => {
      if (++writes === 6) {
        fs.renameSync(directory, directory + '-original');
        fs.mkdirSync(directory);
      }
      writeFileSync(...args);
    };`), 3);
  assert.deepEqual(readdirSync(parent), []);
  assertUntouched(parent + '-original');
});

test('a folder linked in place of a new one during the write receives nothing', async t => {
  const { root, parent } = temporary(t);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, `
    const { mkdirSync } = fs;
    fs.mkdirSync = (name, ...rest) => {
      if (name === 'lib') fs.symlinkSync(${JSON.stringify(outside)}, name);
      else mkdirSync(name, ...rest);
    };`), 3);
  assert.deepEqual(readdirSync(outside), []);
  // The writer did not create the link, so it stays.
  const staged = stagedFolder(parent), inner = join(staged, readdirSync(staged)[0]);
  assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
  assert.deepEqual(readdirSync(inner), ['lib']);
  assert.equal(readlinkSync(join(inner, 'lib')), outside);
  assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
});

// Each folder is really created, then moved aside and replaced before the writer can look at it.
const newFolders: [string, string][] = [
  ['temporary folder', "name.endsWith('.tmp')"], ['staged folder', "/^[0-9a-f-]{36}$/.test(name)"],
  ['folder inside the staged one', "name === 'lib'"], ['destination', "name === 'new'"],
  ['folder inside the destination', "name === 'lib' && fs.existsSync(path)"],
];
for (const [place, matches] of newFolders)
  for (const replacement of ['a link', 'an empty folder', 'a private empty folder'])
    test(`a new ${place} replaced by ${replacement} before the writer looks at it is refused and the replacement stays`,
      { skip: windows && 'Windows has no folder modes to tell them apart' }, async t => {
        const { root, parent } = temporary(t);
        const outside = join(root, 'outside'), log = join(root, 'replaced');
        mkdirSync(outside);
        writeFileSync(join(outside, 'theirs.txt'), 'keep');
        const target = await reviewDestination(parent, 'New');
        assert.equal(await interfere(root, target, `
          const { mkdirSync } = fs;
          fs.mkdirSync = (name, ...rest) => {
            mkdirSync(name, ...rest);
            if (!(${matches})) return;
            fs.chmodSync(name, 0o700); // macOS does not move a folder that its owner cannot write to.
            fs.renameSync(name, 'original');
            ${replacement === 'a link' ? `fs.symlinkSync(${JSON.stringify(outside)}, name)`
              : `mkdirSync(name${replacement === 'an empty folder' ? '' : ', { mode: 0o700 }'})`};
            fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify([process.cwd() + '/' + name, String(fs.lstatSync(name, { bigint: true }).ino)]));
          };`), 3);
        const [path, ino] = JSON.parse(readFileSync(log, 'utf8'));
        const info = lstatSync(path, { bigint: true });
        assert.equal(String(info.ino), ino);
        if (replacement === 'a link') assert.equal(readlinkSync(path), outside);
        else assert.deepEqual(readdirSync(path), []);
        assert.deepEqual(listFiles(outside), [join(outside, 'theirs.txt')]);
        assert.equal(readFileSync(join(outside, 'theirs.txt'), 'utf8'), 'keep');
        assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
        // Nothing that the writer wrote is left (the listing also looks through the link), and the destination exists only where the replacement is in it.
        assert.deepEqual(listFiles(parent).filter(file => file !== path && !file.startsWith(join(path, '/'))), [join(parent, 'unrelated.txt')]);
        assert.equal(readdirSync(parent).includes('new'), place.endsWith('destination'));
      });

test('a full disk while the destination is written leaves no final or temporary folder', noHelper, async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  for (const failing of [files.length + 1, files.length + 4, 2 * files.length]) {
    assert.equal(await interfere(root, target, `
      const { writeFileSync } = fs;
      let writes = 0;
      fs.writeFileSync = (file, content) => {
        if (++writes !== ${failing}) return writeFileSync(file, content);
        writeFileSync(${JSON.stringify(join(root, 'published'))}, String(fs.existsSync(path)));
        fs.writeSync(file, content.slice(0, 5));
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      };`), 1);
    assert.equal(readFileSync(join(root, 'published'), 'utf8'), 'true');
    assertUntouched(parent);
  }
});

test('a destination created just before the final rename keeps its identity', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // An empty folder is the case that a plain rename would replace.
  for (const create of ['mkdirSync(path)', "writeFileSync(path, 'mine')"]) {
    const status = await interfere(root, target, publishing({ before: `
      fs.${create};
      fs.writeFileSync(${JSON.stringify(join(root, 'inode'))}, String(fs.lstatSync(path, { bigint: true }).ino));` }));
    assert.equal(status, 2, create);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assert.equal(String(statSync(target.path, { bigint: true }).ino), readFileSync(join(root, 'inode'), 'utf8'));
    if (statSync(target.path).isDirectory()) assert.deepEqual(readdirSync(target.path), []);
    else assert.equal(readFileSync(target.path, 'utf8'), 'mine');
    rmSync(target.path, { recursive: true });
  }
});

test('a system or disk that cannot save safely saves nothing', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // Windows needs its rename helper. Elsewhere the disk has to keep the mode that marks a new folder.
  assert.equal(await interfere(root, target, windows ? `
    require('node:child_process').execFileSync = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };` : `
    const { openSync, mkdirSync } = fs;
    fs.openSync = (name, flags) => openSync(name, flags, 0o700);
    fs.mkdirSync = name => mkdirSync(name, 0o700);`), 4);
  assertUntouched(parent);
});

// Each case runs both before publication starts and after it has finished.
for (const moment of ['before', 'after']) {
  const during = (change: string) => publishing({ [moment]: `const name = ${moment === 'before' ? 'temp' : "'new'"}; ${change}` });

  test(`a parent replaced just ${moment} publication is refused and the original is cleaned`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, during(`
      fs.renameSync(directory, directory + '-original');
      fs.mkdirSync(path, { recursive: true });
      fs.writeFileSync(path + '/theirs.txt', 'keep');`)), 3);
    assert.deepEqual(listFiles(parent), [join(target.path, 'theirs.txt')]);
    assertUntouched(parent + '-original');
  });

  test(`a scaffold swapped just ${moment} publication is refused and the replacement stays in place`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, during(`
      fs.renameSync(name, '../aside');
      fs.mkdirSync(name);
      fs.writeFileSync(name + '/theirs.txt', 'keep');
      fs.writeFileSync('../swapped', name);`)), 3);
    const swapped = readFileSync(join(root, 'swapped'), 'utf8');
    if (moment === 'before') assert.match(swapped, /^\.casewright-.+\.tmp$/);
    else assert.equal(swapped, 'new');
    // Before publication, the replacement must stay under its own name and the reviewed name must stay free.
    assert.deepEqual(readdirSync(parent).sort(), [swapped, 'unrelated.txt'].sort());
    assert.deepEqual(readdirSync(join(parent, swapped)), ['theirs.txt']);
    assert.equal(readFileSync(join(parent, swapped, 'theirs.txt'), 'utf8'), 'keep');
    assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
    // The writer no longer controls the folder that was moved away.
    assert.equal(listFiles(join(root, 'aside')).length, files.length);
  });
}

/** Changes the published folder, then replaces the parent so that the writer has to roll back. */
const afterPublishing = (change: string) => publishing({ after: `
  ${change}
  fs.renameSync(directory, directory + '-original');
  fs.mkdirSync(directory);` });

test('a rollback after publication keeps added and changed files', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, afterPublishing(`
    fs.writeFileSync('new/unrelated.txt', 'added');
    fs.writeFileSync('new/lib/unrelated.txt', 'added below');
    fs.mkdirSync('new/theirs');
    fs.writeFileSync('new/package.json', 'edited');
    fs.renameSync('new/README.md', '../moved');
    fs.writeFileSync('new/README.md', 'replaced');`)), 3);
  assert.deepEqual(readdirSync(parent), []);
  const saved = join(parent + '-original', 'new');
  const kept = {
    'README.md': 'replaced', 'lib/unrelated.txt': 'added below', 'package.json': 'edited', 'unrelated.txt': 'added',
  };
  // Everything that the request wrote and nobody changed is gone, including its empty folders.
  assert.deepEqual(readdirSync(saved).sort(), ['README.md', 'lib', 'package.json', 'theirs', 'unrelated.txt']);
  assert.deepEqual(listFiles(saved), Object.keys(kept).map(path => join(saved, path)).sort());
  for (const [path, content] of Object.entries(kept)) assert.equal(readFileSync(join(saved, path), 'utf8'), content, path);
  assert.equal(readFileSync(join(parent + '-original', 'unrelated.txt'), 'utf8'), 'keep');
});

test('a rollback after publication does not follow a link out of the folder', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // The link leads to the very files that the request wrote, so only the path tells them apart.
  assert.equal(await interfere(root, target, afterPublishing(`
    fs.renameSync('new/lib', '../outside');
    fs.symlinkSync('../../outside', 'new/lib');`)), 3);
  const lib = files.filter(({ path }) => path.startsWith('lib/'));
  assert.ok(lib.length);
  assert.deepEqual(listFiles(join(root, 'outside')), lib.map(({ path }) => join(root, 'outside', path.slice(4))).sort());
  assert.deepEqual(readdirSync(join(parent + '-original', 'new')), ['lib']);
});

// Each change leaves the folder itself in place, so only its contents reveal it.
const tampering: [string, string, Record<string, string>][] = [
  ['an edited file', "fs.appendFileSync(root + '/package.json', 'changed');",
    { 'package.json': files.find(({ path }) => path === 'package.json')!.content + 'changed' }],
  ['an added file', "fs.writeFileSync(root + '/lib/theirs.txt', 'keep');", { 'lib/theirs.txt': 'keep' }],
  ['a link to the same bytes', `
    fs.renameSync(root + '/package.json', '../moved.json');
    fs.symlinkSync(directory + '/../moved.json', root + '/package.json');`,
  { 'package.json': files.find(({ path }) => path === 'package.json')!.content }],
  // Where the disk ignores case, the reviewed spelling still finds the same file and bytes.
  ['a file renamed only by case', "fs.renameSync(root + '/package.json', root + '/PACKAGE.JSON');",
    { 'PACKAGE.JSON': files.find(({ path }) => path === 'package.json')!.content }],
  ['a folder renamed only by case', "fs.renameSync(root + '/lib', root + '/LIB');",
    Object.fromEntries(files.filter(({ path }) => path.startsWith('lib/'))
      .map(({ path, content }) => [path.replace('lib/', 'LIB/'), content] as const).sort())],
];
for (const [change, source, kept] of tampering) {
  const assertKept = (folder: string) => {
    assert.deepEqual(listFiles(folder), Object.keys(kept).map(path => join(folder, path)));
    for (const [path, content] of Object.entries(kept)) assert.equal(readFileSync(join(folder, path), 'utf8'), content);
  };

  test(`${change} in the staged folder is refused before publication`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    // Changes the tree straight after the last write, and records whether publication ever started.
    assert.equal(await interfere(root, target, `
      const processes = require('node:child_process');
      const { mkdirSync, writeFileSync } = fs;
      processes.execFileSync = () => writeFileSync(directory + '/../started', '');
      fs.mkdirSync = (name, ...rest) => {
        if (name === 'new') writeFileSync(directory + '/../started', '');
        mkdirSync(name, ...rest);
      };
      let writes = 0;
      fs.writeFileSync = (...args) => {
        writeFileSync(...args);
        if (++writes !== ${files.length}) return;
        const here = process.cwd();
        process.chdir(directory);
        const packaged = fs.readdirSync('.', { recursive: true }).find(name => /\\.tmp.*package\\.json$/.test(name));
        const root = require('node:path').dirname(packaged);
        ${source}
        process.chdir(here);
      };`), 3);
    assert.equal(readdirSync(root).includes('started'), false);
    assert.equal(readdirSync(parent).includes('new'), false);
    const staged = stagedFolder(parent);
    assertKept(join(staged, readdirSync(staged)[0]));
    assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
  });

  test(`${change} in the staged folder just before publication is never saved`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, publishing({ before: `const root = inner; ${source}` })), 3);
    // The rename on Windows publishes the change with the folder. Elsewhere the change stays where it was made.
    const staged = windows ? [] : [stagedFolder(parent)];
    assert.deepEqual(readdirSync(parent).sort(),
      [...windows ? ['new'] : [], ...staged.map(path => path.slice(parent.length + 1)), 'unrelated.txt'].sort());
    assertKept(windows ? target.path : join(staged[0], readdirSync(staged[0])[0]));
  });

  test(`${change} in the published folder is never reported as saved`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, publishing({ after: `const root = 'new'; ${source}` })), 3);
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assertKept(target.path);
  });
}

test('a published folder renamed only by case is never reported as saved', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, publishing({ after: "fs.renameSync('new', 'NEW');" })), 3);
  assert.deepEqual(readdirSync(parent).sort(), ['NEW', 'unrelated.txt']);
  assert.equal(listFiles(join(parent, 'NEW')).length, files.length);
});

test('a published folder moved back to its temporary name keeps added files', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  // The rename can land on the temporary folder itself or on the name that the scaffold had inside it.
  for (const inside of [false, true]) {
    assert.equal(await interfere(root, target, publishing({ after: `
      fs.writeFileSync('new/unrelated.txt', 'added');
      fs.writeFileSync('new/package.json', 'edited');
      // The staged copy is still there, so make room for the published one.
      fs.renameSync(temp, '../staged-${inside}');
      ${inside ? 'fs.mkdirSync(temp);' : ''}
      fs.renameSync('new', ${inside ? 'inner' : 'temp'});` })), 3);
    const staged = stagedFolder(parent);
    assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
    const kept = inside ? join(staged, readdirSync(staged)[0]) : staged;
    assert.deepEqual(readdirSync(kept).sort(), ['package.json', 'unrelated.txt']);
    assert.equal(readFileSync(join(kept, 'unrelated.txt'), 'utf8'), 'added');
    assert.equal(readFileSync(join(kept, 'package.json'), 'utf8'), 'edited');
    rmSync(staged, { recursive: true });
  }
});

/**
 * Runs a change inside the writer, straight before or after the one call that claims the destination. The checks
 * of the staged folder are over by then, so this is the gap that a rename by name would leave open.
 */
const atClaim = (moment: 'before' | 'after', change: string) => `
  const { mkdirSync } = fs;
  const put = name => { mkdirSync(name); fs.writeFileSync(name + '/theirs.txt', 'keep'); };
  fs.mkdirSync = (name, ...rest) => {
    if (name !== 'new') return mkdirSync(name, ...rest);
    const temp = directory + '/' + fs.readdirSync(directory).find(name => name.endsWith('.tmp'));
    const inner = temp + '/' + fs.readdirSync(temp)[0];
    if (${moment === 'after'}) mkdirSync(name, ...rest);
    ${change}
    if (${moment === 'before'}) mkdirSync(name, ...rest);
  };
  // Records whether anything but the reviewed files was ever at the destination.
  const { writeFileSync } = fs;
  fs.writeFileSync = (...args) => {
    writeFileSync(...args);
    if (fs.existsSync(path + '/theirs.txt')) writeFileSync(directory + '/../published', '');
  };`;

test('a temporary folder swapped after the last check is never published', noHelper, async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, atClaim('before', `
    fs.renameSync(temp, directory + '/../aside'); put(temp);`)), 3);
  assert.equal(readdirSync(root).includes('published'), false);
  const staged = stagedFolder(parent);
  assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
  assert.deepEqual(listFiles(staged), [join(staged, 'theirs.txt')]);
  assert.equal(readFileSync(join(staged, 'theirs.txt'), 'utf8'), 'keep');
});

for (const [place, aside] of [['out of', "directory + '/../aside'"], ['within', "temp + '/aside'"]])
  test(`a scaffold moved ${place} the temporary folder after the last check never publishes its replacement`, noHelper, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, atClaim('before', `
      fs.renameSync(inner, ${aside}); put(inner);
      writeFileSync(directory + '/../source', inner);`)), 3);
    assert.equal(readdirSync(root).includes('published'), false);
    // The replacement stays at its source and the destination stays absent.
    const staged = stagedFolder(parent), source = readFileSync(join(root, 'source'), 'utf8');
    assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
    assert.deepEqual(listFiles(source), [join(source, 'theirs.txt')]);
    assert.equal(readFileSync(join(source, 'theirs.txt'), 'utf8'), 'keep');
    assert.equal(listFiles(place === 'within' ? join(staged, 'aside') : join(root, 'aside')).length, files.length);
  });

for (const [place, aside] of [['out of', '../aside'], ['into', "' + temp + '/aside"]]) {
  test(`a folder placed at the destination straight after publication stays there when the scaffold moves ${place} the temporary folder`, noHelper, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, publishing({ after: `
      fs.renameSync('new', '${aside}');
      fs.mkdirSync('new');
      fs.writeFileSync('new/theirs.txt', 'keep');` })), 3);
    const staged = place === 'into' ? [stagedFolder(parent)] : [];
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt', ...staged.map(path => path.slice(parent.length + 1))].sort());
    assert.deepEqual(listFiles(target.path), [join(target.path, 'theirs.txt')]);
    assert.equal(readFileSync(join(target.path, 'theirs.txt'), 'utf8'), 'keep');
    // The scaffold is under a name that this request never gave it, so it stays too.
    for (const folder of staged) assert.deepEqual(readdirSync(folder), ['aside']);
    assert.equal(listFiles(join(staged[0] ?? root, 'aside')).length, files.length);
  });
}

test('a filled folder that takes the destination straight after the writer creates it stays there', noHelper, async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await interfere(root, target, atClaim('after', `
    fs.chmodSync('new', 0o700); fs.renameSync('new', 'original'); put('new');`)), 3);
  assert.deepEqual(readdirSync(parent).sort(), ['new', 'original', 'unrelated.txt']);
  assert.deepEqual(listFiles(target.path), [join(target.path, 'theirs.txt')]);
  assert.equal(readFileSync(join(target.path, 'theirs.txt'), 'utf8'), 'keep');
  assert.deepEqual(readdirSync(join(parent, 'original')), []);
});

// The staged copy is removed after publication, which leaves time to change the destination before the writer reports success.
const cleanupSteps: [string, string, boolean][] = [
  ['starts', "['unlinkSync', 'rmdirSync']", false], ['removes the temporary folder', "['rmdirSync']", true],
];
for (const [step, calls, last] of cleanupSteps) {
  /** Runs a change once, straight before a removal that follows publication, and records that it ran. */
  const duringCleanup = (change: string) => `
    let done = false;
    for (const call of ${calls}) {
      const remove = fs[call];
      fs[call] = name => {
        if (!done && fs.existsSync(path) && (!${last} || name.endsWith('.tmp'))) {
          done = true;
          ${change}
          fs.writeFileSync(directory + '/../ran', '');
        }
        remove(name);
      };
    }`;
  const assertScaffold = (folder: string) => {
    assert.deepEqual(listFiles(folder), files.map(({ path }) => join(folder, path)).sort());
    for (const { path, content } of files) assert.equal(readFileSync(join(folder, path), 'utf8'), content, path);
  };

  test(`a destination moved away when cleanup ${step} is never reported as saved and the moved folder stays`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, duringCleanup("fs.renameSync(path, directory + '/../aside');")), 3);
    assert.ok(readdirSync(root).includes('ran'));
    assertUntouched(parent);
    assertScaffold(join(root, 'aside'));
  });

  test(`a destination replaced when cleanup ${step} is never reported as saved and both folders stay`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, duringCleanup(`
      fs.renameSync(path, directory + '/../aside');
      fs.mkdirSync(path);
      fs.writeFileSync(path + '/theirs.txt', 'keep');`)), 3);
    assert.ok(readdirSync(root).includes('ran'));
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assert.deepEqual(listFiles(target.path), [join(target.path, 'theirs.txt')]);
    assert.equal(readFileSync(join(target.path, 'theirs.txt'), 'utf8'), 'keep');
    assertScaffold(join(root, 'aside'));
  });

  test(`a file edited in the destination when cleanup ${step} is never reported as saved and the edit stays`, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, duringCleanup("fs.writeFileSync(path + '/package.json', 'edited');")), 3);
    assert.ok(readdirSync(root).includes('ran'));
    assert.deepEqual(readdirSync(parent).sort(), ['new', 'unrelated.txt']);
    assert.deepEqual(listFiles(target.path), [join(target.path, 'package.json')]);
    assert.equal(readFileSync(join(target.path, 'package.json'), 'utf8'), 'edited');
  });

  test(`a parent replaced when cleanup ${step} is refused and the original is cleaned`, { skip: windows && 'Windows cannot move a folder that a process works in' }, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await interfere(root, target, duringCleanup(`
      fs.renameSync(directory, directory + '-original');
      fs.mkdirSync(directory);`)), 3);
    assert.ok(readdirSync(root).includes('ran'));
    assert.deepEqual(readdirSync(parent), []);
    assertUntouched(parent + '-original');
  });
}

/** Runs `saveScaffold` itself, with a preload added to the writer that it starts. */
async function saveWith(t: TestContext, root: string, target: Awaited<ReturnType<typeof reviewDestination>>, source: string) {
  const preload = join(root, 'preload.cjs');
  writeFileSync(preload, `const fs = require('node:fs');\nconst { directory, path } = ${JSON.stringify(target)};\n${source}`);
  const original = fork; // The mock also replaces the imported name.
  let status: number | null = null;
  const mock = t.mock.method(childProcess, 'fork', (file: URL, args: string[], options: object) => {
    const child = original(file, args, { ...options, execArgv: ['--require', preload] });
    child.prependOnceListener('exit', code => { status = code; });
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(saveScaffold(target, files), failed);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  return status;
}

// Only the removal of the staged copy fails, so the destination itself is complete and correct when it happens.
const leftovers: [string, string, string, string[], boolean][] = [
  ['a staged file', 'unlinkSync', "name === 'package.json' && process.cwd() !== path", ['package.json'], true],
  ['the staged folder', 'rmdirSync', '/^[0-9a-f-]{36}$/.test(name)', [], true],
  ['the temporary folder', 'rmdirSync', "name.endsWith('.tmp')", [], false],
];
for (const [place, call, matches, kept, stagedCopy] of leftovers)
  test(`a save that cannot remove ${place} fails and leaves no destination`, stagedCopy ? noHelper : {}, async t => {
    const { root, parent } = temporary(t);
    const target = await reviewDestination(parent, 'New');
    assert.equal(await saveWith(t, root, target, `
      const remove = fs.${call};
      let published = false;
      fs.${call} = name => {
        published ||= fs.existsSync(path); // The refusal lasts through the rollback of the destination.
        if (!published || !(${matches})) return remove(name);
        fs.writeFileSync(directory + '/../ran', '');
        throw Object.assign(new Error('refused'), { code: 'EPERM' });
      };`), 1);
    assert.ok(readdirSync(root).includes('ran'));
    const staged = stagedFolder(parent);
    assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
    assert.equal(readFileSync(join(parent, 'unrelated.txt'), 'utf8'), 'keep');
    const inner = readdirSync(staged);
    assert.equal(inner.length, stagedCopy ? 1 : 0);
    assert.deepEqual(listFiles(staged), kept.map(name => join(staged, inner[0], name)));
  });

test('an unrelated file in the temporary folder stays and the save fails', async t => {
  const { root, parent } = temporary(t);
  const target = await reviewDestination(parent, 'New');
  assert.equal(await saveWith(t, root, target, publishing({ after: "fs.writeFileSync(temp + '/theirs.txt', 'keep');" })), 1);
  const staged = stagedFolder(parent);
  assert.deepEqual(readdirSync(parent).sort(), [staged.slice(parent.length + 1), 'unrelated.txt'].sort());
  assert.deepEqual(readdirSync(staged), ['theirs.txt']);
  assert.equal(readFileSync(join(staged, 'theirs.txt'), 'utf8'), 'keep');
});
