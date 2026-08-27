# T5 — content + ui + client
Ostatnia aktualizacja: 2026-08-25, sesja 7

Legenda: `[x]` gotowe I URUCHOMIONE · `[~]` napisane, nieprzetestowane · `[ ]` nietknięte

## SESJA 7 — przełącznik warstwy obrazu

Warstwa obrazu przestała być klasą wpisaną na sztywno w pętlę klatki. `main.ts`
trzyma teraz `View` z `apps/client/src/view.ts` i **nie wie, co za nim stoi**.

- [x] `apps/client/src/view.ts` — wspólny interfejs `View`
      (`draw(state, alpha, flags)` / `resize()` / `stats()` + haki cyklu życia
      meczu `setMatch` / `reset` / `sample`), `parseLayer()` dla `?render=`,
      adapter `PipelineView` nad `createView()` z `@xeno/render`.
- [x] alias `@xeno/render` w `apps/client/vite.config.ts` **i**
      `apps/client/vite.shot.config.ts`. Komentarz w pierwszym z nich tłumaczył
      brak aliasu nieistniejącym już powodem — flaga `--enable-unsafe-swiftshader`
      jest w `full-match.mjs` od poprzedniej sesji, więc warunek jest spełniony.
- [x] `greybox.ts` implementuje `View`: `view()` → `stats()` (dochodzi nazwa
      warstwy), `GreyboxFlags` → wspólne `DrawFlags`, `arenaRecord()` przepięte
      na `findArenaIndex()` + `arenaOffset()` z kontraktu (zgłoszenie #10).
- [x] `packages/ui` — `UiState.layer`, nazwa warstwy w rogu ekranu.
      Dwie warstwy rysujące tę samą symulację wyglądają podobnie na tyle, żeby
      dało się pół godziny poprawiać potok, patrząc na grey-box.

### Jak się to włącza

```
?render=greybox    domyślne — canvas 2D, zero zależności od pixi
?render=pixi       potok @xeno/render
?render=cokolwiek  → grey-box + komunikat „nieznana warstwa"
```

Sonda `__xeno.probe()` zwraca `layer`, `layerWanted` i `layerNote`, więc
„czy potok naprawdę się włączył" jest LICZBĄ z przebiegu, a nie wrażeniem
ze zrzutu — dokładnie tak samo jak kadr.

### Co się dzieje, gdy `createView()` jeszcze nie ma (czyli dziś)

Import jest **dynamiczny** i sprawdzany **strukturalnie**, bo `@xeno/render`
tego eksportu nie ma, a `import type` z nieistniejącej nazwy wywraca `tsc`
w całym repo. Rozróżnienie, które jest tu istotne:

| sytuacja | reakcja |
|---|---|
| pakiet nie ma `createView()` | powrót na grey-box + komunikat na ekranie i w konsoli |
| `createView()` jest i **rzuca** | wyjątek leci dalej, na ekran startowy |

Cichy powrót na grey-box w drugim przypadku zamieniłby zepsuty potok w „działa,
tylko jakoś brzydko" — czyli w awarię, której nikt by nie zauważył.

### `createView()` wylądował W TRAKCIE tej sesji — potok DZIAŁA

Adapter był pisany przeciw atrapie (pakiet nie miał wtedy tego eksportu).
W połowie sesji wątek renderu domknął rozcięcie `dev/scene.ts`, więc adapter
został przepięty na PRAWDZIWE API: `createView(canvas, content, opts)` z
`draw` / `setMatch` / `resize` / `reset` / `setBoxes` i `read?: SimRead`
w opcjach — klient podaje SWOJĄ powierzchnię odczytu, więc nie ma dwóch
kompletów buforów.

| adres | `layer` | kadr z sondy |
|---|---|---|
| `?auto=1` | greybox | zoom 0.954 · skala 71.1 px/u · floorY 481.1 |
| `?auto=1&render=pixi` | **pixi** | zoom 0.954 · skala 44.7 px/u · floorY 370.2 |
| `?auto=1&render=zolw` | greybox | + „nieznana warstwa obrazu" |

Zoom zgadza się do siódmego miejsca, bo obie warstwy czytają ten sam
`H_CAM_ZOOM`; skala się różni, bo potok ma inną wysokość kadru — i to jest
dokładnie ta liczba, po której widać, KTÓRA warstwa rysuje.

**PEŁNY MECZ PRZECHODZI NA POTOKU.** Ten sam przebieg co `npm run e2e`, tylko
z `?render=pixi` (sterownik w scratchpadzie):

```
INTRO → FIGHT → KO → ROUND_END → INTRO → FIGHT → KO → ROUND_END → MATCH_END
wins 2–0, over = true, 2332 ticki, zero wyjątków i zero błędów w konsoli
```

Zegar ścienny 40.5 s wobec 34.4 s na grey-boksie — bo SwiftShader. `catchup`
dobił do **3 przy limicie 4**: powyżej limitu akumulator jest zerowany i mecz
zaczyna płynąć wolniej niż zegar ścienny. Zapas jest, ale wąski, a zaworem
jest `renderScale` w opcjach widoku. Mediana ~22 rAF/s **nie jest pomiarem
wydajności** (Chrome bez GPU, rasteryzacja programowa) i nie wolno jej tak
podawać.

**`npm run e2e`: kod 0**, oś czasu bez zmian (KO 14.4 s / 31.4 s, MATCH_END
33.9 s). Grey-box zostaje domyślny — e2e nie podaje `?render=`.

### Dowód, że przełącznik jest naprawdę rozprzęgnięty

Nie z rozumowania, tylko z przebiegu: w chwili ostatniego uruchomienia
`packages/render/src/lights.ts` był w połowie edycji wątku renderu i **nie
parsował się**. `npm run e2e` skończył się mimo to **kodem 0**, a
`?render=pixi` wrócił na grey-box z komunikatem „import @xeno/render nie
powiódł się: Failed to fetch dynamically imported module" — zero wyjątków na
stronie, klient dalej grywalny. O to w tym przełączniku chodziło.

### Jedna pułapka, którą alias wniósł i którą trzeba było zamknąć

Vite skanuje `import('@xeno/render')` przy starcie i doptymalizowuje `pixi.js`.
Gdyby zrobił to **w trakcie ładowania strony**, wysłałby `full-reload` — a to
w teście E2E wygląda jak restart meczu w losowym momencie (licznik rund wraca
do zera, wina wygląda na winę symulacji; ten sam objaw kosztował już dwa wątki).
`vite.shot.config.ts` ma więc `optimizeDeps: { include: ['pixi.js'] }`:
prebundling dzieje się przy starcie serwera, przed pierwszym wejściem.

### JEDNA rzecz blokuje uczynienie pixi domyślnym

**`resize()` wywala potok.** Zmiana rozmiaru okna (`Emulation.setDeviceMetrics
Override` 1280×720 → 900×520 + zdarzenie `resize`) daje niezłapany wyjątek:

```
TypeError: Cannot read properties of null (reading '0')
  at BindGroup.setResource            (pixi 8.19)
  at PostStack.setSource              (render/src/post/index.ts:316)
  at <onResizeTargets>                (render/src/view.ts:92)
  at Pipeline.rebuildTarget           (render/src/pipeline.ts:125)
  at Pipeline.resize                  (render/src/pipeline.ts:103)
```

Czyli: `Pipeline.resize()` przebudowuje render targety, a `PostStack.setSource()`
dostaje z bind group `null` zamiast tekstury. Skala i `floorY` w sondzie zdążyły
się zaktualizować, więc przebudowa poszła CZĘŚCIOWO — post-stack zostaje wtedy
podpięty pod nieistniejący target. Zgłoszone wątkowi renderu; **to nie jest
usterka klienta i nie da się jej obejść po mojej stronie**.

Dwa skutki praktyczne:

1. Gdyby pixi było dziś domyślne, pierwsza zmiana rozmiaru okna kasowałaby
   asercję „brak wyjątków na stronie" w `npm run e2e`.
2. `PipelineView.resize()` woła potok **tylko przy FAKTYCZNEJ zmianie
   rozmiaru**. Nie jest to obejście tamtego błędu, tylko osobna poprawność:
   `main.ts` woła `resize()` raz po starcie (grey-box potrzebuje wtedy bufora
   canvasu), a potok zna swój rozmiar już z `createView()` — przebudowa render
   targetów do rozmiaru, który już obowiązuje, to czysty koszt. Skutek uboczny
   jest taki, że **start** potoku przestał się o ten błąd rozbijać.

### Błąd startu po zamontowaniu UI był NIEWIDOCZNY

Znalezione przy pierwszym uruchomieniu potoku i naprawione: `boot().catch()`
wpisywał komunikat do `#boot`, a ten element jest USUWANY zaraz po `mountUi()`.
Awaria, która wywala się później (a taka właśnie jest awaria potoku — przechodzi
`createView()`, wywala się `resize()`), nie zostawiała więc na ekranie ani
słowa. Handler tworzy teraz element od nowa, jeśli go nie ma.

### Czego przełącznik NIE załatwia

Nic po mojej stronie: `setBoxes()` z potoku jest podpięty, więc
`?render=pixi&training=1` idzie do `DebugOverlay`. Gdyby widok tej metody nie
miał, adapter mówi to raz w konsoli zamiast udawać, że overlay działa.

---

## SESJA 7 — walidator: KAŻDY kod reguły ma test

`docs/06-KONWENCJE.md` §3 wymaga, żeby walidator odrzucał **każdą** regułę
z 04-CONTENT §6. Ostatnia pozycja M6 stała na `[~]`, bo połowa kodów nie miała
własnego przypadku. Teraz:

```
kodów w walidatorze : 82        (było 83 — jeden usunięty jako martwy)
z własnym testem    : 82        (było 39)
bez testu           : 0
test bez kodu       : 0         (żaden test nie sprawdza kodu, którego nie ma)
```

Przypadków w `validate.test.ts`: **52 → 101** (95 z nich to `expectCode`,
reszta to testy kontrolne „to NIE jest usterka"). Zliczane skryptem po `add('kod'`
/ `code: 'kod'` / `checkWindow(_, 'kod')` w `schema.ts` kontra `expectCode('kod')`
w teście — nie z pamięci. (Poprzednia sesja podawała „35 z 68"; liczyła reguły,
nie kody, i nie widziała trzech wywoływanych z wieloliniowych `add(`.)

### Jeden kod okazał się martwy i wyleciał

`char.tolerance.axis` („nieznana oś") sprawdzał `ADAPT_WEIGHTS[axis] === undefined`
w pętli po **literale** `['G', 'rho', 'lambda', 'T']`, a `ADAPT_WEIGHTS` ma
dokładnie te cztery klucze. Warunek nie mógł być prawdziwy dla ŻADNYCH danych
wejściowych. Osie są zamknięte w typie `EnvVector`; nowa oś to zmiana kontraktu,
a nie zawartość pliku JSON — więc reguły nie da się uratować przez „dopisanie
przypadku", bo przypadku nie ma jak zbudować.

To ten sam problem co `BoxKind.Proximity`, który wyleciał z kontraktu, bo nic
nie mogło go wytworzyć: kod błędu bez osiągalnej gałęzi wygląda w spisie reguł
jak kontrola, a nią nie jest.

### Czemu akurat te 43 zostały na koniec — i czemu to była odwrotna kolejność

To były „kontrole typu": `char.id`, `arena.width`, `move.hitbox.stun`,
`arena.hazard.number`. Wyglądają na mniej wartościowe od reguł spójności
(`onBlock` vs frame data) i dlatego zostały. A jest odwrotnie: reguła spójności
ma szansę wypaść przy pierwszym uruchomieniu gry, natomiast kontrola typu
odpala się DOKŁADNIE wtedy, gdy ktoś ręcznie dopisze pole do JSON-a — czyli
w sytuacji, w której nikt nie patrzy.

Dwa przykłady z dopisanych, gdzie to widać najlepiej:

- **`arena.forceAdaptOne` jako łańcuch znaków.** `"false"` w JS jest wartością
  prawdziwą. Literówka w typie tego jednego pola włącza twarde `A = 1.00`
  (GDD §5.3) na arenie, która ma go nie mieć — bez jednego objawu.
- **`move.invuln.kind: ["parry"]`.** GDD §8.2 pisze wprost „Blade Guard i3–14
  parry", ale parry jest ZACHOWANIEM symulacji, nie maską w `MV_INVULN_KIND`.
  Przepisanie notacji z GDD do danych musi się odbić o walidator, bo inaczej
  ruch dostaje pustą maskę i po prostu nie jest nietykalny.

### Reguły dwustronne mają po dwa przypadki

`move.invuln.property` i `move.armor.property` to jeden kod na dwa różne błędy:
okno bez własności (symulacja czyta najpierw własność, więc okna nie zobaczy)
i własność bez okna (flaga nie mówi KIEDY). Oba mają swój test, bo naprawienie
jednej strony nie dowodzi niczego o drugiej.

Fixture nie miał ani jednego ruchu z `invuln`, więc reguły `move.invuln.*` nie
miały od czego wyjść. Zamiast rozszerzać fixture (i ryzykować, że zmieni się
tło dla 90 innych przypadków) doszedł helper `installInvuln()` + **test
kontrolny**, że poprawnie założone okno daje zero usterek. Bez tej kontroli
test „walidator zgłosił `move.invuln.window`" przechodziłby też wtedy, gdyby
zgłaszał go na wszystkim.

---

## SESJA 6 — `hurtboxes` w danych postaci (odblokowuje wątek sim)

`CH_HURTBOX_OFF` / `CH_HURTBOX_COUNT` z kontraktu były do tej pory **puste**:
kompilator nie zapisywał do nich niczego, a format źródłowy nie miał takiego
pola. Skutek: `combat.ts` miał segment trafienia tylko dla `hurtboxOverrides`
(czyli dla wystawionej kończyny), a dla postaci **stojącej bezczynnie** zgadywał
po skutkach ubocznych fraktury — `legsSegment()` szuka segmentu z karą do
chodzenia, `headSegment()` segmentu odbierającego Brace, `torsoSegment()` bierze
ostatni, który nie jest żadnym z nich.

To się łamie na VOR'KALU już dziś: `r_gauntlet` i `carapace` mają **tę samą**
karę `loseArmor`. Zrobione:

- [x] `tzar-ekh.json` — 6 pudełek (head, abdomen ×2, legs, r_scythe, l_scythe),
      proporcje przepisane z rigu: nogi 0..−1.40 (udo 52 + goleń 58 + miednica 30),
      tułów −1.40..−2.02 (thorax 62), głowa −2.02..−2.46 (neck 18 + skull 26),
      odwłok zwisa do tyłu, kosy złożone z przodu.
- [x] `vor-kal.json` — 6 pudełek (crest, carapace ×2, legs, r_gauntlet, l_gauntlet),
      nogi 0..−1.08, tułów −1.08..−1.62, płyta pancerza wystaje w tył nad barkami,
      grzebień −1.62..−2.06.
- [x] `schema.ts` — typ `SourceHurtbox`, pole **wymagane**, pięć reguł:
      `char.hurtboxes.missing`, `char.hurtbox.number`, `char.hurtbox.area`
      (zerowe pole), `char.hurtbox.segment` (segment istnieje),
      `char.hurtbox.envelope` (pudełko mieści się w sylwetce ±25%),
      plus `char.segment.unreachable` — segment, na który nie wskazuje ŻADEN
      hurtbox (ani domyślny, ani z nadpisań), nie przyjmie Rendu nigdy.
- [x] `compile.ts` — zapis zestawu do bufora, rekord `HURTBOX_RECORD_SIZE`
      identyczny jak w nadpisaniach (sim czyta obie listy jedną funkcją).
      `DEFAULT_PUSH_W/H` przeniesione do `schema.ts`, bo walidator mierzy pudełka
      względem tego samego pushboxa, który trafia do bufora.
- [x] testy round-trip w `compile.test.ts` + 8 przypadków reguł w `validate.test.ts`.

### Trzy rzeczy, które trzeba wiedzieć, czytając te dane

1. **`x`/`y` to ŚRODEK, `w`/`h` PEŁNE wymiary.** Przykład w `docs/04-CONTENT.md`
   §2 jest zapisany inaczej (piksele, lewy górny róg) i jest wyłącznie poglądowy.
   Obowiązuje konwencja z kodu: `combat.ts` czyta `px + facing * HX_X`,
   półwymiar `HX_W >> 1` — tak samo dla hitboxów, nadpisań i zestawu domyślnego.
2. **Kolejność listy jest częścią danych.** Pętla po `HURT` w `combat.ts` kończy
   się na PIERWSZYM zachodzącym pudełku, więc to kolejność rozstrzyga, który
   segment dostaje Rend przy remisie. Rdzeń idzie przed kończynami: cios, który
   dosięga tułowia, uszkadza tułów, a pudełko kosy liczy się tylko tam, gdzie
   kosa wystaje poza sylwetkę.
3. **Sylwetka nie ma dziury.** Test sumuje przedziały pionowe i wymaga
   ciągłości od podłogi w górę — dziura między pasami to wysokość, na której
   atak przelatuje przez stojącego przeciwnika i nic tego nie zgłasza.

Bilans wobec dotychczasowej heurystyki: 3 pasy o szerokości całego pushboxa
zamienione na 6 pudełek o kształcie ciała. Kończyny są teraz osobnymi celami,
rdzeń jest węższy od pushboxa, a łączna obwiednia pozioma wychodzi 1.28 u przy
pushW 1.05 (TZAR) i 1.49 u przy pushW 1.55 (VOR'KAL) — czyli mniej więcej tyle,
ile dotąd. **Symulacja nadal używa heurystyki**; dane czekają na przełączenie
po stronie `combat.ts` i dopiero wtedy zmieni się cokolwiek w rozgrywce.

---

## NAJWAŻNIEJSZE: mecz przechodzi się do końca

FT2 przechodzi całą ścieżkę bez jednego wyjątku w konsoli:

```
INTRO → FIGHT → KO → ROUND_END → INTRO (runda 2) → FIGHT → KO → ROUND_END → MATCH_END
wins 2–0, „VOR'KAL WINS", over = true
```

Zrzuty (1280×720, Chrome headless, sterowanie przez CDP `Input.dispatchKeyEvent`):

| plik | co dowodzi |
|---|---|
| `docs/shots/client.png` | runda 1, wymiana ciosów, podłoga i horyzont |
| `docs/shots/client-ko.png` | faza KO, komunikat KO na czerwono, przeciwnik `DEAD` |
| `docs/shots/client-round2.png` | **RUNDA 2**, pipsy 1–0, obie postacie w kadrze |
| `docs/shots/client-match-end.png` | koniec meczu, „VOR'KAL WINS", pipsy 2–0 |
| `docs/shots/client-training.png` | tryb treningowy: pudełka, licznik klatek, historia wejść |
| `docs/shots/client-jump.png` | skok — cień na podłodze odsunięty od stóp, wysokość czytelna |
| `docs/shots/client-null-chamber.png` | Null Chamber po poprawce (patrz „Usterka" niżej) |

Jak odtworzyć: `npx vite --config apps/client/vite.shot.config.ts` (port 5178,
HMR wyłączony) + sterownik CDP. Sterownik jest w scratchpadzie, NIE w repo —
ma trafić do `tools/headless` razem z testem E2E.

## A — content

- [x] `fixed.ts`, `tables.ts`, `schema.ts`, `compile.ts`, `index.ts` — bez zmian
      w tej sesji. `MOVE_RECORD_SIZE` 34, `DIRECTION_BY_NAME`, okna invuln/armor,
      `envSensitive` per ruch.
- [x] `tzar-ekh.json`, `vor-kal.json`, `slag-foundry.json`, `canopy-spires.json`,
      `null-chamber.json` — komplet, `checkAll()` = 0 usterek.
- [x] **poprawka opisu w `slag-foundry.json`**: `__doc` twierdził, że arena domowa
      VOR'KALA to „jedyne miejsce, gdzie ma A = 1.00". To nieprawda i wprowadza
      w błąd. Wzór §5.2 to `clamp(1.15 − 0.15·Δ, 0.80, 1.15)`, więc Δ = 0 daje
      **A = 1.15** — arena domowa jest GÓRNYM krańcem skali, nie jej środkiem.
      Twarde A = 1.00 jest tylko na Null Chamber (§5.3) i wynika z `forceAdaptOne`.
      Kod liczył to od początku poprawnie; kłamał komentarz.
- [x] **`hurtboxes` w obu postaciach** — patrz sekcja „SESJA 6" na górze.
- [x] testy: **86/86** (było 71; +15 w tej sesji: 8 reguł zestawu domyślnego,
      5 round-trip/sylwetka, 2 o rozdziale hashSim/hashAll).

## B — ui

- [x] `view-model.ts` — model widoku (UI nie czyta bufora bezpośrednio).
- [x] `Hud.svelte`, `AdaptMeter.svelte`, `Training.svelte`, `Select.svelte`,
      `Menu.svelte`, `Shell.svelte`, `store.ts`, `types.ts`.
- [x] **komunikaty faz przeniesione na osobną warstwę** (`.callout`): ROUND n / KO /
      TIME / ROUND END / `X WINS` / DRAW / EXCISION, 46 px na środku ekranu na
      wysokości 21% (nad głowami postaci, pod paskami VIT). Wcześniej były
      26-pikselowym tekstem w kolumnie HUD-u i po prostu ginęły. `{#key}` odpala
      animację przy każdej zmianie treści — bez tego „ROUND 2" po „ROUND 1"
      pojawiał się bez sygnału. `prefers-reduced-motion` wyłącza ruch (§9).
- [x] licznik rund: pipsy + zapis `RUNDA n · w0–w1`, `MATCH POINT` przy ostatniej
      rundzie. `ROUNDS_TO_WIN` idzie z `@xeno/proto`, a nie ze stałej `= 2`
      wpisanej w komponent — FT2 vs FT3 to zmiana zasad meczu, a HUD liczący
      pipsy po swojemu pokazałby po niej inną liczbę rund niż symulacja.
- [x] **testy `packages/ui/test/view-model.test.ts` — 13/13.** Pakiet nie miał
      wcześniej ani jednego testu, choć `view-model.ts` to ~800 linii czystej
      logiki odczytu — czyli kod, którego błąd niczego nie wywala, tylko pokazuje
      graczowi nieprawdę. I dokładnie tak było (niżej).

### Usterka znaleziona i naprawiona: arena czytana po `id` zamiast po INDEKSIE

`H_ARENA` w stanie meczu trzyma **indeks rekordu** (`sim/src/state.ts`:
`arenaIndexOf(config.arenaId)`), a `ViewModel.read()` szukał areny **po `id`**.

Dopóki areny mają id 0, 1, 2, obie liczby są równe i błędu nie widać. Null Chamber
ma **id 7 przy indeksie 2** — i tam arena nie znajdowała się w ogóle. Objaw nie
wyglądał jak błąd:

- HUD gubił nazwę areny (linia „Null Chamber · Skarbiec" po prostu nie renderowała się),
- `predictAdapt(char, null)` podstawiał za środowisko **wektor natywny postaci**,
  więc wskaźnik pokazywał **Δ = 0 i pełną zgodność na każdej osi** — czyli
  odwrotność prawdy, na jedynej arenie, gdzie A = 1.00 ma wynikać z zasady,
  a nie z wyliczenia,
- `adapt.forced` był `false`, więc HUD nie mógł napisać „A = 1.00 z definicji".

Wskaźnik, który kłamie zerem, jest gorszy niż jego brak — a to jest dokładnie ten
wskaźnik, który GDD §13 (ryzyko 5) każe pokazać. Poprawka: `ArenaInfo` dostaje
pole `index` (content i tak je zwracał w `ArenaMeta`), `read()` woła nowe
`arenaByIndex()`. Test regresyjny jest w suicie ui. Dowód wzrokowy:
`docs/shots/client-null-chamber.png` — „Null Chamber · Skarbiec" i
„NULL · A = 1.00 z definicji" po obu stronach.

## C — client

- [x] `vite.config.ts` (5175), `vite.shot.config.ts` (5178, HMR OFF), `index.html`
- [x] `src/input.ts` — klawiatura + Gamepad, edge buffer, przypisania w localStorage
- [x] `src/main.ts` — pętla klatki (stały krok 60 Hz, α tylko do rysowania),
      sonda `__xeno.probe()` (tylko odczyt, tylko liczby)
- [x] `src/greybox.ts` — **kamera i podłoga zrobione w tej sesji**

### Kamera (05-RENDER §5)

Diagnoza z poprzedniej sesji („postacie są malutkie, bo kamera jest ignorowana")
była tylko w połowie trafna. `H_CAM_X` był czytany od początku. Winą był **pion**:
`VIEW_H = 9` jednostek świata nad podłogą, przy postaci wysokiej na 2.3–2.6 u
i apeksie skoku 1.24 u na Slag Foundry (`jumpVel² / 2g` = 14.2² / (2·34·2.4)).
To pion, nie szerokość, ograniczał skalę — cztery piąte kadru zostawały czarne.

Co jest teraz:

- `H_CAM_X` i `H_CAM_Y` z bufora, `H_CAM_ZOOM` jako **mnożnik** (symulacja trzyma
  go na 1.0; mnożnik zostaje, żeby najazd przy KO — gdy sim zacznie go liczyć —
  wygrał bez zmiany w kliencie),
- krzywa zoomu od dystansu i pasmo **0.85–1.25** przepisane z
  `render/src/camera.ts` (`DIST_TIGHT` 3.5, `DIST_WIDE` 15). Przepisane, nie
  zaimportowane: `@xeno/render` ciąga `pixi.js`, a grey-box istnieje po to,
  żeby od potoku nie zależeć,
- **zoom może tylko oddalić kadr względem tego, czego chce §5, nigdy przybliżyć.**
  Twarde ograniczenie: przy żadnym zoomie żaden gracz nie wychodzi z kadru,
  bo ekran bez przeciwnika to nie efekt, tylko utrata gry,
- pion z martwą strefą `DEAD_Y` = 1.2 u wokół `H_CAM_Y` — kadr nie podskakuje
  przy każdym skoku, bo wtedy nie da się ocenić wysokości,
- **snap kadru przy restarcie rundy** (wykrywany po powrocie `H_FRAME` do zera).
  Bez tego kadr JECHAŁ ze starej rundy do nowej kilkanaście ramek i przez ten
  czas jeden z graczy był poza ekranem — widać to na porzuconym zrzucie
  „ROUND 2" z pierwszego podejścia tej sesji.

Zmierzone na przebiegu: zoom **0.954 → 1.25**, skala **71.1 → 109.9 px/u**,
`floorY` stała 481.08 px (martwa strefa działa, kadr nie drga w pionie).

### Podłoga i horyzont

Poprzednia wersja RYSOWAŁA podłogę, ale jej NIE BYŁO WIDAĆ: wypełnienie `#0d1015`
na tle `#080a0e` to różnica luminancji poniżej progu widzialności na zrzucie.

Teraz: niebo z gradientem i pasmem mgły przy horyzoncie, grunt jako osobna
wartość (`#232b36 → #1a2029`), linia horyzontu `#7b8a9e`, **szwy pionowe
rozbiegające się od horyzontu** (te same linie co siatka co 4 u, więc szew
i słupek spotykają się na horyzoncie), bruzdy poziome z rosnącym odstępem,
**podziałka odległości co 1 u na linii podłogi** (wyższa co 5 u) i **podziałka
wysokości co 1 u na ścianach**, obrys sylwetki, oraz **cień-blob pod postacią** —
siedzi na podłodze pod stopami, więc rozjazd między nim a sylwetką JEST
wysokością. To jedyny element, który mówi o wysokości bez patrzenia na liczby.

### Overlay treningowy czyta teraz SYMULACJĘ, nie własną kopię

`greybox.collectBoxes()` powtarzał `buildHurtBoxes` + pętlę hitboxów z
`combat.ts` — 90 linii, które musiały iść krok w krok za symulacją i nie miały
jak o tym wiedzieć. `packages/sim` dostarczył w międzyczasie `createRead()`
(`SimRead.boxes()` woła DOKŁADNIE te listy, po których chodzi rozstrzyganie
trafień), więc kopia poszła do kosza razem z heurystykami `torsoSegment` /
`legsSegment` / `headSegment` i 36 nieużywanymi importami.

Powód, dla którego to nie mogło zostać: postacie właśnie dostały jawne
`hurtboxes`. W chwili, w której `combat.ts` przełączy się na dane, overlay
liczący pudełka po swojemu pokazywałby TRZY pasy tam, gdzie walka widzi SZEŚĆ
pudełek o kształcie ciała — i pokazywałby to bez żadnego błędu. Tryb treningowy,
który kłamie o hitboxach, jest gorszy niż jego brak.

`greybox.ts`: 851 → 686 linii. `draw()` bierze teraz `SimState`, a nie surowe
`Int32Array` — bo `SimRead` operuje na meczu, nie na słowach.

Sprawdzone w przeglądarce (`?auto=1&training=1`, Chrome headless, CDP): overlay
rysuje pudełka, zero wyjątków na stronie. `npm run e2e` przechodzi z identyczną
osią czasu co przed zmianą (KO 14.7 s / 31.8 s, MATCH_END 34.3 s).

## Pomiar wydajności — NIE MA GO

HUD pokazuje `60 fps`, ale ta liczba pochodzi z Chrome headless bez GPU
(`--disable-gpu`, rasteryzacja programowa) i jest **wygładzonym licznikiem
`requestAnimationFrame`, a nie pomiarem**. Grey-box to canvas 2D, więc nie
obowiązuje go budżet 8 ms/klatkę z `docs/05-RENDER.md` — ten budżet dotyczy
potoku `@xeno/render`, który w kliencie NIE JEST podłączony. Żadnej liczby
wydajnościowej z tej sesji nie należy traktować jako zmierzonej.

## Integracja z `@xeno/render` — ile to kosztuje (zmierzone, nie oszacowane)

> **ZAPIS HISTORYCZNY — rachunek z sesji 6, rozliczony w sesji 7.** Wyszło
> taniej, niż stoi niżej, i to nie dlatego, że oszacowanie było złe, tylko
> dlatego, że „rozcięcie `createScene()`" (pół dnia) zrobił wątek renderu po
> swojej stronie i wystawił jako `createView()`. Po mojej stronie zostało
> `view.ts` i dwie linie aliasu. Pozycja „overlay treningowy na warstwie pixi
> (~2 h)" też odpadła: potok ma `setBoxes()` i `DebugOverlay`. Do rozliczenia
> zostaje ostatnia linijka tabeli — `greybox.ts` do kosza — i ona czeka na
> poprawkę `resize()` w potoku.


Stare uzasadnienie („brak `src/index.ts`, brak testów, niezmierzony budżet")
**przestało obowiązywać**: pakiet ma wejście publiczne, 56/56 testów i mediany
5.132 ms przy limicie 8 ms. Zostaje jedna twarda przeszkoda i dwie miękkie.

### Twarda: przeglądarka testu E2E nie ma WebGL-a

Zmierzone tą samą parą flag, której używa `tools/e2e/src/full-match.mjs`
(`--headless=new --disable-gpu`), przez CDP `Runtime.evaluate`:

```
{ "webgl2": false, "webgl1": false }                    ← flagi z e2e
{ "webgl2": true,  "renderer": "ANGLE (Google, Vulkan 1.3.0
  (SwiftShader Device …), SwiftShader driver)" }        ← + --enable-unsafe-swiftshader
```

Nie chodzi o „wolno rasteryzuje" — kontekstu nie ma **wcale**, więc
`Pipeline.create()` (pixi 8.19) rzuci przy starcie i klient nie wstanie.
Podłączenie potoku bez dopisania `--enable-unsafe-swiftshader` do
`full-match.mjs` **kasuje jedyny test przechodzący cały mecz**. Flaga jest
w pliku wątku E2E, nie w moim katalogu.

Drugi skutek tej samej flagi: scena idzie przez SwiftShader, więc klatka
zwalnia. Pętla nadrabia do `MAX_CATCHUP = 4` ticków na ramkę, czyli poniżej
~15 fps renderowania mecz zaczyna płynąć wolniej niż zegar ścienny i dobija do
`MATCH_TIMEOUT_MS`. Zapas jest (180 s na mecz trwający 34 s), ale nie jest
nieskończony; `renderScale` w `PipelineOptions` to zawór.

### Miękka 1: `scene.ts` z poligonu NIE jest gotowym adapterem

`packages/render/src/dev/scene.ts` składa całą scenę (pipeline + Background +
Floor + Camera + Feel + Actor ×2) — ale **sam tworzy i taktuje symulację**
(`createSim()`, `advance()`). W kliencie właścicielem symulacji jest `main.ts`,
a warstwa obrazu tylko rysuje. Trzeba więc rozciąć `createScene()` na
„zbuduj widok nad ISTNIEJĄCYM `SimState`" i „prowadź pętlę", i przenieść
pierwszą połowę do `apps/client`. To jest realna praca, nie „jedna linia
konstruktora" — moja poprzednia notatka była w tym miejscu zbyt optymistyczna.

### Miękka 2: overlay treningowy i alias

Overlay rysuje się dziś na canvasie 2D. W pixi trzeba go przełożyć na warstwę
`layers.hud` albo zostawić drugi canvas nad sceną. Dane ma już z właściwego
miejsca (`SimRead.boxes()`), więc to jest wyłącznie rysowanie.
Alias `@xeno/render` w `apps/client/vite.config.ts` to jedna linia — komentarz
przy nim jest już poprawiony, bo tłumaczył brak aliasu nieistniejącym powodem.

### Rachunek

| pozycja | koszt |
|---|---|
| flaga `--enable-unsafe-swiftshader` w `full-match.mjs` | 1 linia (nie mój plik) |
| alias + zależność `pixi.js` w bundlu klienta | 1 linia |
| rozcięcie `createScene()` na widok + pętlę | pół dnia |
| przeniesienie kamery na `render/src/camera.ts` (grey-box ma swoją przepisaną) | wchodzi w powyższe |
| overlay treningowy na warstwie pixi | ~2 h |
| usunięcie `greybox.ts` (686 linii) | gratis, po |

Razem: **jedna sesja**, pod warunkiem że flaga E2E wchodzi PIERWSZA i osobno —
inaczej pierwszy nieudany start pixi wygląda jak zepsuty klient, a nie jak
brakująca flaga przeglądarki.

## M6 — przegląd pozycji (STATUS.md pokazuje 0/14)

Lista w `docs/STATUS.md` opisuje stan sprzed trzech sesji i nikt jej nie
przeglądał. Przeszedłem ją pozycja po pozycji; **`STATUS.md` zostaje nietknięty**
(zbiorczy widok prowadzi wątek nadrzędny), poniżej jest werdykt.

| # | pozycja | werdykt | dowód |
|---|---|---|---|
| 1 | `content/src/fixed.ts` | **[x]** | jedno `toQ`, `boneToQ`; w hashach i round-tripach |
| 2 | `content/src/tables.ts` | **[x]** | `DIRECTION_BY_NAME` i reszta słowników, używane przez walidator |
| 3 | `content/src/schema.ts` | **[x]** | 68 reguł, `checkAll()` = 0 usterek na contencie z dysku |
| 4 | `content/src/compile.ts` | **[x]** | `MV_DIRECTION` obsłużone i przetestowane (round-trip) |
| 5 | `tzar-ekh.json` | **[x]** | 15 ruchów, komplet, przechodzi walidację |
| 6 | `vor-kal.json` | **[x]** | 16 ruchów, komplet |
| 7 | `content/arenas/` | **[x]** | trzy areny, `forceAdaptOne` na Null Chamber |
| 8 | test: walidator odrzuca każdą regułę osobno | **[x]** | **82 z 82 kodów** ma własny przypadek (sesja 7); jeden kod usunięty jako martwa gałąź |
| 9 | test: round-trip compile → read przez helpery z `proto` | **[x]** | `compile.test.ts`, czytany offsetami z kontraktu |
| 10 | test: hash stabilny, niewrażliwy na sekcję `visual` | **[x]** | **dopisane w tej sesji** — paleta/seed/materiał i pozy nie ruszają `hashSim`, ruszają `hashAll` |
| 11 | `ui/` — HUD (VIT, SURGE, ADAPT, A per oś, Integrity) | **[x]** | `Hud.svelte` + `AdaptMeter.svelte`, 13 testów `view-model` |
| 12 | `ui/` — overlay treningowy, wybór postaci/areny, menu | **[x]** | `Training.svelte`, `Select.svelte` (A per para), `Menu.svelte`; wszystkie podpięte w `Shell.svelte` i osiągalne z `main.ts` |
| 13 | `apps/client` — vite (:5175), pętla klatki, mapowanie klawiszy | **[x]** | stały krok 60 Hz, `input.ts` z edge bufferem i localStorage |
| 14 | Vite wstaje na :5175 bez błędów w konsoli | **[x]** | serwuje na 5175 (`--strictPort`); ten sam kod przechodzi cały mecz bez wyjątków pod `npm run e2e` |

**14 × [x]** — pozycja 8 domknięta w sesji 7.

Uwaga do pozycji 12: te trzy ekrany nie były „do zrobienia" — powstały w sesji 5
i są w pełni podpięte. `Select.svelte` liczy `predictAdapt(postać, arena)` dla
każdej pary i wypisuje rozbicie per oś (`dom`, `±tol`, `arena`, `σ`), czyli
pokazuje konsekwencję counterpicku PRZED rundą; `Menu.svelte` ma tabelę
przypisań klawiszy z przechwytywaniem; `Training.svelte` — pudełka, licznik
klatek ruchu, frame advantage i historię wejść. Tryb treningowy jest
przełącznikiem (F1 / przycisk w menu), a nie osobnym trybem meczu — i tak
brzmi pozycja w M6 („overlay treningowy"). Osobny tryb z resetem pozycji
i nieskończonym VIT to zakres M7, nie ta lista.

## Testy — stan dosłowny

```
content  135 / 135   fail 0   ← +49 w sesji 7 (pokrycie walidatora)
sim       52 /  52   fail 0
netcode   42         pass 38  fail 0  skipped 4 (wymagają serwera)
proto     18 /  18   fail 0
ui        13 /  13   fail 0
render    56 /  56   fail 0
------------------------------------------------
npm test: tests 316 · pass 312 · fail 0 · skipped 4
npm run e2e: kod 0 (FT2, KO w obu rundach, 2–0, brak wyjątków)
```

`npx tsc --noEmit -p tsconfig.json`: **0 błędów w całym repo.**

Warto odnotować, bo to jest ten sam przebieg: w środku sesji `tsc` pokazywał
przejściowo 5 błędów składni w `packages/render/src/lights.ts` (wątek renderu
pisał w tym pliku). `npm run e2e` przechodził **wtedy też** — patrz „Dowód, że
przełącznik jest naprawdę rozprzęgnięty".

## Zgłoszenia do kontraktu (packages/proto)

1. brak pola na klatki invuln/armor ruchu (Blade Guard, Silent Step) — **wchłonięte**
2. `envSensitive` per RUCH degraduje się do maski per postać — **wchłonięte**
3. brak `MV_INSTALL_DURATION` (Apex Predator „install 12s")
4. brak sekcji poz w buforze (hash domykany osobno w `foldPoses`)
5. `CharacterDef.stats` nie ma `pushW/pushH`, choć bufor ma `CH_PUSH_W/H`
6. `MoveDef.input` nie ma `direction` (bufor ma `MV_DIRECTION`) — **wchłonięte**
7. brak wyliczeń dla palety areny i rodzajów hazardów
8. **NOWE — `H_ARENA` trzyma indeks, a `MatchConfig.arenaId` identyfikator, i nic
   w kontrakcie tego nie mówi.** Nazwa pola sugeruje id. Kosztowało to usterkę
   opisaną wyżej i będzie kosztować znowu. Albo `H_ARENA` ma trzymać `arenaId`,
   albo pole ma się nazywać `H_ARENA_INDEX`.
9. ~~`packages/sim` nie dostarcza implementacji `SimRead`~~ — **załatwione**:
   `createRead()` istnieje, `greybox` z niego korzysta, duplikat wycięty.
10. ~~brak `charHurtboxOffset()` / `arenaOffset()` / `findArenaIndex()`~~ —
   **załatwione**, przepięte dwa miejsca po mojej stronie:
   * `greybox.arenaRecord()` — `findArenaIndex` + `arenaOffset` zamiast ręcznej
     pętli po `C_ARENA_TABLE` z zaszytą stałą `5` w miejscu `C_ARENA_COUNT`;
   * `compile.test.ts` / `defaultHurtboxes()` — `charHurtboxOffset` +
     `charHurtboxCount`. To była wada testu, nie tylko brzydota: round-trip
     liczący offset WŁASNĄ arytmetyką dowodził zgodności bufora z tą arytmetyką,
     a nie z tą, której użyje symulacja.
   `compile.ts` i `schema.ts` zostają bez zmian i to jest poprawne: kompilator
   offsety WYLICZA przy zapisie (`w.reserve`), a walidator nie dotyka bufora
   w ogóle — pracuje na obiektach z JSON-a. Helpery są do ODCZYTU.
11. ~~`render/src/read.ts` liczy własne, syntetyczne hurtboxy~~ — **załatwione
   przez wątek renderu w trakcie tej sesji**: `read.ts` usunięty, pakiet
   reeksportuje `createRead()` z `@xeno/sim`. To była ta sama kopia, którą
   `greybox` wyciął sesję wcześniej; zostawała jedna i już jej nie ma.
12. **NOWE (do wątku renderu, nie do kontraktu) — `Pipeline.resize()` wywala
   `PostStack`.** Pełny ślad w sekcji „JEDNA rzecz blokuje…". Dopóki to stoi,
   pixi nie może być domyślne: pierwsza zmiana rozmiaru okna kasuje asercję
   „brak wyjątków na stronie" w `npm run e2e`.
13. **NOWE — `ViewOptions.renderScale` nie ma jak być ustawione z adresu.**
   Na SwiftShaderze pełny mecz na potoku dobija do `catchup = 3` przy limicie 4.
   Zapas jest wąski, a jedynym zaworem jest `renderScale`. Klient go dziś nie
   podaje — dołożę `?scale=`, gdy pixi będzie kandydatem na domyślne; wcześniej
   byłby to parametr bez zastosowania.

## Następny krok

1. ~~sterownik CDP do repo jako test E2E~~ · ~~`SimRead` zamiast `collectBoxes()`~~
   · ~~flaga `--enable-unsafe-swiftshader`~~ · ~~alias i przełącznik warstwy~~ —
   wszystko zrobione.
2. **Wątek sim przełącza `combat.ts` na `CH_HURTBOX_OFF/COUNT`** i wyrzuca
   `torsoSegment` / `legsSegment` / `headSegment`. Dane czekają od sesji 6.
3. **Wątek renderu: `Pipeline.resize()` → `PostStack.setSource()`.** To jedyna
   pozycja między dzisiejszym stanem a „pixi domyślne".
4. Po tym: `?render=pixi` do `tools/e2e` jako DRUGI przebieg (nie zamiana —
   grey-box ma zostać testowany, bo to jedyna warstwa bez WebGL-a), potem
   przełączenie domyślnej warstwy, potem `greybox.ts` (686 linii) do kosza.
5. `?scale=` do sterowania `renderScale`, gdy zapas `catchup` zacznie uwierać.
