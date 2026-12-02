/**
 * Service-worker registration and "a newer build exists" detection.
 *
 * An installed iPhone PWA can stay alive for days without a cold start, so the page checks
 * for updates itself — when it opens, and every time it comes back to the foreground — in
 * two independent ways:
 *   1. registration.update() (updateViaCache: 'none'), which makes the browser re-fetch
 *      sw.js; a new worker takes over via skipWaiting + clients.claim, which surfaces
 *      here as `controllerchange`;
 *   2. /version.json fetched with cache: 'no-store', compared with this bundle's build id.
 * Either one raises the same non-blocking "Updated — tap to reload" notice. The page never
 * reloads itself: only a tap does.
 */
import { useSyncExternalStore } from 'react'

type Listener = () => void

const listeners = new Set<Listener>()
const notify = () => listeners.forEach((l) => l())

let updateReady = false
/** Newest build id seen in version.json, if any. */
let latestId: string | null = null
/**
 * Set when the reader says "later". Tied to the build that was pending (`id` may still be
 * unknown if the worker swap arrived before version.json): the same build never nags
 * again, a newer deploy does. The worker swap and version.json are two signals for one
 * deploy, so neither may re-open a notice the reader just dismissed.
 */
let dismissed: { id: string | null } | null = null

function announce(id?: string): void {
  if (id) {
    latestId = id
    if (dismissed) {
      if (dismissed.id === null) dismissed.id = id
      else if (dismissed.id !== id) dismissed = null
    }
  }
  if (dismissed || updateReady) return
  updateReady = true
  notify()
}

export function dismissUpdate(): void {
  dismissed = { id: latestId }
  updateReady = false
  notify()
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** True while a newer build is waiting to be loaded. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(subscribe, () => updateReady, () => false)
}

const MIN_CHECK_GAP_MS = 10_000
const PERIODIC_CHECK_MS = 30 * 60_000

async function checkVersion(): Promise<void> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}version.json`, { cache: 'no-store' })
    if (!res.ok) return
    const data = (await res.json()) as { id?: unknown }
    if (typeof data.id === 'string' && data.id && data.id !== __BUILD_ID__) announce(data.id)
  } catch {
    // Offline, or a host without version.json: nothing to compare against.
  }
}

export function startPwa(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  const container = navigator.serviceWorker

  // The first install claims this page too, which is not an "update": only swaps after that are.
  let hadController = Boolean(container.controller)
  container.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true
      return
    }
    announce()
  })

  let registration: ServiceWorkerRegistration | undefined
  let lastCheck = 0
  const check = (force = false) => {
    const now = Date.now()
    if (!force && now - lastCheck < MIN_CHECK_GAP_MS) return
    lastCheck = now
    void registration?.update().catch(() => {})
    void checkVersion()
  }

  window.addEventListener('load', () => {
    container
      .register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: 'none' })
      .then((reg) => {
        registration = reg
        check(true)
      })
      .catch(() => {
        // PWA installability must never get in the way of studying.
      })
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check()
  })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) check()
  })
  window.addEventListener('online', () => check())
  window.setInterval(() => {
    if (document.visibilityState === 'visible') check()
  }, PERIODIC_CHECK_MS)

  // A lazy chunk (the 3D view) that 404s after a deploy means this page is from an old build.
  // Do not preventDefault: React's error boundary still drops to 2D; the notice offers the fix.
  window.addEventListener('vite:preloadError', () => announce())
}
