// esbuild.js
import * as esbuild from 'esbuild';

const production = process.argv[2] === 'production';

await esbuild.build({
  entryPoints: ['src/extension/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.cjs',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
});
console.log('build done');
