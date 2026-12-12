// Serves page.html and the SDK's CDN build from ../dist/cdn on port 8081. The SDK's own requests go to
// this origin too, and the tests' route handlers answer them, so this server never sees one.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

const files = {
  '/page.html': [new URL('./page.html', import.meta.url), 'text/html'],
  '/pug.min.js': [new URL('../dist/cdn/pug.min.js', import.meta.url), 'text/javascript'],
}

createServer(async (req, res) => {
  const file = files[new URL(req.url ?? '/', 'http://localhost').pathname]
  if (!file) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': file[1] }).end(await readFile(file[0]))
}).listen(8081)
