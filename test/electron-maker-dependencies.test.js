const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { createPackage } = require('@electron/asar');
const { packages } = require('../package-lock.json');

test('the lockfile only resolves patched glob versions', () => {
  const globs = Object.entries(packages).filter(([path]) =>
    path.endsWith('node_modules/glob'),
  );
  assert.ok(globs.length > 0);
  globs.forEach(([path, { version }]) => {
    const [major, minor, patch] = version.split('.').map(Number);
    assert.ok(
      major > 14 || (major === 14 && (minor > 0 || patch >= 6)),
      `${path} resolves affected glob ${version}`,
    );
  });
});

test('the Debian installer can locate resources and read metadata from an ASAR', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'cycle-flyer-maker-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const resources = join(work, 'Cycle Flyer.app', 'Contents', 'Resources');
  const app = join(work, 'fixture');
  await Promise.all([mkdir(resources, { recursive: true }), mkdir(app)]);
  const metadata = { name: 'cycle-flyer', version: '1.0.0' };
  await writeFile(join(app, 'package.json'), JSON.stringify(metadata));
  await createPackage(app, join(resources, 'app.asar'));

  const debian = createRequire(require.resolve('@electron-forge/maker-deb'));
  const installer = createRequire(debian.resolve('electron-installer-debian'));
  const { readMetadata } = installer('electron-installer-common');
  assert.deepEqual(await readMetadata({ src: work, logger() {} }), metadata);
});

test('Squirrel can create a temporary directory and clean it up asynchronously and synchronously', async () => {
  const squirrel = createRequire(require.resolve('@electron-forge/maker-squirrel'));
  const winstaller = createRequire(squirrel.resolve('electron-winstaller'));
  const temp = winstaller('temp').track();
  const mkdirTemp = promisify(temp.mkdir);

  try {
    const first = await mkdirTemp('cycle-flyer-squirrel-');
    assert.deepEqual(await temp.cleanup(), { files: 0, dirs: 1 });
    assert.equal(existsSync(first), false);

    const second = await mkdirTemp('cycle-flyer-squirrel-');
    assert.deepEqual(temp.cleanupSync(), { files: 0, dirs: 1 });
    assert.equal(existsSync(second), false);
  } finally {
    temp.cleanupSync();
  }
});
