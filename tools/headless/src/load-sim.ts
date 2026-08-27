// Wspólne wczytanie symulacji i contentu dla narzędzi headless.
//
// Pakiety powstają równolegle, więc import jest dynamiczny i kończy się
// czytelnym komunikatem zamiast stosu wywołań. Zasada z aa/docs/06-DIAGNOSTYKA.md:
// „czarny ekran ma kilka przyczyn" — narzędzie ma powiedzieć KTÓRA.

import type { SimApi, SimState, MatchConfig } from '@xeno/proto';

export type LoadedSim = { sim: SimApi; content: ArrayBuffer };

export async function loadSim(): Promise<LoadedSim> {
  let sim: SimApi;
  try {
    const mod = (await import('@xeno/sim')) as unknown as { createSim?: () => SimApi } & Partial<SimApi>;
    sim = typeof mod.createSim === 'function' ? mod.createSim() : (mod as SimApi);
    if (typeof sim.tick !== 'function') throw new Error('brak tick()');
  } catch (err) {
    throw new Error(
      `Nie udało się wczytać @xeno/sim (${(err as Error).message}).\n` +
        'Pakiet packages/sim jeszcze nie eksportuje implementacji SimApi.',
    );
  }

  let content: ArrayBuffer;
  try {
    const mod = (await import('@xeno/content')) as unknown as {
      loadAll?: () => unknown;
      compile?: (defs: unknown) => ArrayBuffer;
      buildDefault?: () => ArrayBuffer;
    };
    if (typeof mod.buildDefault === 'function') {
      content = mod.buildDefault();
    } else if (typeof mod.loadAll === 'function' && typeof mod.compile === 'function') {
      content = mod.compile(mod.loadAll());
    } else {
      throw new Error('brak buildDefault() ani loadAll()+compile()');
    }
  } catch (err) {
    throw new Error(
      `Nie udało się wczytać @xeno/content (${(err as Error).message}).\n` +
        'Pakiet packages/content jeszcze nie eksportuje skompilowanego bufora.',
    );
  }

  sim.init(content);
  return { sim, content };
}

export type { SimApi, SimState, MatchConfig };
