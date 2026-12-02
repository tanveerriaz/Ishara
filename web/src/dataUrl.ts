/**
 * URL of a file under /data/, versioned with this build's id.
 *
 * /data/* is served with a day of max-age plus a week of stale-while-revalidate, which is
 * right for speed and wrong for an installed PWA that stays open for days: after a deploy
 * it would keep reading yesterday's graph. Putting the build id in the query makes every
 * deploy a new URL, so the HTTP cache and the service worker's cache-first data cache can
 * never hand back data from a different build.
 */
export function dataUrl(path: string): string {
  return `${import.meta.env.BASE_URL}data/${path}?v=${__BUILD_ID__}`
}
