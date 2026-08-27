// Strona ODCZYTOWA symulacji — implementacja `SimRead` z `proto/sim-api.ts`.
//
// Granica z docs/01-ARCHITEKTURA.md §5 przebiega dokładnie tutaj: poniżej jest
// Q16.16 i zakazy z docs/02-DETERMINIZM.md §1, powyżej float i DOM. Ten plik
// TYLKO czyta bufor — nie zapisuje w nim ani jednego słowa i nie zna żadnej
// reguły gry, której nie zna `combat.ts`.
//
// Dlaczego to mieszka w `sim`, a nie w renderze:
//
//   `boxes()` ma pokazywać pudełka, NA KTÓRE REAGUJE WALKA. Każda kopia tej
//   logiki poza `sim` jest drugą implementacją, która rozjedzie się przy
//   pierwszej zmianie w `combat.ts` — i to po cichu, bo overlay wygląda tak
//   samo, kiedy kłamie. Dlatego `boxes()` woła `buildHitBoxes` i
//   `buildHurtBoxes` z `combat.ts`: te same funkcje, których w tej samej klatce
//   używa `detect()`. docs/05-RENDER.md §8 („z bufora symulacji, nie z pozy")
//   ma wtedy zęby: jeśli grafika rozjedzie się z pudełkami, widać to od razu.

import {
  MAX_PLAYERS,
  MAX_SEGMENTS,
  playerBase,
  H_FRAME,
  H_PHASE,
  H_ROUND_TIMER,
  H_HITSTOP,
  H_CAM_X,
  H_CAM_Y,
  H_CAM_ZOOM,
  P_POS_X,
  P_POS_Y,
  P_VEL_X,
  P_VEL_Y,
  P_FACING,
  P_STATE,
  P_STATE_FRAME,
  P_STATE_FLAGS,
  P_VIT,
  P_VIT_MAX,
  P_SURGE,
  P_ADAPT,
  P_ADAPT_A,
  P_COMBO_HITS,
  P_COMBO_DMG,
  P_MOVE_ID,
  P_MOVE_FRAME,
  P_PUSH_W,
  P_PUSH_H,
  P_SEG_INTEGRITY,
  P_SEG_FLAGS,
  H_HITSPARK_SEQ,
  H_SLOWMO,
  H_ARENA_INDEX,
  P_CHAR,
  P_STUN,
  P_HITSTOP,
  P_INVULN,
  P_FRACTURES,
  P_LAST_HIT_SEG,
  MV_STARTUP,
  MV_ACTIVE,
  SG_INTEGRITY_MAX,
  MV_POSE_TRACK,
  MoveAttrBit,
  MV_ATTRIBUTES,
  BoxKind,
  type BoxList,
  type SimRead,
  type SimState,
} from '@xeno/proto';

import { ONE, toFloat } from './fixed.ts';
import { charOffOf } from './state.ts';
import { moveField, moveRecord, segCount, segField } from './content.ts';
import {
  buildHitBoxes,
  buildHurtBoxes,
  hitBoxWord,
  hurtBoxWord,
  BOX_CX,
  BOX_CY,
  BOX_HW,
  BOX_HH,
  HURT_SEGMENT,
} from './combat.ts';

/** Krotka `BoxList`: [kind, x, y, w, h, segment]. */
const BOX_WORDS = 6;

/** Segment pudełka, które nie należy do żadnego segmentu (hitbox, pushbox). */
const NO_SEGMENT = -1;

function clampPlayer(p: number): number {
  return p < 0 ? 0 : p >= MAX_PLAYERS ? MAX_PLAYERS - 1 : p | 0;
}

/**
 * Dopisuje jedno pudełko do `out` i zwraca nową liczbę pudełek.
 *
 * Bez domknięcia (`put` jako funkcja lokalna) właśnie dlatego, że domknięcie
 * jest alokacją przy każdym wywołaniu `boxes()` — a `boxes()` woła render
 * dwa razy na klatkę.
 */
function putBox(
  d: Float32Array,
  cap: number,
  n: number,
  kind: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number,
  seg: number,
): number {
  if (n >= cap) return n;
  const o = n * BOX_WORDS;
  d[o] = kind;
  d[o + 1] = cx;
  d[o + 2] = cy;
  d[o + 3] = bw;
  d[o + 4] = bh;
  d[o + 5] = seg;
  return n + 1;
}

/** Bufor pudełek — jedyne miejsce, gdzie po stronie odczytu coś się alokuje. */
export function createBoxList(capacity = 32): BoxList {
  return { count: 0, data: new Float32Array(capacity * BOX_WORDS) };
}

/**
 * Powierzchnia odczytu nad jednym meczem.
 *
 * Fabryka, nie moduł z funkcjami — tak samo jak `createSim()`, żeby dwie
 * instancje symulacji (mecz + podgląd replaya) miały dwa niezależne komplety
 * buforów wyjściowych.
 *
 * UWAGA NA WSPÓŁDZIELONE OBIEKTY: gettery zwracające `{x, y}` / `{cur, max}`
 * oddają BUFOR, nie kopię — drugie wywołanie dla tego samego gracza nadpisuje
 * to, co zwróciło pierwsze. Wynik odczytuje się od razu (`const { x } = ...`),
 * nie trzyma między klatkami. Alternatywą byłaby alokacja obiektu na każdy
 * odczyt, czyli 60 × kilkanaście śmieci na sekundę w pętli renderu.
 */
export function createRead(): SimRead {
  const posOut = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  const velOut = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  const vitOut = [
    { cur: 0, max: 1 },
    { cur: 0, max: 1 },
  ];
  const adaptOut = [
    { charge: 0, a: 1 },
    { charge: 0, a: 1 },
  ];
  const comboOut = [
    { hits: 0, damage: 0 },
    { hits: 0, damage: 0 },
  ];
  const moveOut = [
    { id: -1, frame: 0 },
    { id: -1, frame: 0 },
  ];
  const camOut = { x: 0, y: 0, zoom: 1 };
  // Bufory wyjściowe trzymane w fabryce — `movePhase()` nie alokuje przy wywołaniu.
  const phaseOut = [
    { startup: 0, active: 0, frame: 0 },
    { startup: 0, active: 0, frame: 0 },
  ];

  return {
    frame(s: SimState): number {
      return s.words[H_FRAME] as number;
    },

    phase(s: SimState): number {
      return s.words[H_PHASE] as number;
    },

    /** Klatki do końca rundy — nie sekundy. Przeliczenie należy do HUD-u. */
    roundTimer(s: SimState): number {
      return s.words[H_ROUND_TIMER] as number;
    },

    hitstop(s: SimState): number {
      return s.words[H_HITSTOP] as number;
    },

    camera(s: SimState): { x: number; y: number; zoom: number } {
      const w = s.words;
      const zoom = w[H_CAM_ZOOM] as number;
      camOut.x = toFloat(w[H_CAM_X] as number);
      camOut.y = toFloat(w[H_CAM_Y] as number);
      camOut.zoom = toFloat(zoom === 0 ? ONE : zoom);
      return camOut;
    },

    playerPos(s: SimState, p: number): { x: number; y: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = posOut[i] as { x: number; y: number };
      out.x = toFloat(s.words[b + P_POS_X] as number);
      out.y = toFloat(s.words[b + P_POS_Y] as number);
      return out;
    },

    playerVel(s: SimState, p: number): { x: number; y: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = velOut[i] as { x: number; y: number };
      out.x = toFloat(s.words[b + P_VEL_X] as number);
      out.y = toFloat(s.words[b + P_VEL_Y] as number);
      return out;
    },

    playerFacing(s: SimState, p: number): number {
      return (s.words[playerBase(clampPlayer(p)) + P_FACING] as number) < 0 ? -1 : 1;
    },

    playerState(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_STATE] as number;
    },

    playerStateFrame(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_STATE_FRAME] as number;
    },

    playerVit(s: SimState, p: number): { cur: number; max: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = vitOut[i] as { cur: number; max: number };
      out.cur = s.words[b + P_VIT] as number;
      out.max = s.words[b + P_VIT_MAX] as number;
      return out;
    },

    /** SURGE w punktach (0..300 = 3 pasy). Ułamek jest wewnętrzny dla `sim`. */
    playerSurge(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_SURGE] as number;
    },

    playerAdapt(s: SimState, p: number): { charge: number; a: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = adaptOut[i] as { charge: number; a: number };
      out.charge = s.words[b + P_ADAPT] as number;
      out.a = toFloat(s.words[b + P_ADAPT_A] as number);
      return out;
    },

    /** Combo należy do ATAKUJĄCEGO — tak jak zapisuje je `combat.ts`. */
    playerCombo(s: SimState, p: number): { hits: number; damage: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = comboOut[i] as { hits: number; damage: number };
      out.hits = s.words[b + P_COMBO_HITS] as number;
      out.damage = s.words[b + P_COMBO_DMG] as number;
      return out;
    },

    /**
     * Aktywny ruch i jego klatka SUROWA — bez przesunięcia z fraktury, którym
     * `combat.ts` przelicza okna pudełek. Render interpoluje po niej pozę,
     * a licznik klatek treningu ma pokazywać to, co widzi gracz.
     */
    playerMove(s: SimState, p: number): { id: number; frame: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = moveOut[i] as { id: number; frame: number };
      out.id = s.words[b + P_MOVE_ID] as number;
      out.frame = s.words[b + P_MOVE_FRAME] as number;
      return out;
    },

    segmentIntegrity(s: SimState, p: number, seg: number): number {
      if (seg < 0 || seg >= MAX_SEGMENTS) return 0;
      return s.words[playerBase(clampPlayer(p)) + P_SEG_INTEGRITY + seg] as number;
    },

    segmentFlags(s: SimState, p: number, seg: number): number {
      if (seg < 0 || seg >= MAX_SEGMENTS) return 0;
      return s.words[playerBase(clampPlayer(p)) + P_SEG_FLAGS + seg] as number;
    },

    /**
     * Pudełka gracza `p` do trybu treningowego, w kolejności rysowania:
     * pushbox → hurtboxy → hitboxy (najpierw to, co pod spodem).
     *
     * Wartości są w jednostkach świata: `x`/`y` to ŚRODEK pudełka, `w`/`h` to
     * PEŁNE wymiary, `y` rośnie w dół (0 = podłoga) — ten sam układ, co
     * w nagłówku `combat.ts`.
     *
     * Hurtboxy i hitboxy pochodzą z `buildHurtBoxes` / `buildHitBoxes`, czyli
     * DOKŁADNIE z tych list, po których chodzi rozstrzyganie trafień. Pushbox
     * jest dokładany tutaj, bo należy do fizyki (`physics.ts`), nie do walki.
     *
     * Nie alokuje: wypełnia `out.data` podane przez wołającego i ustawia
     * `out.count`. Pudełka ponad pojemność bufora są ucinane.
     */
    boxes(s: SimState, p: number, out: BoxList): void {
      const w = s.words;
      const i = clampPlayer(p);
      const b = playerBase(i);
      const d = out.data;
      const cap = (d.length / BOX_WORDS) | 0;
      let n = 0;

      // Pushbox — DOKŁADNIE ten, którym rozpycha `physics.ts`: pudełko od
      // `y − P_PUSH_H` do `y`, pełna szerokość `P_PUSH_W`.
      //
      // Kucanie go NIE obniża, choć obniża hurtboxy (`CROUCH_HEIGHT`
      // w `combat.ts`). Wygląda to na niekonsekwencję i nią jest, ale to
      // niekonsekwencja SYMULACJI: `stepAllPhysics` czyta surowe `P_PUSH_H`.
      // Overlay ma pokazywać stan faktyczny, więc kucającej postaci pushbox
      // zostaje wysoki — inaczej pierwszy, kto zauważy, że kucający przeciwnik
      // rozpycha „ponad pudełkiem", będzie szukał błędu w fizyce zamiast tutaj.
      const pw = toFloat(w[b + P_PUSH_W] as number);
      const ph = toFloat(w[b + P_PUSH_H] as number);
      const px = toFloat(w[b + P_POS_X] as number);
      const py = toFloat(w[b + P_POS_Y] as number);
      n = putBox(d, cap, n, BoxKind.Push, px, py - ph / 2, pw, ph, NO_SEGMENT);

      const hurtCount = buildHurtBoxes(w, i);
      for (let k = 0; k < hurtCount; k++) {
        n = putBox(
          d,
          cap,
          n,
          BoxKind.Hurt,
          toFloat(hurtBoxWord(k, BOX_CX)),
          toFloat(hurtBoxWord(k, BOX_CY)),
          toFloat(hurtBoxWord(k, BOX_HW)) * 2,
          toFloat(hurtBoxWord(k, BOX_HH)) * 2,
          hurtBoxWord(k, HURT_SEGMENT),
        );
      }

      // Chwyt komendowy rysuje się jako throwbox (fiolet), nie jako hitbox —
      // docs/05-RENDER.md §8. Dla symulacji to ten sam hitbox, różni się
      // wyłącznie obsługą bloku (`blockCovers`).
      const hitCount = buildHitBoxes(w, i);
      let kind: number = BoxKind.Hit;
      if (hitCount > 0) {
        const mo = moveRecord(charOffOf(w, i), w[b + P_MOVE_ID] as number);
        if ((moveField(mo, MV_ATTRIBUTES) & MoveAttrBit.CommandGrab) !== 0) kind = BoxKind.Throw;
      }
      for (let k = 0; k < hitCount; k++) {
        n = putBox(
          d,
          cap,
          n,
          kind,
          toFloat(hitBoxWord(k, BOX_CX)),
          toFloat(hitBoxWord(k, BOX_CY)),
          toFloat(hitBoxWord(k, BOX_HW)) * 2,
          toFloat(hitBoxWord(k, BOX_HH)) * 2,
          NO_SEGMENT,
        );
      }

      out.count = n;
    },

    // -----------------------------------------------------------------------
    // Rozszerzenie kontraktu z 2026-08-24. Te metody istniały wcześniej jako
    // OSOBNA implementacja w `packages/render/src/read.ts` — czyli drugi kod
    // czytający ten sam bufor. Kontrakt był za wąski, żeby cokolwiek narysować,
    // więc render musiał go obejść. Teraz są tutaj, po stronie symulacji.
    // -----------------------------------------------------------------------

    hitsparkSeq(s: SimState): number {
      return s.words[H_HITSPARK_SEQ] as number;
    },

    slowmo(s: SimState): number {
      return toFloat(s.words[H_SLOWMO] as number);
    },

    arenaIndex(s: SimState): number {
      return s.words[H_ARENA_INDEX] as number;
    },

    playerStateFlags(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_STATE_FLAGS] as number;
    },

    playerChar(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_CHAR] as number;
    },

    playerStun(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_STUN] as number;
    },

    playerHitstop(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_HITSTOP] as number;
    },

    playerInvuln(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_INVULN] as number;
    },

    playerFractures(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_FRACTURES] as number;
    },

    lastHitSegment(s: SimState, p: number): number {
      return s.words[playerBase(clampPlayer(p)) + P_LAST_HIT_SEG] as number;
    },

    segmentCount(s: SimState, p: number): number {
      return segCount(charOffOf(s.words, clampPlayer(p)));
    },

    segmentIntegrityMax(s: SimState, p: number, seg: number): number {
      if (seg < 0 || seg >= MAX_SEGMENTS) return 0;
      const i = clampPlayer(p);
      if (seg >= segCount(charOffOf(s.words, i))) return 0;
      return segField(charOffOf(s.words, i), seg, SG_INTEGRITY_MAX);
    },

    poseTrackOfMove(s: SimState, p: number, moveId: number): number {
      if (moveId < 0) return -1;
      const mo = moveRecord(charOffOf(s.words, clampPlayer(p)), moveId);
      return mo < 0 ? -1 : moveField(mo, MV_POSE_TRACK);
    },

    /**
     * Licznik klatek ruchu do overlayu treningowego. `frame` jest 0-indeksowane
     * (0 = pierwsza klatka ruchu), a `startup`/`active` przychodzą z contentu,
     * więc HUD sam decyduje, czy pokazać notację FGC (i1 = pierwsza).
     */
    movePhase(s: SimState, p: number): { startup: number; active: number; frame: number } {
      const i = clampPlayer(p);
      const b = playerBase(i);
      const out = phaseOut[i] as { startup: number; active: number; frame: number };
      const id = s.words[b + P_MOVE_ID] as number;
      const co = charOffOf(s.words, i);
      const mo = id >= 0 ? moveRecord(co, id) : -1;
      out.startup = mo >= 0 ? moveField(mo, MV_STARTUP) : 0;
      out.active = mo >= 0 ? moveField(mo, MV_ACTIVE) : 0;
      out.frame = s.words[b + P_MOVE_FRAME] as number;
      return out;
    },
  };
}
