const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { copyFile, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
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
      major > 15 || (major === 15 && (minor > 0 || patch >= 14)),
      `${path} resolves affected glob ${version}`,
    );
  });
});

test('postinstall skips makers whose optional installers are absent', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'cycle-flyer-postinstall-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const scripts = join(work, 'scripts');
  await mkdir(scripts);
  const script = join(scripts, 'patch-electron-makers.js');
  await copyFile(join(__dirname, '../scripts/patch-electron-makers.js'), script);

  await Promise.all(
    ['deb', 'rpm', 'squirrel'].map(async (name) => {
      const maker = join(work, 'node_modules', '@electron-forge', `maker-${name}`);
      await mkdir(maker, { recursive: true });
      await writeFile(join(maker, 'index.js'), '');
    }),
  );

  execFileSync(process.execPath, [script], { cwd: work });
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
