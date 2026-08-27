// TYMCZASOWY config — tylko do zrzutu ekranu z poligonu renderu.
// Różnica wobec packages/render/vite.config.ts: WYŁĄCZONY HMR. Otwarty websocket
// HMR sprawia, że Chrome headless nigdy nie uznaje strony za załadowaną
// i `--screenshot` wisi bez końca. Do usunięcia, gdy render dostanie własny
// skrypt zrzutów.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  root: here('packages/render/src/dev'),
  base: './',
  resolve: {
    alias: {
      '@xeno/proto': here('packages/proto/src/index.ts'),
      '@xeno/sim': here('packages/sim/src/index.ts'),
      '@xeno/content': here('packages/content/src/index.ts'),
      '@xeno/render': here('packages/render/src/index.ts'),
    },
  },
  server: { port: 5177, strictPort: true, hmr: false, fs: { allow: [here('.')] } },
});
