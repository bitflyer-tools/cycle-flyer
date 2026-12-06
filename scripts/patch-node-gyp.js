const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const original = `            await pipeline(
              res.body,
              // content checksum`;
const patched = `            const downloadedTarball = path.join(tarExtractDir, 'headers.tar.gz')
            await pipeline(
              res.body,
              // content checksum`;

const originalDestination = `              }),
              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })
            )`;
const patchedDestination = `              }),
              createWriteStream(downloadedTarball)
            )
            await tar.extract({
              file: downloadedTarball,
              strip: 1,
              cwd: tarExtractDir,
              filter: isValid,
              onwarn
            })
            await fs.unlink(downloadedTarball)`;

function patchNodeGyp() {
  // Remove once Electron Forge resolves a node-gyp release with tar 8 support.
  const manifest = require.resolve('node-gyp/package.json');
  const installer = join(dirname(manifest), 'lib', 'install.js');
  const source = readFileSync(installer, 'utf8').replaceAll('\r\n', '\n');

  if (source.includes(patched) && source.includes(patchedDestination)) return;
  if (!source.includes(original) || !source.includes(originalDestination)) {
    throw new Error(
      'Unexpected node-gyp installer. Review the tar 8 compatibility patch.',
    );
  }

  // Hash the complete download before extraction. Tar 8 can stop reading at the end marker.
  writeFileSync(
    installer,
    source
      .replace(original, patched)
      .replace(originalDestination, patchedDestination),
  );
}

if (
  process.env.NODE_ENV !== 'production' ||
  existsSync(join(__dirname, '../node_modules/node-gyp'))
) {
  patchNodeGyp();
}
