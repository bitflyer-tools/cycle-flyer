const esbuild = require('esbuild');
const rendererOptions = require('./fuse.config');

esbuild.build(rendererOptions(true)).catch(() => process.exit(1));
