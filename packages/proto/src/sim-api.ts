// KONTRAKT — powierzchnia, którą packages/sim MUSI dostarczyć, a której
// packages/netcode, packages/render i packages/ui MOGĄ używać.
//
// Nikt poza `sim` nie ma prawa zapisać ani jednego bajtu stanu. Jedyne wejście
// do symulacji to bufor wejść graczy. docs/01-ARCHITEKTURA.md §2.

/** Stan meczu. Nieprzezroczysty dla wszystkich poza `sim` i funkcjami odczytu. */
export type SimState = {
  readonly buffer: ArrayBuffer;
  readonly words: Int32Array;
};

export type MatchConfig = {
  seed: number;
  arenaId: number;
  chars: [number, number];
  /** Wymusza A = 1.00 niezależnie od areny (tryb turniejowy). */
  nullAdapt?: boolean;
};

export type SimApi = {
  /** Wczytuje skompilowany bufor contentu. Wołane raz, przed create(). */
  init(content: ArrayBuffer): void;

  /** Nowy stan meczu. Alokuje; wołane poza gorącą ścieżką. */
  create(config: MatchConfig): SimState;

  /**
   * Jeden krok symulacji, IN PLACE. Bez alokacji, bez logowania, bez cache'y.
   * Symulacja NIE MOŻE wiedzieć, że jest resymulowana — od tego zależy rollback.
   */
  tick(state: SimState, in0: number, in1: number): void;

  /** Rozmiar stanu w bajtach. Pozwala preallokować ring bez tworzenia stanu. */
  readonly stateBytes: number;

  /** Kopia stanu do ring bufora rollbacku. Musi być czystym slice(). */
  snapshot(state: SimState): ArrayBuffer;

  /**
   * Zapis stanu do WCZEŚNIEJ ZAALOKOWANEGO bufora. Zero alokacji.
   *
   * Dopisane 2026-08-13 na zgłoszenie wątku netcode: `snapshot()` alokuje przy
   * każdej zapisanej klatce, co przy 60 Hz plus resymulacjach daje 60–200 małych
   * alokacji na sekundę w gorącej ścieżce — czyli pracę GC dokładnie tam, gdzie
   * mieścimy się w budżecie 16.6 ms. Ring rollbacku ma być zaalokowany raz.
   *
   * `snapshot()` zostaje dla narzędzi i testów, gdzie wygoda jest ważniejsza.
   */
  snapshotInto(state: SimState, out: ArrayBuffer): void;

  /** Przywrócenie stanu ze snapshotu, in place. */
  restore(state: SimState, snap: ArrayBuffer): void;

  /** FNV-1a po całym buforze. docs/02-DETERMINIZM.md §4. */
  checksum(state: SimState): number;

  /** Hot reload contentu — dozwolony tylko poza meczem online. */
  reloadContent(content: ArrayBuffer): void;
};

// ---------------------------------------------------------------------------
// Funkcje odczytu dla renderu i UI. Zwracają liczby zmiennoprzecinkowe —
// po tej stronie granicy float jest dozwolony.
// ---------------------------------------------------------------------------

export type SimRead = {
  frame(s: SimState): number;
  phase(s: SimState): number;
  roundTimer(s: SimState): number;
  hitstop(s: SimState): number;
  camera(s: SimState): { x: number; y: number; zoom: number };

  playerPos(s: SimState, p: number): { x: number; y: number };
  playerVel(s: SimState, p: number): { x: number; y: number };
  playerFacing(s: SimState, p: number): number;
  playerState(s: SimState, p: number): number;
  playerStateFrame(s: SimState, p: number): number;
  playerVit(s: SimState, p: number): { cur: number; max: number };
  playerSurge(s: SimState, p: number): number;
  playerAdapt(s: SimState, p: number): { charge: number; a: number };
  playerCombo(s: SimState, p: number): { hits: number; damage: number };
  playerMove(s: SimState, p: number): { id: number; frame: number };
  segmentIntegrity(s: SimState, p: number, seg: number): number;
  segmentFlags(s: SimState, p: number, seg: number): number;

  /**
   * Aktywne pudełka do trybu treningowego. Czytane Z SYMULACJI, nie z pozy —
   * rozjazd między nimi a grafiką ma być widoczny gołym okiem.
   */
  boxes(s: SimState, p: number, out: BoxList): void;

  // -------------------------------------------------------------------------
  // Rozszerzenie 2026-08-24. Pierwsza wersja `SimRead` była za wąska, żeby
  // cokolwiek narysować, więc `packages/render` dorobiło WŁASNY odczyt z 14
  // metodami spoza kontraktu — czyli powstała trzecia implementacja czytania
  // tego samego bufora. Bez tych metod nie da się narysować klatek nietykalności
  // (05-RENDER §1 rezerwuje na nie akcent barwny) ani licznika
  // startup/active/recovery z §8.
  //
  // Zasada, którą to przywraca: jeśli render czegoś potrzebuje, to należy do
  // kontraktu. Kontrakt zbyt wąski nie chroni granicy — tylko zmusza do jej
  // obchodzenia.
  // -------------------------------------------------------------------------

  /** Rosnący licznik zdarzeń trafienia — render odpala po nim błyski. */
  hitsparkSeq(s: SimState): number;
  /** Mnożnik spowolnienia (1.0 = normalnie). Excision zwalnia. */
  slowmo(s: SimState): number;
  /** Indeks areny w buforze contentu (patrz `H_ARENA_INDEX`). */
  arenaIndex(s: SimState): number;

  playerStateFlags(s: SimState, p: number): number;
  playerChar(s: SimState, p: number): number;
  /** Klatki pozostałego hitstunu/blockstunu. */
  playerStun(s: SimState, p: number): number;
  playerHitstop(s: SimState, p: number): number;
  /** Bitmaska `InvulnKind` — render koloruje klatki nietykalności. */
  playerInvuln(s: SimState, p: number): number;
  playerFractures(s: SimState, p: number): number;
  /** Segment trafiony ostatnio — kolor błysku. */
  lastHitSegment(s: SimState, p: number): number;

  /**
   * Uwaga na sygnatury: te trzy metody biorą `SimState`, choć czytają wyłącznie
   * z bufora CONTENTU. Powód: bez stanu nie wiadomo, która postać gra na slocie
   * `p` — a implementacja bez tego argumentu musi cache'ować ostatnio widzianą
   * postać, czyli trzymać ukryty stan między wywołaniami. Odczyt ma być czysty.
   */
  segmentCount(s: SimState, p: number): number;
  segmentIntegrityMax(s: SimState, p: number, seg: number): number;

  /** Indeks ścieżki pozy ruchu — render interpoluje po nim kości. */
  poseTrackOfMove(s: SimState, p: number, moveId: number): number;
  /** Licznik klatek ruchu do overlayu treningowego (GDD §10, 05-RENDER §8). */
  movePhase(s: SimState, p: number): { startup: number; active: number; frame: number };
};

export type BoxList = {
  count: number;
  /** [kind, x, y, w, h, segment] × count, wartości już we floatach */
  data: Float32Array;
};

/**
 * Rodzaje pudełek rysowanych w trybie treningowym.
 *
 * `Proximity` usunięte 2026-08-24: figurowało w kontrakcie od pierwszego dnia,
 * ale **nic go nigdy nie produkowało ani nie konsumowało** — `boxes()` nie miało
 * jak go zwrócić, bo w danych ruchu nie ma pudełek zbliżeniowych. Wpis
 * w kontrakcie, którego nie da się wytworzyć, to obietnica bez pokrycia:
 * ktoś prędzej czy później napisze pod niego gałąź, która nigdy się nie wykona.
 *
 * Jeśli dojdzie proximity guard (GDD go nie przewiduje), wróci **razem z danymi**.
 */
export const BoxKind = { Hurt: 0, Hit: 1, Push: 2, Throw: 3 } as const;
