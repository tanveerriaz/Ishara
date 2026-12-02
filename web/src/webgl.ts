/** WebGL2 capability probe. three.js (r163+) no longer supports WebGL1. */
let cached: boolean | null = null

export function supportsWebGL(): boolean {
  if (cached != null) return cached
  if (typeof document === 'undefined') return false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    cached = Boolean(gl)
    // Free the probe context immediately; browsers cap live contexts.
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
  } catch {
    cached = false
  }
  return cached
}
