import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Each persistence suite applies the real migration chain to an isolated
    // PGlite database. Serial files keep that startup work deterministic on
    // constrained CI runners instead of racing several WASM PostgreSQL boots.
    fileParallelism: false,
    hookTimeout: 30_000,
  },
});
