const esbuild = require('esbuild');
const rendererOptions = require('./fuse.config');

const startDevServer = async () => {
  const ctx = await esbuild.context(rendererOptions(false));

  await ctx.watch();
  console.log('Watching for changes...');

  const host = '127.0.0.1';
  const { port } = await ctx.serve({
    servedir: 'public',
    host,
    port: 4444,
    fallback: 'public/index.html',
  });

  console.log(`Dev server running at http://${host}:${port}`);
};

startDevServer().catch((err) => {
  console.error(err);
  process.exit(1);
});
