import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPackage } from '@electron/asar';

async function main() {
  assert.ok(['darwin', 'win32'].includes(process.platform), 'Run this check on macOS or Windows');
  const mac = process.platform === 'darwin';
  const packaged = resolve('out', `Cycle Flyer-${process.platform}-${process.arch}`);
  const executable = mac ? 'Cycle Flyer.app/Contents/MacOS/cycle-flyer' : 'cycle-flyer.exe';
  const archive = mac ? 'Cycle Flyer.app/Contents/Resources/app.asar' : 'resources/app.asar';
  const work = mkdtempSync(resolve('out', 'asar-test-'));
  const copy = join(work, 'package');

  try {
    assert.ok(existsSync(join(packaged, archive)), 'Expected a packaged app.asar');
    await verifyOriginalStarts(join(packaged, executable), join(work, 'original-profile'));

    cpSync(packaged, copy, { recursive: true, verbatimSymlinks: true });
    const marker = join(work, 'main-ran');
    await replaceArchive(join(copy, archive), join(work, 'fixture'), marker);
    await verifyRejected(join(copy, executable), join(work, 'modified-profile'), marker);
    console.log('The original ASAR launched and Electron rejected the replacement before its entry point ran.');
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

async function verifyOriginalStarts(executable, profile) {
  await withApp(executable, profile, ['--remote-debugging-port=0'], async (closed) => {
    await Promise.race([
      waitForWindow(profile, AbortSignal.timeout(30_000)),
      closed.then(([code, signal]) => assert.fail(`Original app exited during startup (${code ?? signal})`)),
    ]);
  });
}

async function waitForWindow(profile, timeout) {
  const portFile = join(profile, 'DevToolsActivePort');
  while (!timeout.aborted) {
    if (existsSync(portFile)) {
      const [port] = readFileSync(portFile, 'utf8').split(/\r?\n/);
      if (/^\d+$/.test(port)) {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: timeout })
          .then((response) => response.json()).catch(() => []);
        if (targets.some(({ type, url }) => type === 'page' && url.endsWith('/app.asar/public/index.html'))) return;
      }
    }
    await delay(100, undefined, { signal: timeout, ref: false });
  }
  throw timeout.reason;
}

async function replaceArchive(archive, fixture, marker) {
  mkdirSync(fixture);
  writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'asar-test', main: 'index.js' }));
  writeFileSync(join(fixture, 'index.js'), `
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'Main process started');
require('electron').app.exit(0);
`);
  rmSync(archive);
  await createPackage(fixture, archive);
}

async function verifyRejected(executable, profile, marker) {
  await withApp(executable, profile, [], async (closed, log) => {
    const [code, signal] = await Promise.race([
      closed,
      delay(30_000, undefined, { ref: false }).then(() => assert.fail('Modified app did not exit')),
    ]);
    assert.equal(existsSync(marker), false, 'The replacement entry point ran');
    assert.ok(signal || code !== 0, 'The modified app exited successfully');
    assert.match(log(), /Integrity check failed for asar archive entry '<header>'/);
  });
}

async function withApp(executable, profile, args, check) {
  const logFile = profile + '.log';
  const app = spawn(executable, ['--user-data-dir=' + profile, '--enable-logging', '--log-file=' + logFile, ...args], {
    stdio: 'ignore',
  });
  const closed = once(app, 'close');
  const log = () => existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
  try {
    await check(closed, log);
  } catch (error) {
    console.error(log());
    throw error;
  } finally {
    app.kill();
    await closed.catch(() => {});
  }
}

await main();
