const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const tar = require('tar');

const exec = promisify(execFile);
const target = '24.0.0';
const archiveName = `node-v${target}-headers.tar.gz`;
const hash = (data) => createHash('sha256').update(data).digest('hex');

test('node-gyp extracts downloaded headers and verifies the archive checksum', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'cycle-flyer-headers-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  const archive = await createHeadersArchive(work);
  const library = Buffer.from('fixture import library');
  let checksum = hash(archive);
  const server = createServer((request, response) => {
    const filename = request.url.replace(`/v${target}/`, '');
    const files = {
      [archiveName]: archive,
      'win-x64/node.lib': library,
      'SHASUMS256.txt': `${checksum}  ${archiveName}\n${hash(library)}  win-x64/node.lib\n`,
    };
    if (Object.hasOwn(files, filename)) response.end(files[filename]);
    else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );

  const install = (dir) =>
    exec(
      process.execPath,
      [
        require.resolve('node-gyp/bin/node-gyp.js'),
        'install',
        `--target=${target}`,
        '--arch=x64',
        `--dist-url=http://127.0.0.1:${server.address().port}`,
        '--noproxy=127.0.0.1',
        `--devdir=${join(work, dir)}`,
      ],
      { timeout: 15_000 },
    );

  await install('valid');
  const installed = join(work, 'valid', target, 'include');
  assert.equal(
    await readFile(join(installed, 'node.h'), 'utf8'),
    'fixture header\n',
  );
  await assert.rejects(readFile(join(installed, 'README.txt')), {
    code: 'ENOENT',
  });

  checksum = '0'.repeat(64);
  await assert.rejects(
    install('invalid'),
    /local checksum .* not match remote/,
  );
  await assert.rejects(
    readFile(join(work, 'invalid', target, 'include', 'node.h')),
    { code: 'ENOENT' },
  );
});

async function createHeadersArchive(work) {
  const include = join(work, 'headers', 'include');
  await mkdir(include, { recursive: true });
  await writeFile(join(include, 'node.h'), 'fixture header\n');
  await writeFile(join(include, 'README.txt'), 'fixture documentation\n');
  const file = join(work, archiveName);
  await tar.create({ cwd: work, file, gzip: true }, ['headers']);
  return readFile(file);
}
