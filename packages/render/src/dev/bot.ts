// Demo bota dla poligonu i benchmarku.
//
// Deterministyczne i zależne WYŁĄCZNIE od numeru klatki symulacji. Zależność
// od zegara ściennego zrobiłaby z poligonu coś, czego nie da się porównać
// między uruchomieniami — a benchmark porównuje przebiegi z założenia.
//
// Osobny plik, bo importuje go zarówno `harness.ts` (który przy imporcie
// startuje stronę), jak i `bench.ts`. Import harnessu do benchmarku odpaliłby
// dwa poligony naraz.

import { InputBit } from '@xeno/proto';

/** Pełny cykl ma 300 klatek: chód, L, H, cofanie, Brace, 2M, skok, M. */
export const BOT_CYCLE = 300;

export function botInput(frame: number, self: number): number {
  const t = (frame + self * 97) % BOT_CYCLE;
  if (t < 70) return self === 0 ? InputBit.Right : InputBit.Left;
  if (t < 82) return InputBit.L;
  if (t < 100) return 0;
  if (t < 118) return InputBit.H;
  if (t < 150) return 0;
  if (t < 175) return self === 0 ? InputBit.Left : InputBit.Right;
  if (t < 190) return InputBit.Brace;
  if (t < 205) return InputBit.Down | InputBit.M;
  if (t < 230) return 0;
  if (t < 245) return InputBit.Up;
  if (t < 262) return InputBit.M;
  return 0;
}
