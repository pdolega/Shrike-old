/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "safari16", sourcemap: false },
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30000 },
});
