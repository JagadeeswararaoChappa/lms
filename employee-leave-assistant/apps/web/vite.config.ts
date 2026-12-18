import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // In development, the browser calls /api/... on the Vite server (port 5173),
    // and Vite forwards those requests to the Node.js API. Same origin = no CORS setup needed.
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
})
