const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { networkInterfaces } = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');

const root = path.join(__dirname, '..');

test('the packaging build emits renderer assets with compressed Stylus input', () => {
  execFileSync(process.execPath, ['fuse'], { cwd: root });

  const css = readFileSync(path.join(root, 'public/index.css'), 'utf8');
  assert.match(css, /height: 100%;/);
  assert.ok(readFileSync(path.join(root, 'public/index.js'), 'utf8').length > 0);

  // esbuild reprints CSS, so inspect the source map for the Stylus output.
  const { sources, sourcesContent } = JSON.parse(
    readFileSync(path.join(root, 'public/index.css.map'), 'utf8'),
  );
  assert.match(sourcesContent[sources.indexOf('../src/index.styl')], /^html,body\{height:100%;/);
});

test('the development server serves the app only on loopback', { timeout: 15000 }, async (t) => {
  const server = spawn(process.execPath, ['fuse.dev'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });

  const url = 'http://127.0.0.1:4444';
  assert.equal(await readStartupMessage(server.stdout), `Dev server running at ${url}`);
  const response = await fetch(url, { signal: t.signal });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<script[^>]+src=["'][^"']*index\.js["']/);

  const css = await fetch(`${url}/index.css`, { signal: t.signal });
  assert.equal(css.status, 200);
  assert.match(await css.text(), /height: 100%;/);

  const cssMap = await fetch(`${url}/index.css.map`, { signal: t.signal });
  assert.equal(cssMap.status, 200);
  const { sources, sourcesContent } = await cssMap.json();
  assert.match(sourcesContent[sources.indexOf('../src/index.styl')], /^html,\nbody \{\n  height: 100%;/);

  const addresses = Object.values(networkInterfaces()).flat()
    .filter(({ family, internal }) => family === 'IPv4' && !internal);
  await Promise.all(addresses.map(({ address }) => assert.rejects(
    fetch(`http://${address}:4444`, { signal: t.signal }),
    (error) => error.cause?.code === 'ECONNREFUSED',
  )));
});

async function readStartupMessage(stdout) {
  const output = createInterface({ input: stdout });
  for await (const line of output) {
    if (line.startsWith('Dev server running at ')) return line;
  }
  assert.fail('Development server exited before printing its URL');
}
