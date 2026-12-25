// Bundles src/replay/vendor.ts over the module tsc emitted for it. rrweb and fflate are
// devDependencies: installed as dependencies they would bring every consumer, recording or not, 14
// packages and 15 MB. The notice their licences ask for is the comment at the top of that file.
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'

await build({
  entryPoints: ['src/replay/vendor.ts'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2020'], // matches tsconfig
  legalComments: 'inline',
  outfile: 'dist/replay/vendor.js',
})

// An import of one of them anywhere else works here, where they are installed, and breaks the build of
// every consumer.
const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8'))
const { metafile } = await build({
  entryPoints: ['dist/index.js'],
  bundle: true,
  format: 'esm',
  packages: 'external',
  write: false,
  metafile: true,
})
const missing = Object.values(metafile.outputs)
  .flatMap(output => output.imports)
  .map(({ path }) => path)
  .filter(path => !Object.keys(dependencies).some(name => path === name || path.startsWith(`${name}/`)))
if (missing.length > 0) {
  console.error(`dist/ imports what package.json does not list as a dependency: ${missing.join(', ')}`)
  process.exit(1)
}
