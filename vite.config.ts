import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type ViteDevServer } from 'vite';

/**
 * Filament's JS glue locates `filament.wasm` relative to the directory of the
 * `filament.js` *script* (Emscripten `scriptDirectory`). So we ship both files
 * side-by-side at the site root:
 *  - dev / preview: middleware streams them straight out of node_modules
 *  - build: Rollup emits them as root-level assets
 * The compiled `.filamat` materials and the KTX environment live in `public/`
 * (`public/materials/*.filamat`, `public/env/*.ktx`) and are copied by Vite.
 */

const rootDir = dirname(fileURLToPath(import.meta.url));
const filamentPkgDir = join(rootDir, 'node_modules', 'filament');

function filamentFile(name: string): string {
  const p = join(filamentPkgDir, name);
  return existsSync(p) ? p : '';
}

type ServerLike = ViteDevServer | { middlewares: any };

function serveFilamentFiles(server: ServerLike) {
  const mw = (server as ViteDevServer).middlewares;
  mw.use('/filament.js', (_req: any, res: any) => {
    const f = filamentFile('filament.js');
    if (!f) { res.statusCode = 404; res.end('filament.js not found — run npm install'); return; }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(readFileSync(f));
  });
  mw.use('/filament.wasm', (_req: any, res: any) => {
    const f = filamentFile('filament.wasm');
    if (!f) { res.statusCode = 404; res.end('filament.wasm not found — run npm install'); return; }
    res.setHeader('Content-Type', 'application/wasm');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(readFileSync(f));
  });
}

function filamentAssetsPlugin(): Plugin {
  return {
    name: 'filament-assets',
    configureServer(server) {
      serveFilamentFiles(server);
    },
    configurePreviewServer(server) {
      serveFilamentFiles(server as unknown as ServerLike);
    },
    generateBundle() {
      // NOTE: in a production build the files in dist/ are served statically,
      // so emitting them here puts filament.js/filament.wasm at the dist root
      // next to index.html — exactly where the Emscripten loader looks.
      for (const name of ['filament.js', 'filament.wasm']) {
        const f = filamentFile(name);
        if (!f) {
          this.warn(`filament asset missing: ${f} (run npm install)`);
          continue;
        }
        this.emitFile({
          type: 'asset',
          fileName: name,
          source: readFileSync(f),
        });
      }
    },
  };
}

export default defineConfig({
  // Relative base so the built app works from any mount point (preview proxy,
  // sub-path deployments, file servers). index.html references filament.js
  // relatively for the same reason.
  base: './',
  plugins: [filamentAssetsPlugin()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    allowedHosts: true,
  },
  assetsInclude: ['**/*.filamat', '**/*.ktx', '**/*.wasm'],
  optimizeDeps: {
    // filament.js is loaded as a classic <script> (it must register the global
    // `Filament` and find its sibling .wasm), never bundled by Vite.
    exclude: ['filament'],
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    chunkSizeWarningLimit: 4096,
  },
});

