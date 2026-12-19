// A GitHub release redirects to a host without browser CORS headers.
// Stage the verified assets on the app origin, just like the built viewer.
import { fileURLToPath } from 'node:url'
import { fillExampleCache, loadVerifiedExampleCache } from '../../../scripts/lib/example-asset-cache.mjs'
import opening from '../opening.json' with { type: 'json' }

const base = `https://github.com/neurodesk/webapps/releases/download/${opening.tag}/`
const directory = fileURLToPath(new URL('../node_modules/.cache/zarro/', import.meta.url))

async function asset(bundle) {
  const url = `${base}${bundle.sha256}.bin`
  const files = [{ url }]
  const options = { directory, assets: { [url]: bundle } }
  await fillExampleCache(files, { ...options, timeout: 20_000, retries: 2, deadline: 65_000 })
  const cache = await loadVerifiedExampleCache(files, options)
  return cache.get(url).body
}

export function openingAssets() {
  return {
    name: 'zarro-opening-assets',
    async generateBundle() {
      await Promise.all(opening.bundles.map(async bundle => {
        const fileName = `openings/${bundle.sha256}.bin`
        this.emitFile({ type: 'asset', fileName, source: await asset(bundle) })
      }))
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const file = opening.bundles.find(item =>
          request.url === `${server.config.base}openings/${item.sha256}.bin`)
        if (!file) return next()
        try {
          response.setHeader('Content-Type', 'application/octet-stream')
          response.end(await asset(file))
        } catch (error) {
          next(error)
        }
      })
    },
  }
}
