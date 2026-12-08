const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, join } = require('node:path');

function patch(file, replacements) {
  const source = readFileSync(file, 'utf8');
  const updated = replacements.reduce((code, [before, after, count = 1]) => {
    const occurrences = code.split(before).length - 1;
    const patchedOccurrences = code.split(after).length - 1;
    if (occurrences === 0 && patchedOccurrences === count) {
      return code;
    }
    if (occurrences !== count || patchedOccurrences !== 0) {
      throw new Error(
        `Unexpected source in ${file}. Review the Electron maker compatibility patch.`,
      );
    }
    return code.replaceAll(before, after);
  }, source);
  if (updated !== source) writeFileSync(file, updated);
}

function patchElectronMakers() {
  const debian = createRequire(require.resolve('@electron-forge/maker-deb'));
  const installer = createRequire(debian.resolve('electron-installer-debian'));
  const common = dirname(
    installer.resolve('electron-installer-common/package.json'),
  );
  const squirrel = createRequire(
    require.resolve('@electron-forge/maker-squirrel'),
  );
  const winstaller = createRequire(squirrel.resolve('electron-winstaller'));

  // electron-installer-common still expects the glob 7 callback API.
  ['installer.js', 'readmetadata.js'].forEach((file) =>
    patch(join(common, 'src', file), [
      [
        "const { promisify } = require('util')",
        "const { glob } = require('glob')",
      ],
      ["const glob = promisify(require('glob'))", '// glob is imported above.'],
    ]),
  );

  // temp still expects rimraf's old function export and callback API.
  patch(winstaller.resolve('temp'), [
    [
      "let rimraf     = require('rimraf');",
      "const { rimraf, rimrafSync } = require('rimraf');",
    ],
    ['const rimrafSync = rimraf.sync;', '// rimrafSync is imported above.'],
    [
      'rimrafSync(toDelete, { maxBusyTries: 6 });',
      'rimrafSync(toDelete, { maxRetries: 6 });',
      2,
    ],
    [
      'rimraf(toDelete, { maxBusyTries: 6 }, rimrafCallback);',
      'rimraf(toDelete, { maxRetries: 6 }).then(() => rimrafCallback(null), rimrafCallback);',
      2,
    ],
  ]);
}

if (existsSync(join(__dirname, '../node_modules/@electron-forge/maker-deb'))) {
  patchElectronMakers();
}
