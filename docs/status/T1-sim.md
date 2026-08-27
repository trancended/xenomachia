# T1 — sim
Ostatnia aktualizacja: 2026-08-24, wątek T1 (rozstrzygnięcie sześciu porażek)

## Stan

- [x] `fixed.ts`, `rng.ts`, `state.ts`, `content.ts`, `slots.ts`, `physics.ts`,
      `fsm.ts`, `motion.ts`, `combat.ts`, `morphology.ts`, `adapt.ts`, `round.ts`, `index.ts`
- [x] `test/determinism.test.ts` — 19/19
- [x] `test/rules.test.ts` — **41/41**
- [x] cały monorepo: `node --test` → **165 pass / 0 fail** (4 skipped, sprzed tej sesji)
- [x] fuzz 40 × 3600, 6 jobów → **40/40 zgodnych, 0 rozjazdów**
- [x] `typecheck` czysty
- [x] `test/_probe.ts` usunięty

## Rozstrzygnięcie sześciu porażek: 3 × kod, 3 × test

### 1. `runda: ciągły atak też kończy rundę` → **TEST**

Ataki wchodzą na ZBOCZU (`pressed = cur & ~prev` w `fsm.ts`), więc TRZYMANY `M`
to jedno 5M i cisza do końca rundy: VIT spadał 900 → 854 i stał. Zmierzone:
34 klatki w stanie Attack, 5906 w Idle. Runda nie kończyła się też timerem, bo
15 klatek hitstopu nie przesuwa `H_ROUND_TIMER` (celowo — patrz `round.ts`),
więc guard `ROUND_TIME_FRAMES` wyczerpywał się przy timerze na 7.

Trzymanie przycisku NIE ma powtarzać ataku — inaczej trzymany guzik jest
autocombem. Test puszcza teraz `M` co drugą klatkę i zabija przeciwnika
w **694 klatkach**, długo przed timerem.

### 2. `fraktura: kary są z contentu` → **KOD** (`fsm.ts`)

Content i okablowanie były poprawne, tak jak ustalił wątek nadrzędny. Zmierzone
w izolacji: `walkPenaltyOf` = 0.2, `walkSpeed` 3713 → 2970, czyli **dokładnie
0.80**. Test mierzył jednak coś innego niż chodzenie:

**Trzymanie „w przód" zamieniało się w dash po JEDNEJ klatce.** `updateTapTimer`
uzbraja okno double-tapa na zboczu 5→6, a `tryGroundAction` odpalało dash na sam
warunek „okno uzbrojone i `dir === 6`" — bez sprawdzenia, czy to ŚWIEŻE
wychylenie, czy kierunek trzymany od poprzedniej klatki. Pierwsza klatka
uzbrajała okno, druga je odpalała. Z 11 mierzonych klatek 10 było dashem
(prędkość dasha nie zależy od Nóg), stąd 0.988.

Naprawa: warunek `fresh = dirAt(w, b, 1) !== dir` przy obu dashach.
Zweryfikowane po naprawie:

```
tap-neutral-tap (F)   WalkFwd → Idle → DashFwd → DashFwd
hold F                WalkFwd → WalkFwd → WalkFwd → WalkFwd
tap-neutral-tap (B)   WalkBack → Idle → Backdash → Backdash
hold B                WalkBack → WalkBack → WalkBack → WalkBack
tap, 12f przerwy, tap WalkFwd → … → WalkFwd   (okno TAP_WINDOW wygasa)
```

To był najpoważniejszy z sześciu: **bez chodzenia nie ma footsies**, czyli
filaru P3 z GDD §2, a `walk` z §8.2 i kara −20% z §4.2 nie miały żadnego
znaczenia. Fuzz był na to ślepy — dwa procesy dashowały identycznie.

### 3. + 4. `EXCISION: gotowość` i `EXCISION: H z bliska` → **KOD** (`round.ts` + `index.ts`)

Nie chodziło o to, czym test ustawia fraktury: `P_FRACTURES` był po ticku
poprawny (asercja „fraktury nie zapadły" przechodziła). Chodziło o KOLEJNOŚĆ.

`index.ts` opisuje kolejność ticku jako część kontraktu determinizmu i wymienia
**„10. warunki rundy — KO, timeout, EXCISION"** jako krok OSTATNI, osobny od
„2. faza rundy". Kod tego nie realizował: całość siedziała w `roundTick` na
kroku 2. `P_EXCISION_READY` i flaga `Dead` są polami POCHODNYMI — z VIT
(zmienianego przez `combatTick`, krok 8) i z liczby fraktur (`morphologyTick`,
krok 9). Liczone na początku ticku opisywały stan sprzed obu tych kroków, więc
na granicy klatki bufor stanu przeczył sam sobie: „przeciwnik ma 3 fraktury
i 12% VIT, ale EXCISION nie jest gotowe".

Bufor stanu jest jedynym wyjściem symulacji — czyta go render, HUD, checksum
i replay — więc pole pochodne niezgodne ze swoimi składnikami to błąd widoczny
na zewnątrz.

Naprawa: `roundTick` (krok 2) to teraz sama bramka faz; nowe `roundConditions`
(krok 10, po `morphologyTick`) liczy KO, timeout i gotowość EXCISION.

**Dla `combat.ts` zmiana jest neutralna**: przedtem czytał `P_EXCISION_READY`
zapisane w kroku 2 tej samej klatki, teraz w kroku 10 klatki poprzedniej —
między tymi punktami nie ma nic poza `writeInput` i inkrementacją `H_FRAME`,
więc czytana wartość jest identyczna. Zmienia się wyłącznie spójność bufora na
granicy klatki. Dodatkowo KO zapada teraz w tej samej klatce, w której VIT
spadło do zera, a nie klatkę później.

### 5. `Sever Art: odrzucenie gasi debuffy, ale nie fraktury` → **KOD** (jak #2)

Konsekwencja tego samego dasha — test mierzył prędkość chodzenia. Przechodzi
bez zmian w teście.

### 6. `adaptacja: A schodzi poniżej 1.00` → **TEST**, ale NIE z powodu z diagnostyki

Diagnostyka wątku nadrzędnego jest tu **błędna w dwóch miejscach**:

1. Test **już** używał VOR'KALA na Canopy Spires — zalecana „naprawa" była
   opisem stanu, który obowiązywał.
2. Macierz adaptacji się nie zgadza. Policzone na tym samym contencie:

```
postać      Canopy Spires      Null Chamber       Slag Foundry
TZAR-EKH    A=1.060 Δ=0.60     A=1.000 Δ=0.20     A=1.005 Δ=0.97
VOR'KAL     A=0.963 Δ=1.25     A=1.000 Δ=0.88     A=1.150 Δ=0.00
```

VOR'KAL na Canopy ma **A = 0.963, Δ = 1.25**, a nie A = 0.809 / Δ = 2.27.
(Δ na Null Chamber nie jest zerem — jest liczone i nadpisywane przez
`AR_FORCE_ADAPT_ONE`, stąd A = 1.000.) Asercja `a < 1.0` przechodziła,
przechodziła też zgodność z referencją zmiennoprzecinkową — **padała dopiero
asercja o ładowaniu ADAPT**, o której diagnostyka nie wspomina.

Prawdziwa przyczyna: tempo z GDD §4.5 to `(1 − A) · 1.8/s`. Przy A = 0.963 daje
to **0.066 ADAPT/s, czyli ~905 klatek na jeden punkt**. Test tykał 120 klatek —
0.13 punktu, czyli zero po obcięciu. Test padał na własnej arytmetyce.

Naprawa testu: 1800 klatek (30 s) i porównanie przyrostu z tempem z GDD
(tolerancja 1 punktu na obcięcie przyrostu w każdej klatce).

## Sprzeczność z GDD — do decyzji projektowej

**GDD §4.5: ADAPT nie da się napełnić w rundzie.** Zasób ma zakres 0–100
i tempo `(1 − A) · 1.8/s`. `A` jest z dołu ograniczone przez `A_MIN = 0.80`
(§5.2), więc **maksymalne możliwe tempo to `0.2 · 1.8 = 0.36/s`, czyli 278 s
do pełna** — przy rundzie 99 s. Na realnym contencie jest gorzej: VOR'KAL na
Canopy potrzebuje **1508 s**. GDD nazywa ADAPT „zaworem bezpieczeństwa dla
counterpicków", który ma dać „okno na odwrócenie rundy" — z tymi liczbami okno
nie otwiera się nigdy. Do poprawy jest `ADAPT_MAX`, mnożnik 1.8 albo `A_MIN`;
kod implementuje §4.5 dosłownie i zostaje bez zmian do czasu decyzji.

## Zgłoszenie do kontraktu

`combat.ts:258–283` (`torsoSegment` / `legsSegment` / `headSegment`) rozpoznaje
segmenty domyślnego hurtboxa po skutkach ubocznych fraktury: Nogi po
`SG_WALK_PENALTY > 0` albo `BackdashNoInvuln`, Głowa po `LoseBrace`, Tors po
braku obu. Jest to udokumentowana ZAŚLEPKA — content nie opisuje segmentów dla
sylwetki w spoczynku, a bez segmentu Rend nie ma w co trafić (filar P2, GDD §2).
Heurystyka po cichu wskaże zły segment, gdy tylko jakikolwiek inny segment
dostanie karę do chodzenia albo drugi segment zabierze Brace.

**Potrzebne w kontrakcie: `hurtboxes` per postać (pudełka sylwetki w spoczynku
z jawnym `seg`).** Podmiana jednej heurystyki na drugą niczego nie rozstrzyga —
rozstrzyga to dopiero jawna definicja w danych.

## Następny krok

Rdzeń `sim` jest zielony i bez znanych długów poza dwoma punktami wyżej.

---

# Sesja 2026-08-24 (druga) — `SimRead`

Plan (zapisywany po każdym kroku, bo trzy poprzednie sesje padły na limicie):

1. `combat.ts` — wyciągnięcie `buildHitBoxes` obok `buildHurtBoxes`, żeby
   `detect()` i `SimRead.boxes()` chodziły po TEJ SAMEJ liście pudełek.
2. `read.ts` — pełne `SimRead` (`createRead()`), `boxes()` bez alokacji.
3. `index.ts` — eksport.
4. `test/read.test.ts` — pudełko z `boxes()` = pudełko, które wywołało trafienie.
5. fuzz 40 × 3600 · `npm run e2e`.

## Krok 1 — ZROBIONE

`combat.ts`: nowe `buildHitBoxes()` obok `buildHurtBoxes()`, oba wyeksportowane,
oba wypełniają moduł-notatnik (`HIT`, `HURT`) i oba są wołane przez `detect()`.
Geometrię hitboxa liczy się teraz w JEDNYM miejscu. Stałe pól (`BOX_CX`…),
akcesory `hitBoxWord`/`hurtBoxWord`. `node --test` sim: 41/41, typecheck czysty.

## Krok 2 + 3 — ZROBIONE

`packages/sim/src/read.ts` — pełne `SimRead` przez `createRead()` (fabryka, nie
klasa) + `createBoxList()`. `boxes()` nie alokuje: bez domknięć, bufory
wyjściowe getterów trzymane w fabryce. Wyeksportowane z `index.ts`.

**Rozjazd znaleziony przy okazji:** `apps/client/src/greybox.ts` skalował
PUSHBOX przez `CROUCH_HEIGHT`, a `physics.ts` rozpycha po surowym `P_PUSH_H`.
`read.ts` pokazuje to, co robi fizyka.

## Krok 4 — ZROBIONE

`packages/sim/test/read.test.ts` — 11 testów, pakiet `sim` **52/52**.

Dwa testy, które naprawdę domykają zgodność (reszta to kontrakt powierzchni):

* **przemiat poziomy** — przeciwnik przesuwany po siatce 1/256 u przez próg
  zasięgu 5M i 2M (769 próbek × 2 ruchy). Wymaganie: `boxes()` przewiduje
  trafienie na TEJ SAMEJ próbce i TEJ SAMEJ klatce, co walka.
* **przemiat pionowy** — sylwetka przeciwnika rozciągana `P_PUSH_H` od 2.0 do
  5.0 u, czyli granice pasów hurtboxa przesuwają się przez nieruchomy hitbox.
  Sprawdza próg w pionie, klatkę i KTÓRY pas dostał cios.

Testy zweryfikowane mutacjami `read.ts` (każda złapana): hitbox +0.35 u w X,
szerokość hitboxa +0.02 u, odbicie po facing, hurtbox −0.02 u w Y, wysokość
hurtboxa +0.02 u, odwrócona kolejność pudełek, podmieniony numer segmentu.
Samo „czy pudełka na siebie zachodzą" NIE łapie przesunięcia o 0.35 u — dlatego
testem jest próg, a nie nakładanie.

## Krok 5 — ZROBIONE

```
npm test        251 testów, 247 pass, 0 fail, 4 skipped (sim: 52/52)
typecheck       czysty
fuzz 40 × 3600  40/40 zgodnych, 0 rozjazdów, 3.8 s
npm run e2e     pełny mecz FT2 2–0, kod wyjścia 0
```

## Przy okazji: `buildHurtBoxes` alokowało w `tick()`

Lokalne `const put = (…) => {…}` w `buildHurtBoxes` to domknięcie plus kontekst
na przechwycone `n` — alokacja przy KAŻDYM wywołaniu, czyli dwa razy na klatkę
w gorącej ścieżce. Test „tick() nie alokuje" tego nie widział, bo sprawdza
tożsamość bufora stanu, a nie stertę. Zamienione na `putHurt(n, …) → n`.

Zmierzone (`--expose-gc`, gc przed i po, trzy rundy):

```
tick()  × 200 000 →  ~3 kB      (0.015 B/wywołanie — szum)
boxes() × 400 000 →  ~0 kB
```

## Zadanie 2 (hurtboxy z kontraktu) — NIE DA SIĘ, dane nie przyszły

`CH_HURTBOX_OFF` / `CH_HURTBOX_COUNT` są w `proto/content-buffer.ts`, ale:

* `packages/content/src/compile.ts` (`writeCharacter`) **nie zapisuje** żadnego
  z tych dwóch słów — słowa 25 i 26 rekordu postaci są zerami,
* `packages/content/src/schema.ts` nie zna klucza `hurtboxes`,
* żaden JSON postaci (`tzar-ekh.json`, `vor-kal.json`) go nie ma,
* `packages/sim/src/dev/test-content.ts` też nie.

Heurystyka `torsoSegment`/`legsSegment`/`headSegment` **zostaje bez zmian**.
Przepięcie to jedna linijka w `buildHurtBoxes`, gdy dane się pojawią.

## Zadanie 3 (checklista M1) — wszystkie trzy są napisane i zielone

* `docs/STATUS.md:264` symetria lustrzana → `determinism.test.ts:99` (plus dwa
  dalsze testy lustrzane: trade na jednoczesnym 5M i rozpychanie pushboxów)
* `docs/STATUS.md:265` snapshot → restore → ten sam checksum →
  `determinism.test.ts:166` (300 klatek, snapshot, 100 klatek z zapisem
  checksumu co klatkę, restore, te same 100 klatek, porównanie klatka po klatce)
* `docs/STATUS.md:266` parytet `snapshotInto` z `snapshot` →
  `determinism.test.ts:212` (co 37. klatka z 600, reużycie bufora, restore)

Do zaznaczenia przez wątek nadrzędny — `docs/STATUS.md` nie jest moim plikiem.


## Zgłoszenia do kontraktu (z tej sesji)

**1. `SimRead` jest za wąskie dla renderu i HUD-u — i dlatego powstała trzecia
implementacja.** `packages/render/src/read.ts` (klasa `StateRead`) ma 14 metod,
których w kontrakcie nie ma: `hitsparkSeq`, `slowmo`, `arenaIndex`, `arena`,
`playerStateFlags`, `playerChar`, `playerStun`, `playerHitstop`, `playerInvuln`,
`playerFractures`, `lastHitSegment`, `segmentCount`, `segmentIntegrityMax`,
`poseTrackOfMove`, `movePhase`. Bez nich nie da się narysować ani błysku
trafienia, ani klatek nietykalności (`docs/05-RENDER.md` §1 rezerwuje na nie
akcent barwny), ani licznika startup/active/recovery z §8. Dopóki `SimRead` ich
nie ma, `render` musi trzymać własny odczyt — czyli dokładnie ten dług, który
`boxes()` właśnie spłaciło po stronie pudełek.

**2. `BoxKind.Proximity` nie ma odpowiednika w symulacji.** `boxes()` nigdy go
nie zwróci: `sim` nie zna pojęcia proximity blocku. Albo znika z kontraktu, albo
dochodzi do danych ruchu jako osobne pudełko.

**3. `hurtboxes` per postać** — kontrakt gotowy (`CH_HURTBOX_OFF/COUNT`), dane
nie. Szczegóły w sekcji „Zadanie 2" wyżej.

**4. (podtrzymane) słowa rezerwy bloku gracza 74..79** używane przez `slots.ts`
— do nazwania przy najbliższym bumpie `LAYOUT_VERSION`.

## Dla wątku klienta — `greybox.ts` może zrzucić `collectBoxes()`

`createRead().boxes(state, p, list)` z `@xeno/sim` daje ten sam format
(`[kind, x, y, w, h, segment]`). Przy okazji: `collectBoxes()` **już dziś kłamie
w dwóch miejscach**, oba na korzyść drugiej implementacji, nie symulacji:

* skaluje PUSHBOX przez `CROUCH_HEIGHT`, a `physics.ts` rozpycha po surowym
  `P_PUSH_H` — kucający przeciwnik rozpycha „ponad pudełkiem",
* rysuje hitboxy na sam warunek `P_MOVE_ID >= 0`, bez `P_STATE === Attack`.
  `round.ts:184` ustawia `Dead` BEZ czyszczenia `P_MOVE_ID`, więc postać zabita
  w trakcie ataku ma na overlayu czynny hitbox, którym symulacja nie trafi.
