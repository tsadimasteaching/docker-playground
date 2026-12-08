import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// In development, Vite forwards /api calls to the Spring Boot backend,
// so the browser only ever talks to one origin (no CORS needed).
// Inside Docker set BACKEND_URL, e.g. BACKEND_URL=http://tickets-backend:8080
const backend = process.env.BACKEND_URL || 'http://localhost:8080'

export default defineConfig({
  plugins: [vue()],
  server: {
    host: true, // listen on 0.0.0.0 so it is reachable from outside a container
    port: 5173,
    proxy: {
      '/api': backend,
    },
  },
  // Vitest: simulate a browser (DOM, sessionStorage) with jsdom
  test: {
    environment: 'jsdom',
    // `npm run coverage` (or `vitest run --coverage`) writes coverage/:
    //   coverage/index.html  report for people
    //   coverage/lcov.info   report for SonarQube (see sonar-project.properties)
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      // Measure every source file, also the ones no test imports (they show up as 0%)
      include: ['src/**/*.{js,vue}'],
      exclude: ['src/__tests__/**', 'src/main.js'],
    },
  },
})
