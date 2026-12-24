import { createRoot } from 'react-dom/client'
import './index.css'
import { App } from './App'

async function start(): Promise<void> {
  // `npx vite src/renderer` in a plain browser has no preload: use the mock.
  if (import.meta.env.DEV && !window.loca) (await import('./dev/mock')).installMock()
  createRoot(document.getElementById('root')!).render(<App />)
}
void start()
