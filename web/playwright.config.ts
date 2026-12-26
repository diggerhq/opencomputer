import { defineConfig, devices } from '@playwright/test'

// Browser tests of the surface over its demo host (`?fake`), for what the unit
// tests cannot reach.
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  workers: 1,
  retries: 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: 'http://localhost:5198', viewport: { width: 1280, height: 900 }, trace: 'retain-on-failure' },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: { width: 1280, height: 900 } } },
  ],
  // The builds, as they ship: a dev server's first loads are slow enough to time a test out.
  webServer: [
    {
      command: 'npx vite build && npx vite preview --port 5198 --strictPort',
      url: 'http://localhost:5198',
      env: { VITE_PREVIEW: '1' },
    },
  ],
})
