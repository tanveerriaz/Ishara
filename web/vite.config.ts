import { execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * One id per deployable build. It versions the data URLs (`?v=`), names the service
 * worker's cache, and is published as /version.json so a running page can tell it is old.
 *
 * Order: explicit override → CI commit sha → git short sha → timestamp. A dirty git tree
 * gets a timestamp suffix, so two different local builds off the same commit never share
 * an id (they would otherwise share a SW cache and serve each other's data).
 */
function resolveBuildId(): string {
  const clean = (v: string) => v.replace(/[^\w.-]/g, '-').slice(0, 40)
  const override = process.env.ISHARA_BUILD_ID?.trim()
  if (override) return clean(override)
  const ci = (process.env.CF_PAGES_COMMIT_SHA || process.env.GITHUB_SHA || '').trim()
  if (ci) return clean(ci.slice(0, 8))
  const stamp = Date.now().toString(36)
  try {
    const git = (args: string) =>
      execSync(`git ${args}`, { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim()
    const sha = git('rev-parse --short HEAD')
    if (!sha) return stamp
    const dirty = git('status --porcelain --untracked-files=no -- .') !== ''
    return dirty ? `${sha}-${stamp}` : sha
  } catch {
    return stamp
  }
}

const BUILD_ID = resolveBuildId()

/**
 * Release plumbing that Vite does not do on its own:
 *  - dist/version.json  { id, builtAt }  (never cached; see public/_headers)
 *  - dist/sw.js         the readable public/sw.js with its placeholders filled in:
 *                       the build id, and the list of built files to precache.
 *
 * public/sw.js stays a normal, readable file in the repo and in dev. Its two placeholder
 * tokens are replaced here, and the build fails if either is missing, so an unversioned
 * worker can never ship by accident.
 */
function isharaRelease(id: string): Plugin {
  let outDir = ''
  let critical: string[] = []
  let lazy: string[] = []
  return {
    name: 'ishara-release',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    writeBundle(_options, bundle) {
      const built = Object.keys(bundle).filter((f) => f.startsWith('assets/') && !f.endsWith('.map'))
      const html = bundle['index.html']
      const source = html && html.type === 'asset' ? String(html.source) : ''
      // Everything index.html pulls in is needed to open the app; the rest (the lazy 3D
      // chunk, …) is cached best-effort so a flaky network cannot block an update.
      const inHtml = new Set([...source.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((m) => m[1]))
      critical = ['/', ...[...inHtml].map((f) => `/${f}`)]
      lazy = built.filter((f) => !inHtml.has(f)).map((f) => `/${f}`)
    },
    closeBundle: {
      order: 'post',
      handler() {
        const swPath = path.join(outDir, 'sw.js')
        if (!existsSync(swPath)) return // build failed before output was written
        let sw = readFileSync(swPath, 'utf8')
        const tokens: Array<[string, string]> = [
          ["'__BUILD_ID__'", JSON.stringify(id)],
          ["'__PRECACHE_MANIFEST__'", JSON.stringify({ critical, lazy })],
        ]
        for (const [token, value] of tokens) {
          if (!sw.includes(token)) throw new Error(`sw.js is missing the ${token} placeholder`)
          sw = sw.split(token).join(value)
        }
        writeFileSync(swPath, sw)
        writeFileSync(
          path.join(outDir, 'version.json'),
          JSON.stringify({ id, builtAt: new Date().toISOString() }) + '\n',
        )
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), isharaRelease(BUILD_ID)],
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  build: {
    // three.js + force-graph-3d ship as one lazy chunk (GraphView3D) that 2D users never
    // download. Keep the default 500 kB warning meaningful for the main bundle, but let
    // that one chunk through.
    chunkSizeWarningLimit: 1600,
  },
})
