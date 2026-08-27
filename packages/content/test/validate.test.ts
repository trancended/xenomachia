// Walidator — docs/04-CONTENT.md §6, reguła po regule.
//
// Każdy przypadek psuje w poprawnym fixture DOKŁADNIE JEDNĄ rzecz i sprawdza
// kod reguły, a nie treść komunikatu (komunikaty wolno przepisywać, kody nie).
// Test „walidator coś zgłosił" byłby bezwartościowy: przeszedłby też wtedy,
// gdyby zgłosił zupełnie inną usterkę.

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { AirOption, FractureEffect, MoveAttribute, PoseKey } from '@xeno/proto';

import {
  ContentError,
  checkAll,
  collectIssues,
  validate,
  type ContentSource,
  type SourceArena,
  type SourceCharacter,
  type SourceMove,
} from '../src/index.ts';
import { minimalSource } from './fixture.ts';

function charOf(src: ContentSource): SourceCharacter {
  const first = src.characters[0];
  assert.ok(first !== undefined, 'fixture bez postaci');
  return first.def;
}

function arenaOf(src: ContentSource): SourceArena {
  const first = src.arenas[0];
  assert.ok(first !== undefined, 'fixture bez areny');
  return first.def;
}

/** Psuje fixture i wymaga, żeby wypadł dokładnie ten kod reguły. */
function expectCode(code: string, breakIt: (src: ContentSource) => void): void {
  const src = minimalSource();
  breakIt(src);
  const issues = collectIssues(src);
  const codes = issues.map((i) => i.code);
  assert.ok(
    codes.includes(code),
    `oczekiwano reguły "${code}", a walidator zgłosił: ${codes.length === 0 ? '(nic)' : codes.join(', ')}`,
  );
  assert.throws(() => validate(src), ContentError, 'validate() musi być twardym stopem');
}

describe('fixture i prawdziwy content', () => {
  it('poprawny fixture nie ma ani jednej usterki', () => {
    assert.deepEqual(collectIssues(minimalSource()), []);
  });

  it('content z dysku (TZAR-EKH, VOR\'KAL, 3 areny) przechodzi walidację', () => {
    const issues = checkAll();
    assert.deepEqual(
      issues.map((i) => `${i.code} @ ${i.file} ${i.where} ${i.field}`),
      [],
    );
  });
});

describe('§6 — sourceSegment i segment hurtboxa istnieją w segments', () => {
  it('literówka w sourceSegment ruchu', () => {
    expectCode('move.sourceSegment', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.sourceSegment = 'arrm';
    });
  });

  it('literówka w segmencie hurtboxa', () => {
    expectCode('move.hurt.segment', (src) => {
      const g = charOf(src).moves[0]?.hurtboxOverrides?.[0]?.boxes[0];
      assert.ok(g !== undefined);
      g.segment = 'nie_ma_takiego';
    });
  });

  it('kość wskazuje nieistniejący segment', () => {
    expectCode('char.bone.segment', (src) => {
      const b = charOf(src).bones[1];
      assert.ok(b !== undefined);
      b.segment = 'ogon';
    });
  });
});

describe('§2 — domyślny zestaw hurtboxów', () => {
  it('brak listy: symulacja nie ma czego czytać w bezczynności', () => {
    expectCode('char.hurtboxes.missing', (src) => {
      // `as` bez alternatywy: to jest DOKŁADNIE ten przypadek, którego typ
      // zabrania, a plik JSON z dysku wciąż może przynieść — pole jest wymagane
      // w typie, ale JSON nie ma typów i cała ta reguła istnieje dla niego.
      (charOf(src) as { hurtboxes?: unknown }).hurtboxes = undefined;
    });
  });

  it('pusta lista jest tym samym błędem co brak listy', () => {
    expectCode('char.hurtboxes.missing', (src) => {
      charOf(src).hurtboxes = [];
    });
  });

  it('literówka w segmencie domyślnego hurtboxa', () => {
    expectCode('char.hurtbox.segment', (src) => {
      const hx = charOf(src).hurtboxes[0];
      assert.ok(hx !== undefined);
      hx.segment = 'gloowa';
    });
  });

  it('pudełko o zerowym polu — wygląda jak zdefiniowane, nie da się w nie trafić', () => {
    expectCode('char.hurtbox.area', (src) => {
      const hx = charOf(src).hurtboxes[1];
      assert.ok(hx !== undefined);
      hx.h = 0;
    });
  });

  it('przesunięty przecinek: pudełko dwadzieścia metrów nad postacią', () => {
    expectCode('char.hurtbox.envelope', (src) => {
      const hx = charOf(src).hurtboxes[0];
      assert.ok(hx !== undefined);
      hx.y = -21; // zamiast −2.1 — jedyny błąd, który w tych danych realnie wychodzi
    });
  });

  it('pudełko odsunięte w bok poza sylwetkę', () => {
    expectCode('char.hurtbox.envelope', (src) => {
      const hx = charOf(src).hurtboxes[3];
      assert.ok(hx !== undefined);
      hx.x = 35; // zamiast 0.35
    });
  });

  it('segment, na który nie wskazuje ŻADEN hurtbox, nie przyjmie Rendu nigdy', () => {
    expectCode('char.segment.unreachable', (src) => {
      const ch = charOf(src);
      // „legs" znika z zestawu domyślnego i nie ma go w żadnym nadpisaniu —
      // czyli jego onFracture (walkSpeed-20) jest martwym zapisem.
      ch.hurtboxes = ch.hurtboxes.filter((hx) => hx.segment !== 'legs');
    });
  });

  it('segment wystawiany tylko przez ruch jest POPRAWNY (liczy się suma źródeł)', () => {
    const src = minimalSource();
    const ch = charOf(src);
    // Zestaw domyślny bez „arm"; kończynę wystawia nadpisanie w 5L.
    ch.hurtboxes = ch.hurtboxes.filter((hx) => hx.segment !== 'arm');
    assert.deepEqual(collectIssues(src), []);
  });
});

describe('§6 — klatki hitboxa mieszczą się w oknie aktywnym', () => {
  it('hitbox zaczyna się przed startupem', () => {
    expectCode('move.hitbox.window', (src) => {
      const hb = charOf(src).moves[0]?.hitboxes[0];
      assert.ok(hb !== undefined);
      hb.frames = [3, 7];
    });
  });

  it('hitbox trwa po ostatniej klatce aktywnej', () => {
    expectCode('move.hitbox.window', (src) => {
      const hb = charOf(src).moves[1]?.hitboxes[0];
      assert.ok(hb !== undefined);
      hb.frames = [18, 25];
    });
  });

  it('klatka początkowa po końcowej', () => {
    expectCode('move.hitbox.frames', (src) => {
      const hb = charOf(src).moves[0]?.hitboxes[0];
      assert.ok(hb !== undefined);
      hb.frames = [7, 6];
    });
  });
});

describe('§6 — onBlock zgadza się z frame data', () => {
  it('przepisana z GDD liczba, która nie wynika z blockstunu', () => {
    expectCode('move.onBlock', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.onBlock = -4; // poprawne jest −1
    });
  });

  it('zmiana recovery bez zmiany onBlock też jest sprzecznością', () => {
    expectCode('move.onBlock', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.recovery = 24;
    });
  });

  it('ruch bez hitboxa (install) nie podlega tej regule', () => {
    const src = minimalSource();
    const ch = charOf(src);
    const m = ch.moves[1];
    assert.ok(m !== undefined);
    m.hitboxes = [];
    m.onBlock = 0;
    m.onHit = 0;
    m.attribute = [];
    m.properties = ['install'];
    delete m.armor; // install nie ma armoru — własność i okno idą razem
    assert.deepEqual(collectIssues(src), []);
  });
});

describe('§6 — poseTrack istnieje i pokrywa całą długość ruchu', () => {
  it('ruch wskazuje nieistniejącą ścieżkę pozy', () => {
    expectCode('move.pose.missing', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.poseTrack = 'nie_ma';
    });
  });

  it('poza kończy się przed końcem ruchu — postać by zamarzła', () => {
    expectCode('move.pose.coverage', (src) => {
      const keys = charOf(src).poses['command_heavy']?.keys;
      assert.ok(keys !== undefined);
      const last = keys[keys.length - 1];
      assert.ok(last !== undefined);
      last.f = 30; // ruch trwa 49 klatek
    });
  });

  it('poza nie zaczyna się na klatce 0', () => {
    expectCode('move.pose.coverage', (src) => {
      const first = charOf(src).poses['poke']?.keys[0];
      assert.ok(first !== undefined);
      first.f = 2;
    });
  });

  it('klatki kluczowe nie rosną', () => {
    expectCode('move.pose.key', (src) => {
      const k = charOf(src).poses['poke']?.keys[1];
      assert.ok(k !== undefined);
      k.f = 0;
    });
  });

  it('kąt poza zakresem Q12', () => {
    expectCode('move.pose.angle', (src) => {
      const k = charOf(src).poses['poke']?.keys[0];
      assert.ok(k !== undefined);
      k.angles['torso'] = 4096;
    });
  });

  it('poza rusza kością, której nie ma w rigu', () => {
    expectCode('move.pose.bone', (src) => {
      const k = charOf(src).poses['poke']?.keys[0];
      assert.ok(k !== undefined);
      k.angles['skrzydlo'] = 100;
    });
  });
});

describe('§6 — rig: rodzic istnieje, brak cykli', () => {
  it('kość wskazuje nieistniejącego rodzica', () => {
    expectCode('char.bone.parent', (src) => {
      const b = charOf(src).bones[2];
      assert.ok(b !== undefined);
      b.parent = 'kregoslup';
    });
  });

  it('cykl w rigu — pętla wiesza render', () => {
    expectCode('char.bone.cycle', (src) => {
      const bones = charOf(src).bones;
      const torso = bones[1];
      const arm = bones[2];
      assert.ok(torso !== undefined && arm !== undefined);
      torso.parent = 'arm_a'; // torso → arm_a → torso
    });
  });

  it('rig bez korzenia', () => {
    expectCode('char.bones.root', (src) => {
      const root = charOf(src).bones[0];
      assert.ok(root !== undefined);
      root.parent = 'torso';
    });
  });
});

describe('§6 — Integrity segmentów w rozsądnym przedziale', () => {
  it('za mało segmentów (GDD §4.2 mówi 4–6)', () => {
    expectCode('char.segments.count', (src) => {
      const ch = charOf(src);
      ch.segments = ch.segments.slice(0, 3);
    });
  });

  it('za dużo segmentów', () => {
    expectCode('char.segments.count', (src) => {
      const ch = charOf(src);
      const extra = { id: 'x1', integrity: 100, onFracture: [] };
      ch.segments = [...ch.segments, { ...extra }, { ...extra, id: 'x2' }, { ...extra, id: 'x3' }];
    });
  });

  it('Integrity pojedynczego segmentu poza 90–200', () => {
    expectCode('char.segment.integrity', (src) => {
      const s = charOf(src).segments[0];
      assert.ok(s !== undefined);
      s.integrity = 12;
    });
  });

  it('suma Integrity poza przedziałem', () => {
    expectCode('char.segments.integritySum', (src) => {
      for (const s of charOf(src).segments) s.integrity = 200;
      const ch = charOf(src);
      ch.segments = [
        ...ch.segments,
        { id: 'x1', integrity: 200, onFracture: [] },
        { id: 'x2', integrity: 200, onFracture: [] },
      ];
    });
  });

  it('nieznany efekt fraktury', () => {
    expectCode('char.segment.fracture', (src) => {
      const s = charOf(src).segments[0];
      assert.ok(s !== undefined);
      // rzutowanie świadome: typ `FractureEffect` z kontraktu tego nie dopuszcza,
      // a walidator ma łapać dane, które przyszły z pliku JSON bez typów
      s.onFracture = ['loseEverything' as FractureEffect];
    });
  });
});

describe('§6 — każdy ruch jest osiągalny', () => {
  it('dwa ruchy o identycznym wejściu — drugi nigdy nie wyjdzie', () => {
    expectCode('move.input.shadowed', (src) => {
      const ch = charOf(src);
      const m = ch.moves[1];
      assert.ok(m !== undefined);
      m.input = { motion: 'none', buttons: ['L'], stance: 'ground' };
    });
  });

  it('ten sam kierunek zapisany aliasem i cyfrą to nadal to samo wejście', () => {
    expectCode('move.input.shadowed', (src) => {
      const ch = charOf(src);
      const first = ch.moves[0];
      const second = ch.moves[1];
      assert.ok(first !== undefined && second !== undefined);
      first.input = { motion: 'none', direction: 'fwd', buttons: ['H'], stance: 'ground' };
      first.attribute = [...second.attribute];
      // second ma direction "6" — alias i cyfra muszą się skleić
    });
  });

  it('różny kierunek to RÓŻNE wejście, więc nie ma zasłonięcia', () => {
    const src = minimalSource();
    const ch = charOf(src);
    const m = ch.moves[1];
    assert.ok(m !== undefined);
    m.input = { motion: 'none', direction: '4', buttons: ['L'], stance: 'ground' };
    // 5L (bez kierunku = 5) vs 4L — dwa różne ruchy
    assert.equal(
      collectIssues(src).filter((i) => i.code === 'move.input.shadowed').length,
      0,
    );
  });
});

describe('kierunek jest osobną osią (MV_DIRECTION)', () => {
  it('nieznany kierunek', () => {
    expectCode('move.input.direction', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.input.direction = 'przod';
    });
  });

  it('kierunek dolny razem ze stance crouch to dwa zapisy jednego warunku', () => {
    expectCode('move.input.direction', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.input.direction = '2';
      m.input.stance = 'crouch';
    });
  });

  it('kierunek NIE jest przyciskiem — "fwd" w buttons jest błędem', () => {
    expectCode('move.input.button', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.input.buttons = ['fwd', 'H'];
    });
  });
});

describe('pozostałe reguły spójności', () => {
  it('nieznany motion input', () => {
    expectCode('move.input.motion', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.input.motion = '2369';
    });
  });

  it('frame data nie jest liczbą całkowitą', () => {
    expectCode('move.frames.int', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.startup = 6.5;
    });
  });

  it('proration poza (0, 1]', () => {
    expectCode('move.proration', (src) => {
      const m = charOf(src).moves[0];
      assert.ok(m !== undefined);
      m.proration = 1.4;
    });
  });

  it('zduplikowany identyfikator ruchu', () => {
    expectCode('move.duplicate', (src) => {
      const m = charOf(src).moves[1];
      assert.ok(m !== undefined);
      m.id = '5L';
    });
  });

  it('wektor natywny poza zakresem GDD §5.1', () => {
    expectCode('char.native.range', (src) => {
      charOf(src).native.G = 4.0;
    });
  });

  it('tolerancja = 0 (dzielnik we wzorze A)', () => {
    expectCode('char.tolerance.positive', (src) => {
      charOf(src).tolerance.rho = 0;
    });
  });

  it('defense poza przedziałem z GDD §6', () => {
    expectCode('char.stats.defense', (src) => {
      charOf(src).stats.defense = 1.5;
    });
  });

  it('nieznana statystyka w envSensitive', () => {
    expectCode('char.envSensitive', (src) => {
      charOf(src).envSensitive = ['teleportRange'];
    });
  });

  it('dwie postacie o tym samym charId', () => {
    expectCode('content.charId.duplicate', (src) => {
      const first = src.characters[0];
      assert.ok(first !== undefined);
      src.characters = [first, { file: 'test/char2.json', def: { ...first.def } }];
    });
  });

  it('arena poza zakresem środowiska', () => {
    expectCode('arena.env.range', (src) => {
      arenaOf(src).env.rho = 9.9;
    });
  });

  it('nieznany rodzaj hazardu', () => {
    expectCode('arena.hazard.kind', (src) => {
      arenaOf(src).hazards = [{ kind: 'czarnaDziura' }];
    });
  });

  it('nieznana paleta w sekcji visual', () => {
    expectCode('arena.visual', (src) => {
      const v = arenaOf(src).visual;
      assert.ok(v !== undefined);
      v.palette = 'neon';
    });
  });

  it('zbiór bez areny', () => {
    expectCode('content.empty', (src) => {
      src.arenas = [];
    });
  });
});

// ---------------------------------------------------------------------------
// DOPISANE 2026-08-25 — domknięcie pokrycia (docs/06-KONWENCJE.md §3).
//
// Do tej pory własny przypadek miało 35 z 68 kodów. Reszta to były „kontrole
// typu" i dlatego właśnie zostały na końcu — a to jest odwrócona kolejność:
// reguła spójności (`onBlock` vs frame data) ma szansę wypaść przy pierwszym
// uruchomieniu gry, a kontrola typu odpala się DOKŁADNIE wtedy, gdy ktoś ręcznie
// dopisze pole do JSON-a i nie ma jak tego zauważyć. Kod błędu bez testu jest
// kodem, który może nigdy nie zadziałać i nikt się nie dowie.
//
// Każdy przypadek niżej psuje jedną rzecz i sprawdza jeden kod — tak jak reszta
// pliku. Tam, gdzie reguła jest DWUSTRONNA (okno bez własności / własność bez
// okna), są dwa przypadki, bo to są dwa różne błędy dające ten sam kod.
// ---------------------------------------------------------------------------

/** Ruch z fixture'u po indeksie. `0` = 5L (poke), `1` = 6H (command heavy). */
function moveOf(src: ContentSource, i: number): SourceMove {
  const m = charOf(src).moves[i];
  assert.ok(m !== undefined, `fixture nie ma ruchu [${i}]`);
  return m;
}

/**
 * Zakłada ruchowi okno nietykalności RAZEM z własnością `invuln`.
 *
 * Nie jest to „psucie dwóch rzeczy naraz": kontrakt wymaga obu naraz i reguła
 * `move.invuln.property` jest dokładnie o tym. Testy niżej psują POTEM jedno
 * pole tego okna, a że sam zabieg jest poprawny, dowodzi test kontrolny.
 */
function installInvuln(m: SourceMove, invuln: { frames: [number, number]; kind: string[] }): void {
  m.properties = [...m.properties, 'invuln'];
  m.invuln = invuln;
}

describe('§6 — postać: tożsamość, statystyki, segmenty, rig', () => {
  it('ujemny charId', () => {
    expectCode('char.id', (src) => {
      charOf(src).id = -1;
    });
  });

  it('postać bez nazwy', () => {
    expectCode('char.name', (src) => {
      charOf(src).name = '';
    });
  });

  it('VIT zero — postać martwa, zanim runda się zacznie', () => {
    expectCode('char.stats.vit', (src) => {
      charOf(src).stats.vit = 0;
    });
  });

  it('statystyka ruchu jako łańcuch znaków (JSON nie ma typów)', () => {
    expectCode('char.stats.number', (src) => {
      charOf(src).stats.walk = 'szybko' as unknown as number;
    });
  });

  it('nieznana opcja powietrzna', () => {
    expectCode('char.stats.airOption', (src) => {
      charOf(src).stats.airOptions = ['teleport' as AirOption];
    });
  });

  it('nieznany materiał — shader gatunku, którego render nie ma', () => {
    expectCode('char.material', (src) => {
      charOf(src).material = 'stal' as NonNullable<SourceCharacter['material']>;
    });
  });

  it('stary zapis `move:5L.range` w masce postaci ma osobny kod i instrukcję', () => {
    // Nie „nieznana statystyka": ta forma BYŁA poprawna przed 2026-08-13.
    // Komunikat mówi, do którego ruchu ją przenieść, bo inaczej autor danych
    // dostaje odmowę bez wskazówki i wpisuje „range" globalnie — czyli robi
    // z adaptacji płaski mnożnik, przed którym ostrzega GDD §5.2.
    expectCode('char.envSensitive.perMove', (src) => {
      charOf(src).envSensitive = ['move:5L.range'];
    });
  });

  it('segment bez identyfikatora', () => {
    expectCode('char.segment.id', (src) => {
      const ch = charOf(src);
      ch.segments = [
        ...ch.segments,
        { integrity: 100, onFracture: [] } as unknown as SourceCharacter['segments'][number],
      ];
    });
  });

  it('dwa segmenty o tym samym id — Rend trafiałby w jeden, a psuł drugi', () => {
    expectCode('char.segment.duplicate', (src) => {
      const ch = charOf(src);
      ch.segments = [...ch.segments, { id: 'arm', integrity: 100, onFracture: [] }];
    });
  });

  it('kość bez identyfikatora', () => {
    expectCode('char.bone.id', (src) => {
      const ch = charOf(src);
      ch.bones = [...ch.bones, { id: '', parent: 'root', len: 10, w0: 5, w1: 5, segment: null }];
    });
  });

  it('dwie kości o tym samym id — druga przykrywa pierwszą w rigu', () => {
    expectCode('char.bone.duplicate', (src) => {
      const ch = charOf(src);
      ch.bones = [...ch.bones, { id: 'torso', parent: 'root', len: 10, w0: 5, w1: 5, segment: 'body' }];
    });
  });

  it('ujemna długość kości', () => {
    expectCode('char.bone.size', (src) => {
      const b = charOf(src).bones[1];
      assert.ok(b !== undefined);
      b.len = -1;
    });
  });

  it('rig ponad 32 kości — render trzyma tyle macierzy (05-RENDER §3)', () => {
    expectCode('char.bones.count', (src) => {
      const ch = charOf(src);
      const extra = Array.from({ length: 30 }, (_, i) => ({
        id: `filler_${i}`,
        parent: 'root',
        len: 10,
        w0: 5,
        w1: 5,
        segment: null,
      }));
      ch.bones = [...ch.bones, ...extra]; // 3 + 30 = 33
    });
  });

  it('wymiar hurtboxa jako łańcuch znaków', () => {
    expectCode('char.hurtbox.number', (src) => {
      const hx = charOf(src).hurtboxes[0];
      assert.ok(hx !== undefined);
      hx.x = 'zero' as unknown as number;
    });
  });
});

describe('§6 — arena: wymiary, ściany, hazardy', () => {
  it('ujemny arenaId', () => {
    expectCode('arena.id', (src) => {
      arenaOf(src).id = -1;
    });
  });

  it('arena bez nazwy', () => {
    expectCode('arena.name', (src) => {
      arenaOf(src).name = '';
    });
  });

  it('zerowa szerokość — obie ściany w tym samym miejscu', () => {
    expectCode('arena.width', (src) => {
      arenaOf(src).width = 0;
    });
  });

  it('zerowy sufit — skok kończy się w chwili startu', () => {
    expectCode('arena.ceiling', (src) => {
      arenaOf(src).ceiling = 0;
    });
  });

  it('nieznany rodzaj ścian', () => {
    expectCode('arena.walls', (src) => {
      arenaOf(src).walls = 'miekkie' as SourceArena['walls'];
    });
  });

  it('forceAdaptOne jako łańcuch — „true" z JSON-a jest prawdziwe zawsze', () => {
    // Reguła istnieje przez rzutowanie w JS: `"false"` jest wartością prawdziwą,
    // więc literówka w typie wyłączyłaby całą zasadę Null Chamber (GDD §5.3)
    // w drugą stronę i bez jednego objawu.
    expectCode('arena.forceAdaptOne', (src) => {
      (arenaOf(src) as { forceAdaptOne?: unknown }).forceAdaptOne = 'tak';
    });
  });

  it('położenie hazardu jako łańcuch znaków', () => {
    expectCode('arena.hazard.number', (src) => {
      arenaOf(src).hazards = [{ kind: 'magmaBurst', x: 'szesc' as unknown as number }];
    });
  });

  it('okres hazardu z ułamkiem — tick jest liczbą całkowitą', () => {
    expectCode('arena.hazard.number', (src) => {
      arenaOf(src).hazards = [{ kind: 'magmaBurst', period: 1.5 }];
    });
  });

  it('dwie areny o tym samym arenaId', () => {
    expectCode('content.arenaId.duplicate', (src) => {
      const first = src.arenas[0];
      assert.ok(first !== undefined);
      src.arenas = [first, { file: 'test/arena2.json', def: { ...first.def } }];
    });
  });
});

describe('§6 — ruch: identyfikator, wejście, listy nazw', () => {
  it('ruch bez identyfikatora', () => {
    expectCode('move.id', (src) => {
      const ch = charOf(src);
      const m = moveOf(src, 0);
      ch.moves = [...ch.moves, { ...m, id: '' }];
    });
  });

  it('nieznana własność ruchu', () => {
    expectCode('move.property', (src) => {
      moveOf(src, 0).properties = ['nieznana'];
    });
  });

  it('nieznany atrybut ruchu', () => {
    expectCode('move.attribute', (src) => {
      moveOf(src, 0).attribute = ['wysoki' as MoveAttribute];
    });
  });

  it('nieznany rodzaj cancela', () => {
    expectCode('move.cancel', (src) => {
      moveOf(src, 0).cancels.onHit = ['ultra'];
    });
  });

  it('nieznany stance', () => {
    expectCode('move.input.stance', (src) => {
      moveOf(src, 0).input.stance = 'lezacy' as SourceMove['input']['stance'];
    });
  });

  it('nieznana własność środowiskowa RUCHU', () => {
    expectCode('move.envSensitive', (src) => {
      moveOf(src, 1).envSensitive = ['zasieg'];
    });
  });

  it('czułość „invulnFrames" w ruchu, który nie ma okna nietykalności', () => {
    // Zapis poprawny nazwą, martwy w skutkach: A skalowałoby liczbę klatek,
    // której nie ma. Dokładnie ten rodzaj danych, po którym projektant jest
    // pewien, że coś ustawił.
    expectCode('move.envSensitive.invuln', (src) => {
      moveOf(src, 0).envSensitive = ['invulnFrames'];
    });
  });
});

describe('§6 — ruch: hitboxy i nadpisania hurtboxa', () => {
  it('hitbox o zerowej szerokości', () => {
    expectCode('move.hitbox.number', (src) => {
      const hb = moveOf(src, 0).hitboxes[0];
      assert.ok(hb !== undefined);
      hb.w = 0;
    });
  });

  it('ujemny hitstop', () => {
    expectCode('move.hitbox.stun', (src) => {
      const hb = moveOf(src, 0).hitboxes[0];
      assert.ok(hb !== undefined);
      hb.hitstop = -1;
    });
  });

  it('knockback bez składowej y', () => {
    expectCode('move.hitbox.knockback', (src) => {
      const hb = moveOf(src, 0).hitboxes[0];
      assert.ok(hb !== undefined);
      hb.knockback = { x: 1.25 } as { x: number; y: number };
    });
  });

  it('nadpisanie hurtboxa: klatka początkowa po końcowej', () => {
    expectCode('move.hurt.frames', (src) => {
      const g = moveOf(src, 0).hurtboxOverrides?.[0];
      assert.ok(g !== undefined);
      g.frames = [9, 4];
    });
  });

  it('nadpisanie hurtboxa poza długością ruchu', () => {
    expectCode('move.hurt.window', (src) => {
      const g = moveOf(src, 0).hurtboxOverrides?.[0];
      assert.ok(g !== undefined);
      g.frames = [4, 40]; // 5L trwa 18 klatek
    });
  });

  it('wymiar nadpisanego hurtboxa jako łańcuch znaków', () => {
    expectCode('move.hurt.number', (src) => {
      const hx = moveOf(src, 0).hurtboxOverrides?.[0]?.boxes[0];
      assert.ok(hx !== undefined);
      hx.w = 'szeroko' as unknown as number;
    });
  });
});

describe('§6 — okna invuln i armor (GDD §8.2)', () => {
  it('poprawne okno nietykalności nie jest usterką (kontrola)', () => {
    const src = minimalSource();
    installInvuln(moveOf(src, 0), { frames: [1, 7], kind: ['strike'] });
    assert.deepEqual(collectIssues(src), []);
  });

  it('okno „invuln" bez własności — symulacja czyta najpierw własność', () => {
    expectCode('move.invuln.property', (src) => {
      moveOf(src, 0).invuln = { frames: [1, 7], kind: ['strike'] };
    });
  });

  it('własność „invuln" bez okna — flaga nie mówi KIEDY', () => {
    expectCode('move.invuln.property', (src) => {
      moveOf(src, 0).properties = ['invuln'];
    });
  });

  it('okno nietykalności od klatki 0 — klatki są 1-indeksowane (i1)', () => {
    expectCode('move.invuln.window', (src) => {
      installInvuln(moveOf(src, 0), { frames: [0, 7], kind: ['strike'] });
    });
  });

  it('okno nietykalności dłuższe niż ruch', () => {
    expectCode('move.invuln.window', (src) => {
      installInvuln(moveOf(src, 0), { frames: [1, 40], kind: ['strike'] }); // 5L trwa 18
    });
  });

  it('okno nietykalności bez rodzaju', () => {
    expectCode('move.invuln.kind', (src) => {
      installInvuln(moveOf(src, 0), { frames: [1, 7], kind: [] });
    });
  });

  it('„parry" NIE jest rodzajem nietykalności — w danych to „strike"', () => {
    // GDD §8.2 pisze „Blade Guard i3–14 parry", ale parry jest ZACHOWANIEM
    // symulacji (sukces → free 6H), nie maską w `MV_INVULN_KIND`. Przepisanie
    // notacji z GDD wprost do danych musi się odbić o walidator.
    expectCode('move.invuln.kind', (src) => {
      installInvuln(moveOf(src, 0), { frames: [3, 14], kind: ['parry'] });
    });
  });

  it('armor pochłaniający zero trafień', () => {
    expectCode('move.armor.hits', (src) => {
      const m = moveOf(src, 1);
      assert.ok(m.armor !== undefined);
      m.armor.hits = 0;
    });
  });

  it('okno armoru od klatki 0', () => {
    expectCode('move.armor.window', (src) => {
      const m = moveOf(src, 1);
      assert.ok(m.armor !== undefined);
      m.armor.frames = [0, 18];
    });
  });

  it('okno „armor" bez własności', () => {
    expectCode('move.armor.property', (src) => {
      moveOf(src, 1).properties = ['wallsplatOnCounter'];
    });
  });

  it('własność „armor" bez okna i liczby trafień', () => {
    expectCode('move.armor.property', (src) => {
      delete moveOf(src, 1).armor;
    });
  });
});

describe('§6 — pozy: liczba klatek kluczowych i interpolacja', () => {
  it('ścieżka z jedną klatką kluczową — nie ma czego interpolować', () => {
    expectCode('move.pose.keys', (src) => {
      const track = charOf(src).poses['poke'];
      assert.ok(track !== undefined);
      track.keys = track.keys.slice(0, 1);
    });
  });

  it('nieznana interpolacja klatki kluczowej', () => {
    expectCode('move.pose.ease', (src) => {
      const k = charOf(src).poses['poke']?.keys[1];
      assert.ok(k !== undefined);
      k.ease = 'bardzo' as NonNullable<PoseKey['ease']>;
    });
  });
});
