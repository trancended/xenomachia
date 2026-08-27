// Narzędzie poligonu: serwer + Chrome + zrzut/pomiar. Wszystko w jednym pliku,
// bo wszystkie trzy rzeczy muszą być zgodne co do portu, aliasów i flag.
//
//   node --experimental-strip-types packages/render/tools/capture.ts serve
//   node --experimental-strip-types packages/render/tools/capture.ts shot docs/shots/harness.png
//   node --experimental-strip-types packages/render/tools/capture.ts bench
//   node --experimental-strip-types packages/render/tools/capture.ts resize
//   node --experimental-strip-types packages/render/tools/capture.ts resize out.json mat=crystal
//
// Trzy pułapki, które ten plik istnieje po to, żeby omijać:
//
// 1. HMR. Otwarty websocket HMR Vite sprawia, że Chrome headless nigdy nie
//    uznaje strony za „załadowaną" i `--screenshot` wisi bez końca. Serwer
//    tutaj wstaje z `hmr: false`.
// 2. `--virtual-time-budget`. Przyspieszony zegar wirtualny zapada różnice
//    `performance.now()` do zera — HUD pokazuje wtedy `0.00 ms` i wygląda to
//    jak wynik pomiaru. Tego flagu tu NIE MA. Zrzut robi się przez CDP
//    (`Page.captureScreenshot`) dopiero wtedy, gdy strona sama zgłosi, że
//    nazbierała próbek w REALNYM czasie.
// 3. SwiftShader. `--disable-gpu` / `--use-angle=swiftshader` to rasteryzacja
//    programowa: 5 s na klatkę i zero związku z kodem. Tu leci
//    `--use-angle=metal`, a strona raportuje `UNMASKED_RENDERER_WEBGL`,
//    żeby nikt nie musiał wierzyć na słowo.

import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
const repoRoot = resolve(here('../../..'));

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/**
 * Port dobierany W LOCIE, nie na sztywno. Powód jest konkretny: 5175–5178
 * bywają zajęte przez serwery innych wątków repo (klient, jego config zrzutów),
 * a `strictPort` na zajętym porcie wywala narzędzie zamiast zrobić pomiar.
 * Szukamy pierwszego wolnego od 5179 w górę — cudzych serwerów nie ruszamy.
 */
const PORT_FROM = 5179;
const CDP_FROM = 9335;
const WIDTH = 1280;
const HEIGHT = 720;

/** Pierwszy wolny port TCP od `from` w górę. */
async function freePort(from: number): Promise<number> {
  for (let p = from; p < from + 60; p++) {
    const ok = await new Promise<boolean>((res) => {
      const srv = createNetServer();
      srv.once('error', () => res(false));
      srv.listen(p, '127.0.0.1', () => srv.close(() => res(true)));
    });
    if (ok) return p;
  }
  throw new Error(`capture: brak wolnego portu od ${from}`);
}

type Mode = 'serve' | 'shot' | 'bench' | 'resize';

// ---------------------------------------------------------------------------
// Serwer
// ---------------------------------------------------------------------------

type ResultSink = (value: unknown) => void;

async function startServer(onResult: ResultSink, port: number): Promise<ViteDevServer> {
  const server = await createServer({
    configFile: false,
    root: here('../src/dev'),
    base: './',
    resolve: {
      alias: {
        '@xeno/proto': here('../../proto/src/index.ts'),
        '@xeno/sim': here('../../sim/src/index.ts'),
        '@xeno/content': here('../../content/src/index.ts'),
        '@xeno/render': here('../src/index.ts'),
      },
    },
    plugins: [
      {
        name: 'xeno-capture-sink',
        configureServer(s) {
          s.middlewares.use('/__result', (req, res) => {
            let body = '';
            req.on('data', (c) => {
              body += String(c);
            });
            req.on('end', () => {
              res.setHeader('access-control-allow-origin', '*');
              res.end('ok');
              try {
                onResult(JSON.parse(body) as unknown);
              } catch {
                onResult({ surowe: body });
              }
            });
          });
        },
      },
    ],
    server: {
      port,
      strictPort: true,
      // TO JEST TA POPRAWKA. Bez niej Chrome headless wisi na `load`.
      hmr: false,
      fs: { allow: [repoRoot] },
    },
    // Poligon ma wstawać szybko i bez niespodzianek — logi Vite tylko przy błędzie.
    logLevel: 'warn',
  });
  await server.listen();
  return server;
}

// ---------------------------------------------------------------------------
// Chrome + CDP
// ---------------------------------------------------------------------------

function launchChrome(url: string, profile: string, cdpPort: number): ChildProcess {
  return spawn(
    CHROME,
    [
      '--headless=new',
      // PRAWDZIWE GPU. Bez tego Chrome zjeżdża na SwiftShadera i pomiar
      // przestaje mieć jakikolwiek związek z kodem.
      '--use-angle=metal',
      '--enable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      `--window-size=${WIDTH},${HEIGHT}`,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      url,
    ],
    { stdio: 'ignore' },
  );
}

type Cdp = {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
};

async function connectCdp(pageUrl: string, cdpPort: number, timeoutMs = 30000): Promise<Cdp> {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const list = (await res.json()) as { type: string; url: string; webSocketDebuggerUrl?: string }[];
      const page = list.find((t) => t.type === 'page' && t.url.startsWith(pageUrl.split('?')[0] ?? pageUrl));
      if (page?.webSocketDebuggerUrl !== undefined) {
        wsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      /* Chrome jeszcze nie wystawił portu */
    }
    await sleep(150);
  }
  if (wsUrl === '') throw new Error('capture: nie znalazłem karty w CDP — Chrome nie wstał?');

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener('open', () => res(), { once: true });
    ws.addEventListener('error', () => rej(new Error('capture: WebSocket CDP nie połączył')), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown> };
    if (msg.id !== undefined) pending.get(msg.id)?.(msg.result ?? {});
  });

  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((res) => {
        pending.set(id, res);
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Tryby
// ---------------------------------------------------------------------------

async function run(): Promise<void> {
  const mode = (process.argv[2] ?? 'serve') as Mode;
  const arg = process.argv[3];

  const port = await freePort(PORT_FROM);

  if (mode === 'serve') {
    await startServer(() => {}, port);
    console.log(`poligon:   http://localhost:${port}/harness.html`);
    console.log(`benchmark: http://localhost:${port}/bench.html`);
    console.log(`resize:    http://localhost:${port}/resize.html`);
    return; // serwer trzyma proces
  }

  let resolveResult: ResultSink = () => {};
  const result = new Promise<unknown>((res) => {
    resolveResult = res;
  });

  const cdpPort = await freePort(CDP_FROM);
  const server = await startServer((v) => resolveResult(v), port);
  const profile = mkdtempSync(`${tmpdir()}/xeno-capture-`);
  let chrome: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  let code = 0;

  try {
    // Dodatkowe parametry zrzutu idą z linii poleceń: `... shot plik.png boxes=1`
    const extra = process.argv[4] !== undefined ? `&${process.argv[4]}` : '';
    const page =
      mode === 'bench'
        ? 'bench.html'
        : mode === 'resize'
          ? `resize.html${process.argv[4] !== undefined ? `?${process.argv[4]}` : ''}`
          : `harness.html?shot=1&w=${WIDTH}&h=${HEIGHT}${extra}`;
    const url = `http://localhost:${port}/${page}`;
    console.error(`capture: ${url}  (CDP ${cdpPort})`);
    chrome = launchChrome(url, profile, cdpPort);
    cdp = await connectCdp(`http://localhost:${port}/`, cdpPort);

    const timeoutMs = mode === 'bench' ? 420000 : mode === 'resize' ? 180000 : 60000;
    const value = await Promise.race([
      result,
      sleep(timeoutMs).then(() => ({ blad: `capture: przekroczony limit ${timeoutMs} ms` })),
    ]);

    const asObj = value as Record<string, unknown>;
    if (asObj?.blad !== undefined) {
      console.error(JSON.stringify(value, null, 2));
      code = 1;
    }

    if (mode === 'resize') {
      // Sprawdzenie zmiany rozmiaru jest TESTEM, nie pomiarem: kończy się kodem
      // wyjścia, a nie liczbą do przeczytania. `ok: false` MUSI zwrócić 1,
      // inaczej nadaje się wyłącznie do oglądania.
      console.log(JSON.stringify(value, null, 2));
      const outPath = resolve(repoRoot, arg ?? 'docs/shots/resize.json');
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(value, null, 2)}\n`);
      console.error(`wynik zapisany: ${outPath}`);
      if (asObj?.ok !== true) code = 1;
    } else if (mode === 'shot') {
      const outPath = resolve(repoRoot, arg ?? 'docs/shots/harness.png');
      mkdirSync(dirname(outPath), { recursive: true });
      const shot = (await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })) as {
        data?: string;
      };
      if (shot.data === undefined) throw new Error('capture: CDP nie zwrócił obrazu');
      writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`zrzut: ${outPath}`);
      if (typeof asObj?.hud === 'string') console.log(`\nHUD w chwili zrzutu:\n${asObj.hud}`);
    } else {
      console.log(JSON.stringify(value, null, 2));
      const outPath = resolve(repoRoot, arg ?? 'docs/shots/bench.json');
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(value, null, 2)}\n`);
      console.error(`wynik zapisany: ${outPath}`);
    }
  } catch (err) {
    console.error(String(err));
    code = 1;
  } finally {
    cdp?.close();
    chrome?.kill('SIGKILL');
    await server.close();
    // Chrome dosypuje do profilu jeszcze po SIGKILL, więc pierwsze `rm` potrafi
    // trafić na ENOTEMPTY. Sprzątanie katalogu tymczasowego NIE MA prawa
    // przewrócić narzędzia po tym, jak wynik jest już zapisany.
    try {
      await sleep(250);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* zostanie w /tmp — nieistotne */
    }
  }
  process.exit(code);
}

void run();
