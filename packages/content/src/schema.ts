// Walidator frame data. docs/04-CONTENT.md §6.
//
// Bez zewnętrznej biblioteki i to jest decyzja, nie lenistwo: reguły z §6 nie są
// „sprawdź typ pola" tylko „sprawdź spójność trzech pól z czwartym" (okno aktywne
// hitboxa, zgodność `onBlock`, pokrycie pozy, brak cykli w rigu). Schemat
// deklaratywny i tak wymagałby refine'ów na każdą z nich, więc zależność
// kupowałaby wyłącznie sprawdzanie typów prymitywnych.
//
// Kontrakt zachowania: błąd = TWARDY STOP. `validate()` rzuca `ContentError`
// z listą wszystkich znalezionych usterek, każda z plikiem, ruchem i polem.
// Ostrzeżeń nie ma — dane albo są poprawne, albo gra nie startuje.

import {
  MAX_SEGMENTS,
  type ArenaDef,
  type CharacterDef,
  type MoveDef,
  type PoseKey,
} from '@xeno/proto';

import {
  AIR_OPTION_BY_NAME,
  ATTRIBUTE_BY_NAME,
  BUTTON_BY_NAME,
  CANCEL_BY_NAME,
  DIRECTION_BY_NAME,
  DIRECTION_NEUTRAL,
  ENV_STAT_BY_NAME,
  FRACTURE_FX_BY_NAME,
  HAZARD_BY_NAME,
  INVULN_KIND_BY_NAME,
  MATERIAL_BY_NAME,
  MOTION_BY_NAME,
  MOVE_ENV_BY_NAME,
  PALETTE_BY_NAME,
  PROPERTY_BY_NAME,
  STANCE_BY_NAME,
  WALLS_BY_NAME,
  lookup,
} from './tables.ts';

// ---------------------------------------------------------------------------
// Typy źródłowe
// ---------------------------------------------------------------------------

/** Okno klatek 1-indeksowane od startu ruchu (`i1` = pierwsza klatka, jak w FGC). */
export type FrameWindow = [number, number];

/** Nietykalność ruchu: okno klatek + rodzaje (maska `InvulnKind`). */
export type MoveInvuln = { frames: FrameWindow; kind: string[] };

/** Armor ruchu: ile trafień pochłania i w jakim oknie. */
export type MoveArmor = { hits: number; frames: FrameWindow };

/**
 * Ruch w pliku źródłowym. `MoveDef` z kontraktu plus pola dopisane do bufora
 * 2026-08-13, których `content-schema.ts` (typy JSON-a) jeszcze nie zna —
 * patrz raport wątku, „braki kontraktu":
 *
 *   * `input.direction` → `MV_DIRECTION` (kierunek numpad względem facingu),
 *   * `invuln`          → `MV_INVULN_START/END/KIND`,
 *   * `armor`           → `MV_ARMOR_HITS/START/END`,
 *   * `envSensitive`    → `MV_ENV_SENSITIVE` (czułość środowiskowa PER RUCH).
 */
export type SourceMove = Omit<MoveDef, 'input'> & {
  input: MoveDef['input'] & { direction?: string };
  invuln?: MoveInvuln;
  armor?: MoveArmor;
  envSensitive?: string[];
};

/**
 * Pudełko obrony w pliku źródłowym.
 *
 * `x`/`y` to ŚRODEK, `w`/`h` PEŁNE wymiary, wszystko w jednostkach świata —
 * ta sama konwencja co hitboxy i `hurtboxOverrides`, bo `combat.ts` czyta
 * wszystkie trzy tą samą ścieżką (`px + facing * HX_X`, półwymiar `HX_W >> 1`).
 * Przykład w docs/04-CONTENT.md §2 jest zapisany w innej skali (piksele, lewy
 * górny róg) i jest wyłącznie poglądowy — obowiązuje konwencja z danych.
 */
export type SourceHurtbox = { x: number; y: number; w: number; h: number; segment: string };

/**
 * Postać w pliku źródłowym. `CharacterDef` z kontraktu plus pola, których
 * kontrakt nie przewiduje, a bufor ma na nie miejsce (`CH_PUSH_W/H`,
 * `CH_HURTBOX_OFF/COUNT`).
 * Rozszerzenie jest tutaj, a nie w `proto` — patrz raport wątku, „braki kontraktu".
 */
export type SourceCharacter = Omit<CharacterDef, 'moves'> & {
  stats: CharacterDef['stats'] & {
    /** Pushbox w jednostkach świata. Kontrakt ma CH_PUSH_W/H, schemat JSON nie. */
    pushW?: number;
    pushH?: number;
  };
  /**
   * DOMYŚLNY zestaw hurtboxów — ten, który obowiązuje, gdy ruch nie ma nadpisań
   * (bezczynność, chód, blockstun, hitstun). docs/04-CONTENT.md §2.
   *
   * Pole jest WYMAGANE, i to jest cała jego wartość: postać bez tej listy nie
   * daje symulacji żadnej informacji o tym, w który segment poszło trafienie
   * w cel stojący bezczynnie, więc `combat.ts` wraca do zgadywania po skutkach
   * ubocznych fraktury. To zgadywanie myli się po cichu w chwili, gdy dwa
   * segmenty dostaną tę samą karę (VOR'KAL: `r_gauntlet` i `carapace`, oba
   * `loseArmor`), a myli się w mechanice Rend — filarze P2 gry.
   *
   * KOLEJNOŚĆ JEST CZĘŚCIĄ DANYCH: symulacja przypisuje trafienie do PIERWSZEGO
   * pudełka, które zachodzi na hitbox. Rdzeń sylwetki przed kończynami.
   */
  hurtboxes: SourceHurtbox[];
  moves: SourceMove[];
};

export type SourceArena = ArenaDef;

/** Wszystko, co wchodzi do jednej kompilacji. */
export type ContentSource = {
  characters: { file: string; def: SourceCharacter }[];
  arenas: { file: string; def: SourceArena }[];
};

export type ValidationIssue = {
  /** Stabilny identyfikator reguły — testy sprawdzają go, nie treść komunikatu. */
  code: string;
  /** Plik źródłowy. */
  file: string;
  /** Ruch / segment / kość, w której siedzi błąd (pusty łańcuch = poziom pliku). */
  where: string;
  /** Ścieżka pola. */
  field: string;
  message: string;
};

export class ContentError extends Error {
  readonly issues: readonly ValidationIssue[];
  constructor(issues: readonly ValidationIssue[]) {
    super(
      `Content nie przeszedł walidacji (${issues.length} ${issues.length === 1 ? 'błąd' : 'błędów'}):\n` +
        issues.map((i) => `  • ${formatIssue(i)}`).join('\n'),
    );
    this.name = 'ContentError';
    this.issues = issues;
  }
}

export function formatIssue(i: ValidationIssue): string {
  const where = i.where === '' ? '' : ` › ${i.where}`;
  return `[${i.code}] ${i.file}${where} › ${i.field}: ${i.message}`;
}

// ---------------------------------------------------------------------------
// Reguły pomocnicze
// ---------------------------------------------------------------------------

/**
 * Ostatnia klatka ruchu (włącznie), licząc od 0.
 * Ruch trwa `startup + active + recovery` klatek.
 */
export function moveDuration(m: MoveDef): number {
  return m.startup + m.active + m.recovery;
}

/**
 * Oczekiwane `onBlock` z frame data (docs/04-CONTENT.md §6).
 *
 * Wyprowadzenie na przykładzie z §3 tego samego dokumentu (Cleave: active 4,
 * recovery 26, blockstun 14, onBlock −9):
 *
 *     onBlock = blockstun + active − recovery − 1        →  14 + 4 − 26 − 1 = −9
 *
 * `recovery` jest w tym formacie liczone od PIERWSZEJ klatki aktywnej, więc
 * po trafieniu w pierwszą aktywną atakujący ma jeszcze `recovery − active + 1`
 * klatek do odzyskania kontroli. Blockstun liczymy z PIERWSZEGO hitboxa —
 * ruch wielohitowy ma frame advantage pierwszego trafienia, reszta jest sprawą
 * symulacji.
 */
export function expectedOnBlock(m: MoveDef): number | undefined {
  const hb = m.hitboxes[0];
  if (hb === undefined) return undefined;
  return hb.blockstun + m.active - m.recovery - 1;
}

/**
 * Kierunek z pliku → liczba numpad. Brak pola = 5 (neutral/dowolny).
 * Jedno miejsce, w którym alias słowny („fwd") i cyfra („6") stają się tym samym
 * — inaczej dwa ruchy o identycznym wejściu zapisane różnymi aliasami przeszłyby
 * regułę „ruch jest osiągalny".
 */
export function normalizeDirection(dir: string | undefined): number {
  if (dir === undefined) return DIRECTION_NEUTRAL;
  return lookup(DIRECTION_BY_NAME, dir) ?? -1;
}

/** Czy `onBlock` w ogóle ma sens dla tego ruchu. */
function onBlockApplies(m: MoveDef): boolean {
  if (m.hitboxes.length === 0) return false;
  return !m.attribute.includes('unblockable') && !m.attribute.includes('command_grab');
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Łączny budżet Integrity postaci — patrz komentarz przy regule. */
export const INTEGRITY_BUDGET_MIN = 400;
export const INTEGRITY_BUDGET_MAX = 1000;

/**
 * Pushbox, gdy postać go nie podaje (kontrakt JSON go nie ma, bufor ma
 * `CH_PUSH_W/H`). Stała mieszka tutaj, a nie w `compile.ts`, bo potrzebują jej
 * OBIE strony: kompilator do zapisu i walidator do reguły „hurtbox mieści się
 * w sylwetce". Dwie kopie tej liczby znaczyłyby, że walidator mierzy pudełka
 * względem innej postaci niż ta, która trafia do bufora.
 */
export const DEFAULT_PUSH_W = 1.1;
export const DEFAULT_PUSH_H = 2.4;

/**
 * Ile pushboxa hurtbox może wystawać poza sylwetkę, zanim uznamy to za błąd.
 *
 * Reguła nie jest kosmetyczna: dane są w jednostkach świata, a wartości mają
 * jedną cyfrę przed przecinkiem, więc realny błąd w tym pliku to PRZESUNIĘTY
 * PRZECINEK (−22.4 zamiast −2.24). Takie pudełko wisi kilkanaście metrów nad
 * postacią, nigdy nie zostanie trafione i nie daje żadnego objawu poza tym, że
 * jeden segment przestaje przyjmować Rend. Zapas 25% zostawia miejsce na rogi,
 * kolce i wystawiony odwłok, a łapie każdy rząd wielkości.
 */
const HURTBOX_ENVELOPE_SLACK = 0.25;

/** Zakresy wektora środowiska z GDD §5.1. Tolerancja > 0, bo jest dzielnikiem. */
const ENV_RANGE = {
  G: [0.3, 2.6],
  rho: [0.2, 3.2],
  lambda: [0.4, 1.6],
  T: [0.0, 2.0],
} as const;

// ---------------------------------------------------------------------------
// Walidacja postaci
// ---------------------------------------------------------------------------

export function validateCharacter(file: string, ch: SourceCharacter): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const add = (code: string, where: string, field: string, message: string): void => {
    out.push({ code, file, where, field, message });
  };

  if (!isInt(ch.id) || ch.id < 0) add('char.id', '', 'id', 'identyfikator musi być nieujemną liczbą całkowitą');
  if (typeof ch.name !== 'string' || ch.name.length === 0) add('char.name', '', 'name', 'brak nazwy');

  // --- wektory środowiska -------------------------------------------------
  for (const axis of ['G', 'rho', 'lambda', 'T'] as const) {
    const n = ch.native?.[axis];
    const t = ch.tolerance?.[axis];
    const range = ENV_RANGE[axis];
    if (!isNum(n) || n < range[0] || n > range[1]) {
      add('char.native.range', '', `native.${axis}`, `wektor natywny poza zakresem GDD §5.1 (${range[0]}..${range[1]}): ${String(n)}`);
    }
    if (!isNum(t) || t <= 0) {
      add('char.tolerance.positive', '', `tolerance.${axis}`, 'tolerancja jest dzielnikiem we wzorze A — musi być > 0');
    }
  }
  // USUNIĘTE 2026-08-25: reguła `char.tolerance.axis` („nieznana oś") sprawdzała
  // `ADAPT_WEIGHTS[axis] === undefined` w pętli po LITERALE `['G','rho','lambda','T']`,
  // a `ADAPT_WEIGHTS` ma dokładnie te cztery klucze. Warunek nie mógł być prawdziwy
  // dla ŻADNYCH danych wejściowych — kod błędu bez osiągalnej gałęzi wygląda
  // w spisie reguł jak kontrola, a nie jest nią. Osie są zamknięte w typie
  // `EnvVector`; nowa oś to zmiana kontraktu, nie zawartość pliku JSON.

  // --- statystyki ---------------------------------------------------------
  const st = ch.stats;
  if (!isInt(st?.vit) || st.vit <= 0) add('char.stats.vit', '', 'stats.vit', 'VIT musi być dodatnią liczbą całkowitą');
  for (const k of ['walk', 'dash', 'defense', 'jumpVel'] as const) {
    if (!isNum(st?.[k])) add('char.stats.number', '', `stats.${k}`, 'oczekiwano liczby');
  }
  if (isNum(st?.defense) && (st.defense < 0.9 || st.defense > 1.1)) {
    add('char.stats.defense', '', 'stats.defense', `defense poza 0.92–1.08 z GDD §6 (z zapasem 0.9–1.1): ${st.defense}`);
  }
  for (const a of st?.airOptions ?? []) {
    if (lookup(AIR_OPTION_BY_NAME, a) === undefined) {
      add('char.stats.airOption', '', 'stats.airOptions', `nieznana opcja powietrzna: ${a}`);
    }
  }
  if (ch.material !== undefined && lookup(MATERIAL_BY_NAME, ch.material) === undefined) {
    add('char.material', '', 'material', `nieznany materiał: ${ch.material}`);
  }

  // --- segmenty morfologii (GDD §4.2: 4–6 sztuk po ~90–200) ---------------
  const segIndex = new Map<string, number>();
  if (!Array.isArray(ch.segments) || ch.segments.length < 4 || ch.segments.length > MAX_SEGMENTS) {
    add('char.segments.count', '', 'segments', `GDD §4.2 zakłada 4–${MAX_SEGMENTS} segmentów, jest ${ch.segments?.length ?? 0}`);
  }
  let integritySum = 0;
  (ch.segments ?? []).forEach((s, i) => {
    if (typeof s.id !== 'string' || s.id.length === 0) {
      add('char.segment.id', `segment[${i}]`, 'id', 'brak identyfikatora');
      return;
    }
    if (segIndex.has(s.id)) add('char.segment.duplicate', `segment ${s.id}`, 'id', 'zduplikowany identyfikator segmentu');
    segIndex.set(s.id, i);
    if (!isInt(s.integrity) || s.integrity < 90 || s.integrity > 200) {
      add('char.segment.integrity', `segment ${s.id}`, 'integrity', `Integrity poza przedziałem 90–200 (GDD §4.2): ${String(s.integrity)}`);
    } else {
      integritySum += s.integrity;
    }
    for (const fx of s.onFracture ?? []) {
      if (fx.startsWith('walkSpeed')) {
        const pct = Number(fx.slice('walkSpeed'.length));
        if (!Number.isFinite(pct) || pct >= 0 || pct < -100) {
          add('char.segment.fracture', `segment ${s.id}`, 'onFracture', `efekt walkSpeed oczekuje ujemnego procentu, jest: ${fx}`);
        }
      } else if (lookup(FRACTURE_FX_BY_NAME, fx) === undefined) {
        add('char.segment.fracture', `segment ${s.id}`, 'onFracture', `nieznany efekt fraktury: ${fx}`);
      }
    }
  });
  // Całkowity budżet Integrity. Reguły „90–200 na segment" i „4–6 segmentów"
  // dopuszczają razem 360–1200; ten przedział jest WĘŻSZY i dlatego w ogóle ma
  // sens (gdyby był 360–1200, nie mógłby się nigdy odpalić — byłby martwą
  // regułą udającą kontrolę). Uzasadnienie liczb: TZAR-EKH ma 5 × 90 = 450,
  // VOR'KAL 5 × 140 = 700, KHRYSOL z GDD §8.1 ma 200 na segment, czyli mieści
  // się przy pięciu segmentach (1000), a przy sześciu już nie — i słusznie,
  // bo 1200 budżetu robi z Rendu ścieżkę, której nie da się domknąć w rundzie.
  if (integritySum > 0 && (integritySum < INTEGRITY_BUDGET_MIN || integritySum > INTEGRITY_BUDGET_MAX)) {
    add(
      'char.segments.integritySum',
      '',
      'segments',
      `łączny budżet Integrity ${integritySum} poza przedziałem ${INTEGRITY_BUDGET_MIN}–${INTEGRITY_BUDGET_MAX} (GDD §4.2)`,
    );
  }

  // --- rig: rodzice i cykle ----------------------------------------------
  const boneIndex = new Map<string, number>();
  (ch.bones ?? []).forEach((b, i) => {
    if (typeof b.id !== 'string' || b.id.length === 0) {
      add('char.bone.id', `bone[${i}]`, 'id', 'brak identyfikatora');
      return;
    }
    if (boneIndex.has(b.id)) add('char.bone.duplicate', `bone ${b.id}`, 'id', 'zduplikowany identyfikator kości');
    boneIndex.set(b.id, i);
  });
  if ((ch.bones ?? []).length > 32) {
    add('char.bones.count', '', 'bones', `render trzyma max 32 macierze kości (05-RENDER §3), jest ${ch.bones.length}`);
  }
  for (const b of ch.bones ?? []) {
    if (b.parent !== null && !boneIndex.has(b.parent)) {
      add('char.bone.parent', `bone ${b.id}`, 'parent', `rodzic "${String(b.parent)}" nie istnieje w bones`);
    }
    if (b.segment !== null && !segIndex.has(b.segment)) {
      add('char.bone.segment', `bone ${b.id}`, 'segment', `segment "${String(b.segment)}" nie istnieje w segments`);
    }
    for (const k of ['len', 'w0', 'w1'] as const) {
      if (!isNum(b[k]) || b[k] < 0) add('char.bone.size', `bone ${b.id}`, k, 'oczekiwano liczby ≥ 0');
    }
  }
  // Cykle: idziemy w górę po rodzicach z licznikiem kroków.
  for (const b of ch.bones ?? []) {
    const seen = new Set<string>([b.id]);
    let cur = b.parent;
    let guard = 0;
    while (cur !== null && cur !== undefined) {
      if (seen.has(cur)) {
        add('char.bone.cycle', `bone ${b.id}`, 'parent', `cykl w rigu: ${[...seen].join(' → ')} → ${cur}`);
        break;
      }
      seen.add(cur);
      const nextIdx = boneIndex.get(cur);
      if (nextIdx === undefined) break; // brak rodzica zgłoszony wyżej
      const next = ch.bones[nextIdx];
      if (next === undefined) break;
      cur = next.parent;
      if (++guard > 64) {
        add('char.bone.cycle', `bone ${b.id}`, 'parent', 'łańcuch rodziców dłuższy niż 64 — podejrzenie cyklu');
        break;
      }
    }
  }
  if ((ch.bones ?? []).length > 0 && !(ch.bones ?? []).some((b) => b.parent === null)) {
    add('char.bones.root', '', 'bones', 'rig nie ma korzenia (żadna kość nie ma parent === null)');
  }

  // --- domyślne hurtboxy (kontrakt CH_HURTBOX_OFF/COUNT) ------------------
  // Zbiór segmentów, w które da się w ogóle trafić — sumowany z zestawu
  // domyślnego i z nadpisań ruchów, sprawdzany na końcu funkcji.
  const segmentsReachable = new Set<string>();
  const pushW = isNum(st?.pushW) ? st.pushW : DEFAULT_PUSH_W;
  const pushH = isNum(st?.pushH) ? st.pushH : DEFAULT_PUSH_H;

  if (!Array.isArray(ch.hurtboxes) || ch.hurtboxes.length === 0) {
    add(
      'char.hurtboxes.missing',
      '',
      'hurtboxes',
      'brak domyślnego zestawu hurtboxów — bez niego symulacja nie ma skąd wziąć segmentu ' +
        'trafienia w postać, która nie wykonuje ruchu, i wraca do zgadywania po skutkach fraktury',
    );
  }
  (ch.hurtboxes ?? []).forEach((hx, i) => {
    const where = `hurtbox[${i}]`;
    let sized = true;
    for (const k of ['x', 'y', 'w', 'h'] as const) {
      if (!isNum(hx?.[k])) {
        add('char.hurtbox.number', where, k, `oczekiwano liczby, jest: ${String(hx?.[k])}`);
        sized = false;
      }
    }
    // Pudełko o zerowym boku wygląda w danych jak zdefiniowane, a nie zostanie
    // trafione ani razu — czyli segment cicho wypada z systemu Rend.
    if (sized && (hx.w <= 0 || hx.h <= 0)) {
      add('char.hurtbox.area', where, hx.w <= 0 ? 'w' : 'h', `pudełko o zerowym polu (w ${hx.w} × h ${hx.h}) nigdy nie zostanie trafione`);
    }
    if (typeof hx?.segment !== 'string' || !segIndex.has(hx.segment)) {
      add('char.hurtbox.segment', where, 'segment', `segment "${String(hx?.segment)}" nie istnieje w segments`);
    } else {
      segmentsReachable.add(hx.segment);
    }
    if (sized && hx.w > 0 && hx.h > 0) {
      // Konwencja: x/y to ŚRODEK, w/h PEŁNE wymiary, y rośnie w dół, 0 = podłoga.
      const top = hx.y - hx.h / 2;
      const bottom = hx.y + hx.h / 2;
      const maxUp = -pushH * (1 + HURTBOX_ENVELOPE_SLACK);
      const maxDown = pushH * HURTBOX_ENVELOPE_SLACK;
      const maxSide = pushW * (1 + HURTBOX_ENVELOPE_SLACK);
      if (top < maxUp || bottom > maxDown) {
        add(
          'char.hurtbox.envelope',
          where,
          'y',
          `pudełko sięga ${top.toFixed(2)}..${bottom.toFixed(2)} u, a pushbox postaci to ${(-pushH).toFixed(2)}..0 u ` +
            '— sprawdź przecinek: dane są w jednostkach świata, nie w pikselach',
        );
      }
      if (Math.abs(hx.x) - hx.w / 2 > maxSide) {
        add(
          'char.hurtbox.envelope',
          where,
          'x',
          `najbliższa krawędź pudełka jest ${(Math.abs(hx.x) - hx.w / 2).toFixed(2)} u od osi postaci, ` +
            `a pushbox ma ${pushW} u szerokości — to pudełko nie jest częścią sylwetki`,
        );
      }
    }
  });

  // --- envSensitive (per postać: statystyki GLOBALNE) ---------------------
  for (const e of ch.envSensitive ?? []) {
    if (e.startsWith('move:')) {
      // Obejście sprzed 2026-08-13, kiedy kontrakt miał tylko maskę per postać.
      // Teraz ruch ma własne `MV_ENV_SENSITIVE`, więc ten zapis byłby DRUGIM
      // źródłem prawdy o jednym fakcie — i to tym gorszym, bo degradującym
      // „5H range" do „range wszędzie".
      const move = e.slice('move:'.length).split('.')[0] ?? '?';
      const stat = e.split('.').pop() ?? '?';
      add(
        'char.envSensitive.perMove',
        '',
        'envSensitive',
        `"${e}" należy teraz do ruchu: wpisz "envSensitive": ["${stat}"] w ruchu ${move}. ` +
          'Maska per postać jest wyłącznie dla statystyk globalnych (walkSpeed, dashSpeed, jumpVel, airAccel, armorHits).',
      );
      continue;
    }
    if (lookup(ENV_STAT_BY_NAME, e) === undefined) {
      add('char.envSensitive', '', 'envSensitive', `nieznana statystyka środowiskowa: ${e}`);
    }
  }

  // --- ruchy --------------------------------------------------------------
  const moveIds = new Set<string>();
  const inputSignatures = new Map<string, string>();
  for (const m of ch.moves ?? []) {
    const where = `ruch ${m.id ?? '?'}`;
    if (typeof m.id !== 'string' || m.id.length === 0) {
      add('move.id', where, 'id', 'brak identyfikatora ruchu');
      continue;
    }
    if (moveIds.has(m.id)) add('move.duplicate', where, 'id', 'zduplikowany identyfikator ruchu');
    moveIds.add(m.id);

    for (const k of ['startup', 'active', 'recovery', 'onBlock', 'onHit', 'damage', 'rend'] as const) {
      if (!isInt(m[k])) add('move.frames.int', where, k, `frame data musi być liczbą całkowitą, jest: ${String(m[k])}`);
    }
    if (isInt(m.startup) && m.startup < 0) add('move.frames.int', where, 'startup', 'startup < 0');
    if (isInt(m.active) && m.active < 0) add('move.frames.int', where, 'active', 'active < 0');
    if (isInt(m.recovery) && m.recovery < 0) add('move.frames.int', where, 'recovery', 'recovery < 0');
    if (!isNum(m.proration) || m.proration <= 0 || m.proration > 1) {
      add('move.proration', where, 'proration', `proration musi być w (0, 1], jest: ${String(m.proration)}`);
    }

    // sourceSegment — literówka = ruch nietykalny na Rend
    if (typeof m.sourceSegment !== 'string' || !segIndex.has(m.sourceSegment)) {
      add('move.sourceSegment', where, 'sourceSegment', `segment "${String(m.sourceSegment)}" nie istnieje w segments`);
    }

    // wejście
    if (lookup(MOTION_BY_NAME, m.input?.motion ?? '') === undefined) {
      add('move.input.motion', where, 'input.motion', `nieznany motion input: ${String(m.input?.motion)}`);
    }
    if (lookup(STANCE_BY_NAME, m.input?.stance ?? '') === undefined) {
      add('move.input.stance', where, 'input.stance', `nieznany stance: ${String(m.input?.stance)}`);
    }
    for (const b of m.input?.buttons ?? []) {
      if (lookup(BUTTON_BY_NAME, b) === undefined) {
        add('move.input.button', where, 'input.buttons', `nieznany przycisk: ${b}`);
      }
    }
    // Kierunek jest OSOBNĄ osią (MV_DIRECTION), nie bitem w `buttons`.
    const dir = m.input?.direction;
    if (dir !== undefined && lookup(DIRECTION_BY_NAME, dir) === undefined) {
      add('move.input.direction', where, 'input.direction', `nieznany kierunek (numpad 1–9 lub alias): ${String(dir)}`);
    }
    // Kierunek dolny i stance `crouch` to ten sam warunek zapisany dwa razy;
    // dwa źródła prawdy o jednym wejściu to gotowy martwy ruch.
    if ((dir === '2' || dir === 'down' || dir === '1' || dir === '3') && m.input?.stance === 'crouch') {
      add(
        'move.input.direction',
        where,
        'input.direction',
        `kierunek dolny "${dir}" razem ze stance "crouch" dubluje ten sam warunek — zostaw jedno`,
      );
    }
    // Reguła „ruch jest osiągalny": ten sam (motion, kierunek, przyciski, stance)
    // znaczy, że drugi ruch nigdy nie wyjdzie — pierwszy go zasłania.
    const sig = `${m.input?.motion ?? '?'}|${normalizeDirection(dir)}|${[...(m.input?.buttons ?? [])].sort().join('+')}|${m.input?.stance ?? '?'}`;
    const shadow = inputSignatures.get(sig);
    if (shadow !== undefined) {
      add('move.input.shadowed', where, 'input', `to samo wejście co ruch "${shadow}" — ten ruch nigdy nie wyjdzie`);
    } else {
      inputSignatures.set(sig, m.id);
    }

    for (const a of m.attribute ?? []) {
      if (lookup(ATTRIBUTE_BY_NAME, a) === undefined) add('move.attribute', where, 'attribute', `nieznany atrybut: ${a}`);
    }
    for (const p of m.properties ?? []) {
      if (lookup(PROPERTY_BY_NAME, p) === undefined) add('move.property', where, 'properties', `nieznana własność: ${p}`);
    }
    for (const kind of ['onHit', 'onBlock', 'whiff'] as const) {
      for (const c of m.cancels?.[kind] ?? []) {
        if (lookup(CANCEL_BY_NAME, c) === undefined) add('move.cancel', where, `cancels.${kind}`, `nieznany rodzaj cancela: ${c}`);
      }
    }

    validateInvulnAndArmor(add, m, where);

    // envSensitive PER RUCH (MV_ENV_SENSITIVE) — GDD §5.2 wymienia pozycje
    // per ruch („5H range", „Chitin Snap invuln frames").
    for (const e of m.envSensitive ?? []) {
      if (lookup(MOVE_ENV_BY_NAME, e) === undefined) {
        add(
          'move.envSensitive',
          where,
          'envSensitive',
          `nieznana własność środowiskowa ruchu: ${e} (dozwolone: ${Object.keys(MOVE_ENV_BY_NAME).join(', ')})`,
        );
      }
    }
    // `invulnFrames` bez okna nietykalności skaluje nic — cichy martwy zapis.
    if ((m.envSensitive ?? []).some((e) => e === 'invuln' || e === 'invulnFrames') && m.invuln === undefined) {
      add('move.envSensitive.invuln', where, 'envSensitive', 'ruch deklaruje czułość "invulnFrames", ale nie ma okna "invuln" do skalowania');
    }

    // hitboxy — muszą siedzieć w oknie aktywnym [startup, startup+active−1]
    const first = m.startup;
    const last = m.startup + m.active - 1;
    (m.hitboxes ?? []).forEach((hb, hi) => {
      const f = hb.frames;
      if (!Array.isArray(f) || f.length !== 2 || !isInt(f[0]) || !isInt(f[1])) {
        add('move.hitbox.frames', where, `hitboxes[${hi}].frames`, 'oczekiwano [pierwsza, ostatnia] klatka');
        return;
      }
      const [a, b] = f;
      if (a > b) add('move.hitbox.frames', where, `hitboxes[${hi}].frames`, `pierwsza klatka (${a}) po ostatniej (${b})`);
      if (a < first || b > last) {
        add(
          'move.hitbox.window',
          where,
          `hitboxes[${hi}].frames`,
          `klatki [${a}, ${b}] poza oknem aktywnym [${first}, ${last}] (startup ${m.startup}, active ${m.active})`,
        );
      }
      for (const k of ['x', 'y', 'w', 'h'] as const) {
        if (!isNum(hb[k])) add('move.hitbox.number', where, `hitboxes[${hi}].${k}`, 'oczekiwano liczby');
      }
      if (isNum(hb.w) && hb.w <= 0) add('move.hitbox.number', where, `hitboxes[${hi}].w`, 'szerokość musi być > 0');
      if (isNum(hb.h) && hb.h <= 0) add('move.hitbox.number', where, `hitboxes[${hi}].h`, 'wysokość musi być > 0');
      for (const k of ['hitstun', 'blockstun', 'hitstop'] as const) {
        if (!isInt(hb[k]) || hb[k] < 0) add('move.hitbox.stun', where, `hitboxes[${hi}].${k}`, 'oczekiwano nieujemnej liczby całkowitej');
      }
      if (!isNum(hb.knockback?.x) || !isNum(hb.knockback?.y)) {
        add('move.hitbox.knockback', where, `hitboxes[${hi}].knockback`, 'oczekiwano { x, y }');
      }
    });

    // onBlock musi wynikać z frame data, inaczej tryb treningowy kłamie
    if (onBlockApplies(m)) {
      const exp = expectedOnBlock(m);
      if (exp !== undefined && isInt(m.onBlock) && m.onBlock !== exp) {
        add(
          'move.onBlock',
          where,
          'onBlock',
          `onBlock ${m.onBlock} nie zgadza się z frame data: blockstun ${m.hitboxes[0]?.blockstun} + active ${m.active} − recovery ${m.recovery} − 1 = ${exp}`,
        );
      }
    }

    // hurtboxy — KAŻDY ma segment, bo inaczej Rend nie ma czego uszkodzić
    (m.hurtboxOverrides ?? []).forEach((g, gi) => {
      const f = g.frames;
      if (!Array.isArray(f) || f.length !== 2 || !isInt(f[0]) || !isInt(f[1]) || f[0] > f[1]) {
        add('move.hurt.frames', where, `hurtboxOverrides[${gi}].frames`, 'oczekiwano [pierwsza, ostatnia] klatka');
      } else if (f[0] < 0 || f[1] >= moveDuration(m)) {
        add(
          'move.hurt.window',
          where,
          `hurtboxOverrides[${gi}].frames`,
          `klatki [${f[0]}, ${f[1]}] wychodzą poza długość ruchu (0..${moveDuration(m) - 1})`,
        );
      }
      (g.boxes ?? []).forEach((hx, bi) => {
        if (typeof hx.segment !== 'string' || !segIndex.has(hx.segment)) {
          add(
            'move.hurt.segment',
            where,
            `hurtboxOverrides[${gi}].boxes[${bi}].segment`,
            `segment "${String(hx.segment)}" nie istnieje w segments`,
          );
        } else {
          segmentsReachable.add(hx.segment);
        }
        for (const k of ['x', 'y', 'w', 'h'] as const) {
          if (!isNum(hx[k])) add('move.hurt.number', where, `hurtboxOverrides[${gi}].boxes[${bi}].${k}`, 'oczekiwano liczby');
        }
      });
    });

    // poza musi istnieć i pokrywać CAŁY ruch — inaczej postać zamarza
    validatePose(add, ch, m, where, boneIndex);
  }

  // Segment, na który nie wskazuje ŻADEN hurtbox — ani domyślny, ani z nadpisań —
  // nie przyjmie Rendu nigdy. Nie da się go złamać, więc jego `onFracture` jest
  // martwym zapisem, a budżet Integrity postaci liczy się z części ciała, której
  // przeciwnik nie może dosięgnąć. Reguła patrzy na SUMĘ obu źródeł, bo kończyna
  // schowana w bezczynności (przykład z docs/04-CONTENT.md §2 ma trzy pudełka na
  // pięć segmentów) jest poprawna dopóki wystawia ją jakiś ruch.
  for (const s of ch.segments ?? []) {
    if (typeof s.id === 'string' && s.id.length > 0 && !segmentsReachable.has(s.id)) {
      add(
        'char.segment.unreachable',
        `segment ${s.id}`,
        'segments',
        'żaden hurtbox (ani domyślny, ani z hurtboxOverrides) nie wskazuje tego segmentu — ' +
          'nie da się go uszkodzić, więc jego onFracture nigdy się nie odpali',
      );
    }
  }

  return out;
}

type AddFn = (code: string, where: string, field: string, message: string) => void;

/**
 * Okna `invuln` i `armor` (kontrakt: `MV_INVULN_*`, `MV_ARMOR_*`).
 *
 * Klatki są **1-indeksowane od startu ruchu** — dokładnie jak notacja z GDD §8.2
 * („Chitin Snap i1–7 invuln"). Hitboxy są 0-indeksowane i to NIE jest niekonsekwencja
 * do naprawienia po cichu: hitbox mieści się w oknie aktywnym liczonym od `startup`,
 * a okno nietykalności jest liczone od pierwszej klatki ruchu, bo tak je zapisuje
 * projektant. Walidator pilnuje granic w obu układach osobno.
 *
 * Reguła dwustronna z własnościami: `properties: ["invuln"]` bez okna to flaga,
 * której symulacja nie umie zastosować, a okno bez własności to dane, których
 * nikt nie odczyta (`MovePropBit.Invuln` jest w kontrakcie biletem wstępu).
 */
function validateInvulnAndArmor(add: AddFn, m: SourceMove, where: string): void {
  const dur = moveDuration(m);
  const props = m.properties ?? [];

  const checkWindow = (field: string, code: string, frames: unknown): boolean => {
    if (!Array.isArray(frames) || frames.length !== 2 || !isInt(frames[0]) || !isInt(frames[1])) {
      add(code, where, field, 'oczekiwano [pierwsza, ostatnia] klatka (1-indeksowane od startu ruchu)');
      return false;
    }
    const [a, b] = frames as [number, number];
    if (a < 1) {
      add(code, where, field, `klatki są 1-indeksowane (i1 = pierwsza klatka ruchu), a okno zaczyna się na ${a}`);
      return false;
    }
    if (a > b) {
      add(code, where, field, `pierwsza klatka (${a}) po ostatniej (${b})`);
      return false;
    }
    if (b > dur) {
      add(
        code,
        where,
        field,
        `okno [${a}, ${b}] wychodzi poza długość ruchu (${dur} klatek: startup ${m.startup} + active ${m.active} + recovery ${m.recovery})`,
      );
      return false;
    }
    return true;
  };

  if (m.invuln !== undefined) {
    checkWindow('invuln.frames', 'move.invuln.window', m.invuln.frames);
    const kinds = m.invuln.kind ?? [];
    if (!Array.isArray(kinds) || kinds.length === 0) {
      add('move.invuln.kind', where, 'invuln.kind', 'okno nietykalności bez rodzaju — podaj co najmniej jeden (strike, throw, low, high, full)');
    }
    for (const k of kinds) {
      if (lookup(INVULN_KIND_BY_NAME, k) === undefined) {
        add('move.invuln.kind', where, 'invuln.kind', `nieznany rodzaj nietykalności: ${String(k)}`);
      }
    }
    if (!props.includes('invuln')) {
      add('move.invuln.property', where, 'properties', 'ruch ma okno "invuln", ale nie ma własności "invuln" — symulacja czyta najpierw własność');
    }
  } else if (props.includes('invuln')) {
    add('move.invuln.property', where, 'invuln', 'własność "invuln" bez okna klatek — sama flaga nie mówi symulacji, KIEDY ruch jest nietykalny');
  }

  if (m.armor !== undefined) {
    checkWindow('armor.frames', 'move.armor.window', m.armor.frames);
    if (!isInt(m.armor.hits) || m.armor.hits < 1) {
      add('move.armor.hits', where, 'armor.hits', `armor musi pochłaniać co najmniej jedno trafienie, jest: ${String(m.armor.hits)}`);
    }
    if (!props.includes('armor')) {
      add('move.armor.property', where, 'properties', 'ruch ma okno "armor", ale nie ma własności "armor"');
    }
  } else if (props.includes('armor')) {
    add('move.armor.property', where, 'armor', 'własność "armor" bez okna klatek i liczby trafień — symulacja nie ma czego pochłonąć');
  }
}

function validatePose(
  add: AddFn,
  ch: SourceCharacter,
  m: MoveDef,
  where: string,
  boneIndex: ReadonlyMap<string, number>,
): void {
  const track = ch.poses?.[m.poseTrack];
  if (track === undefined) {
    add('move.pose.missing', where, 'poseTrack', `ścieżka pozy "${String(m.poseTrack)}" nie istnieje w poses`);
    return;
  }
  const keys: PoseKey[] = track.keys ?? [];
  if (keys.length < 2) {
    add('move.pose.keys', where, 'poseTrack', `ścieżka "${m.poseTrack}" ma ${keys.length} klatek kluczowych, potrzeba ≥ 2`);
    return;
  }
  const firstKey = keys[0];
  const lastKey = keys[keys.length - 1];
  if (firstKey === undefined || lastKey === undefined) return;
  if (firstKey.f !== 0) {
    add('move.pose.coverage', where, 'poseTrack', `ścieżka "${m.poseTrack}" zaczyna się na klatce ${firstKey.f}, a nie 0`);
  }
  const dur = moveDuration(m);
  if (lastKey.f < dur - 1) {
    add(
      'move.pose.coverage',
      where,
      'poseTrack',
      `ścieżka "${m.poseTrack}" kończy się na klatce ${lastKey.f}, a ruch trwa ${dur} klatek (potrzeba ≥ ${dur - 1})`,
    );
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === undefined) continue;
    if (!isInt(k.f) || k.f < 0) {
      add('move.pose.key', where, `poses.${m.poseTrack}.keys[${i}].f`, 'numer klatki musi być nieujemną liczbą całkowitą');
      continue;
    }
    const prev = i > 0 ? keys[i - 1] : undefined;
    if (prev !== undefined && k.f <= prev.f) {
      add('move.pose.key', where, `poses.${m.poseTrack}.keys[${i}].f`, `klatki kluczowe muszą rosnąć (${prev.f} → ${k.f})`);
    }
    if (k.ease !== undefined && k.ease !== 'linear' && k.ease !== 'ease' && k.ease !== 'snap') {
      add('move.pose.ease', where, `poses.${m.poseTrack}.keys[${i}].ease`, `nieznana interpolacja: ${String(k.ease)}`);
    }
    for (const [bone, angle] of Object.entries(k.angles ?? {})) {
      if (!boneIndex.has(bone)) {
        add('move.pose.bone', where, `poses.${m.poseTrack}.keys[${i}].angles`, `kość "${bone}" nie istnieje w bones`);
      }
      if (!isInt(angle) || angle < 0 || angle > 4095) {
        add('move.pose.angle', where, `poses.${m.poseTrack}.keys[${i}].angles.${bone}`, `kąt w Q12 musi być w 0..4095, jest: ${String(angle)}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Walidacja areny
// ---------------------------------------------------------------------------

export function validateArena(file: string, ar: SourceArena): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const add = (code: string, where: string, field: string, message: string): void => {
    out.push({ code, file, where, field, message });
  };

  if (!isInt(ar.id) || ar.id < 0) add('arena.id', '', 'id', 'identyfikator musi być nieujemną liczbą całkowitą');
  if (typeof ar.name !== 'string' || ar.name.length === 0) add('arena.name', '', 'name', 'brak nazwy');

  for (const axis of ['G', 'rho', 'lambda', 'T'] as const) {
    const v = ar.env?.[axis];
    const range = ENV_RANGE[axis];
    if (!isNum(v) || v < range[0] || v > range[1]) {
      add('arena.env.range', '', `env.${axis}`, `poza zakresem GDD §5.1 (${range[0]}..${range[1]}): ${String(v)}`);
    }
  }
  if (!isNum(ar.width) || ar.width <= 0) add('arena.width', '', 'width', 'szerokość musi być > 0');
  if (!isNum(ar.ceiling) || ar.ceiling <= 0) add('arena.ceiling', '', 'ceiling', 'sufit musi być > 0');
  if (lookup(WALLS_BY_NAME, ar.walls) === undefined) add('arena.walls', '', 'walls', `nieznany rodzaj ścian: ${String(ar.walls)}`);
  if (ar.forceAdaptOne !== undefined && typeof ar.forceAdaptOne !== 'boolean') {
    add('arena.forceAdaptOne', '', 'forceAdaptOne', 'oczekiwano wartości logicznej');
  }
  (ar.hazards ?? []).forEach((h, i) => {
    if (lookup(HAZARD_BY_NAME, h.kind) === undefined) {
      add('arena.hazard.kind', `hazard[${i}]`, 'kind', `nieznany rodzaj hazardu: ${String(h.kind)}`);
    }
    for (const k of ['x', 'w'] as const) {
      if (h[k] !== undefined && !isNum(h[k])) add('arena.hazard.number', `hazard[${i}]`, k, 'oczekiwano liczby');
    }
    for (const k of ['period', 'damage'] as const) {
      if (h[k] !== undefined && !isInt(h[k])) add('arena.hazard.number', `hazard[${i}]`, k, 'oczekiwano liczby całkowitej');
    }
  });
  if (ar.visual !== undefined) {
    if (!isInt(ar.visual.seedSalt)) add('arena.visual', '', 'visual.seedSalt', 'oczekiwano liczby całkowitej');
    if (!isInt(ar.visual.parallaxLayers)) add('arena.visual', '', 'visual.parallaxLayers', 'oczekiwano liczby całkowitej');
    if (lookup(PALETTE_BY_NAME, ar.visual.palette) === undefined) {
      add('arena.visual', '', 'visual.palette', `nieznana paleta: ${String(ar.visual.palette)}`);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Wejście publiczne
// ---------------------------------------------------------------------------

/** Zbiera wszystkie usterki, niczego nie rzuca. Do narzędzi i do testów. */
export function collectIssues(src: ContentSource): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const charIds = new Map<number, string>();
  for (const { file, def } of src.characters) {
    out.push(...validateCharacter(file, def));
    const prev = charIds.get(def.id);
    if (prev !== undefined) {
      out.push({ code: 'content.charId.duplicate', file, where: '', field: 'id', message: `charId ${def.id} już użyty w ${prev}` });
    } else {
      charIds.set(def.id, file);
    }
  }
  const arenaIds = new Map<number, string>();
  for (const { file, def } of src.arenas) {
    out.push(...validateArena(file, def));
    const prev = arenaIds.get(def.id);
    if (prev !== undefined) {
      out.push({ code: 'content.arenaId.duplicate', file, where: '', field: 'id', message: `arenaId ${def.id} już użyty w ${prev}` });
    } else {
      arenaIds.set(def.id, file);
    }
  }
  if (src.characters.length === 0) {
    out.push({ code: 'content.empty', file: '(zbiór)', where: '', field: 'characters', message: 'brak jakiejkolwiek postaci' });
  }
  if (src.arenas.length === 0) {
    out.push({ code: 'content.empty', file: '(zbiór)', where: '', field: 'arenas', message: 'brak jakiejkolwiek areny' });
  }
  return out;
}

/** TWARDY STOP. Rzuca `ContentError`, jeśli cokolwiek jest nie tak. */
export function validate(src: ContentSource): void {
  const issues = collectIssues(src);
  if (issues.length > 0) throw new ContentError(issues);
}
