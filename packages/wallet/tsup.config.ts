import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: { resolve: ['@lockbox/types', '@lockbox/wallet-core'] },
  sourcemap: true,
  clean: true,
  treeshake: true,
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  // Bundle the internal packages so the published SDK is self-contained (react is the only
  // runtime peer); their types are inlined into the emitted declarations.
  noExternal: ['@lockbox/types', '@lockbox/wallet-core'],
});
