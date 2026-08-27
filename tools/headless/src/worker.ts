// Jeden mecz headless. Wypisuje strumień checksumów na stdout, po jednym
// wierszu na próbkę: "<klatka> <checksum>".
//
// Uruchamiany JAKO OSOBNY PROCES przez fuzz.ts — nie jako druga instancja
// w tym samym procesie. Powód: tylko osobny proces łapie błędy zależne od
// stanu globalnego modułu (najczęstsze źródło: tablice lookupowe budowane
// leniwie). docs/02-DETERMINIZM.md §5.

import { CHECKSUM_INTERVAL } from '@xeno/proto';
import { loadSim } from './load-sim.ts';
import { makeInputStream } from './input-stream.ts';

/** Ring snapshotów — wyłącznie na potrzeby trybu weryfikacyjnego --rollback-every. */
const ring: (ArrayBuffer | undefined)[] = new Array(16).fill(undefined);

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || i + 1 >= process.argv.length) return def;
  return Number(process.argv[i + 1]);
}

async function main(): Promise<void> {
  const seed = arg('seed', 1);
  const frames = arg('frames', 3600);
  const arena = arg('arena', 0);
  const char0 = arg('char0', 0);
  const char1 = arg('char1', 0);
  /** Co ile klatek wstrzykiwać rollback (0 = nigdy). Wynik MUSI być identyczny. */
  const rollbackEvery = arg('rollback-every', 0);

  const { sim } = await loadSim();
  const state = sim.create({ seed, arenaId: arena, chars: [char0, char1] });

  const stream = makeInputStream(seed);
  const history: number[] = [];
  const out: string[] = [];

  for (let f = 0; f < frames; f++) {
    const [i0, i1] = stream(f);
    history.push(i0, i1);
    sim.tick(state, i0, i1);

    if (rollbackEvery > 0 && f > 0 && f % rollbackEvery === 0) {
      // Cofnij o k klatek i zresymuluj z TYMI SAMYMI wejściami.
      const k = 1 + (f % 8);
      const back = Math.min(k, f);
      const snap = ring[(f - back) % ring.length];
      if (snap) {
        sim.restore(state, snap);
        for (let j = f - back + 1; j <= f; j++) {
          sim.tick(state, history[j * 2]!, history[j * 2 + 1]!);
        }
      }
    }

    ring[f % ring.length] = sim.snapshot(state);

    if (f % CHECKSUM_INTERVAL === 0) out.push(`${f} ${sim.checksum(state)}`);
  }

  out.push(`final ${sim.checksum(state)}`);
  process.stdout.write(out.join('\n') + '\n');
}

main().catch((err: Error) => {
  process.stderr.write(err.message + '\n');
  process.exit(2);
});
