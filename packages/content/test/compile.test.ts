// Kompilacja → bufor: pola dopisane do kontraktu 2026-08-13.
//
// Test round-trip jest tu ważniejszy niż w zwykłym kodzie: między plikiem JSON
// a symulacją nie ma żadnej warstwy typów — jest offset w Int32Array. Literówka
// w indeksie pola nie daje błędu kompilacji, daje ruch, który jest nietykalny
// przez −1 klatek. Dlatego czytamy bufor DOKŁADNIE tak, jak czyta go `sim`:
// funkcjami odczytu z `@xeno/proto`, nigdy własnym liczeniem offsetów.

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  CH_PUSH_H,
  HX_H,
  HX_SEGMENT,
  HX_W,
  HX_X,
  HX_Y,
  InvulnKind,
  MOVE_RECORD_SIZE,
  MV_ARMOR_END,
  MV_ARMOR_HITS,
  MV_ARMOR_START,
  MV_DIRECTION,
  MV_ENV_SENSITIVE,
  MV_INVULN_END,
  MV_INVULN_KIND,
  MV_INVULN_START,
  MV_STARTUP,
  MoveEnvBit,
  MovePropBit,
  MV_PROPERTIES,
  charHurtboxCount,
  charHurtboxOffset,
  charOffset,
  findCharIndex,
  moveOffset,
} from '@xeno/proto';

import {
  collectIssues,
  compileDetailed,
  fromQ,
  loadAll,
  moveDuration,
  type ContentSource,
  type SourceCharacter,
} from '../src/index.ts';
import { minimalSource } from './fixture.ts';

// ---------------------------------------------------------------------------
// Pomocnicze — odczyt ruchu po nazwie postaci i identyfikatorze ruchu
// ---------------------------------------------------------------------------

type Reader = { words: Int32Array; charOff: number; moveIndex: ReadonlyMap<string, number> };

function readerFor(src: ContentSource, charName: string): Reader {
  const compiled = compileDetailed(src);
  const meta = compiled.characters.find((c) => c.name === charName);
  assert.ok(meta !== undefined, `brak postaci ${charName} w metadanych`);
  const ci = findCharIndex(compiled.words, meta.id);
  assert.notEqual(ci, -1, `postać ${charName} nie znaleziona w buforze`);
  const moveIndex = new Map<string, number>();
  meta.moves.forEach((m, i) => moveIndex.set(m.id, i));
  return { words: compiled.words, charOff: charOffset(compiled.words, ci), moveIndex };
}

/** Pola jednego ruchu — czytane przez offsety z kontraktu. */
function move(r: Reader, id: string): Record<string, number> {
  const i = r.moveIndex.get(id);
  assert.ok(i !== undefined, `brak ruchu ${id}`);
  const off = moveOffset(r.words, r.charOff, i);
  const at = (field: number): number => r.words[off + field] ?? 0;
  return {
    startup: at(MV_STARTUP),
    direction: at(MV_DIRECTION),
    properties: at(MV_PROPERTIES),
    invulnStart: at(MV_INVULN_START),
    invulnEnd: at(MV_INVULN_END),
    invulnKind: at(MV_INVULN_KIND),
    armorHits: at(MV_ARMOR_HITS),
    armorStart: at(MV_ARMOR_START),
    armorEnd: at(MV_ARMOR_END),
    envSensitive: at(MV_ENV_SENSITIVE),
  };
}

function charOf(src: ContentSource): SourceCharacter {
  const first = src.characters[0];
  assert.ok(first !== undefined, 'fixture bez postaci');
  return first.def;
}

/** Psuje fixture i wymaga dokładnie tego kodu reguły (jak w validate.test.ts). */
function expectCode(code: string, breakIt: (src: ContentSource) => void): void {
  const src = minimalSource();
  breakIt(src);
  const codes = collectIssues(src).map((i) => i.code);
  assert.ok(codes.includes(code), `oczekiwano "${code}", zgłoszono: ${codes.length === 0 ? '(nic)' : codes.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Round-trip: okna invuln / armor i maska środowiskowa per ruch
// ---------------------------------------------------------------------------

describe('round-trip: okna invuln (MV_INVULN_START/END/KIND)', () => {
  const r = readerFor(loadAll(), 'TZAR-EKH');

  it('Chitin Snap 623H — i1–7 invuln z GDD §8.2', () => {
    const m = move(r, '623H');
    assert.equal(m.invulnStart, 1, 'okno jest 1-indeksowane: i1 = pierwsza klatka ruchu');
    assert.equal(m.invulnEnd, 7);
    assert.equal(m.invulnKind, InvulnKind.Strike | InvulnKind.Throw);
    assert.ok(((m.properties ?? 0) & MovePropBit.Invuln) !== 0, 'własność invuln musi towarzyszyć oknu');
  });

  it('Silent Step 214L — i8–14 invuln', () => {
    const m = move(r, '214L');
    assert.equal(m.invulnStart, 8);
    assert.equal(m.invulnEnd, 14);
    assert.equal(m.invulnKind, InvulnKind.Full);
  });

  it('Blade Guard 214M — i3–14 parry (invuln na uderzenia)', () => {
    const m = move(r, '214M');
    assert.equal(m.invulnStart, 3);
    assert.equal(m.invulnEnd, 14);
    assert.equal(m.invulnKind, InvulnKind.Strike);
  });

  it('ruch bez nietykalności ma MV_INVULN_START = 0 (kontrakt: 0 znaczy brak)', () => {
    const m = move(r, '5H');
    assert.equal(m.invulnStart, 0);
    assert.equal(m.invulnEnd, 0);
    assert.equal(m.invulnKind, 0);
    assert.equal((m.properties ?? 0) & MovePropBit.Invuln, 0);
  });
});

describe('round-trip: armor (MV_ARMOR_HITS/START/END)', () => {
  const r = readerFor(loadAll(), "VOR'KAL");

  it('Mass Driver 41236+Grab — armor na command grabie (GDD §5.2)', () => {
    const m = move(r, '41236Grab');
    assert.equal(m.armorHits, 1);
    assert.equal(m.armorStart, 3);
    assert.equal(m.armorEnd, 9);
    assert.ok(((m.properties ?? 0) & MovePropBit.Armor) !== 0);
  });

  it('ruch bez armoru ma MV_ARMOR_HITS = 0', () => {
    const m = move(r, '5L');
    assert.equal(m.armorHits, 0);
    assert.equal(m.armorStart, 0);
    assert.equal(m.armorEnd, 0);
  });

  it('fixture: okno armoru wraca z bufora bez przeliczania klatek', () => {
    const f = readerFor(minimalSource(), 'TEST-ONE');
    const m = move(f, '6H');
    assert.equal(m.armorHits, 1);
    assert.equal(m.armorStart, 4);
    assert.equal(m.armorEnd, 18);
  });
});

describe('round-trip: czułość środowiskowa per ruch (MV_ENV_SENSITIVE)', () => {
  it("TZAR-EKH: 5H ma range, Chitin Snap ma invulnFrames — trzy pozycje z GDD §8.2", () => {
    const r = readerFor(loadAll(), 'TZAR-EKH');
    assert.equal(move(r, '5H').envSensitive, MoveEnvBit.Range);
    assert.equal(move(r, '623H').envSensitive, MoveEnvBit.InvulnFrames);
    assert.equal(move(r, '5L').envSensitive, 0, 'ruch bez deklaracji nie skaluje się wcale');
  });

  it("VOR'KAL: range na Mass Driverze (dawne move:massDriver.range)", () => {
    const r = readerFor(loadAll(), "VOR'KAL");
    assert.equal(move(r, '41236Grab').envSensitive, MoveEnvBit.Range);
  });

  it('kilka bitów naraz składa się sumą bitową', () => {
    const src = minimalSource();
    const m = charOf(src).moves[1];
    assert.ok(m !== undefined);
    m.envSensitive = ['range', 'damage', 'knockback'];
    const r = readerFor(src, 'TEST-ONE');
    assert.equal(move(r, '6H').envSensitive, MoveEnvBit.Range | MoveEnvBit.Damage | MoveEnvBit.Knockback);
  });
});

// ---------------------------------------------------------------------------
// Round-trip: DOMYŚLNY zestaw hurtboxów (CH_HURTBOX_OFF / CH_HURTBOX_COUNT)
// ---------------------------------------------------------------------------

type BoxOut = { x: number; y: number; w: number; h: number; segment: number };

/**
 * Odczyt zestawu domyślnego dokładnie tą ścieżką, którą pójdzie `sim`.
 *
 * Od 2026-08-25 offset idzie przez `charHurtboxOffset()` / `charHurtboxCount()`
 * z kontraktu. Wcześniej ta funkcja liczyła go RĘCZNIE, bo pary helperów po
 * prostu nie było — i wtedy test „bufor oddaje ten sam zestaw co plik" dowodził
 * mniej, niż się wydawało: sprawdzał zgodność z arytmetyką PRZEPISANĄ TUTAJ,
 * a nie z tą, której użyje symulacja. Test round-tripu ma chodzić tą samą
 * ścieżką co czytelnik, inaczej mija się z celem.
 */
function defaultHurtboxes(words: Int32Array, charOff: number): BoxOut[] {
  const count = charHurtboxCount(words, charOff);
  const out: BoxOut[] = [];
  for (let i = 0; i < count; i++) {
    const at = charHurtboxOffset(words, charOff, i);
    out.push({
      x: fromQ(words[at + HX_X] ?? 0),
      y: fromQ(words[at + HX_Y] ?? 0),
      w: fromQ(words[at + HX_W] ?? 0),
      h: fromQ(words[at + HX_H] ?? 0),
      segment: words[at + HX_SEGMENT] ?? -1,
    });
  }
  return out;
}

describe('round-trip: domyślne hurtboxy (CH_HURTBOX_OFF/COUNT)', () => {
  for (const name of ['TZAR-EKH', "VOR'KAL"] as const) {
    it(`${name}: bufor oddaje ten sam zestaw co plik, w tej samej KOLEJNOŚCI`, () => {
      const src = loadAll();
      const def = src.characters.find((c) => c.def.name === name)?.def;
      assert.ok(def !== undefined, `brak postaci ${name}`);
      const r = readerFor(src, name);
      const boxes = defaultHurtboxes(r.words, r.charOff);

      assert.equal(boxes.length, def.hurtboxes.length, 'CH_HURTBOX_COUNT nie zgadza się z plikiem');
      assert.ok(boxes.length > 0, 'zestaw domyślny nie może być pusty — to cały powód istnienia pola');

      def.hurtboxes.forEach((want, i) => {
        const got = boxes[i];
        assert.ok(got !== undefined);
        // Q16.16 obcina w stronę zera, więc porównujemy z tolerancją jednego kroku.
        for (const k of ['x', 'y', 'w', 'h'] as const) {
          assert.ok(
            Math.abs(got[k] - want[k]) < 1 / 65536,
            `${name} hurtbox[${i}].${k}: bufor ${got[k]}, plik ${want[k]}`,
          );
        }
        // Segment jest INDEKSEM, nie nazwą — to jest ta zamiana, której literówka
        // w kompilatorze nie daje błędu typów, tylko cichy Rend w złą część ciała.
        assert.equal(
          got.segment,
          def.segments.findIndex((sg) => sg.id === want.segment),
          `${name} hurtbox[${i}]: segment "${want.segment}" wskazuje na zły indeks`,
        );
        assert.notEqual(got.segment, -1, 'segment nierozwiązany');
      });
    });

    it(`${name}: sylwetka nie ma dziury — pasy pokrywają ciało od podłogi w górę`, () => {
      const src = loadAll();
      const r = readerFor(src, name);
      const pushH = fromQ(r.words[r.charOff + CH_PUSH_H] ?? 0);
      // Dziura między pudełkami to pas wysokości, na którym atak PRZELATUJE
      // przez stojącego przeciwnika. Nic tego nie zgłosi — po prostu ciosy
      // czasem nie wychodzą. Dlatego liczymy sumę przedziałów pionowych.
      // Krok Q16.16 — pudełka wracają z bufora obcięte w stronę zera, więc
      // „dokładnie na podłodze" znaczy „w granicach jednego kroku stałoprzecinkowego".
      const eps = 1 / 65536;
      const spans = defaultHurtboxes(r.words, r.charOff)
        .map((b) => [b.y - b.h / 2, b.y + b.h / 2] as const)
        .sort((a, b) => a[0] - b[0]);
      const first = spans[0];
      assert.ok(first !== undefined);
      let top = first[0];
      let reach = first[1];
      for (const [lo, hi] of spans) {
        assert.ok(lo <= reach + eps, `dziura w sylwetce: pas kończy się na ${reach}, następny zaczyna ${lo}`);
        if (hi > reach) reach = hi;
      }
      assert.ok(Math.abs(reach) < eps, `najniższy hurtbox musi siedzieć na podłodze, siedzi na ${reach}`);
      // Pushbox jest wyższy od ciała (czułki, rogi) — ale nie o połowę.
      assert.ok(-top > pushH * 0.8, `sylwetka sięga ${-top} u przy pushboxie ${pushH} u — za nisko`);
      assert.ok(-top <= pushH, `hurtbox wystaje ponad pushbox: ${-top} u > ${pushH} u`);
    });
  }

  it('zmiana domyślnego hurtboxa zmienia hash symulacji (to NIE jest pole kosmetyczne)', () => {
    const before = compileDetailed(loadAll()).hashSim;
    const src = loadAll();
    const tzar = src.characters.find((c) => c.def.name === 'TZAR-EKH');
    assert.ok(tzar !== undefined);
    const hx = tzar.def.hurtboxes[0];
    assert.ok(hx !== undefined);
    hx.h += 0.1;
    assert.notEqual(compileDetailed(src).hashSim, before);
  });
});

describe('rekord ruchu i determinizm kompilacji', () => {
  it('rekord ruchu ma rozmiar z kontraktu (34 słowa po zmianie z 2026-08-13)', () => {
    assert.equal(MOVE_RECORD_SIZE, 34);
  });

  it('dwie kompilacje tego samego contentu dają identyczny bufor i hashe', () => {
    const a = compileDetailed(loadAll());
    const b = compileDetailed(loadAll());
    assert.deepEqual([...a.words], [...b.words]);
    assert.equal(a.hashSim, b.hashSim);
    assert.equal(a.hashAll, b.hashAll);
  });

  it('zmiana okna invuln zmienia hash symulacji (to NIE jest pole kosmetyczne)', () => {
    const before = compileDetailed(loadAll()).hashSim;
    const src = loadAll();
    const tzar = src.characters.find((c) => c.def.name === 'TZAR-EKH');
    assert.ok(tzar !== undefined);
    const snap = tzar.def.moves.find((m) => m.id === '623H');
    assert.ok(snap?.invuln !== undefined);
    snap.invuln.frames = [1, 6];
    assert.notEqual(compileDetailed(src).hashSim, before);
  });

  it('sekcja visual NIE rusza hashSim, ale rusza hashAll', () => {
    // Dwa hashe istnieją dokładnie po to: `hashSim` wchodzi do handshake'u meczu,
    // więc gracz z inną paletą areny albo innym shaderem gatunku musi móc zagrać
    // z gracz z domyślną. Gdyby kolor wchodził do hashSim, każda zmiana wyglądu
    // rozjeżdżałaby rozgrywkę sieciową — i nie byłoby po czym tego poznać poza
    // odrzuconym połączeniem.
    const base = compileDetailed(loadAll());
    const src = loadAll();
    const arena = src.arenas.find((a) => a.def.name === 'Slag Foundry');
    assert.ok(arena?.def.visual !== undefined);
    arena.def.visual.seedSalt += 7;
    arena.def.visual.palette = 'null';
    const tzar = src.characters.find((c) => c.def.name === 'TZAR-EKH');
    assert.ok(tzar !== undefined);
    tzar.def.material = 'crystal';

    const after = compileDetailed(src);
    assert.equal(after.hashSim, base.hashSim, 'zmiana wyglądu przesunęła hash symulacji');
    assert.notEqual(after.hashAll, base.hashAll, 'hashAll musi rozróżniać wersje contentu co do bajtu');
  });

  it('poza (render) nie rusza hashSim, choć rusza hashAll', () => {
    const base = compileDetailed(loadAll());
    const src = loadAll();
    const tzar = src.characters.find((c) => c.def.name === 'TZAR-EKH');
    assert.ok(tzar !== undefined);
    const track = Object.values(tzar.def.poses)[0];
    assert.ok(track !== undefined);
    const key = track.keys[0];
    assert.ok(key !== undefined);
    const bone = Object.keys(key.angles)[0];
    assert.ok(bone !== undefined);
    key.angles[bone] = ((key.angles[bone] ?? 0) + 13) & 4095;

    const after = compileDetailed(src);
    assert.equal(after.hashSim, base.hashSim);
    assert.notEqual(after.hashAll, base.hashAll);
  });
});

// ---------------------------------------------------------------------------
// Walidator: okna muszą mieścić się w długości ruchu
// ---------------------------------------------------------------------------

describe('walidacja okien invuln / armor', () => {
  it('okno invuln wychodzi poza długość ruchu', () => {
    expectCode('move.invuln.window', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      // 5L trwa 6 + 2 + 10 = 18 klatek
      assert.equal(moveDuration(m), 18);
      m.properties = ['invuln'];
      m.invuln = { frames: [10, 19], kind: ['strike'] };
    });
  });

  it('okno invuln zaczyna się na klatce 0 — klatki są 1-indeksowane', () => {
    expectCode('move.invuln.window', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.properties = ['invuln'];
      m.invuln = { frames: [0, 7], kind: ['strike'] };
    });
  });

  it('okno armoru wychodzi poza długość ruchu', () => {
    expectCode('move.armor.window', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      // 6H trwa 18 + 3 + 28 = 49 klatek
      assert.equal(moveDuration(m), 49);
      m.armor = { hits: 1, frames: [4, 50] };
    });
  });

  it('okno na granicy długości ruchu jest POPRAWNE (ostatnia klatka włącznie)', () => {
    const src = minimalSource();
    const m = charOf(src).moves[1];
    assert.ok(m !== undefined);
    m.armor = { hits: 1, frames: [1, 49] };
    assert.deepEqual(collectIssues(src), []);
  });

  it('pierwsza klatka okna po ostatniej', () => {
    expectCode('move.armor.window', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.armor = { hits: 1, frames: [18, 4] };
    });
  });

  it('nieznany rodzaj nietykalności', () => {
    expectCode('move.invuln.kind', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.properties = ['invuln'];
      m.invuln = { frames: [1, 5], kind: ['parry'] };
    });
  });

  it('okno bez rodzaju nietykalności', () => {
    expectCode('move.invuln.kind', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.properties = ['invuln'];
      m.invuln = { frames: [1, 5], kind: [] };
    });
  });

  it('armor pochłaniający 0 trafień', () => {
    expectCode('move.armor.hits', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.armor = { hits: 0, frames: [4, 18] };
    });
  });

  it('własność "invuln" bez okna — sama flaga nie mówi KIEDY', () => {
    expectCode('move.invuln.property', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.properties = ['invuln'];
    });
  });

  it('okno armoru bez własności "armor" — symulacja czyta najpierw własność', () => {
    expectCode('move.armor.property', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.properties = ['wallsplatOnCounter'];
    });
  });
});

describe('walidacja czułości środowiskowej', () => {
  it('nieznana własność środowiskowa ruchu', () => {
    expectCode('move.envSensitive', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.envSensitive = ['zasieg'];
    });
  });

  it('czułość "invulnFrames" bez okna invuln nie ma czego skalować', () => {
    expectCode('move.envSensitive.invuln', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.envSensitive = ['invulnFrames'];
    });
  });

  it('zapis "move:5H.range" w masce POSTACI jest odrzucany — należy do ruchu', () => {
    expectCode('char.envSensitive.perMove', (src) => {
      charOf(src).envSensitive = ['dashSpeed', 'move:5H.range'];
    });
  });

  it('statystyka globalna w masce postaci nadal przechodzi', () => {
    const src = minimalSource();
    charOf(src).envSensitive = ['walkSpeed', 'dashSpeed', 'jumpVel', 'airAccel', 'armorHits'];
    assert.deepEqual(collectIssues(src), []);
  });
});
