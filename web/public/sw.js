/*
 * Ishara service worker.
 *
 * Goals, in order: never serve a stale app after a deploy; open offline once the app has
 * been visited; stay small enough to read in one sitting.
 *
 * The two quoted placeholders below are replaced by `vite build` (see isharaRelease in
 * vite.config.ts), so every deploy ships a byte-different worker named after its build
 * id. In dev the placeholders stay as they are and the worker is not registered at all.
 *
 *   one cache per build ......... `ishara-<build id>`; activate deletes every other cache
 *   navigations ................. network-first (3 s), cached shell as the fallback
 *   /assets/* ................... cache-first (content-hashed, so immutable)
 *   /data/*?v=<build id> ........ cache-first (the URL is versioned, so a hit is current)
 *   Google Fonts ................ stale-while-revalidate
 *   anything else, any non-GET .. untouched (sw.js, version.json, manifest, icons, …)
 */

const BUILD_ID = '__BUILD_ID__'
const PRECACHE_MANIFEST = '__PRECACHE_MANIFEST__'

const UNBUILT = BUILD_ID.startsWith('__')
const CACHE = `ishara-${UNBUILT ? 'dev' : BUILD_ID}`
const PRECACHE = typeof PRECACHE_MANIFEST === 'object' ? PRECACHE_MANIFEST : { critical: [], lazy: [] }

/** The single-page app shell; `/?focus=…` and friends all share this one entry. */
const SHELL = '/'
const NAV_NETWORK_TIMEOUT_MS = 3000
const FONT_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com'])

// ───────────────────────────── response checks ─────────────────────────────

const type = (res) => (res.headers.get('content-type') || '').toLowerCase()
const usable = (res) => res.ok && !res.redirected
// Static hosts answer unknown paths with index.html (200). Never cache that as a script or data file.
const isAsset = (res) => usable(res) && !type(res).includes('text/html')
const isJson = (res) => usable(res) && type(res).includes('json')
const isHtml = (res) => usable(res) && type(res).includes('text/html')
const isFont = (res) => res.ok || res.type === 'opaque'

// ───────────────────────────── lifecycle ─────────────────────────────

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      // Needed to open the app: all-or-nothing, and fetched past the HTTP cache so a new
      // build can never precache an old index.html.
      await Promise.all(
        PRECACHE.critical.map(async (url) => {
          const res = await fetch(new Request(url, { cache: 'reload' }))
          if (!(url === SHELL ? isHtml(res) : isAsset(res))) throw new Error(`precache failed: ${url}`)
          await cache.put(url, res)
        }),
      )
      // Everything else the build produced (the lazy 3D chunk): best effort.
      await Promise.allSettled(
        PRECACHE.lazy.map(async (url) => {
          const res = await fetch(url)
          if (isAsset(res)) await cache.put(url, res)
        }),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Old builds' caches (shell, assets, versioned data) go; only this build's stays.
      for (const name of await caches.keys()) {
        if (name !== CACHE) await caches.delete(name)
      }
      await self.clients.claim()
    })(),
  )
})

// ───────────────────────────── strategies ─────────────────────────────

async function cacheFirst(event, request, accept) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(request, { ignoreVary: true })
  if (hit) return hit
  const res = await fetch(request)
  if (accept(res)) event.waitUntil(cache.put(request, res.clone()))
  return res
}

async function staleWhileRevalidate(event, request, accept) {
  const cache = await caches.open(CACHE)
  const hit = await cache.match(request, { ignoreVary: true })
  const refresh = fetch(request).then((res) => {
    if (accept(res)) event.waitUntil(cache.put(request, res.clone()))
    return res
  })
  if (hit) {
    event.waitUntil(refresh.catch(() => {}))
    return hit
  }
  return refresh
}

/** Network first so a deploy shows up on the next open; the cached shell keeps it opening offline. */
async function navigate(event) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(SHELL, { ignoreVary: true })
  const network = fetch(event.request).then(async (res) => {
    if (isHtml(res)) await cache.put(SHELL, res.clone()).catch(() => {})
    return res
  })
  // If the 3 s fallback answers first, the worker must still live long enough to refresh the shell.
  event.waitUntil(network.catch(() => {}))
  if (!cached) return network
  const fallback = new Promise((resolve) => setTimeout(() => resolve(cached), NAV_NETWORK_TIMEOUT_MS))
  const settled = network.then(
    (res) => (res.status >= 500 ? cached : res),
    () => cached,
  )
  return Promise.race([settled, fallback])
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET' || request.headers.has('range')) return
  const url = new URL(request.url)

  if (url.origin === self.location.origin) {
    if (request.mode === 'navigate') {
      if (url.pathname === '/' || url.pathname === '/index.html') event.respondWith(navigate(event))
      return
    }
    if (url.pathname.startsWith('/assets/')) {
      event.respondWith(cacheFirst(event, request, isAsset))
    } else if (url.pathname.startsWith('/data/') && url.searchParams.has('v')) {
      event.respondWith(cacheFirst(event, request, isJson))
    }
    return
  }

  if (FONT_HOSTS.has(url.hostname)) event.respondWith(staleWhileRevalidate(event, request, isFont))
})
