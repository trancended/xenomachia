// Most między pętlą klatki (imperatywna, 60 Hz) a Svelte (reaktywne).
//
// Świadomie NIE jest to plik `.svelte.ts` z runami: runy nie mają deklaracji
// ambientowych w `node_modules/svelte`, więc `$state` w zwykłym `.ts` nie
// przeszedłby `npm run typecheck` (a typecheck obejmuje `packages/*/src/**/*.ts`).
// Runy zostają tam, gdzie kompiluje je plugin — w komponentach `.svelte`;
// tutaj jest minimalny kontrakt store'a Svelte, który komponent czyta przez `$`.

export type Subscriber<T> = (value: T) => void;
export type Unsubscribe = () => void;

export type ReadableStore<T> = {
  subscribe(run: Subscriber<T>): Unsubscribe;
};

export type Store<T> = ReadableStore<T> & {
  get(): T;
  set(value: T): void;
  /** Podmienia część pól, zachowując tożsamość reszty. */
  patch(part: Partial<T>): void;
};

export function createStore<T extends object>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<Subscriber<T>>();

  return {
    subscribe(run: Subscriber<T>): Unsubscribe {
      subs.add(run);
      run(value); // kontrakt store'a Svelte: wywołanie natychmiast po subskrypcji
      return () => {
        subs.delete(run);
      };
    },
    get(): T {
      return value;
    },
    set(next: T): void {
      value = next;
      for (const run of subs) run(value);
    },
    patch(part: Partial<T>): void {
      value = { ...value, ...part };
      for (const run of subs) run(value);
    },
  };
}
