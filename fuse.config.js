const fs = require('fs');
const stylus = require('stylus');

module.exports = (compress) => ({
  entryPoints: ['src/index.ts'],
  bundle: true,
  outfile: 'public/index.js',
  sourcemap: true,
  target: ['es2015'],
  platform: 'browser',
  plugins: [stylusPlugin(compress)],
});

const stylusPlugin = (compress) => ({
  name: 'stylus',
  setup(build) {
    build.onLoad({ filter: /\.styl$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, 'utf8');
      const css = await new Promise((resolve, reject) => {
        stylus(source)
          .set('filename', args.path)
          .set('compress', compress)
          .render((err, css) => (err ? reject(err) : resolve(css)));
      });
      return { contents: css, loader: 'css' };
    });
  },
});
