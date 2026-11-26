import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('dist/client', { recursive: true });
await build({ entryPoints: ['client/main.ts'], bundle: true, format: 'esm', outfile: 'dist/client/main.js', tsconfig: 'client/tsconfig.json', minify: true });
await copyFile('client/index.html', 'dist/client/index.html');
