/** Browser-only dev server against the mock: `npx vite src/renderer`. The real
 *  app builds through electron.vite.config.ts and never reads this. */
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: { '@shared': resolve(__dirname, '../shared'), '@': resolve(__dirname, 'src') }
  },
  plugins: [react(), tailwindcss()]
})
