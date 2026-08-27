// Predykcja wejścia peera.
//
// Jedyna reguła: POWTÓRZ OSTATNIE ZNANE WEJŚCIE. Bez ekstrapolacji kierunku,
// bez „gracz szedł w prawo, to pewnie dalej idzie w prawo z przyspieszeniem".
// W bijatyce ekstrapolacja pogarsza wynik — wejścia są impulsowe (przycisk
// wciśnięty przez 2–3 klatki), więc każda hipoteza inna niż „bez zmian" ma
// gorszą trafność, a błąd predykcji kosztuje resymulację.
//
// Predykcja jest liczona PONOWNIE po każdym cofnięciu (rollback.ts kasuje
// przewidziane sloty przed resymulacją), dzięki czemu klatki po korekcie
// dostają hipotezę opartą na najświeższym potwierdzeniu, a nie na starej.

/** Minimalna powierzchnia historii wejść, jakiej potrzebuje predyktor. */
export type InputHistory = {
  /** Wartość zapisana dla klatki — potwierdzona albo przewidziana; null gdy pusto. */
  valueAt(player: number, frame: number): number | null;
  /** Ostatnia POTWIERDZONA wartość gracza (z najwyższej znanej klatki). */
  lastConfirmedValue(player: number): number;
};

export type Predictor = (history: InputHistory, player: number, frame: number) => number;

/**
 * Powtórzenie ostatniego znanego wejścia.
 *
 * Bierzemy wartość klatki poprzedniej — potwierdzoną albo przewidzianą. To nie
 * jest przybliżenie: przewidziana wartość klatki f-1 sama jest powtórzeniem
 * ostatniej potwierdzonej, więc łańcuch powtórzeń daje dokładnie to samo, co
 * skanowanie wstecz do pierwszego potwierdzenia, tylko w O(1).
 */
export const predictRepeatLast: Predictor = (history, player, frame) => {
  const prev = history.valueAt(player, frame - 1);
  if (prev !== null) return prev;
  return history.lastConfirmedValue(player);
};

/** Predyktor neutralny — do testów porównawczych (mierzy koszt złej predykcji). */
export const predictNeutral: Predictor = () => 0;
