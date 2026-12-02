/**
 * Optional bloom, appended to the composer react-force-graph-3d already owns.
 *
 * Pass order matters:
 *   [library RenderPass] → bloom → OutputPass (linear → sRGB) → labels → copy
 * Labels are rendered *after* bloom so the glow never smears small text, then a
 * final copy pass writes the buffer to the canvas.
 */
import { Scene, Vector2, type Camera, type WebGLRenderer } from 'three'
import type { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import type { Pass } from 'three/examples/jsm/postprocessing/Pass.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { CopyShader } from 'three/examples/jsm/shaders/CopyShader.js'

/** Low strength + readable threshold: nodes glow, text and hairlines do not. */
export const BLOOM = { strength: 0.6, radius: 0.4, threshold: 0.2 } as const

export type BloomOptions = {
  /** MSAA samples on the composer's float targets. */
  samples: number
  /**
   * Multiplier on the bloom's working resolution. three.js already blurs at half the
   * canvas size; 0.5 halves that again (quarter-res), which a blur cannot show and a
   * phone's GPU notices.
   */
  scale: number
}

export class BloomPipeline {
  /** Labels live here while bloom is active so they are drawn after the glow. */
  readonly labelScene = new Scene()
  private readonly composer: EffectComposer
  private readonly renderer: WebGLRenderer
  private readonly camera: Camera
  private passes: Pass[] = []
  private bloomPass: UnrealBloomPass | null = null
  private scale = 1
  private samples = 0

  constructor(composer: EffectComposer, renderer: WebGLRenderer, camera: Camera) {
    this.composer = composer
    this.renderer = renderer
    this.camera = camera
  }

  get active(): boolean {
    return this.passes.length > 0
  }

  /** Turn bloom on, or retune it (samples / resolution) if it already is. */
  enable(opts: BloomOptions): void {
    if (this.active) {
      this.configure(opts)
      return
    }
    this.scale = opts.scale
    const size = this.renderer.getSize(new Vector2())
    const bloom = new UnrealBloomPass(size, BLOOM.strength, BLOOM.radius, BLOOM.threshold)
    // The composer hands every pass the full-resolution size; scale it for this one.
    const setSize = bloom.setSize.bind(bloom)
    bloom.setSize = (width, height) => setSize(width * this.scale, height * this.scale)
    const labels = new RenderPass(this.labelScene, this.camera)
    labels.clear = false
    labels.clearDepth = true
    this.bloomPass = bloom
    this.passes = [bloom, new OutputPass(), labels, new ShaderPass(CopyShader)]
    for (const pass of this.passes) this.composer.addPass(pass)
    // The composer's float targets are not antialiased by default.
    this.setSamples(opts.samples)
    this.resize()
  }

  private configure(opts: BloomOptions): void {
    const rescale = opts.scale !== this.scale
    this.scale = opts.scale
    if (this.samples !== opts.samples) this.setSamples(opts.samples)
    if (rescale) this.resize()
  }

  /** Re-run the composer's sizing so every pass (including the scaled bloom) picks up changes. */
  private resize(): void {
    const size = this.renderer.getSize(new Vector2())
    this.composer.setSize(size.x, size.y)
  }

  disable(): void {
    if (!this.active) return
    for (const pass of this.passes) {
      this.composer.removePass(pass)
      pass.dispose()
    }
    this.passes = []
    this.bloomPass = null
    this.setSamples(0)
  }

  /** Dense scenes glow less so overlapping nodes do not wash out. */
  setDense(dense: boolean): void {
    if (this.bloomPass) this.bloomPass.strength = dense ? BLOOM.strength * 0.62 : BLOOM.strength
  }

  dispose(): void {
    this.disable()
    this.labelScene.clear()
  }

  private setSamples(samples: number): void {
    this.samples = samples
    for (const target of [this.composer.renderTarget1, this.composer.renderTarget2]) {
      target.dispose()
      target.samples = samples
    }
  }
}
