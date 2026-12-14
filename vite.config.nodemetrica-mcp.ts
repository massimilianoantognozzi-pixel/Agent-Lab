import { resolve } from 'path';
import { builtinModules as builtins } from 'module';

import { defineConfig } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';

// MCP servers (stdio) that the NodeMetrica engine starts with plain Node 24: no Electron in their graph.
export default defineConfig({
  build: {
    outDir: 'out/nodemetrica-mcp',
    lib: {
      entry: {
        documenti: resolve(__dirname, 'src/main/nodemetrica/mcp/documents-server.ts'),
        computer: resolve(__dirname, 'src/main/nodemetrica/mcp/computer-server.ts'),
        immagini: resolve(__dirname, 'src/main/nodemetrica/mcp/images-server.ts'),
      },
      formats: ['cjs'],
    },
    rollupOptions: {
      external: [...builtins, ...builtins.map((name) => 'node:' + name)],
      output: { entryFileNames: '[name].js' },
    },
    emptyOutDir: true,
    target: 'node22',
    ssr: true,
  },
  plugins: [tsconfigPaths({ projects: [resolve(__dirname, 'tsconfig.node.json')] })],
});
