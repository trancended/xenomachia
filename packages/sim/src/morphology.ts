// Morfologia: Integrity segmentów, atrybut Rend, fraktury (GDD §4.2)
// i Adrenaline (GDD §4.3).
//
// To jest filar P2 z GDD §2: uszkodzenia nie odbierają HP, tylko NARZĘDZIA.
// Dlatego Integrity nie jest drugim paskiem życia — jest licznikiem per segment,
// a jego wyzerowanie zmienia movelistę w trakcie meczu:
//
//   * ruchy z tego segmentu: −25% dmg (mnożnik `M_frac` w combat.ts),
//     +2f startupu (`fsm.moveStartup`), tracą jedną własność (`fsm.startMove`),
//   * `Nogi` → −20% walk speed i backdash bez invuln (`state.walkPenaltyOf`,
//     `FractureFxBit.BackdashNoInvuln`),
//   * `Głowogruź` → utrata Brace (`FractureFxBit.LoseBrace`).
//
// Żaden z tych efektów nie jest wpisany tutaj na sztywno — wszystkie wynikają
// z `SG_FRACTURE_FX` i `SG_WALK_PENALTY` w buforze contentu. Ten plik tylko
// odejmuje Integrity i podnosi flagę.
//
// FRAKTURA JEST NIEODWRACALNA W OBRĘBIE MECZU. Regeneracja między rundami
// (GDD §4.2) dotyczy wyłącznie segmentów jeszcze całych — inaczej „widzisz
// odpadniętą kosę" przestaje być prawdą, a Adrenaline (zasób liczony z fraktur)
// przestaje być monotoniczna, czyli może w środku meczu ZABRAĆ graczowi stack
// SURGE, który ten już wydał w planie.

import {
  MAX_PLAYERS,
  MAX_SEGMENTS,
  playerBase,
  P_SEG_INTEGRITY,
  P_SEG_FLAGS,
  P_FRACTURES,
  P_ADRENALINE,
  P_SURGE_STACK_MAX,
  P_SURGE,
  P_LAST_HIT_SEG,
  P_VIT,
  P_VIT_MAX,
  SegmentFlag,
  SG_INTEGRITY_MAX,
  SURGE_PER_BAR,
} from '@xeno/proto';

import { ONE, mulQ } from './fixed.ts';
import { segCount, segField, contentLoaded } from './content.ts';
import { charOffOf, SURGE_STACK_BASE } from './state.ts';

/**
 * Skalowanie Rendu w combie: `max(0.5, 0.9^(n−1))` — GDD §6.
 *
 * Osobne od skalowania VIT (`0.92^max(0, n−3)`) i to jest cała pointa: długie
 * combo ma być optymalne ALBO pod obrażenia, ALBO pod demontaż przeciwnika,
 * nigdy pod jedno i drugie naraz.
 */
export const REND_SCALE_STEP = 58982; // 0.9
export const REND_SCALE_MIN = 32768; // 0.5

/** Ile fraktur podnosi cap stacków SURGE o jeden (GDD §4.3: cap 3 → 4). */
export const ADRENALINE_STACK_AT = 2;

/** Bonus do generacji SURGE za każdą własną frakturę: +15% (GDD §4.3). */
export const ADRENALINE_SURGE_BONUS = 9830; // 0.15

/** Ile brakującego Integrity wraca na starcie rundy (GDD §4.2). */
export const REGEN_LOSER = 26214; // 0.40
export const REGEN_WINNER = 13107; // 0.20

/**
 * Mnożnik Rendu dla n-tego trafienia w combie (n liczone od 1).
 *
 * Pętla zamiast potęgowania: `Math.pow` jest zakazany, a wykładnik jest mały
 * i ograniczony z góry przez wysycenie na 0.5 — pętla kończy się po ≤ 7 obrotach
 * niezależnie od długości comba.
 */
export function rendScale(n: number): number {
  let s = ONE;
  for (let i = 1; i < n; i++) {
    if (s <= REND_SCALE_MIN) return REND_SCALE_MIN;
    s = mulQ(s, REND_SCALE_STEP);
  }
  return s < REND_SCALE_MIN ? REND_SCALE_MIN : s;
}

// ---------------------------------------------------------------------------
// Zadawanie obrażeń Integrity
// ---------------------------------------------------------------------------

/**
 * Odejmuje Integrity segmentu. Sama fraktura jest podnoszona dopiero
 * w `morphologyTick`, żeby wszystkie trafienia z tej samej klatki widziały ten
 * sam stan segmentów — inaczej kolejność hitboxów zmieniałaby wynik.
 */
export function applyRend(w: Int32Array, b: number, seg: number, amount: number): void {
  if (seg < 0 || seg >= MAX_SEGMENTS || amount <= 0) return;
  const cur = w[b + P_SEG_INTEGRITY + seg] as number;
  if (cur <= 0) return;
  const next = (cur - amount) | 0;
  w[b + P_SEG_INTEGRITY + seg] = next > 0 ? next : 0;
  w[b + P_LAST_HIT_SEG] = seg;
}

// ---------------------------------------------------------------------------
// Krok klatkowy
// ---------------------------------------------------------------------------

/**
 * Zamienia wyzerowane Integrity na fraktury i przelicza Adrenaline.
 *
 * Wołane PO combat.ts w tej samej klatce (patrz kolejność w index.ts): Rend
 * zadany w tej klatce ma dać frakturę w tej klatce, ale dopiero po tym, jak
 * wszystkie hitboxy się rozstrzygnęły.
 */
export function morphologyTick(w: Int32Array): void {
  for (let p = 0; p < MAX_PLAYERS; p++) {
    const b = playerBase(p);
    const co = charOffOf(w, p);
    const n = contentLoaded() ? segCount(co) : 0;

    let fractures = 0;
    for (let s = 0; s < n && s < MAX_SEGMENTS; s++) {
      const flags = w[b + P_SEG_FLAGS + s] as number;
      if ((flags & SegmentFlag.Fractured) !== 0) {
        fractures++;
        continue;
      }
      if ((w[b + P_SEG_INTEGRITY + s] as number) <= 0) {
        w[b + P_SEG_FLAGS + s] = flags | SegmentFlag.Fractured;
        fractures++;
      }
    }

    w[b + P_FRACTURES] = fractures;
    w[b + P_ADRENALINE] = fractures;

    const cap = SURGE_STACK_BASE + (fractures >= ADRENALINE_STACK_AT ? 1 : 0);
    w[b + P_SURGE_STACK_MAX] = cap;

    // Cap SURGE rośnie z Adrenaliną, ale nigdy nie kurczy się poniżej tego,
    // co gracz już uzbierał w tej samej klatce (fraktury nie ubywają).
    const max = cap * SURGE_PER_BAR;
    if ((w[b + P_SURGE] as number) > max) w[b + P_SURGE] = max;
  }
}

// ---------------------------------------------------------------------------
// Sever Art — `Sever: Molt` (GDD §4.3 i §8.2)
//
// „Odrzuca sfrakturowany segment: usuwa jego debuffy i daje +180 VIT",
// raz na rundę, wymaga ≥1 fraktury. To jest domknięcie filaru P2: przegrywanie
// wojny morfologicznej ma dawać broń, której przeciwnik nie ma (GDD §4.3).
//
// Co odrzucenie ROBI, a czego NIE robi:
//   * podnosi `SegmentFlag.Severed` — render zdejmuje po tym kość (layout.ts),
//   * gasi kary tego segmentu: −25% dmg, +2f startupu, walk speed, Brace,
//     invuln backdasha (przez `isSegImpaired` w state.ts),
//   * NIE kasuje flagi `Fractured`. Liczba fraktur jest podstawą Adrenaline,
//     a ta jest „permanentnie na mecz" (GDD §4.3): gdyby odrzucenie zabierało
//     stack SURGE, gracz mógłby stracić zasób, który już wliczył w plan.
//     Nie cofa też warunku EXCISION — odrzucona kończyna to bardziej
//     rozmontowany przeciwnik, nie mniej (GDD §7.4).
//   * NIE przywraca Integrity: segment zostaje na zerze i nie regeneruje się
//     między rundami (`regenIntegrity` pomija sfrakturowane).
// ---------------------------------------------------------------------------

/** Ile VIT wraca za odrzucenie segmentu (GDD §8.2: +180). */
export const SEVER_VIT_GAIN = 180;

/**
 * Segment, który Sever Art odrzuci: NAJNIŻSZY sfrakturowany i jeszcze
 * nieodrzucony. Zwraca −1, gdy nie ma czego odrzucać.
 *
 * Wybór po najniższym indeksie, a nie „najbardziej uszkodzony" czy losowy:
 * indeks jest jedyną własnością segmentu, która nie zależy od stanu meczu,
 * więc wynik jest ten sam po resymulacji i po zamianie stron.
 */
export function severTarget(w: Int32Array, b: number, co: number): number {
  if (!contentLoaded()) return -1;
  const n = segCount(co);
  for (let s = 0; s < n && s < MAX_SEGMENTS; s++) {
    const f = w[b + P_SEG_FLAGS + s] as number;
    if ((f & SegmentFlag.Fractured) !== 0 && (f & SegmentFlag.Severed) === 0) return s;
  }
  return -1;
}

/**
 * Wykonuje odrzucenie. Zwraca indeks odrzuconego segmentu albo −1.
 *
 * VIT jest obcinane do `P_VIT_MAX`: „+180 VIT" to leczenie, nie podniesienie
 * maksimum — pasek życia ponad maksimum nie ma jak się narysować, a UI czyta
 * `playerVit` jako parę (cur, max).
 */
export function severSegment(w: Int32Array, b: number, co: number): number {
  const s = severTarget(w, b, co);
  if (s < 0) return -1;

  w[b + P_SEG_FLAGS + s] = (w[b + P_SEG_FLAGS + s] as number) | SegmentFlag.Severed;

  const max = w[b + P_VIT_MAX] as number;
  const vit = ((w[b + P_VIT] as number) + SEVER_VIT_GAIN) | 0;
  w[b + P_VIT] = vit > max ? max : vit;
  return s;
}

// ---------------------------------------------------------------------------
// Regeneracja między rundami
// ---------------------------------------------------------------------------

/**
 * Zwrot części brakującego Integrity na starcie rundy (GDD §4.2):
 * przegrany 40%, wygrany 20%. Segmenty z flagą `NoRegen` (KHRYSOL — kryształ
 * się nie leczy, GDD §8.1) i segmenty już sfrakturowane są pomijane.
 */
export function regenIntegrity(w: Int32Array, p: number, loser: boolean): void {
  const b = playerBase(p);
  const co = charOffOf(w, p);
  if (!contentLoaded()) return;
  const n = segCount(co);
  const rate = loser ? REGEN_LOSER : REGEN_WINNER;

  for (let s = 0; s < n && s < MAX_SEGMENTS; s++) {
    const flags = w[b + P_SEG_FLAGS + s] as number;
    if ((flags & (SegmentFlag.Fractured | SegmentFlag.NoRegen)) !== 0) continue;
    const max = segField(co, s, SG_INTEGRITY_MAX);
    const cur = w[b + P_SEG_INTEGRITY + s] as number;
    if (cur >= max) continue;
    const back = mulQ((max - cur) << 16, rate) >> 16;
    const next = (cur + back) | 0;
    w[b + P_SEG_INTEGRITY + s] = next > max ? max : next;
  }
}

/** Ile segmentów gracza jest sfrakturowanych — czyta round.ts (EXCISION). */
export function fractureCount(w: Int32Array, p: number): number {
  return w[playerBase(p) + P_FRACTURES] as number;
}
