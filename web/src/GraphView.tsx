import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { GraphViewProps } from './graphShared'
import { GraphView2D } from './GraphView2D'
import { supportsWebGL } from './webgl'

// three.js + force-graph-3d live in their own chunk; 2D users never download it.
const GraphView3D = lazy(() => import('./GraphView3D'))

export type GraphDim = '2d' | '3d'

type Props = GraphViewProps & {
  dim: GraphDim
  /** Called when 3D was requested but can't run (no WebGL, chunk failed, context lost). */
  onFallback?: () => void
}

type BoundaryProps = { onError: () => void; children: ReactNode }

/** Catches a failed 3D chunk load or a WebGL setup error and lets the 2D view take over. */
class ThreeBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    console.error('3D graph unavailable, falling back to 2D:', error)
    this.props.onError()
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

function Loading3D() {
  return (
    <div className="graph-pane graph-loading" role="status">
      <div>
        <strong>Loading 3D graph</strong>
        <span>Preparing the scene…</span>
      </div>
    </div>
  )
}

/** Picks the 2D or 3D renderer. 3D is optional: any failure degrades to the 2D view. */
export function GraphView({ dim, onFallback, ...view }: Props) {
  const [broken, setBroken] = useState(false)
  const onFallbackRef = useRef(onFallback)
  onFallbackRef.current = onFallback

  const want3d = dim === '3d'
  const use3d = want3d && !broken && supportsWebGL()

  const fail = useCallback(() => {
    setBroken(true)
    onFallbackRef.current?.()
  }, [])

  useEffect(() => {
    if (want3d && !broken && !supportsWebGL()) fail()
  }, [want3d, broken, fail])

  if (!use3d) return <GraphView2D {...view} />
  return (
    <ThreeBoundary onError={fail}>
      <Suspense fallback={<Loading3D />}>
        <GraphView3D {...view} onFatal={fail} />
      </Suspense>
    </ThreeBoundary>
  )
}
