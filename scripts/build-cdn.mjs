// Builds the CDN IIFE bundles into dist/cdn/: pug.min.js from src/cdn.ts, and the session replay
// recorder it loads on demand, pug-replay.min.js. Each gets a sourcemap with the sources inlined
// (src/ is not shipped, so the map is the readable form of the bundle). They live
// under dist/cdn/ because tsc emits dist/pug.js from src/pug.ts — a root-level bundle would
// overwrite that module and break the ESM package. Runs under bun as part of `bun run build`,
// including via prepublishOnly, so `npm publish` needs bun on PATH. Prints each bundle's raw
// and gzip sizes plus its SRI hash, and fails the build when gzip exceeds the size budget so a
// dependency regression cannot ship silently; raising a budget is a deliberate, reviewable
// change to the constant below. Also writes a .LEGAL.txt sidecar per bundle attributing every
// bundled runtime dependency (Apache-2.0 §4 attribution), shipped via the package `files` allowlist.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { backfillLegalNotices } from './legal.mjs'
import { sriHash } from './publish-cdn.lib.mjs'

const GZIP_BUDGET_KB = { 'pug.min.js': 54, 'pug-replay.min.js': 36 }

const { name, version, homepage, dependencies } = JSON.parse(readFileSync('package.json', 'utf8'))

const bundle = async (file, options) => {
  const outfile = `dist/cdn/${file}`
  const { metafile } = await build({
    bundle: true,
    metafile: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'], // matches tsconfig
    legalComments: 'linked', // extract bundled deps' license notices to the .LEGAL.txt (Apache-2.0 attribution)
    banner: { js: `/*! ${name} v${version} | MIT License | ${homepage} */` },
    minify: true,
    sourcemap: true,
    outfile,
    ...options,
  })

  // esbuild's 'linked' mode extracts inline license banners (e.g. uuidv7's) into the sidecar, but a
  // dependency that ships no inline banner (@bufbuild/protobuf) is missed. Backfill every runtime
  // dependency absent from the extracted notices so each bundled package is attributed; see
  // scripts/legal.mjs for the deliberate substring-dedup rationale (scripts/legal.test.mjs pins it).
  const legalPath = `${outfile}.LEGAL.txt`
  const extractedLegal = existsSync(legalPath) ? readFileSync(legalPath, 'utf8') : 'Bundled license information:\n'
  const legal = backfillLegalNotices(extractedLegal, dependencies, dep =>
    JSON.parse(readFileSync(`node_modules/${dep}/package.json`, 'utf8')),
  )
  writeFileSync(legalPath, legal)

  const min = readFileSync(outfile)
  const gzipBytes = gzipSync(min, { level: 9 }).length
  const sri = sriHash(min)
  console.log(`${outfile}  ${min.length} B raw  ${gzipBytes} B gzip  SRI ${sri}`)

  if (gzipBytes > GZIP_BUDGET_KB[file] * 1024) {
    console.error(`${file} exceeds its size budget: ${gzipBytes} B gzip > ${GZIP_BUDGET_KB[file]} KB.`)
    process.exit(1)
  }
  return { sri, inputs: Object.keys(metafile.inputs) }
}

const { sri: replaySri, inputs } = await bundle('pug-replay.min.js', {
  entryPoints: ['src/replay/recorder.ts'],
  globalName: '__pugReplay', // read by src/replay/load-cdn.ts
})
// Any other module of the SDK's would be a second copy without its state: no debug flag, no redactUrlParams.
const strays = inputs.filter(path => /^src\/(?!replay\/|version\.ts$)/.test(path))
if (strays.length > 0) {
  console.error(`The recorder must get what it needs of the SDK through ReplayHost, but imports ${strays.join(', ')}.`)
  process.exit(1)
}

await bundle('pug.min.js', {
  entryPoints: ['src/cdn.ts'], // no globalName — it installs window.pug itself
  define: { __PUG_REPLAY_SRI__: JSON.stringify(replaySri) },
  plugins: [
    {
      // A classic script has no chunks to import(), which would pull the recorder into this file.
      name: 'load-replay-by-script-tag',
      setup: ({ onResolve }) =>
        onResolve({ filter: /\/replay\/load\.js$/ }, () => ({ path: resolve('src/replay/load-cdn.ts') })),
    },
  ],
})
