import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // three.js + force-graph-3d ship as one lazy chunk (GraphView3D) that 2D users never
    // download. Keep the default 500 kB warning meaningful for the main bundle, but let
    // that one chunk through.
    chunkSizeWarningLimit: 1600,
  },
})
