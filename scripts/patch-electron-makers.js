const { readFileSync, writeFileSync } = require('node:fs');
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

function resolveInstaller(makerName, installerName) {
  try {
    const maker = createRequire(require.resolve(makerName));
    return createRequire(maker.resolve(installerName));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return undefined;
  }
}

function patchLinuxInstaller(installer) {
  const common = dirname(
    installer.resolve('electron-installer-common/package.json'),
  );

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
}

function patchWindowsInstaller(winstaller) {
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

[
  ['@electron-forge/maker-deb', 'electron-installer-debian'],
  ['@electron-forge/maker-rpm', 'electron-installer-redhat'],
].forEach(([makerName, installerName]) => {
  const installer = resolveInstaller(makerName, installerName);
  if (installer) patchLinuxInstaller(installer);
});

const winstaller = resolveInstaller(
  '@electron-forge/maker-squirrel',
  'electron-winstaller',
);
if (winstaller) patchWindowsInstaller(winstaller);
