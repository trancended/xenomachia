// Test E2E: przechodzi PEŁNY mecz w prawdziwej przeglądarce i sprawdza wynik.
//
// Powstał z ręcznego sterownika, który żył w scratchpadzie jednej sesji. Tamten
// zawsze kończył `exit(0)` i niczego nie asertował — czyli dowód „FT2 działa"
// był jednorazowy i nieodtwarzalny, a pierwsza regresja przeszłaby niezauważona.
// Ten kończy niezerowym kodem, gdy mecz nie dojdzie do końca.
//
//   npm run e2e            # cichy, tylko werdykt
//   E2E_VERBOSE=1 npm run e2e
//   E2E_SHOTS=docs/shots npm run e2e
//
// DWIE PUŁAPKI, które kosztowały po podejściu każda:
//
// 1. Przy WŁĄCZONYM HMR Chrome headless wisi bez końca — otwarty websocket Vite
//    sprawia, że strona nigdy nie jest „załadowana". Stąd `vite.shot.config.ts`
//    z `hmr: false` i port 5178 zamiast 5175.
// 2. Chrome bez GPU rasteryzuje programowo. Żadna liczba fps stąd NIE JEST
//    pomiarem wydajności — ten test sprawdza ZASADY GRY, nie budżet klatki.

import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CDP_PORT = 9334;
const PAGE_PORT = 5178;
const VERBOSE = process.env.E2E_VERBOSE === '1';
/**
 * Warstwa obrazu do sprawdzenia. `E2E_RENDER=pixi` przepuszcza pełny mecz przez
 * potok `@xeno/render` zamiast grey-boxa — to jest brama, którą potok musi
 * przejść, ZANIM stanie się warstwą domyślną.
 */
const RENDER = process.env.E2E_RENDER ?? '';
/**
 * Adres JUŻ DZIAŁAJĄCEJ strony. Gdy podany, test nie podnosi własnego Vite —
 * sprawdza to, co stoi pod tym adresem. Tak testujemy obraz kontenera:
 *
 *   docker compose up -d
 *   E2E_BASE_URL=http://localhost:5175 npm run e2e
 *
 * Bez tego „zdockeryzowane" znaczyłoby tylko „strona się serwuje", a nie
 * „gra przechodzi pełny mecz".
 */
const BASE_URL = process.env.E2E_BASE_URL ?? '';
const SCALE = process.env.E2E_SCALE ?? '';
const SHOTS = process.env.E2E_SHOTS ? resolve(ROOT, process.env.E2E_SHOTS) : null;
/**
 * Twardy limit: mecz FT2 z botami zajmuje ~34 s, więc 180 s to duży zapas.
 * `E2E_TIMEOUT_MS` służy do **kontroli negatywnej** — z krótkim limitem mecz
 * nie zdąży się skończyć i test MUSI upaść. Test, który nie potrafi upaść,
 * nie jest testem.
 */
const MATCH_TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MS ?? 180_000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = BASE_URL !== '' ? BASE_URL.replace(/\/$/, '') : `http://localhost:${PAGE_PORT}`;
const log = (...a) => VERBOSE && console.log(...a);

const failures = [];
function check(cond, msg) {
  if (!cond) failures.push(msg);
  console.log(`${cond ? '  ✔' : '  ✖'} ${msg}`);
}

// --- serwer strony -----------------------------------------------------------

const vite = BASE_URL !== '' ? null : spawn(
  'npx',
  ['vite', '--config', 'apps/client/vite.shot.config.ts', '--port', String(PAGE_PORT), '--strictPort'],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
);
let viteErr = '';
vite?.stderr?.on('data', (b) => (viteErr += b.toString()));

async function waitForPage() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${ORIGIN}/`);
      if (r.ok) break;
    } catch {}
    await sleep(500);
    if (i === 59) {
      throw new Error(
        BASE_URL !== ''
          ? `strona pod ${ORIGIN} nie odpowiada (E2E_BASE_URL)`
          : `Vite nie wstał na :${PAGE_PORT}\n${viteErr}`,
      );
    }
  }

  // ROZGRZEWKA MODUŁU RENDERU + ostrzeżenie o pułapce, która kosztowała podejście.
  //
  // Objaw: `?render=pixi` schodzi na grey-box z komunikatem
  //     Failed to fetch dynamically imported module: …/packages/render/src/index.ts
  // i wygląda to jak defekt potoku. NIE JEST.
  //
  // Co sprawdzono, zanim postawiono diagnozę:
  //   * moduł serwuje się po HTTP — 200,
  //   * wszystkie 21 jego bezpośrednich importów — 200,
  //   * `optimizeDeps.include: ['pixi.js']` JEST w `vite.shot.config.ts`.
  //
  // Przyczyna: **uszkodzony cache optymalizatora zależności w `node_modules/.vite`**,
  // zostawiony przez Vite ubitego w trakcie pre-bundlingu. `rm -rf node_modules/.vite`
  // naprawia; po tym trzy przebiegi z rzędu przechodzą.
  //
  // Ta rozgrzewka NIE naprawiła tamtego objawu (sprawdzone) — zostaje, bo pilnuje
  // innego, realnego okna: strona jest serwowana, zanim transformacja modułu jest
  // gotowa. Jeśli kiedyś znowu zobaczysz ten komunikat, najpierw wyczyść cache.
  // W buildzie produkcyjnym (kontener) moduły są już zbundlowane — nie ma czego
  // rozgrzewać i nie ma ścieżki `/@fs/`.
  if (BASE_URL !== '') return;

  const mod = `${ORIGIN}/@fs${ROOT}/packages/render/src/index.ts`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(mod);
      if (r.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`moduł renderu nie da się pobrać z Vite:\n${mod}\n${viteErr}`);
}

// --- przeglądarka ------------------------------------------------------------

const chrome = spawn(
  CHROME,
  [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--disable-extensions', '--hide-scrollbars',
    // BEZ TEJ FLAGI NIE MA KONTEKSTU WebGL W OGÓLE — nie „wolno rasteryzuje",
    // tylko `canvas.getContext('webgl2')` zwraca null. Zmierzone:
    //   --headless=new --disable-gpu               → { webgl2: false, webgl1: false }
    //   + --enable-unsafe-swiftshader              → { webgl2: true, SwiftShader }
    // Grey-box na canvas 2D tego nie potrzebuje, ale w chwili podłączenia
    // potoku `@xeno/render` (pixi 8) `Pipeline.create()` rzuciłoby przy starcie
    // i klient by nie wstał — czyli jedyny test przechodzący cały mecz
    // przestałby przechodzić, z powodu niemającego nic wspólnego z grą.
    // Flaga wchodzi ZAWCZASU, żeby ta zamiana nie kasowała siatki bezpieczeństwa.
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${CDP_PORT}`,
    '--user-data-dir=/tmp/xeno-e2e-profile',
    '--window-size=1280,720', 'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let chromeErr = '';
chrome.stderr.on('data', (b) => (chromeErr += b.toString()));

function cleanup(code) {
  try { chrome.kill(); } catch {}
  try { vite?.kill(); } catch {}
  process.exit(code);
}
process.on('SIGINT', () => cleanup(130));

async function browserWs() {
  for (let i = 0; i < 60; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('Chrome nie wystawił CDP\n' + chromeErr);
}

// --- przebieg ----------------------------------------------------------------

async function main() {
  await waitForPage();

  const ws = new WebSocket(await browserWs());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id !== undefined) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error)));
      else p.res(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      pageErrors.push(d.exception?.description ?? d.text);
    }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);

  await S('Runtime.enable');
  await S('Page.enable');
  const q = ['auto=1'];
  if (RENDER !== '') q.push(`render=${RENDER}`);
  if (SCALE !== '') q.push(`scale=${SCALE}`);
  await S('Page.navigate', { url: `${ORIGIN}/?${q.join('&')}` });

  const evalJs = async (expr) => {
    const r = await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const probe = async () => JSON.parse(await evalJs('JSON.stringify(globalThis.__xeno.probe())'));

  // boot
  let booted = null;
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    try {
      const raw = await evalJs('globalThis.__xeno ? JSON.stringify(globalThis.__xeno.probe()) : null');
      if (raw) { booted = JSON.parse(raw); break; }
    } catch {}
  }
  check(booted !== null && booted.ready !== false, 'klient wstaje i wystawia __xeno.probe()');
  if (booted === null) return;

  // Kontekst WebGL nie jest dziś używany (grey-box rysuje na canvas 2D), ale ma
  // BYĆ dostępny — inaczej podłączenie potoku renderu wywali klienta przy starcie.
  const gl = await evalJs(
    "(() => { try { const c = document.createElement('canvas');" +
      " return !!c.getContext('webgl2'); } catch { return false; } })()",
  );
  check(gl === true, 'kontekst WebGL2 jest dostępny (warunek podłączenia @xeno/render)');

  // Gdy prosimy o konkretną warstwę, MUSI to być ta warstwa. Ciche zejście
  // awaryjne na grey-box zamieniłoby „potok przeszedł mecz" w zdanie fałszywe.
  const layer = booted.layer ?? '(brak)';
  if (RENDER !== '') {
    check(layer === RENDER, `warstwa obrazu to ${RENDER} (jest: ${layer})`);
  } else {
    console.log(`   warstwa obrazu: ${layer}`);
  }

  // Niezależnie od tego, o którą warstwę prosiliśmy: zejście AWARYJNE liczy się
  // jako porażka. Klient schodzi na grey-box, gdy import potoku padnie, i robi
  // to poprawnie — ale wtedy „pełny mecz przeszedł" opisuje grey-boxa, nie to,
  // co miało być sprawdzone. Bez tej asercji ścieżka domyślna niczego o potoku
  // nie dowodzi.
  check(
    !booted.layerNote,
    `warstwa nie zeszła awaryjnie${booted.layerNote ? ` — ${booted.layerNote}` : ''}`,
  );

  // klawiatura: obaj idą do przodu i biją. P1 patrzy w prawo (D), P2 w lewo (←).
  const VK = {
    KeyD: [68, 'd'], KeyH: [72, 'h'], KeyL: [76, 'l'], ArrowLeft: [37, 'ArrowLeft'],
  };
  const key = (type, code) => {
    const [vk, k] = VK[code];
    return S('Input.dispatchKeyEvent', {
      type, code, key: k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      text: type === 'keyDown' && k.length === 1 ? k : undefined,
    });
  };
  const tap = async (c, ms = 50) => { await key('keyDown', c); await sleep(ms); await key('keyUp', c); };

  await key('keyDown', 'KeyD');
  await key('keyDown', 'ArrowLeft');

  const phases = [];
  const timeline = [];
  let last = null;
  let final = null;
  const t0 = Date.now();

  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  const shot = async (name) => {
    if (!SHOTS) return;
    const r = await S('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
    log('zrzut ->', name);
  };

  while (Date.now() - t0 < MATCH_TIMEOUT_MS) {
    await tap('KeyH');
    await tap('KeyL');
    await sleep(120);
    const p = await probe();
    final = p;

    if (last === null || p.phaseName !== last.phaseName || p.roundIndex !== last.roundIndex) {
      if (phases[phases.length - 1] !== p.phaseName) phases.push(p.phaseName);
      timeline.push({ t: ((Date.now() - t0) / 1000).toFixed(1), phase: p.phaseName, round: p.roundIndex, wins: p.wins });
      log('  ', p.phaseName, 'runda', p.roundIndex, 'wins', JSON.stringify(p.wins));
      if (p.phaseName === 'KO') await shot('e2e-ko.png');
      if (p.roundIndex === 1 && p.phaseName === 'FIGHT') await shot('e2e-round2.png');
    }
    last = p;
    if (p.over) break;
  }

  await key('keyUp', 'KeyD');
  await key('keyUp', 'ArrowLeft');
  await shot('e2e-match-end.png');

  console.log('\noś czasu:', JSON.stringify(timeline));
  console.log('fazy:', phases.join(' → '), '\n');

  // --- asercje ---------------------------------------------------------------
  check(final?.over === true, 'mecz dobiegł końca (over = true)');
  check(phases.includes('FIGHT'), 'weszła faza FIGHT');
  check(phases.includes('KO'), 'runda skończyła się przez KO');
  check(phases.includes('ROUND_END'), 'weszła przerwa między rundami');
  check(final?.roundIndex >= 1, `rozegrano więcej niż jedną rundę (rund: ${(final?.roundIndex ?? 0) + 1})`);
  const wins = final?.wins ?? [0, 0];
  check(Math.max(...wins) >= 2, `zwycięzca ma 2 wygrane rundy (wynik ${wins[0]}–${wins[1]})`);
  check(pageErrors.length === 0, `brak wyjątków na stronie${pageErrors.length ? ': ' + pageErrors[0] : ''}`);
}

main()
  .then(() => {
    if (failures.length > 0) {
      console.error(`\nE2E: ${failures.length} niespełnionych warunków`);
      cleanup(1);
    }
    console.log('E2E: pełny mecz przeszedł');
    cleanup(0);
  })
  .catch((err) => {
    console.error('\nE2E przerwany:', err.message);
    cleanup(2);
  });
