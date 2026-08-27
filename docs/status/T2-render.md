# T2 — render
Ostatnia aktualizacja: 2026-08-25, sesja 9

## Skrót dla tego, kto czyta pierwszy raz

```
npm test                       364 testy, 360 pass, 0 fail, 4 skipped   (render 104/104)
npx tsc --noEmit               czysto
npm run fuzz                   100 meczów × 3600 klatek, 0 rozjazdów
npm run e2e                    kod 0, 9 asercji, pełny mecz FT2
capture.ts resize              11/11 kroków + 90 klatek przeciągania ramki, 0 błędów GL
capture.ts resize mat=crystal  11/11 kroków z odczepem bufora tła, 0 błędów GL
capture.ts bench               kontrola liniowości PRZESZŁA, budżet SPEŁNIONY
klient ?render=pixi            9361 ticków, 3 zmiany rozmiaru okna, ZERO wyjątków
```

Trzy rzeczy, które się zmieniły w stosunku do sesji 8:

1. **`Pipeline.resize()` jest naprawione i UDOWODNIONE** — kontrolą negatywną,
   która odtwarza ślad stosu ze zgłoszenia #12 co do linii.
2. **Post-processing jest zmierzony**: cały łańcuch **≈ 0.2 ms** (0.12–0.30
   w dwóch przebiegach), czyli poniżej 12 % zapasu 2.92 ms. Budżet trzyma:
   p95 **6.616 ms** przy 8 ms.
3. **`materials/crystal` czyta prawdziwy bufor tła** i to kosztuje **2.39 ms** —
   87 % całego zapasu, osiem razy tyle, co cały post. Jest domyślnie wyłączone
   i włącza się samo tylko dla obsady z materiałem kryształu, której dziś
   w contencie nie ma. Powód tej ceny jest zmierzony, nie zgadnięty.

Plus czwarta, o której nie było w zadaniu: **wymieniłem kontrolę poprawności
pomiaru**, bo stara przestała działać w chwili, gdy doszedł post, i pokazywała to
uczciwie — unieważniając własny raport. Nowa kontrola przechodzi z resztą 1.5 %.

---

## ETAP 1 — `resize()`: naprawione i czym to teraz łapię

### Co było zepsute

Zgłoszenie #12 z `docs/status/T5-content-ui.md`. Poprawka **była już w repo**,
gdy zaczynałem — poprzednia sesja zdążyła ją napisać i nie zdążyła zaraportować.
Nie wolno było tego przyjąć na słowo, więc pierwsze, co zrobiłem, to **cofnąłem
ją i sprawdziłem, czy defekt wraca**.

Wraca, i to co do linii:

```
TypeError: Cannot read properties of null (reading '0')
  at BindGroup.setResource      (pixi 8.19)
  at PostStack.setSource        (render/src/post/index.ts:329)
  at <onResizeTargets>          (render/src/view.ts:92)
  at Pipeline.rebuildTarget     (render/src/pipeline.ts:141)
  at Pipeline.resize            (render/src/pipeline.ts:104)
```

To jest ten sam ślad, co w zgłoszeniu #12 (tam: `post/index.ts:316`,
`view.ts:92`, `pipeline.ts:125`, `pipeline.ts:103` — numery linii przesunęły się
o tyle, ile kodu doszło od tamtej pory). Czyli: poprawka jest właściwa, defekt
był realny, a nie „wygląda na naprawione".

**Przyczyna**: `rebuildTarget()` robił „zniszcz starą teksturę, stwórz nową".
Post trzyma tę teksturę jako `uTexture`, więc po `destroy()` dostawał martwą
grupę wiązań. **Poprawka**: `rt.resize()` — TEN SAM obiekt tekstury, ta sama
`TextureStyle`, żaden zasób shadera nie wymaga przepięcia. Przy okazji znika
odtwarzanie tekstury na GPU przy każdym drgnięciu ramki okna.

### Czym to łapię — DWIE sieci, bo jedna nie wystarcza

**(a) `packages/render/test/resize.test.ts` — 17 testów w `npm test`, bez GPU.**

To jedyny plik w katalogu, który dotyka `pipeline.ts` i `post/index.ts` — przez
MODEL pixi (`test/pixi-stub.ts`). Model odwzorowuje dokładnie jedną rzecz:
zniszczenie `TextureSource` unieważnia grupy wiązań, które go trzymają.

**Model ma własną kontrolę negatywną i jest ona pierwszym testem w pliku.**
Odtwarza stary wzorzec przebudowy i WYMAGA, żeby model rzucił. Model, którego
nie da się zapalić na czerwono, nie jest testem — jest dekoracją.

Sprawdzone też w drugą stronę, na prawdziwym kodzie: po cofnięciu poprawki
w `pipeline.ts` **pada 10 z 13 ówczesnych testów**, a obie kontrole negatywne
dalej przechodzą (bo one nie zależą od `Pipeline`).

Przypadki, o które prosiło zadanie, plus te, które doszły przy okazji:

| przypadek | test |
|---|---|
| `resize()` PRZED pierwszym `draw()` | ✔ (to ta ścieżka wywalała klienta) |
| rozmiar JUŻ OBOWIĄZUJĄCY | ✔ + asercja **0 przepięć zasobów** |
| mniejszy / większy / powrót | ✔ 5 kroków, klatka po każdym |
| 60 kolejnych `resize()` (przeciąganie ramki) | ✔ **0 tekstur stworzonych, 0 zniszczonych** |
| rozmiar zdegenerowany (0 px, 1 px) | ✔ bez celu o zerowym boku i bez dzielenia przez zero |
| `setRenderScale()` — ta sama ścieżka | ✔ + przycinanie do 0.5–1.0 |
| `resize()` i `setRenderScale()` przeplatane | ✔ |
| bufor tła refrakcji (nowy, trzeci cel) | ✔ zmienia rozmiar W MIEJSCU |
| composite postu zostaje po zmianie rozmiaru | ✔ |
| `destroy()` NAPRAWDĘ niszczy | ✔ — model odróżnia sprzątanie od zmiany rozmiaru |

**(b) `capture.ts resize` — prawdziwy Chrome, prawdziwy WebGL2, prawdziwe GPU.**

```
node --experimental-strip-types packages/render/tools/capture.ts resize
→ docs/shots/resize.json, kod wyjścia 0 przy ok, 1 przy awarii
```

Model łapie cykl życia zasobu; ten sprawdzian łapie to, czego model nie zna —
niekompletny framebuffer, załącznik o złym rozmiarze, błąd zgłoszony przez
sterownik. Scena jest PEŁNA i ta sama, którą mierzy `bench.ts`.

Po każdym kroku: 6 klatek, `gl.getError()` do pustej kolejki, sprawdzenie
rozmiarów potoku i postu, wyłapywanie `window.onerror`. Na koniec 90 kolejnych
`resize()` z rysowaniem — bo użytkownik nie zmienia rozmiaru raz, tylko ciągnie
za róg.

Wariant `mat=crystal` przepuszcza to samo przez DRUGĄ ścieżkę `render()` —
tę z odczepem bufora tła i trzecim celem do zmiany rozmiaru
(`docs/shots/resize-crystal.json`). Bufor tła idzie za rozmiarem w miejscu:
1280×720 → 640×360, 900×520 → 450×260, przy `renderScale` 0.5 → 320×180.

**Ten sprawdzian też ma kontrolę negatywną**: uruchomiony na cofniętej poprawce
kończy się kodem 1 i zwraca ten ślad stosu, który jest wyżej.

Oba przebiegi, na kodzie który jest w repo:

```
capture.ts resize                    11/11 kroków, 90 klatek przeciągania, 0 błędów GL, kod 0
capture.ts resize … mat=crystal      11/11 kroków, odczep włączony, 0 błędów GL, kod 0
```

**(c) I to, co naprawdę rozstrzyga — PEŁNY KLIENT NA WARSTWIE `?render=pixi`,
z trzema zmianami rozmiaru okna W TRAKCIE MECZU.**

Sterownik jednorazowy (CDP, nie wszedł do repo — `tools/e2e` należy do wątku
klienta). `?auto=1&render=pixi`, `Emulation.setDeviceMetricsOverride` na
900×520 → 1600×900 → 1280×720 plus zdarzenie `resize`:

```
warstwa    pixi          (bez zejścia awaryjnego — `layerNote: null`)
ticków     9361          runda 2, wynik 1–1, fps 60, catchup 1
wyjątki    BRAK
```

To jest dokładnie ta asercja, którą zgłoszenie #12 blokowało: „brak wyjątków na
stronie" przy zmianie rozmiaru okna, na warstwie pixi.

**Uczciwie o tym, czego ten przebieg NIE pokazał**: mecz nie doszedł do
`MATCH_END` w oknie 150 s — obaj gracze stali bezczynnie od 3138 klatki.
Przebieg kontrolny na `?render=greybox`, z tym samym sterownikiem i tymi samymi
zmianami rozmiaru, zachował się **identycznie** (9348 ticków, runda 2, 1–1, obaj
bezczynni od 3138). Czyli to nie jest własność potoku, tylko albo trybu `?auto=1`,
albo mojego nadpisania viewportu. Nie diagnozowałem dalej — `npm run e2e` bez
nadpisania viewportu dochodzi do `MATCH_END` w 34 s.

---

## ETAP 2 — post-processing i wszystko, co po scenie: ZMIERZONE

Odtworzenie: `node --experimental-strip-types packages/render/tools/capture.ts bench`
(~7 min). Wynik: `docs/shots/bench.json`.

### Najpierw: STARA KONTROLA POMIARU BYŁA ZŁA I TRZEBA JĄ BYŁO WYMIENIĆ

To jest najważniejsza rzecz w tym etapie, bo bez niej wszystkie liczby niżej
byłyby do wyrzucenia.

Sesja 7 miała kontrolę „narysuj scenę dwa razy, musi kosztować ~2×" i pokazywała
1.87. **Po dołożeniu postu spadła do 1.46** i raport sam się unieważnił —
poprawnie, bo tak został napisany. Poprawka „dokładaj do niewyczyszczonego celu"
dała jeszcze gorzej: **0.05**.

Diagnoza NIE jest o pomiarze, tylko o sprzęcie, i jest poparta licznikiem
draw calli:

| | draw calle | czas GPU |
|---|---|---|
| `pelna` | 8 | 5.21 ms |
| `dubel` (scena 2×) | **12** | +0.22 ms |

Drugi przebieg **NAPRAWDĘ poszedł** — draw calli przybyło. Kosztował 5 % tego,
ile kosztuje scena. Apple rasteryzuje kafelkowo i usuwa wypełnienie przykryte
nieprzezroczystą geometrią; tło jest jednym nieprzezroczystym quadem na cały
kadr, więc drugi taki quad unieważnia pracę pierwszego. Żadna kontrola oparta na
powtórzeniu przebiegu nie ma tu prawa zadziałać.

**Kontrola, która działa, mierzy to, czego pominąć się nie da: LICZBĘ PIKSELI.**

```
GPU    ANGLE (Apple, ANGLE Metal Renderer: Apple M2)
WebGL  2.0 (OpenGL ES 3.0 Chromium)
kadr   1280×720, renderScale 1.0, 8 draw calli
scena  Slag Foundry · TZAR-EKH 18 kości/214 tris · VOR'KAL 16 kości/172 tris
rafGap mediana 16.7 ms — pętla chodzi w tempie prawdziwego vsync 60 Hz
```

| renderScale | pikseli | czas GPU |
|---|---|---|
| 0.5 | 230 400 (1×) | **2.067 ms** |
| 0.707 | 460 645 (2×) | **3.079 ms** |
| 1.0 | 921 600 (4×) | **5.248 ms** |

Prosta przez punkty SKRAJNE: koszt stały **1.007 ms** + **4.603 ms na megapiksel**.
Przewidziany punkt środkowy 3.127 ms, zmierzony **3.079 ms**.

Punkt środkowy nie brał udziału w dopasowaniu prostej — jest niezależnym
sprawdzianem i leży na niej z resztą **1.5 %**. Zegar ślepy na pracę GPU
dałby trzy razy to samo, czyli nachylenie zero.

### Budżet

Zegar GPU (`EXT_disjoint_timer_query_webgl2`, nanosekundy), N = 1300 klatek
pełnej sceny, **w najdroższym stanie kadru** — aberracja wymuszona na 3 px
w każdej klatce, bo budżet ma pokrywać najgorszy przypadek, nie średnią.

| | ms |
|---|---|
| mediana | **5.348** |
| **p95** | **6.616** |
| średnia | 5.433 ± 0.032 |
| max | 30.348 (pojedynczy zryw) |
| budżet | 8.00 |

**MIEŚCIMY SIĘ. Zapas 1.2×.**

Dla porównania: przebieg poprzedni na tym samym kodzie dał p95 **5.735**. Rozrzut
p95 między przebiegami (5.7–6.6) jest większy niż koszt całego postu — i to jest
informacja o tym, jak ciasno robi się przy 8 ms, a nie o kodzie.

Zegar ścienny na tych samych klatkach: mediana **0.30 ms**. To NIE jest koszt
klatki, tylko koszt składania poleceń po stronie CPU — `gl.finish()` w tym
środowisku nie synchronizuje. Werdykt idzie wyłącznie z zegara GPU.

### Rozbicie na etapy

Ablacja blokowa, **5 przeplecionych rund** po 18 klatek rozgrzewki + 60 próbek
na konfigurację (300 próbek łącznie).

**Rund jest pięć, a nie jedna, i to też jest poprawka po błędnym przebiegu.**
Przy jednej rundzie każda konfiguracja miała dokładnie jedną pozycję
w przebiegu, a błąd standardowy liczony z próbek wewnątrz bloku nie widział nic,
co zmienia się między blokami. Wyszło z tego pięć konfiguracji z JEDNYM etapem
postu tańszych od konfiguracji bez ani jednego etapu — i to „istotnie", przy
SE 0.03 ms. Włączenie etapu nie może zmniejszyć pracy GPU, więc błędem był
pomiar. Przy pięciu rundach każda konfiguracja odwiedza pięć momentów przebiegu
i rozrzut między nimi wchodzi do błędu.

| etap | ms | udział |
|---|---|---|
| **tło** (fBm + domain warping) | **3.694** | **69 %** |
| composite + clear | 0.531 | 10 % |
| podłoga + postacie | 1.153 | 21 % |
| **suma = pełna klatka** | **5.378** | |

**ANOMALIA PRZYKRYCIA — dotyczy podłogi ORAZ postaci.** Wyłączenie podłogi
PODNOSI czas GPU o **1.742 ms** (5.378 → 7.120). Podłoga jest nieprzezroczysta
i zasłania dolną część kadru, więc przy niej włączonej część drogiego shadera
tła w ogóle się nie liczy. To samo dotyczy postaci — ich „koszt" wychodzi
**−0.004 ms**, czyli w granicach zera.

**Kosztu warstwy ZASŁANIAJĄCEJ nie wolno podawać jako `pelna − bez_warstwy`.**
Rozbicie w tabeli jest addytywne i tej konfiguracji nie używa.

### POST-PROCESSING — ile naprawdę kosztuje

```
baza `bez_postu` (pełna scena, composite bez ani jednego etapu)   5.082 ms
pełna klatka ze wszystkimi etapami                                5.378 ms
```

**CAŁY POST: 0.297 ± 0.040 ms** — 7σ, czyli zmierzone, nie zgadnięte.

Przebieg poprzedni na tym samym kodzie dał **0.121 ± 0.066 ms**. Rozrzut między
przebiegami (0.12–0.30) jest większy od błędu w każdym z nich osobno, więc
uczciwa odpowiedź brzmi: **post kosztuje około 0.2 ms i w żadnym przebiegu nie
przekroczył 0.35 ms** — przy 2.92 ms zapasu, czyli **poniżej 12 % budżetu postu**.

Rozbicie na etapy, przy niepewności 2× SE:

| etap | ms | 2× SE | rozstrzygnięty? |
|---|---|---|---|
| bloom (3 przejścia w 1/16 pikseli) | **0.256** | ±0.10 | **tak** |
| winieta | **0.137** | ±0.10 | **tak** |
| ziarno | 0.085 | ±0.12 | nie |
| aberracja (przy 3 px) | 0.032 | ±0.12 | nie |
| grading | 0.027 | ±0.08 | nie |

**Suma etapów (0.537) jest WIĘKSZA od kosztu całego postu (0.297)** i to jest
ostrzeżenie, nie ciekawostka: różnice na poziomie 0.03–0.14 ms leżą przy
rozdzielczości przyrządu i nie sumują się addytywnie. **Cytowalna jest suma
całego postu, nie pojedynczy etap.** Jedyny wniosek o etapach, który się broni:
**bloom jest jedynym, który cokolwiek kosztuje**, i to nie dlatego, że jest
drogi, tylko dlatego, że jako jedyny ma własne przejścia. Reszta to gałęzie
w shaderze, który i tak pobiera ten texel — i kosztują mniej, niż pomiar potrafi
rozróżnić.

Aberracja mierzona przy 3 px (§5: „impuls do 3 px"). Przy 0 px shader wchodzi
w gałąź bez próbkowania i etap kosztuje zero — mierzenie go w klatce bez
trafienia byłoby prawdą o tej jednej klatce, a nie o efekcie.

### Odczep bufora tła (refrakcja kryształu) — DROGI I WIADOMO DLACZEGO

```
pełna klatka bez odczepu    5.378 ms
pełna klatka z odczepem     7.763 ms
KOSZT ODCZEPU               2.385 ± 0.060 ms      (przebieg poprzedni: 2.556 ± 0.068)
```

**To jest 87 % całego zapasu 2.92 ms i osiem razy tyle, co cały post.**
Spodziewałem się ~0.2 ms (kopia w 1/4 pikseli). Pomyliłem się o rząd wielkości
i powód jest ten sam, co w anomalii przykrycia:

> **Rozbicie klatki na fazy KASUJE usuwanie powierzchni przykrytych.** W fazie
> tła nic tła jeszcze nie zasłania, więc drogi shader liczy się na KAŻDYM
> pikselu kadru. Podłoga oszczędzała na tym 1.74 ms — i ta oszczędność znika.
> Sama kopia bufora to mniejsza część rachunku.

Dlatego odczep jest **wyłączony domyślnie i włącza się sam** tylko wtedy, gdy
któraś postać ma materiał czytający bufor tła (`materialNeedsRefraction`). Dziś
to jedna postać w rosterze docelowym (KHRYSOL) i **żadna z dwóch, które są
w contencie** — więc dzisiejsza gra nie płaci za to nic. Klatka bez odczepu
kosztuje dokładnie tyle, ile kosztowała.

**Zanim KHRYSOL wejdzie, to musi stanieć, i wiadomo którędy.** Tło zjada 69 %
klatki i jest jedynym miejscem z takim zapasem. Najbardziej obiecująca droga
(NIE zrobiona, do rozstrzygnięcia z pomiarem): renderować tło RAZ, do małego
bufora w połowie rozdzielczości, i skalować je w górę na kadr — wtedy bufor
refrakcji jest za darmo, a tło kosztuje ~0.92 zamiast 3.69 ms. Tło to
niskoczęstotliwościowe fBm, więc jest szansa, że różnicy nie widać; wymaga to
własnego zrzutu porównawczego, bo dotyka dominującego elementu obrazu.

### `renderScale` — dźwignia potwierdzona po raz drugi

| renderScale | czas GPU (średnia) | p95 |
|---|---|---|
| 1.0 | 5.248 ms | 6.027 |
| 0.5 | **2.067 ms** | 2.892 |

**Zysk 2.54×** przy 4× mniej pikseli. Sesja 7 mierzyła 3.11× — różnica bierze
się z kosztu stałego (1.007 ms), który skalowania nie widzi, i z postu, którego
wtedy nie było. Dźwignia dalej jest największą, jaką mamy, i dalej jest
pierwszym narzędziem przy spadku klatek (§2).

---

## ETAP 3 — M3 domknięte

### `secondary.ts` — kod był, TESTÓW NIE BYŁO, i testy znalazły trzy defekty

`packages/render/test/secondary.test.ts`, 25 testów. Zasada: **mierzymy
zjawisko, nie stałą**. Asercja „`BREATH_Q12 === 40`" nie sprawdza niczego poza
tym, że ktoś przepisał liczbę.

**Defekt 1 — `dt = 0` ZEROWAŁO warstwę zamiast ją zatrzymać.** `step()` robił
`offset.fill(0)`, gdy `dt <= 0`. A `dt <= 0` to klatka po rollbacku (czas widoku
się cofa, `view.ts` podaje wtedy 0) albo pauza. Skutek: jednoklatkowy powrót
wszystkich kończyn do pozy autorowanej i natychmiastowy powrót do wychylenia —
strzał pozy. Nagłówek `view.ts` obiecuje wprost coś innego („warstwy kosmetyczne
po prostu stoją tę jedną klatkę"). Przy 8 klatkach rollbacku na 120 ms pingu
takich klatek jest w meczu sporo. Teraz `dt <= 0` wychodzi bez dotykania
`offset`; zerowanie zostało tylko przy `strength <= 0` (tryb czytelności), gdzie
o zerowanie właśnie chodzi.

**Defekt 2 — „dryf przy ρ > 2.0" NIE DAWAŁ opóźnienia.** §3 pkt 4 mówi
„kończyny płyną Z OPÓŹNIENIEM". Zmierzone na `chain(5)`, G = 2, koniec łańcucha:

| ρ | dojście do 90 % pozy | ustanie (±2 %) | przeregulowanie |
|---|---|---|---|
| 1.0 (bez dryfu) | 15 kl. | 21 kl. | 0.2 % |
| 3.2, **przed poprawką** | **14 kl.** | 59 kl. | 18.3 % |
| 3.2, **po poprawce** | **22 kl.** | 60 kl. | 12.0 % |

Przed poprawką kończyna dochodziła do pozy o klatkę SZYBCIEJ. Spadek sztywności
wydłużał okres drgań, a równie mocny spadek tłumienia skracał narastanie — obie
zmiany się znosiły i zostawało samo przeregulowanie. Nowe współczynniki
(`K_DRIFT_DROP = 0.78`, `RATIO_DRIFT_DROP = 0.35`) dobrane **przemiataniem
z pomiarem**, nie z palca: dojście 1.47× dłuższe, ustanie 2.9× dłuższe,
przeregulowanie 12 % — czyli „lekkie", tak jak było w zamiarze.

**Defekt 3 — reguła „nogi nie oddychają" była opisana, ale nie do sprawdzenia.**
Wagi oddechu liczyło `character.ts`, czyli plik ciągnący pixi.js, więc żaden
test w `node --test` nie mógł ich dotknąć. Domyślna heurystyka w `secondary.ts`
brała GŁĘBOKOŚĆ W ŁAŃCUCHU — a noga i klatka piersiowa wiszą na rooncie na tej
samej głębokości, więc `defaultBreath()` kazał nogom oddychać dokładnie tak samo
jak torsowi, wbrew własnemu komentarzowi. `breathWeights()` (po nazwach kości)
przeniosło się do `secondary.ts`, `character.ts` podaje same nazwy, a ścieżka
awaryjna ma teraz **uczciwy** komentarz i **test pilnujący, że opis się z nią
zgadza**.

Poza tym testy pokrywają: wagę inercji rosnącą w łańcuchu, root, który nie drga,
opadanie ∝ G areny, brak reakcji na stałą prędkość, brak strzału na pierwszej
klatce, oddech (amplituda maleje z VIT, częstość rośnie — postać dyszy), bramkę
oddechu bez skoku, impuls trafiający w PRĘDKOŚĆ (szczyt wychylenia nie wypada na
klatce impulsu), odbicie impulsu z `facing`, twardy limit `MAX_OFFSET_Q12` przy
400 impulsach, próg dryfu dokładnie na ρ = 2.0, nasycenie dryfu, `reset()`
sprowadzający warstwę do stanu świeżej instancji, determinizm co do bitu i brak
alokacji w pętli.

Jeden test jest o GEOMETRII, nie o defekcie: przyspieszenie WZDŁUŻ kości nie daje
momentu i to jest poprawne. Zero w takim ustawieniu wygląda jak brak reakcji
i raz już mnie na to nabrało.

### `materials/crystal` — refrakcja jest teraz PRAWDZIWA

Do tej sesji refrakcja była **udawana**: brała się z normalnej, nie z żadnego
bufora. Przez kryształ nie było widać tła, tylko jego imitację.

**Co doszło w potoku.** `Pipeline.setRefraction(true)` rozbija klatkę na fazy:

```
[1] warstwa `bg` → render target          (tło, jeden quad na cały kadr)
[2] blit render targetu → `refractTex`    (połowa rozdzielczości)
[3] reszta warstw → render target, BEZ czyszczenia
```

05-RENDER §3 mówi wprost „screen-space refraction **z bufora tła**", nie z całej
sceny — i to jest o rząd taniej, bo tło jest już policzone i wystarczy je
PRZEPISAĆ. Widoczność warstw na czas fazy idzie z osobnego pola `wanted`, więc
faza nie ma jak nadpisać tego, co ustawiło profilowanie (jest na to test).

**Co doszło w materiale.** Trzy rzeczy, których wymaga §3 i GDD §8.1:

1. **Refrakcja screen-space** — `uRefract` próbkowane po `gl_FragCoord`,
   przesunięcie wzdłuż poprzecznej składowej normalnej, rosnące ku krawędziom
   kości i z grubością (dłuższa droga optyczna).
2. **Rozszczepienie chromatyczne** — każdy kanał ma własny współczynnik
   załamania (0.82 / 1.00 / 1.22), więc każdy próbkuje tło z INNYM
   przesunięciem. To jest dyspersja z definicji. Poprzednia wersja rozszczepiała
   samo światło kluczowe, czyli robiła kolorowy odblask, a nie tęczę.
3. **Pęknięcia trwałe** — sieć jest w materiale ZAWSZE, Integrity steruje
   wyłącznie jej jasnością. KHRYSOL nie regeneruje Integrity w ogóle.

Doszły też **ścianki z własnym nachyleniem** (numer ścianki z pary płaszczyzn
cięcia, stały w obrębie ścianki). Bez tego kryształ był gładką rurką z ciemnymi
szwami — a to, co odróżnia kryształ od szkła, to płaskie ścianki łapiące światło
pod różnymi kątami.

**Że refrakcja NAPRAWDĘ działa — zmierzone, nie ocenione.** Ablacja
(`transmisja = 0`) na tym samym kadrze:

```
pikseli sylwetki             3421
zmienionych o > 2 poziomy    3063  (89.5 %)
średnia zmiana               30.71 poziomu (z 255), maks 193
na kanał R / G / B           28.46 / 26.34 / 20.98
```

Kanały różnią się między sobą — **to jest rozszczepienie chromatyczne widoczne
w liczbach**, nie deklaracja. R przesuwa się najmocniej, B najsłabiej, zgodnie
z przyjętymi współczynnikami i ciepłą barwą tła.

**Uczciwie o tym, czego na zrzucie NIE widać.** Zniekształcenie jest słabe, bo
tło za postaciami w tym kadrze jest gładkim gradientem — refrakcja gładkiego
gradientu to prawie ten sam gradient. Widać barwę i pociemnienie, nie widać
„falowania". Żeby to było widać, kryształ musi stanąć przed strukturą.

**Pierwsza wersja materiału była BIAŁA.** Mnożyła barwę bliską bieli przez
ambient 1.7 i światło kluczowe 0.34 + 0.78·ndl, więc wychodziła powyżej 1.0 na
całej powierzchni — po tone mappingu w poście płaska biała sylwetka, w której
nie było widać ani ścianek, ani refrakcji. Refrakcji nie da się zobaczyć na
czymś, co i tak jest ścięte do bieli. Sonda `return vec4(refr, 1.0)` rozstrzygnęła
to w jednym zrzucie: bufor był w porządku, blakł materiał.

**Jak to obejrzeć.** Roster ma dwie postacie i obie są z chityny, więc doszedł
podgląd materiału gatunku spoza rostera:

```
node --experimental-strip-types packages/render/tools/capture.ts shot docs/shots/crystal.png "mat=crystal"
```

`?mat=crystal|gas|swarm|mycelium|parasite` — narzędzie do zrzutów, nie mechanizm
gry. Materiał jest DANYMI postaci i `ViewOptions.debugMaterial` mówi to wprost.

---

## ETAP 4 — `?scale=` (zgłoszenie #13)

`ViewOptions.renderScale` istniał, ale dawał się ustawić **wyłącznie przy budowie
widoku**. Doszła dźwignia w czasie działania:

```ts
view.setRenderScale(0.5);   // przycinane do 0.5–1.0
view.renderScale;           // po przycięciu, więc niekoniecznie to, co zadano
```

Przebudowa idzie DOKŁADNIE tą samą ścieżką co `resize()` — render targety
zmieniają rozmiar w miejscu, żadna tekstura nie ginie, i jest na to osobny test.

**Co zostaje po stronie klienta** (nie ruszałem, to nie mój katalog):
`apps/client/src/view.ts` ma już `RenderViewOptions.renderScale`, ale
`ViewDeps` (linia 98) go nie niesie, a `main.ts:185` go nie podaje. Do `?scale=`
brakuje trzech rzeczy: pola w `ViewDeps`, przekazania w `createViewLayer()`
i parsowania parametru. Metoda `setRenderScale()` na widoku jest już dostępna,
gdyby klient chciał zjeżdżać ze skalą w reakcji na spadek klatek, a nie tylko
przy starcie.

---

## Znalezione przy okazji

**`source.test.ts` przepuszczał ten defekt, dla którego powstał.** Dwa razy
w tej sesji wstawiłem backtick do komentarza w bloku GLSL i dwa razy plik
przestał się parsować. Test „bloki GLSL nie zawierają backticków" **za pierwszym
razem nie zapalił się** — jego heurystyka („urwany blok nie zdąży zawierać
`vec` ani `float `") zawodzi, gdy backtick stoi daleko od początku shadera.
Doszedł sygnał mocny: **co stoi zaraz ZA zamykającym backtickiem**. Blok, który
kończy się poprawnie, ma za sobą `;`, `,`, `)`, `}` albo koniec linii — nie
dalszy ciąg komentarza. Za drugim razem zapalił się poprawnie i nazwał rzecz po
imieniu.

**Anomalia przykrycia dotyczy też POSTACI, nie tylko podłogi.** Sesja 7 opisała,
że wyłączenie podłogi PODNOSI czas GPU. To samo dotyczy warstwy postaci —
`zegarGpu.postacie` potrafi wyjść ujemne. Kosztu warstwy ZASŁANIAJĄCEJ nie wolno
podawać jako `pelna − bez_warstwy` i raport mówi to teraz wprost dla obu.

**`read.ts` — nieaktualne w poprzednim statusie.** Notatka o współdzielonych
buforach `vitOut`/`adaptOut`/`comboOut`/`moveOut` dotyczyła `render/src/read.ts`,
którego już nie ma (pakiet reeksportuje `createRead()` z `@xeno/sim`). Jeśli ta
pułapka nadal istnieje, to w `packages/sim/src/read.ts` i należy do wątku T1 —
przepisałem ją tam zamiast trzymać w swoim statusie.

---

## Stan plików

- [x] `math.ts`, `rig.ts`, `skin.ts`, `skin-build.ts`, `pipeline.ts`,
      `background.ts`, `floor.ts`, `camera.ts`, `feel.ts`, `character.ts`,
      `stance.ts`, `rig-profiles.ts`, `secondary.ts`, `materials/`
- [x] `view.ts` — `createView()`, publiczne wejście warstwy obrazu
- [x] `particles.ts`, `lights.ts`, `debug-overlay.ts`
- [x] `post/index.ts` — bloom → grading → aberracja → ziarno → winieta
- [x] `materials/crystal` — refrakcja screen-space, dyspersja, pęknięcia trwałe
- [x] `test/` — **104 testy** (`helpers.ts`, `pixi-stub.ts`, `math`, `pose`,
      `skin-build`, `source`, `secondary`, `resize`)
- [x] `dev/scene.ts` · `dev/harness.*` · `dev/bench.*` · `dev/resize.*`
- [x] `tools/capture.ts` — `serve` / `shot` / `bench` / `resize`

## Zakazy z 05-RENDER §7 — sprawdzone testem, nie okiem

`test/source.test.ts` pilnuje: brak `Graphics`, brak `readPixels`/`extract`/
`toDataURL`/`getImageData`, `new Sprite`/`new Container` wyłącznie w
`pipeline.ts`. Post-processing jest JEDNYM przejściem pełnoekranowym (composite
JEST postem, nie filtrem nad nim); łańcuch blooma ma trzy przejścia w 1/16
pikseli i to jest jego cała cena.

## Następny krok

1. **Potok może być domyślną warstwą.** Jedyna pozycja, która to blokowała
   (`resize()`), jest naprawiona, udowodniona kontrolą negatywną odtwarzającą
   ślad ze zgłoszenia #12 i pilnowana dwiema sieciami — testem w `npm test`
   i sprawdzianem na prawdziwym GPU z kodem wyjścia. Decyzja jest po stronie
   wątku klienta; ze strony renderu nie ma już czego czekać.
2. **`?scale=` po stronie klienta** — brakuje pola w `ViewDeps`, przekazania
   w `createViewLayer()` i parsowania parametru. Dźwignia (`setRenderScale`)
   jest gotowa i przetestowana.
3. **Tło do małego bufora** — jedno posunięcie, które naraz robi refrakcję
   kryształu tanią i ścina 69 % udziału tła. Wymaga zrzutu porównawczego, bo
   dotyka dominującego elementu obrazu. To jest największa pozycja w budżecie
   i największa dźwignia, jaka została.
4. **Zapas p95 zrobił się ciasny**: 6.0–6.6 ms przy budżecie 8 ms, przy czym
   rozrzut między przebiegami sięga 0.9 ms. Każdy kolejny efekt pełnoekranowy
   trzeba mierzyć PRZED wpięciem, nie po.
5. **Cień-blob** — dalej ginie w blasku pasa kontaktu na y = 0 (znane z sesji 7,
   nie ruszane). Szerokość już idzie z prawdziwego pushboxa.
