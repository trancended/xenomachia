// Strażnik ŹRÓDŁA — testy, które patrzą na pliki, a nie na wyniki funkcji.
//
// Po co osobny plik na coś tak nudnego: w tej sesji `lights.ts` przez chwilę
// SIĘ NIE PARSOWAŁ (backtick w komentarzu wewnątrz template literala z GLSL-em
// zamknął napis w środku shadera). `npm test` był zielony, bo żaden test nie
// dotyka plików z pixi. `npm run e2e` też był zielony i skończył się kodem 0,
// bo klient ma awaryjne zejście na grey-box. Zepsuty render NIE ZAPALA SIĘ
// NA CZERWONO nigdzie indziej — ten plik jest jedynym miejscem, w którym może.
//
// Testy tutaj celowo NIE importują pixi.js (reszta katalogu też nie — patrz
// nagłówek `helpers.ts`). Czytają pliki jako tekst i parsują je kompilatorem
// TypeScriptu, więc chodzą w gołym `node --test` bez GPU i bez DOM-u.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const FILES = walk(SRC).sort();
const rel = (f: string): string => f.slice(SRC.length + 1);

test('każdy plik w render/src się parsuje', () => {
  assert.ok(FILES.length >= 15, `spodziewałem się kilkunastu plików, jest ${FILES.length}`);
  const broken: string[] = [];
  for (const file of FILES) {
    const text = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    // `parseDiagnostics` nie jest w publicznym API, ale jest jedyną drogą do
    // błędów SKŁADNI bez pełnego programu — a o składnię tu chodzi.
    const diags = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
    for (const d of diags) {
      broken.push(`${rel(file)}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
    }
  }
  assert.deepEqual(broken, [], `pliki z błędem składni:\n${broken.join('\n')}`);
});

/**
 * Backtick wewnątrz bloku GLSL zamyka template literal w środku shadera i cały
 * plik przestaje się parsować — dokładnie to się stało. Test wyżej to złapie,
 * ale ten mówi CO jest nie tak, zamiast zostawiać „Expected ; but found".
 */
test('bloki GLSL nie zawierają backticków w komentarzach', () => {
  const bad: string[] = [];
  for (const file of FILES) {
    const text = readFileSync(file, 'utf8');
    // blok GLSL zaczyna się od `/* glsl */` z backtickiem i kończy pierwszym
    // kolejnym backtickiem — bo to właśnie robi parser
    const re = /\/\* glsl \*\/\s*`([\s\S]*?)`/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const body = m[1] ?? '';

      // SYGNAŁ MOCNY: co stoi ZARAZ ZA zamykającym backtickiem.
      //
      // Ta asercja jest tu dlatego, że heurystyka niżej PRZEPUŚCIŁA prawdziwy
      // przypadek (2026-08-25, backtick w komentarzu wewnątrz `MAT_CRYSTAL`):
      // urwany kawałek shadera zawierał już i `vec`, i `float `, więc wyglądał
      // na kompletny. Ale po backticku, który go zamknął, stał dalszy ciąg
      // komentarza — czyli kod, a nie koniec wyrażenia. Blok, który kończy się
      // poprawnie, ma za sobą `;`, `,`, `)`, `}` albo koniec linii.
      const after = text.slice(m.index + m[0].length);
      const nastepny = after.replace(/^[ \t]*/, '')[0] ?? '';
      if (nastepny !== '' && !';,)}\n\r'.includes(nastepny)) {
        const ogon = after.slice(0, 40).split('\n')[0] ?? '';
        bad.push(`${rel(file)}: blok GLSL urwany — po zamykającym backticku stoi „${ogon}"`);
        continue;
      }

      // SYGNAŁ SŁABY, zostaje jako druga sieć: blok urwany w pierwszych liniach
      // nie zdąży zawierać niczego, co wygląda na GLSL.
      if (!body.includes('void main') && !body.includes('float ') && !body.includes('vec')) {
        bad.push(`${rel(file)}: blok GLSL urwany po ${body.length} znakach`);
      }
    }
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

/**
 * Twarde zakazy z docs/05-RENDER.md §7. Każdy z nich to koszt liczony
 * w dziesiątkach milisekund, a żaden nie wywala testu ani nie rzuca wyjątku —
 * po prostu gra zaczyna gubić klatki i nikt nie wie dlaczego.
 */
const BANNED: { pattern: RegExp; why: string }[] = [
  { pattern: /\bnew Graphics\b/, why: '`Graphics` w pakiecie renderu (§7: przebudowa buforów GPU co klatkę)' },
  { pattern: /\breadPixels\b/, why: 'odczyt z GPU (§7: synchronizacja potoku, kilkanaście ms)' },
  { pattern: /\.extract\b/, why: 'odczyt z GPU przez `extract` (§7)' },
  { pattern: /\btoDataURL\b/, why: 'odczyt z GPU przez `toDataURL` (§7)' },
  { pattern: /\bgetImageData\b/, why: 'odczyt z GPU przez `getImageData` (§7)' },
];

test('render/src nie łamie twardych zakazów §7', () => {
  const hits: string[] = [];
  for (const file of FILES) {
    const text = readFileSync(file, 'utf8');
    for (const { pattern, why } of BANNED) {
      if (pattern.test(text)) hits.push(`${rel(file)}: ${why}`);
    }
  }
  assert.deepEqual(hits, [], hits.join('\n'));
});

/**
 * `new Sprite` / `new Container` wolno tylko w konstruktorach — nigdy w pętli
 * klatki. Sprawdzamy to najprostszym możliwym sposobem: takie wyrażenia mogą
 * stać wyłącznie w `pipeline.ts`, który buduje warstwy raz.
 */
test('nowe obiekty Pixi powstają tylko w pipeline.ts', () => {
  const hits: string[] = [];
  for (const file of FILES) {
    if (rel(file) === 'pipeline.ts') continue;
    const text = readFileSync(file, 'utf8');
    if (/\bnew (Sprite|Container)\b/.test(text)) hits.push(`${rel(file)}: new Sprite/Container poza pipeline.ts`);
  }
  assert.deepEqual(hits, [], hits.join('\n'));
});

/**
 * NAJWAŻNIEJSZY test w tym pliku.
 *
 * Render czyta stan WYŁĄCZNIE przez `SimRead` (`createRead()` z `@xeno/sim`).
 * Do 2026-08-25 miał własną implementację odczytu w `src/read.ts` — czyli drugi
 * kod czytający ten sam bufor, z własnymi, syntetycznymi hurtboxami, które
 * rozjeżdżały się z `combat.ts`. Ten test pilnuje, żeby nie wróciła: dotknięcie
 * pola stanu (`P_*`, `H_*`, `playerBase`) w tym pakiecie jest pierwszym krokiem
 * do napisania jej od nowa.
 *
 * Pola CONTENTU (`AR_*`, `CH_*`, `BN_*`, `MV_*`) są dozwolone — content jest
 * danymi statycznymi, nie stanem meczu, i render ma prawo je czytać wprost.
 */
test('render nie czyta pól bufora STANU wprost — tylko przez SimRead', () => {
  const hits: string[] = [];
  // Naruszeniem jest SPROWADZENIE stałej stanu z kontraktu, nie nazwa lokalnej
  // zmiennej. Pierwsza wersja tego testu dopasowywała `\bP_[A-Z0-9_]+\b`
  // w całym pliku i **fałszywie oskarżyła `particles.ts`**, który ma własną pulę
  // `Float32Array` z offsetami `P_X`, `P_Y`, `P_LIFE`. To nie jest bufor stanu,
  // tylko prywatna tablica cząstek — dzieli z layoutem wyłącznie konwencję
  // nazewniczą. Regułę sprawdzamy więc po ŹRÓDLE importu.
  const protoImport = /import\s*\{([^}]*)\}\s*from\s*'@xeno\/proto'/g;
  const stateBinding = /^(P_[A-Z0-9_]+|H_[A-Z0-9_]+|playerBase)$/;

  for (const file of FILES) {
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    for (let m = protoImport.exec(code); m !== null; m = protoImport.exec(code)) {
      for (const raw of (m[1] ?? '').split(',')) {
        const name = raw.replace(/^\s*type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? '';
        if (stateBinding.test(name)) {
          hits.push(`${rel(file)}: importuje stałą stanu z kontraktu (${name})`);
        }
      }
    }

    // Drugi wektor: indeksowanie bufora stanu z pominięciem stałych.
    if (/\.words\s*\[/.test(code)) {
      hits.push(`${rel(file)}: indeksuje .words[] wprost`);
    }
  }

  assert.deepEqual(
    hits,
    [],
    `${hits.join('\n')}\nOdczyt stanu należy do SimRead (packages/sim/src/read.ts).`,
  );
});

test('render/src/read.ts nie istnieje — odczyt jest reeksportem z @xeno/sim', () => {
  assert.equal(
    FILES.some((f) => rel(f) === 'read.ts'),
    false,
    'wróciła druga implementacja odczytu bufora',
  );
  const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
  assert.match(index, /export \{ createRead, createBoxList \} from '@xeno\/sim';/);
});
