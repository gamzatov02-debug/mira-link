import {build} from 'esbuild';
import {mkdir, readdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';

await mkdir('.test-runtime/sync', {recursive: true});
const tests = (await readdir('tests')).filter(name => /^sync-.*\.test\.ts$/u.test(name)).sort();
await build({
  entryPoints: tests.map(name => `tests/${name}`),
  bundle: true, platform: 'node', format: 'esm', packages: 'external',
  outdir: '.test-runtime/sync', outExtension: {'.js': '.mjs'},
});
const result = spawnSync(process.execPath, ['--test', ...tests.map(name => `.test-runtime/sync/${name.replace(/\.ts$/u, '.mjs')}`)], {stdio: 'inherit'});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
