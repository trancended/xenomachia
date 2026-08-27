// RUCH WTÓRNY — cztery zjawiska z 05-RENDER §3, po kolei i osobno.
//
// Ta warstwa jest CZYSTO KOSMETYCZNA i właśnie dlatego wymaga testu: nic jej
// nie pilnuje. Hitboxy idą z symulacji, poza z contentu — gdyby `secondary.ts`
// liczyło bzdury, `npm test` byłby zielony, fuzz nie znalazłby rozjazdu,
// a widać by to było dopiero na zrzucie, i to tylko wtedy, gdyby ktoś wiedział,
// czego szukać.
//
// Wszystkie testy trzymają się jednej zasady: MIERZYMY ZJAWISKO, nie stałą.
// Asercja „BREATH_Q12 === 40" nie sprawdza niczego poza tym, że ktoś przepisał
// liczbę. Asercja „amplituda przy VIT 1.0 jest wyraźnie większa niż przy 0.15,
// a częstość odwrotnie" opisuje to, co spec naprawdę mówi.
//
// Plik nie dotyka pixi.js — cała warstwa to matematyka nad `Float32Array`.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Secondary,
  breathWeights,
  chainLag,
  DRIFT_RHO,
  MAX_OFFSET_Q12,
  type SecondaryFrame,
} from '../src/secondary.ts';
import { chain, humanoid } from './helpers.ts';

const DT = 1 / 60;

/** Klatka wejściowa o wszystkim wyzerowanym — testy zmieniają tylko to, co badają. */
function frameOf(skel: { count: number; bind: Float32Array }, over: Partial<SecondaryFrame> = {}): SecondaryFrame {
  return {
    xf: skel.bind,
    velX: 0,
    velY: 0,
    facing: 1,
    vitFrac: 1,
    neutral: false,
    time: 0,
    ...over,
  };
}

/** N kroków po `DT`; `time` idzie z licznika kroków, nie z zegara ściennego. */
function run(sec: Secondary, skel: { count: number; bind: Float32Array }, steps: number, over: Partial<SecondaryFrame> = {}): void {
  for (let i = 0; i < steps; i++) {
    sec.step(DT, frameOf(skel, { time: i * DT, ...over }));
  }
}

/** Skrajne wartości offsetu kości `bone` w oknie `steps` kroków. */
function swing(
  sec: Secondary,
  skel: { count: number; bind: Float32Array },
  bone: number,
  steps: number,
  from: number,
  over: Partial<SecondaryFrame> = {},
): { min: number; max: number; crossings: number } {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let crossings = 0;
  let prev = 0;
  for (let i = 0; i < steps; i++) {
    sec.step(DT, frameOf(skel, { time: (from + i) * DT, ...over }));
    const v = sec.offset[bone] ?? 0;
    if (v < min) min = v;
    if (v > max) max = v;
    if (i > 0 && Math.sign(v) !== Math.sign(prev) && Math.sign(v) !== 0) crossings++;
    prev = v;
  }
  return { min, max, crossings };
}

// ---------------------------------------------------------------------------
// 1. INERCJA — sprężyna per kość
// ---------------------------------------------------------------------------

test('waga inercji rośnie z głębokością łańcucha, a root nie drga wcale', () => {
  const skel = chain(6);
  const lag = chainLag(skel);
  assert.equal(lag[0], 0, 'root ma wagę inercji 0 — jego ruch JEST ruchem postaci');
  for (let i = 1; i < skel.count; i++) {
    assert.ok((lag[i] ?? 0) > (lag[i - 1] ?? 0), `waga nie rośnie na kości ${i}`);
  }
  assert.ok(Math.abs((lag[skel.count - 1] ?? 0) - 1) < 1e-6, 'koniec łańcucha ma wagę 1');
});

test('grawitacja areny opuszcza kończyny, i to tym mocniej, im dalej od roota', () => {
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(2, 1);
  run(sec, skel, 240);

  assert.equal(sec.offset[0], 0, 'root opadł, choć nie ma prawa');
  for (let i = 2; i < skel.count; i++) {
    const a = Math.abs(sec.offset[i - 1] ?? 0);
    const b = Math.abs(sec.offset[i] ?? 0);
    assert.ok(b > a, `kość ${i} opada słabiej niż jej rodzic (${b} vs ${a})`);
  }
});

test('większe G areny opuszcza kończyny mocniej — to jest wektor środowiska, nie stała', () => {
  const skel = chain(5);
  const tip = skel.count - 1;
  const at = (G: number): number => {
    const sec = new Secondary(skel);
    sec.setEnv(G, 1);
    run(sec, skel, 240);
    return Math.abs(sec.offset[tip] ?? 0);
  };
  const lekka = at(0.5);
  const ciezka = at(2.0);
  assert.ok(ciezka > lekka * 1.5, `G = 2.0 dało ${ciezka}, G = 0.5 dało ${lekka}`);
});

test('przyspieszenie roota szarpie kończynami, a stała prędkość NIE', () => {
  const skel = chain(5);
  const tip = skel.count - 1;

  // Stała prędkość: przyspieszenie zero, więc inercja nie ma się od czego odbić.
  const stala = new Secondary(skel);
  stala.setEnv(0, 1);
  for (let i = 0; i < 120; i++) stala.step(DT, frameOf(skel, { velY: 6, time: i * DT }));
  assert.ok(Math.abs(stala.offset[tip] ?? 0) < 1e-3, `stała prędkość odchyliła kończynę o ${stala.offset[tip]}`);

  // Skok prędkości w jednej klatce = duże przyspieszenie.
  const skok = new Secondary(skel);
  skok.setEnv(0, 1);
  skok.step(DT, frameOf(skel, { velY: 0, time: 0 }));
  skok.step(DT, frameOf(skel, { velY: 6, time: DT }));
  skok.step(DT, frameOf(skel, { velY: 6, time: 2 * DT }));
  assert.ok(Math.abs(skok.offset[tip] ?? 0) > 1, `skok prędkości nie ruszył kończyny (${skok.offset[tip]})`);
});

test('przyspieszenie WZDŁUŻ kości nie daje momentu — to nie jest brak reakcji, to geometria', () => {
  // `chain()` kładzie wszystkie kości wzdłuż +X, więc normalna kości to (0, 1).
  // Rzut wektora poziomego na tę normalną jest zerowy: siła ciągnąca kość za
  // jej własny koniec nie ma jak jej obrócić. Ten test istnieje, żeby zero
  // w takim ustawieniu nie zostało kiedyś wzięte za defekt warstwy.
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(0, 1);
  sec.step(DT, frameOf(skel, { velX: 0, time: 0 }));
  sec.step(DT, frameOf(skel, { velX: 40, time: DT }));
  sec.step(DT, frameOf(skel, { velX: 40, time: 2 * DT }));
  for (let i = 0; i < skel.count; i++) {
    assert.ok(Math.abs(sec.offset[i] ?? 0) < 1e-6, `kość ${i} obróciła się od siły wzdłuż własnej osi`);
  }
});

test('pierwsza klatka nie strzela kończynami — nie ma z czego policzyć przyspieszenia', () => {
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(0, 1);
  // Wejście do meczu z niezerową prędkością: gdyby `lastVel` startowało od zera,
  // pierwsza klatka zobaczyłaby przyspieszenie 6 / dt = 360 u/s².
  sec.step(DT, frameOf(skel, { velX: 6 }));
  for (let i = 0; i < skel.count; i++) {
    assert.ok(Math.abs(sec.offset[i] ?? 0) < 1e-6, `kość ${i} drgnęła na pierwszej klatce`);
  }
});

// ---------------------------------------------------------------------------
// 2. ODDECH
// ---------------------------------------------------------------------------

test('oddech: przy niskim VIT amplituda MALEJE, a częstość ROŚNIE — postać dyszy', () => {
  const skel = humanoid();
  // Kość o największej wadze oddechu, czyli najpłytsza — tors.
  const bone = 1;
  const measure = (vit: number): { amp: number; crossings: number } => {
    const sec = new Secondary(skel);
    sec.setEnv(0, 1); // G = 0: izolujemy oddech od opadania pod grawitacją
    run(sec, skel, 90, { neutral: true, vitFrac: vit }); // rozgrzanie bramki
    const s = swing(sec, skel, bone, 600, 90, { neutral: true, vitFrac: vit });
    return { amp: s.max - s.min, crossings: s.crossings };
  };

  const pelny = measure(1.0);
  const ranny = measure(0.15);

  assert.ok(pelny.amp > ranny.amp * 1.8, `amplituda: pełny VIT ${pelny.amp}, ranny ${ranny.amp}`);
  assert.ok(
    ranny.crossings > pelny.crossings,
    `częstość: ranny ${ranny.crossings} przejść przez zero, pełny ${pelny.crossings}`,
  );
});

test('oddech chodzi TYLKO w stanach neutralnych i wchodzi bez skoku', () => {
  const skel = humanoid();
  const bone = 1;
  const sec = new Secondary(skel);
  sec.setEnv(0, 1);

  // W walce (nie-neutralnie) warstwa oddechu ma być niema.
  const walka = swing(sec, skel, bone, 600, 0, { neutral: false });
  assert.ok(Math.abs(walka.max - walka.min) < 1e-3, `oddech w walce: rozpiętość ${walka.max - walka.min}`);

  // Pierwsza klatka po wejściu w stan neutralny NIE MOŻE być skokiem —
  // bramka rusza od zera i dochodzi wykładniczo.
  sec.step(DT, frameOf(skel, { neutral: true, time: 100 * DT }));
  assert.ok(Math.abs(sec.offset[bone] ?? 0) < 1, `wejście w oddech skoczyło o ${sec.offset[bone]}`);

  const neutralnie = swing(sec, skel, bone, 600, 101, { neutral: true });
  assert.ok(neutralnie.max - neutralnie.min > 5, `oddech nie ruszył w stanie neutralnym`);
});

test('nogi nie oddychają — postać nie unosi się przy wdechu', () => {
  const skel = humanoid();
  const legs = [skel.names.indexOf('l_leg'), skel.names.indexOf('r_leg')];
  const torso = skel.names.indexOf('chest');
  const sec = new Secondary(skel, { boneNames: skel.names });
  sec.setEnv(0, 1);
  run(sec, skel, 120, { neutral: true });

  const s = (i: number): number => {
    const w = swing(sec, skel, i, 300, 120, { neutral: true });
    return w.max - w.min;
  };
  const tors = s(torso);
  assert.ok(tors > 5, 'tors w ogóle nie oddycha — test nie ma czego porównywać');
  for (const leg of legs) {
    assert.equal(s(leg), 0, `noga ${leg} oddycha (rozpiętość ${s(leg)})`);
  }
});

test('wagi oddechu z NAZW: tors > szyja > głowa, noga i root zero', () => {
  const skel = humanoid();
  const w = breathWeights(skel, ['root', 'chest', 'head', 'l_arm_a', 'l_arm_b', 'r_arm_a', 'r_arm_b', 'l_leg', 'r_leg']);
  assert.equal(w[0], 0, 'root oddycha');
  assert.equal(w[1], 1, 'tors nie ma pełnej wagi');
  assert.ok((w[2] ?? 0) > 0 && (w[2] ?? 0) < (w[1] ?? 0), 'głowa oddycha tak samo jak tors');
  assert.equal(w[7], 0, 'lewa noga oddycha');
  assert.equal(w[8], 0, 'prawa noga oddycha');
});

test('BEZ nazw kości heurystyka z głębokości NIE odróżnia nóg od torsu — i tak jest opisana', () => {
  // Kontrola uczciwości dokumentacji: ścieżka awaryjna ma udokumentowane
  // ograniczenie i test pilnuje, żeby opis nie rozjechał się z kodem w drugą
  // stronę (ktoś „naprawia" komentarz zamiast kodu).
  const skel = humanoid();
  const sec = new Secondary(skel); // bez `boneNames`
  sec.setEnv(0, 1);
  run(sec, skel, 120, { neutral: true });
  const leg = skel.names.indexOf('l_leg');
  const rozpietosc = (i: number): number => {
    const s = swing(sec, skel, i, 300, 120, { neutral: true });
    return s.max - s.min;
  };
  assert.ok(rozpietosc(leg) > 0, 'ścieżka awaryjna przestała oddychać nogami — zaktualizuj komentarz w secondary.ts');
});

// ---------------------------------------------------------------------------
// 3. REAKCJA NA TRAFIENIE
// ---------------------------------------------------------------------------

test('impuls trafia w PRĘDKOŚĆ sprężyn, nie w położenie — kończyna szarpie, nie teleportuje się', () => {
  const skel = chain(5);
  const tip = skel.count - 1;
  const sec = new Secondary(skel);
  sec.setEnv(0, 1);
  run(sec, skel, 2);

  sec.impulse(0, -1, 1, 1);
  const hist: number[] = [];
  for (let i = 0; i < 24; i++) {
    sec.step(DT, frameOf(skel, { time: (3 + i) * DT }));
    hist.push(Math.abs(sec.offset[tip] ?? 0));
  }

  // Impuls w POŁOŻENIE dałby maksimum na klatce impulsu i potem już tylko
  // opadanie. Impuls w PRĘDKOŚĆ musi wychylenie dopiero zbudować, więc
  // maksimum leży kilka klatek dalej i pierwsza klatka jest jego ułamkiem.
  let szczytIdx = 0;
  for (let i = 1; i < hist.length; i++) if ((hist[i] ?? 0) > (hist[szczytIdx] ?? 0)) szczytIdx = i;
  assert.ok(szczytIdx >= 2, `szczyt wypadł na klatce ${szczytIdx} — to jest impuls w położenie`);
  assert.ok(
    (hist[0] ?? 0) < (hist[szczytIdx] ?? 0) * 0.6,
    `pierwsza klatka ${hist[0]} to już ${((hist[0] ?? 0) / (hist[szczytIdx] ?? 1)) * 100}% szczytu`,
  );
});

test('impuls odbija się w X razem z kierunkiem patrzenia', () => {
  const skel = chain(4);
  const tip = skel.count - 1;
  const push = (facing: number): number => {
    const sec = new Secondary(skel);
    sec.setEnv(0, 1);
    run(sec, skel, 2);
    sec.impulse(1, 0, 1, facing);
    for (let i = 0; i < 10; i++) sec.step(DT, frameOf(skel, { facing, time: (3 + i) * DT }));
    return sec.offset[tip] ?? 0;
  };
  // Kość łańcucha leży wzdłuż +X (cos = 1, sin = 0), więc moment z wektora
  // czysto poziomego jest zerowy w obu przypadkach — mierzymy na kości
  // obróconej, żeby test w ogóle coś znaczył.
  const obrocony = humanoid();
  const arm = obrocony.names.indexOf('l_arm_a');
  const pushArm = (facing: number): number => {
    const sec = new Secondary(obrocony);
    sec.setEnv(0, 1);
    run(sec, obrocony, 2);
    sec.impulse(1, 0, 1, facing);
    for (let i = 0; i < 10; i++) sec.step(DT, frameOf(obrocony, { facing, time: (3 + i) * DT }));
    return sec.offset[arm] ?? 0;
  };
  void push;
  const wPrawo = pushArm(1);
  const wLewo = pushArm(-1);
  assert.ok(Math.abs(wPrawo) > 1e-3, 'impuls poziomy nie ruszył ramienia w ogóle');
  assert.ok(wPrawo * wLewo < 0, `odbicie facing nie zmieniło znaku (${wPrawo} vs ${wLewo})`);
  assert.ok(Math.abs(Math.abs(wPrawo) - Math.abs(wLewo)) < Math.abs(wPrawo) * 1e-6, 'odbicie nie jest symetryczne');
});

test('impuls o zerowej długości i zerowej sile nic nie robi', () => {
  const skel = chain(4);
  const sec = new Secondary(skel);
  sec.setEnv(0, 1);
  run(sec, skel, 2);
  sec.impulse(0, 0, 1, 1);
  sec.impulse(1, 1, 0, 1);
  run(sec, skel, 10);
  for (let i = 0; i < skel.count; i++) assert.ok(Math.abs(sec.offset[i] ?? 0) < 1e-6, `kość ${i} drgnęła`);
});

test('nawet seria impulsów nie wyprowadza kończyny poza twardy limit', () => {
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(3, 3);
  for (let i = 0; i < 400; i++) {
    sec.impulse(Math.sin(i), Math.cos(i), 1, 1);
    sec.step(DT, frameOf(skel, { neutral: true, velX: Math.sin(i) * 20, time: i * DT }));
    for (let b = 0; b < skel.count; b++) {
      const v = sec.offset[b] ?? 0;
      assert.ok(Number.isFinite(v), `kość ${b} ma ${v}`);
      assert.ok(Math.abs(v) <= MAX_OFFSET_Q12 + 1e-6, `kość ${b} wyszła poza limit: ${v}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. DRYF PRZY ρ > 2.0
// ---------------------------------------------------------------------------

/** Ile kroków do osiągnięcia 90 % wartości docelowej — miara „płynięcia". */
function settleSteps(rho: number): number {
  const skel = chain(5);
  const tip = skel.count - 1;
  const sec = new Secondary(skel);
  sec.setEnv(2, rho);
  const cel = (() => {
    const s2 = new Secondary(skel);
    s2.setEnv(2, rho);
    run(s2, skel, 600);
    return Math.abs(s2.offset[tip] ?? 0);
  })();
  for (let i = 0; i < 600; i++) {
    sec.step(DT, frameOf(skel, { time: i * DT }));
    if (Math.abs(sec.offset[tip] ?? 0) >= cel * 0.9) return i;
  }
  return 600;
}

test('próg dryfu leży dokładnie na ρ = 2.0 — poniżej nic się nie zmienia', () => {
  const rzadka = settleSteps(1.0);
  const naProgu = settleSteps(DRIFT_RHO);
  assert.equal(rzadka, naProgu, `ρ = 1.0 dało ${rzadka} kroków, ρ = ${DRIFT_RHO} dało ${naProgu}`);
});

test('powyżej ρ = 2.0 kończyny PŁYNĄ — dochodzą do pozy wyraźnie później', () => {
  const rzadka = settleSteps(1.0);
  const gesta = settleSteps(3.2);
  assert.ok(gesta > rzadka * 1.3, `ρ = 1.0: ${rzadka} kroków, ρ = 3.2: ${gesta} kroków`);
});

test('dryf nasyca się — ρ = 10 nie jest bardziej dryfem niż ρ = 3.2', () => {
  assert.equal(settleSteps(3.2), settleSteps(10));
});

// ---------------------------------------------------------------------------
// Kontrakt warstwy
// ---------------------------------------------------------------------------

test('dt = 0 ZATRZYMUJE warstwę, a nie zeruje jej — inaczej rollback dawałby strzał pozy', () => {
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(2, 1);
  run(sec, skel, 120);
  const przed = Float32Array.from(sec.offset);
  assert.ok(przed.some((v) => Math.abs(v) > 1), 'test nie ma czego pilnować — warstwa i tak stoi na zerze');

  // Po rollbacku klatka symulacji cofa się, `dt` wychodzi ujemne i `view.ts`
  // podaje 0. Nagłówek `view.ts` obiecuje wtedy „warstwy kosmetyczne po prostu
  // stoją tę jedną klatkę". Zerowanie offsetów jest czymś innym niż stanie:
  // to jednoklatkowy powrót do pozy autorowanej i z powrotem.
  sec.step(0, frameOf(skel));
  assert.deepEqual(Array.from(sec.offset), Array.from(przed), 'dt = 0 zmieniło wyjście warstwy');

  sec.step(-1, frameOf(skel));
  assert.deepEqual(Array.from(sec.offset), Array.from(przed), 'ujemne dt zmieniło wyjście warstwy');
});

test('strength = 0 (tryb czytelności) wycisza warstwę do zera i tam ją trzyma', () => {
  const skel = chain(5);
  const sec = new Secondary(skel, { strength: 0 });
  sec.setEnv(3, 3);
  sec.impulse(1, -1, 1, 1);
  run(sec, skel, 60, { neutral: true });
  for (let i = 0; i < skel.count; i++) assert.equal(sec.offset[i], 0, `kość ${i} rusza się mimo strength = 0`);
});

test('reset() zeruje sprężyny, bramkę oddechu i pamięć prędkości', () => {
  const skel = chain(5);
  const sec = new Secondary(skel);
  sec.setEnv(2, 1);
  sec.impulse(0, -1, 1, 1);
  run(sec, skel, 120, { neutral: true, velX: 5 });
  assert.ok((sec.offset[skel.count - 1] ?? 0) !== 0);

  sec.reset();
  for (let i = 0; i < skel.count; i++) assert.equal(sec.offset[i], 0);

  // Po resecie warstwa musi zachowywać się DOKŁADNIE jak świeżo zbudowana —
  // to jest mocniejsze niż „offsety są zerowe", bo łapie także niewyzerowaną
  // pamięć prędkości i niewyzerowaną bramkę oddechu.
  const swieza = new Secondary(skel);
  swieza.setEnv(2, 1);
  for (let i = 0; i < 30; i++) {
    const f = frameOf(skel, { velX: 9, neutral: true, time: i * DT });
    sec.step(DT, f);
    swieza.step(DT, frameOf(skel, { velX: 9, neutral: true, time: i * DT }));
  }
  assert.deepEqual(Array.from(sec.offset), Array.from(swieza.offset), 'po resecie warstwa pamięta poprzedni mecz');
});

test('ta sama sekwencja wejść daje TEN SAM wynik co do bitu', () => {
  const skel = humanoid();
  const przebieg = (): Float32Array => {
    const sec = new Secondary(skel);
    sec.setEnv(1.6, 2.4);
    for (let i = 0; i < 200; i++) {
      if (i % 37 === 0) sec.impulse(Math.sin(i), Math.cos(i), 0.8, i % 2 === 0 ? 1 : -1);
      sec.step(DT, frameOf(skel, { neutral: i % 5 !== 0, velX: Math.sin(i * 0.1) * 4, vitFrac: 0.6, time: i * DT }));
    }
    return Float32Array.from(sec.offset);
  };
  assert.deepEqual(Array.from(przebieg()), Array.from(przebieg()));
});

test('applyTo DODAJE do pozy i nie wychodzi poza krótszą tablicę', () => {
  const skel = chain(4);
  const sec = new Secondary(skel);
  sec.setEnv(2, 1);
  run(sec, skel, 60);

  const local = new Float32Array([100, 200, 300, 400]);
  const kopia = Float32Array.from(local);
  sec.applyTo(local);
  for (let i = 0; i < 4; i++) {
    // Wynik siedzi w `Float32Array`, więc porównanie musi być na tej samej
    // precyzji, w jakiej pojedzie na GPU — nie na podwójnej.
    const oczek = Math.fround((kopia[i] ?? 0) + (sec.offset[i] ?? 0));
    assert.equal(local[i], oczek, `kość ${i}`);
  }

  const krotsza = new Float32Array([1, 2]);
  sec.applyTo(krotsza);
  assert.equal(krotsza.length, 2, 'applyTo nie ma prawa zmieniać długości');
});

test('warstwa nie alokuje w pętli klatki — `offset` jest tym samym buforem', () => {
  const skel = humanoid();
  const sec = new Secondary(skel);
  sec.setEnv(1, 1);
  const buf = sec.offset;
  run(sec, skel, 50, { neutral: true });
  assert.equal(sec.offset, buf, 'warstwa podmieniła bufor wyjściowy');
});

test('szkielet bez łańcucha (same korzenie) nie dzieli przez zero', () => {
  const skel = chain(1);
  const sec = new Secondary(skel);
  sec.setEnv(2, 3);
  sec.impulse(1, 1, 1, 1);
  run(sec, skel, 30, { neutral: true });
  assert.ok(Number.isFinite(sec.offset[0] ?? 0));
});
