import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'

await mkdir('dist', { recursive: true })
const manifest = JSON.parse(await readFile('package.json', 'utf8'))
await build({
  entryPoints: ['plugin/index.ts'],
  outfile: 'dist/host.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  packages: 'external',
})
const client = await build({
  entryPoints: ['client/index.ts'],
  outfile: 'dist/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['react', 'react-dom'],
  write: false,
})
const clientBody = client.outputFiles.find(file => file.path.endsWith('/client.js'))?.text
if (clientBody === undefined) throw new Error('esbuild did not emit dist/client.js')
await writeFile('dist/client.js', [
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
  'var module = { exports: {} }',
  'var exports = module.exports',
  clientBody,
  'return module.exports',
  '} });',
].join('\n'))
console.log('Built dist/host.js and dist/client.js')
