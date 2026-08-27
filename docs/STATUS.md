# XENOMACHIA — status wykonania

**Ten plik jest checklistą stanu prac.** Aktualizowany po każdej sesji, żeby po
przerwie (limit sesji, koniec dnia, cokolwiek) dało się wznowić bez czytania
całej historii.

Ostatnia aktualizacja: **2026-08-25, 21:40 CEST**

Historia przerw (limit sesji API, nie awaria kodu):
1. ~23:20 12.08 — pięć wątków zginęło w trakcie pisania pierwszych plików.
2. ~00:10 13.08 — drugie podejście, wątki zdążyły napisać znacznie więcej,
   ale tylko T1 i T4 doszły do uruchomienia czegokolwiek.
3. ~08:30 13.08 — trzecie podejście, reset 11:30. Największy skok: content
   dowieziony w całości, rollback przezroczysty potwierdzony testem, Elixir
   z parytetem bajtowym.
4. ~13:00 13.08 — czwarte podejście. Netcode naprawił oba padające testy,
   content urósł do 71 testów, Elixir dowiózł kanał i REST.
5. 04:55 24.08 — piąte podejście. **Wątek nadrzędny napisał brakujący
   `sim/round.ts` sam**, bo był jedynym plikiem blokującym cały projekt przez
   trzy cykle limitu (fuzz → klient → grey-box).
6. 09:47 24.08 — szóste podejście. Wątek nadrzędny naprawił test symetrii
   lustrzanej i **doprowadził poligon renderu do pierwszego obrazu**
   (`docs/shots/harness.png`).

Za każdym razem pliki są **kompletne** (żaden nie jest urwany w połowie linii),
bo mechanizm `docs/status/T<N>.md` wymusza zapis stanu po każdym pliku.
**Ten mechanizm się zwrócił** — po drugiej przerwie wątki wznowiły się bez
czytania historii i bez pisania czegokolwiek od zera.

Szczegóły per wątek: [`status/`](status/). Ten plik to zbiorczy widok.

---

## Decyzje kontraktowe (podjęte przez wątek nadrzędny 2026-08-13)

Trzy zgłoszenia z wątków roboczych, wszystkie **przyjęte i wprowadzone** do
`packages/proto` (14/14 testów przechodzi):

| # | Zgłoszone przez | Problem | Rozstrzygnięcie |
|---|---|---|---|
| 1 | T1 sim | `MotionId` opisuje sekwencje (236, 623…), ale nie normale kierunkowe — 6H „Impale", 2H, 4M. Wyprowadzanie kierunku z bitów `MV_BUTTONS` mieszało „przycisk" z „kierunkiem". | Dodane `MV_DIRECTION` (indeks 23) — numpad **względem facing**. `MOVE_RECORD_SIZE` 24 → **26**. |
| 2 | T3 netcode | `snapshot()` alokuje przy każdej zapisanej klatce: 60–200 małych alokacji/s w gorącej ścieżce, czyli praca GC dokładnie tam, gdzie mieścimy się w 16.6 ms. | Dodane `stateBytes` i `snapshotInto(state, out)`. Ring alokowany raz. `snapshot()` zostaje dla narzędzi i testów. |
| 4 | T5 content | `MovePropBit.Invuln` mówiło tylko „ten ruch ma nietykalność", a GDD §8.2 opisuje ją **oknami**: Chitin Snap `i1–7`, Silent Step `i8–14`, Blade Guard `i3–14 parry`. Bez okien trzy z piętnastu ruchów jedynej gotowej postaci są niewyrażalne. | Dodane `MV_INVULN_START/END/KIND` (24–26) i `MV_ARMOR_HITS/START/END` (27–29). Klatki 1-indeksowane jak w notacji FGC. |
| 5 | T5 content | `CH_ENV_SENSITIVE` to maska per postać, a GDD §5.2 wymienia pozycje **per ruch** („`5H range`", „`Chitin Snap invuln frames`"). Maska globalna = adaptacja dotyka wszystkich ruchów albo żadnego, czyli płaski mnożnik, przed którym GDD wprost ostrzega. | Dodane `MV_ENV_SENSITIVE` (30) + `MoveEnvBit`. `CH_ENV_SENSITIVE` zostaje dla statystyk globalnych. `MOVE_RECORD_SIZE` → **34**. |
| 6 | T4 vault | `docs/03-PROTOKOL.md` §3 podawał „ramka INPUT = 21 bajtów" — suma pomijała bajt typu. Znalezione **parytetem bajtowym**, nie odczytem. | Dokument poprawiony na 22 B. Parytet kodu był zachowany — błędna była dokumentacja. |
| 7 | T4 vault | Telemetria używa pola `arena`, a `POST /api/match` — `arena_id`. Pomyłka daje `422 bad_field: arena`, co jest mylące, bo pole *istnieje*, tylko w drugim endpoincie. | Rozjazd **zamierzony** (telemetria opisuje rozegrany mecz, REST zamawia nowy), ale udokumentowany w [03-PROTOKOL §6](03-PROTOKOL.md). |
| 8 | T1 sim | `combat.ts` rozpoznawał segment domyślnego hurtboxa **po skutkach ubocznych fraktury** („segment z karą do chodzenia to Nogi"). Format wymagał segmentu tylko dla `hurtboxOverrides`, więc dla postaci bezczynnej nie było czego czytać. Dwa segmenty z tą samą karą → Rend uszkadza nie tę część ciała, w którą trafiono. | Dodane `CH_HURTBOX_OFF` / `CH_HURTBOX_COUNT` (25–26), `CHAR_RECORD_SIZE` → **28**. Domyślny zestaw hurtboxów z jawnym segmentem, udokumentowany w [04-CONTENT §2](04-CONTENT.md). |
| 9 | T5 client | `H_ARENA` trzyma **indeks** areny, a `MatchConfig.arenaId` — identyfikator; nazwa pola sugeruje id i nic w kontrakcie tego nie prostowało. | Dodane `H_ARENA_INDEX` z pełnym opisem pułapki; `H_ARENA` zostaje jako `@deprecated` alias, żeby nie łamać kodu w locie. |
| 10 | T5 content | Brak par helperów adresowania: jest `segmentOffset`/`boneOffset`/`moveOffset`/`hitboxOffset`, nie ma dla `CH_HURTBOX_OFF` ani dla aren. **Trzy wątki liczyły ten sam offset z palca.** | Dopisane `charHurtboxOffset`, `charHurtboxCount`, `arenaOffset`, `findArenaIndex`, `hazardOffset`. Arytmetyka adresowania bufora to kod, w którym pomyłka nie daje błędu — daje odczyt sąsiedniego pola. |
| 3 | T3 netcode | `proto` dawało koder tylko dla ramki INPUT — pozostałe osiem ramek każda strona kodowała u siebie. Dwie implementacje tej samej tabeli to dokładnie sytuacja z [03-PROTOKOL §1](03-PROTOKOL.md). | Dodane `encodeMessage`/`decodeMessage`/`MSG_NAME`, sterowane `WIRE_FIELDS`. INPUT zostaje ręczny (ogon zmiennej długości, gorąca ścieżka). |

Wniosek na przyszłość: **wszystkie dziesięć zgłoszeń było trafnych.** Zasada „wątek
roboczy nie edytuje kontraktu, tylko zgłasza" zadziałała — problemy wyszły na
wierzch zamiast zostać obejściem w jednym pakiecie.

---

## Stan zmierzony 2026-08-24 17:15 (uruchomiony, nie zadeklarowany)

| Pakiet | Testy |
|---|---|
| `proto` | **18/18** |
| `sim` | **52/52** |
| `content` | **135/135** |
| `netcode` | **38/38** (+4 wymagające serwera) |
| `render` | **104/104** |
| `ui` | **13/13** |
| `apps/vault` | **146/146** |

`npm test`: **364 testy, 360 pass, 0 fail, 4 skipped.** Każdy pakiet ma testy.
Fuzz: 30 × 3600 → 0 rozjazdów.

### FT2 DZIAŁA — i jest to teraz ODTWARZALNE

`npm run e2e` (~35 s) przechodzi pełny mecz w prawdziwej przeglądarce przez CDP,
prawdziwymi zdarzeniami klawiatury, i **asertuje wynik**:

```
fazy: INTRO → FIGHT → KO → ROUND_END → INTRO → FIGHT → KO → ROUND_END → MATCH_END
  ✔ mecz dobiegł końca (over = true)
  ✔ runda skończyła się przez KO
  ✔ rozegrano więcej niż jedną rundę (rund: 2)
  ✔ zwycięzca ma 2 wygrane rundy (wynik 2–0)
  ✔ brak wyjątków na stronie
```

Powstał z ręcznego sterownika, który żył w scratchpadzie jednej sesji i **zawsze
kończył `exit(0)`** — czyli dowód „FT2 działa" był jednorazowy, a pierwsza
regresja przeszłaby niezauważona. Kontrola negatywna (`E2E_TIMEOUT_MS=8000`)
potwierdza, że test potrafi upaść: kod 1 zamiast 0.

Zrzuty: `docs/shots/e2e-ko.png`, `e2e-round2.png`, `e2e-match-end.png`.

### Przebieg meczu

```
INTRO → FIGHT → KO → ROUND_END → INTRO (runda 2) → FIGHT → KO → ROUND_END → MATCH_END
wins 2–0 · "VOR'KAL WINS" · over = true
```

Zrzuty w `docs/shots/`: `client.png`, `client-ko.png`, `client-round2.png`,
`client-match-end.png`, `client-training.png`, `client-jump.png`,
`client-null-chamber.png`, `harness.png`.

### `SimRead` istnieje — koniec trzech implementacji odczytu

`packages/sim/src/read.ts` dostarcza pełne `SimRead`. Klucz: **`boxes()` nie ma
własnej geometrii** — `combat.ts` wystawił `buildHitBoxes()` obok `buildHurtBoxes()`
i `detect()` chodzi po **dokładnie tych samych listach**, co `boxes()`. Geometria
hitboxa liczy się w jednym miejscu w projekcie.

Dowód zgodności to **przemiat progowy, nie test nakładania**. Pierwsza wersja
pytała „czy pudełka na siebie zachodzą" i **przepuściła mutację przesuwającą
hitbox o 0.35 u**. Wersja końcowa przesuwa przeciwnika po siatce 1/256 u przez
próg zasięgu (769 próbek × 2 ruchy) i wymaga trafienia **na tej samej próbce
i tej samej klatce**. Zweryfikowana siedmioma mutacjami — każda złapana.

Przy okazji: `buildHurtBoxes` miało lokalne domknięcie `const put = (…) => {…}`,
alokowane **dwa razy na klatkę w `tick()`**. Test „tick() nie alokuje" tego nie
widział, bo sprawdza tożsamość bufora stanu, nie stertę.

### Cztery zgłoszenia kontraktowe rozstrzygnięte naraz

| Zgłoszenie | Rozstrzygnięcie |
|---|---|
| `SimRead` za wąskie — render dorobił **własny odczyt z 14 metodami spoza kontraktu**, czyli trzecią implementację czytania tego samego bufora | Kontrakt rozszerzony o te 14 metod. **Kontrakt zbyt wąski nie chroni granicy — zmusza do jej obchodzenia.** |
| `BoxKind.Proximity` figurował od pierwszego dnia, ale **nic go nigdy nie produkowało ani nie konsumowało** | Usunięty. Wpis, którego nie da się wytworzyć, to obietnica bez pokrycia — ktoś prędzej czy później napisze pod niego martwą gałąź. |
| Słowa rezerwy 74–79 opisywał `sim/slots.ts`, nie kontrakt (zgłoszone **dwukrotnie**) | Nazwane w `layout.ts`. Layout ma być opisany w jednym miejscu, nie w połowie w pakiecie, który go czyta. |
| `segmentCount(p)` nie mogło znać postaci bez stanu | Sygnatury zmienione na `(s, p)`. Wersja bez stanu wymuszała ukryty cache — odczyt ma być czysty. |

### Budżet renderu zmierzony — ostatnia niewiadoma zamknięta

Apple M2 przez ANGLE Metal, WebGL 2.0, zegar GPU, 1300 klatek w tempie vsync:
**mediana 5.132 ms przy budżecie 8 ms, zapas 1.5×.**

Rozkład kosztu **odwraca intuicję, z którą projektowaliśmy rig**: tło (fBm
+ domain warping) to 77% czasu, a wszystkie trójkąty postaci — 6%. Scena jest
fill-bound. Pozostałe 2.88 ms to cały przyszły budżet post-processingu, a
najtańsza droga do niego prowadzi przez cięcie oktaw tła, nie przez upraszczanie
postaci. `renderScale` zmierzony jako dźwignia 3.11× (1.0 → 4.971 ms, 0.5 → 1.597).

**Dwie pułapki pomiarowe, obie wychwycone kontrolą wbudowaną w pomiar:**
1. Kontrola „narysuj scenę dwa razy" musi dać ~2×. Zegar GPU dał **1.87×**
   (wiarygodny), zegar ścienny **0.94×** — i został **odrzucony**. Widzi tylko
   submit z CPU, bo `gl.finish()` tu nie synchronizuje.
2. **Wyłączenie podłogi PODNOSI czas GPU** (5.122 → 6.721 ms) — Apple renderuje
   kafelkowo i pomija fragmenty tła zasłonięte przez nieprzezroczystą podłogę.
   Kosztu podłogi nie wolno liczyć jako `pełna − bez_podłogi`.

Surowe dane: `docs/shots/bench.json`.

### Zerowe trójkąty na każdym czubku kości

`skin-build.ts`: przy `u = 1` zwężenie schodziło do zera, więc oba wierzchołki
czubka lądowały w tym samym punkcie i ostatni trójkąt każdej kości miał **zerowe
pole**. Zmierzone: 9 z 112 trójkątów (8.0%), dokładnie jeden na kość. Gorszy
przypadek — kość o zerowej długości emitowała 8 trójkątów, **wszystkie
zdegenerowane**; obie prawdziwe postacie taką miały.

| | trójkąty przed | po |
|---|---:|---:|
| TZAR-EKH (18 kości) | 222 | **214** |
| VOR'KAL (16 kości) | 180 | **172** |

To była **poprawka poprawności, nie wydajności** — scena jest fill-bound, więc
trójkąty i tak nic nie kosztowały.

### Wskaźnik A kłamał zerem na Null Chamber

`ViewModel` czytał arenę po `id`, a `H_ARENA` trzyma **indeks**. Przy id 0/1/2 obie
liczby są równe i błędu nie widać — Null Chamber ma id **7** przy indeksie **2**.
Arena nie znajdowała się wcale, więc `predictAdapt(char, null)` podstawiał za
środowisko wektor natywny postaci i wskaźnik pokazywał **Δ = 0 i pełną zgodność
na każdej osi**. Odwrotność prawdy — na jedynej arenie, gdzie A = 1.00 wynika
z zasady, a nie z przypadku.

**Wskaźnik kłamiący zerem jest gorszy niż jego brak**, a to jest dokładnie ten
wskaźnik, którym GDD §13 ryzyko 5 broni się przed poczuciem niesprawiedliwości.

Druga usterka z tej samej sesji: kamera nie resetowała się między rundami, więc
VOR'KAL startował rundę 2 poza ekranem.

### Klient gra — `docs/shots/client.png`

Grywalny mecz lokalny: VOR'KAL vs TZAR-EKH na Slag Foundry, timer 97, RUNDA 1.
HUD ma **wskaźnik A z rozbiciem per oś G/ρ/Λ/T z odchyleniami σ** (GDD §13
ryzyko 5), chipy Integrity per segment, licznik klatek ruchu
(`startup`/`active`/`recovery`/`advantage`), historię wejść.

**HUD niezależnie potwierdził poprawność symulacji.** Pokazał TZAR-EKHA z Δ 0.97
i A 1.00 na Slag Foundry; ręczne przeliczenie wzoru GDD §5.2 na danych contentu
dało A = 1.0045. HUD, wzór i kod zgadzają się co do wartości — co obaliło błędne
oczekiwanie w teście symulacji (patrz niżej).

Grafika to nadal prostokąty; kamera jest ignorowana, więc postacie są małe.

### NAJPOWAŻNIEJSZY BŁĄD ZŁAPANY DO TEJ PORY: chodzenie było dashem

`fsm.ts` — **trzymanie „w przód" zamieniało się w dash po jednej klatce.**
`updateTapTimer` uzbrajało okno double-tapa na zboczu 5→6, a `tryGroundAction`
odpalało dash na sam warunek „okno uzbrojone i `dir === 6`", bez sprawdzenia, czy
to świeże wychylenie. Pierwsza klatka uzbrajała, druga odpalała. Z 11 mierzonych
klatek **10 było dashem**.

Skutek: **`walk` z GDD §8.2 i kara −20% za frakturę Nóg (§4.2) nie miały żadnego
znaczenia**, bo postać prawie nigdy nie chodziła. To wywraca filar P3 („footsies
naziemne", GDD §2) — bez chodzenia nie ma spacingu ani whiff punishu.

**Fuzz był na to całkowicie ślepy**, bo oba procesy dashowały identycznie.
To najlepsza ilustracja zasady, którą trzeba pamiętać do końca projektu:
**fuzz dowodzi powtarzalności, nie poprawności.** Złapał to dopiero test zasad
mierzący realną prędkość chodzenia.

Naprawa: warunek `fresh = dirAt(w, b, 1) !== dir` przy obu dashach. Zmierzone po
naprawie: `walkPenaltyOf` = 0.2, `walkSpeed` 3713 → 2970, dokładnie −20%.

### EXCISION liczone w złym kroku ticku

`P_EXCISION_READY` i flaga `Dead` są polami **pochodnymi** z VIT (krok 8) i liczby
fraktur (krok 9), a `roundTick` liczyło je na kroku 2 — czyli opisywały stan
sprzed obu tych kroków. Na granicy klatki bufor przeczył sam sobie. `index.ts`
opisuje zresztą krok 10 jako „warunki rundy — KO, timeout, EXCISION", więc kod
przeczył własnej dokumentacji. Rozdzielone na `roundTick` (bramka faz, krok 2)
i `roundConditions` (krok 10).

### Macierz adaptacji — system działa, ale nierównomiernie

Policzone na prawdziwym contencie:

```
postać        Canopy Spires        Null Chamber        Slag Foundry
TZAR-EKH     A=1.060 Δ=0.60      A=1.000 Δ=0.00      A=1.005 Δ=0.97
VOR'KAL      A=0.809 Δ=2.27      A=1.000 Δ=0.00      A=1.150 Δ=0.00
```

Zakres poza Null Chamber: **0.809 … 1.150**, czyli 97% pasma projektowanego
w GDD §5.2 (0.80–1.15). Ale rozkład jest skrajnie nierówny: VOR'KAL wykorzystuje
prawie cały zakres, TZAR-EKH mieści się w 1.005–1.060.

To **nie jest błąd** — TZAR-EKH ma szerokie tolerancje i GDD §8 opisuje go jako
„czystą postać" bez własnego zasobu, więc neutralność środowiskowa pasuje do
archetypu. Ale warto o tym wiedzieć przy balansie: filar P1 działa mocno na
jednej postaci z dwóch. Do sprawdzenia na pełnym rosterze.

> **Sprostowanie sprostowania.** Wątek T1 zakwestionował tę macierz, podając dla
> VOR'KALA @ Canopy A = 0.963 / Δ = 1.25. Sprawdzone trzema niezależnymi drogami:
> ręczny rachunek ze wzoru §5.2, odpytanie **działającej symulacji** przez
> `P_ADAPT_A`, oraz HUD klienta dla TZAR-EKHA. Wszystkie trzy dają **A = 0.8091**.
> Macierz powyżej stoi; liczby T1 w tym punkcie były błędne. Jego wniosek
> o ADAPT (niżej) pozostaje jednak **trafny** — i to jest ważniejsze od liczby.

### [!] SPRZECZNOŚĆ W GDD: ADAPT nie da się napełnić w rundzie

Znalezione przez wątek T1, **potwierdzone rachunkiem na zmierzonych wartościach**:

| | A | tempo `(1−A)·1.8/s` | do pełna |
|---|---:|---:|---:|
| VOR'KAL @ Canopy (zmierzone) | 0.8091 | 0.344/s | **291 s** |
| teoretyczne maksimum (`A_MIN`) | 0.80 | 0.360/s | **278 s** |
| TZAR-EKH @ Canopy | 1.0596 | — | nie ładuje się w ogóle |

**Runda trwa 99 s** (GDD §3). Nawet przy teoretycznej podłodze `A_MIN = 0.80`
napełnienie ADAPT wymaga 278 s, czyli blisko trzech pełnych rund.

GDD §4.5 nazywa ADAPT „zaworem bezpieczeństwa dla counterpicków", który daje
„okno na odwrócenie rundy". **Z tymi liczbami okno nie otwiera się nigdy.**
Trzy parametry są ze sobą sprzeczne: `ADAPT_MAX = 100` (§4.5), mnożnik `1.8`
(§4.5) i `A_MIN = 0.80` (§5.2).

**To jest decyzja projektowa, nie błąd kodu** — symulacja implementuje §4.5
dosłownie i została celowo zostawiona bez zmian. Do rozstrzygnięcia: obniżyć
`ADAPT_MAX`, podnieść mnożnik, albo obniżyć `A_MIN`.

### Pierwszy obraz z renderu

`docs/shots/harness.png` — dwie postacie z rigu proceduralnego (TZAR-EKH
18 kości / 222 trójkąty, VOR'KAL 16 / 180), tło fBm w barwach Slag Foundry,
HUD czytający prawdziwe dane z symulacji.

**Zastrzeżenie, które musi tu stać:** liczby wydajności ze zrzutu (`render 0.00 ms`,
`0.2 fps`) **nie są pomiarem** — przebieg leciał na SwiftShaderze, a
`--virtual-time-budget` zapada różnice `performance.now()` do zera.
**Budżet ≤ 8 ms/klatkę pozostaje NIEZMIERZONY.** Szczegóły i sposób odtworzenia:
[`status/T2-render.md`](status/T2-render.md).

---

## Stos w kontenerach — działa

```bash
docker compose up --build
#  klient  →  http://localhost:5175
#  serwer  →  http://localhost:4003/api/stats
```

| Obraz | Rozmiar | Zawartość |
|---|---:|---|
| `xenomachia-client` | **63.1 MB** | build Vite serwowany przez nginx |
| `xenomachia-vault` | **36 MB** | release Elixira na gołym alpine |

Ten sam podział portów co przy uruchomieniu lokalnym (`docs/00-PLAN.md` §4) —
instrukcja, która w kontenerze mówi co innego niż na hoście, po tygodniu przestaje
być wiarygodna.

**Dowód, że to działa, a nie tylko się serwuje:** ten sam test E2E przechodzi
pełny mecz przeciwko kontenerowi.

```
E2E_BASE_URL=http://localhost:5175 npm run e2e
  warstwa obrazu: pixi
  ✔ warstwa nie zeszła awaryjnie
  ✔ zwycięzca ma 2 wygrane rundy (wynik 2–0)
  ✔ brak wyjątków na stronie
```

Zrzuty z kontenera: `docs/shots/docker-match-end.png`, `docker-ko.png`.
Liczba fps w rogu HUD-u (**21**) pochodzi z Chrome headless bez GPU —
**to nie jest pomiar wydajności**, budżet mierzy się osobno (§ wyżej).

Trzy decyzje warte odnotowania:
- **Kontekstem budowania klienta jest katalog główny repo**, nie `apps/client`.
  Klient jest częścią workspace'u i importuje `@xeno/*` po aliasach; kopiowanie
  samego `apps/client` dałoby build bez symulacji, contentu i renderu.
- **Healthcheck vaulta uderza w `/api/stats`, nie w `/`.** Otwarte gniazdo znaczy
  tylko, że BEAM wstał. Drzewo nadzoru niewystartowane w `application.ex` było
  w tym projekcie realnym defektem, więc sprawdzenie przechodzące przez proces
  z tego drzewa jest warte więcej niż sprawdzenie portu.
- **Replaye na wolumenie.** Bez tego każdy `docker compose build` kasowałby
  dowody rozegranych meczów, a replay jest tu narzędziem debugowania desyncu.

Przy okazji poprawione: `<title>` mówił „XENOMACHIA — grey-box", a domyślną
warstwą jest potok od dziś rana.

---

## Legenda

`[x]` zrobione i **zweryfikowane uruchomieniem** · `[~]` napisane, nieprzetestowane ·
`[ ]` nietknięte · `[!]` zablokowane / wymaga decyzji

---

## M0 — fundament (właściciel: wątek nadrzędny)

- [x] Rozpoznanie środowiska: Elixir 1.19.3/OTP 28, Node v25.2.1, npm 11.6.2, `phx_new` 1.8.9
- [x] Porty sprawdzone `lsof`-em: **4003** Phoenix, **5175** Vite (4000–4002, 5173–5174 zajęte)
- [x] Specyfikacje: [00-PLAN](00-PLAN.md), [01-ARCHITEKTURA](01-ARCHITEKTURA.md), [02-DETERMINIZM](02-DETERMINIZM.md), [03-PROTOKOL](03-PROTOKOL.md), [04-CONTENT](04-CONTENT.md), [05-RENDER](05-RENDER.md), [06-KONWENCJE](06-KONWENCJE.md)
- [x] Korekta GDD §11.5 → renderowanie proceduralne zamiast pipeline'u sprite'owego ([00-PLAN §0](00-PLAN.md))
- [x] `packages/proto` — kontrakty: `constants`, `layout`, `input`, `wire`, `content-schema`, `content-buffer`, `sim-api`
- [x] Testy kontraktów — **9/9 pass**, `tsc --strict` czysty
- [x] npm workspaces zlinkowane (`node_modules/@xeno/*`), pixi.js 8 + svelte 5 zainstalowane
- [x] `tools/headless`: `fuzz.ts`, `worker.ts`, `input-stream.ts`, `load-sim.ts` — uruchomione, poprawnie raportują brak `@xeno/sim`
- [x] README
- [x] Rozszerzenia kontraktu: `MV_DIRECTION`, `snapshotInto`/`stateBytes`, koder generyczny — **14/14 testów**

---

## M1 — symulacja chodzi (wątek T1)

Kryterium: dwie postacie chodzą/skaczą; `simulate(seed, inputs)` daje identyczny
checksum w **dwóch procesach** Node.

- [x] `sim/src/fixed.ts` — Q16.16, `mulQ` z rozbiciem na połówki, tablice sin/cos — **10/10 pass**
      - złapane dwa realne błędy: `isqrt` miał pętlę `while (bit !== 0)` z `bit /= 4`,
        która na doublach nigdy nie dochodzi do zera (denormale) — pierwiastek zwracał 0;
        oraz `toInt(INT32_MIN)` dawał +32768
- [x] `sim/src/rng.ts` — xorshift32 w `H_RNG`
- [x] `sim/src/state.ts` — `create`/`snapshot`/`snapshotInto`/`restore`/`checksum`/`stateBytes`
- [x] `sim/src/content.ts` + `dev/test-content.ts` + `slots.ts`
- [x] `sim/src/motion.ts` — 236/214/623/41236/63214/236236/214214/charge
- [x] `sim/src/physics.ts` — grawitacja z `G` areny, ściany, pushboxy
- [x] `sim/src/fsm.ts` — maszyna stanów postaci
- [x] `sim/src/index.ts` — **`@xeno/sim` ładuje się**, `createSim()` działa
- [x] test: parytet `mulQ`/`divQ` z `BigInt` — 2 × 60 000 par
- [x] **fuzz: determinizm 3600 klatek w dwóch procesach — 200/200, 0 rozjazdów**
- [x] test: symetria lustrzana (łapie błąd zaokrąglania ujemnych)
- [x] test: snapshot → 100 ticków → restore → 100 ticków = ten sam checksum
      (porównanie klatka po klatce, nie tylko na końcu)
- [x] test: parytet `snapshotInto` z `snapshot` (bajt w bajt, co 37. klatka z 600)
- [x] `SimRead` — pełne, `boxes()` dzieli geometrię z `combat.ts`, 11 testów

## M2 — walka (wątek T1)

- [x] `sim/src/combat.ts` — AABB, kolejność rozstrzygania, formuła obrażeń GDD §6
- [x] `sim/src/round.ts` — fazy, FT2, timer 99 s, KO, timeout, EXCISION
      **(napisane przez wątek nadrzędny — blokowało cały projekt)**
- [x] `sim/src/morphology.ts` — Integrity, Rend, fraktury, Adrenaline
- [x] `sim/src/adapt.ts` — współczynnik A (GDD §5.2), ADAPT/Acclimation (§4.5)
- [x] test: kolejność rozstrzygania kolizji przy jednoczesnych trafieniach
- [x] test: brak alokacji w `tick()`
- [x] `P_SEVER_USED` / Sever Art — zadziałał end-to-end na prawdziwym wejściu
- [x] **poprawka `round.ts`**: licznik klatek nie zerował się na nowej rundzie
      (`H_FRAME` = 1 zamiast 0), bo `tick()` inkrementuje na każdej ścieżce wyjścia
- [x] `test/rules.test.ts` — **41/41 w całym pakiecie**; z sześciu porażek
      **3 okazały się błędem kodu, 3 błędem testu**

---

## M3 — obraz (wątek T2)

Kryterium: 60 fps przy budżecie **≤ 8 ms/klatkę** na tej maszynie.

- [x] `render/src/math.ts`, `rig.ts`, `skin.ts`, `character.ts`, `stance.ts`, `read.ts`, `rig-profiles.ts`
- [x] `render/src/pipeline.ts` — PixiJS v8, RT w rozdzielczości wewnętrznej, `stats()`
- [x] `render/src/camera.ts` + `feel.ts` — zoom, trząśnięcie, hitstop
- [x] `render/src/background.ts` — fBm sterowane `E = (G, ρ, Λ, T)`
- [x] `render/src/materials/` + `dev/harness.{html,ts}` + `vite.config.ts`
- [x] **harness renderuje obraz** — `docs/shots/harness.png`, 2 postacie z rigu, tło, HUD
- [x] **budżet ≤ 8 ms/klatkę ZMIERZONY I SPEŁNIONY** — Apple M2 / ANGLE Metal,
      zegar GPU, 1300 klatek: mediana **5.132 ms**, p95 5.345 ms, zapas **1.5×**.
      Rozbicie: tło 3.928 ms (**77%**), composite 0.573, podłoga+postacie 0.622
      (same postacie 0.314 = 6%). Scena jest **fill-bound, nie geometry-bound**.
- [x] podłoga, linia horyzontu, podziałka odległości, rim light na obu postaciach
- [x] testy pakietu — **104/104**, w tym `source.test.ts` (strażnik granicy) i `resize.test.ts` (17 testów na modelu pixi, bez GPU)
- [x] `render/src/secondary.ts` — 25 testów, **trzy realne defekty naprawione** (patrz wyżej)
- [x] `render/src/materials/crystal` — refrakcja z **prawdziwego** bufora tła; ablacja: 89.5% pikseli sylwetki zmienia się o >2 poziomy (R 28.5 / G 26.3 / B 21.0 — rozszczepienie widoczne w liczbach)
- [x] `render/src/particles.ts` + `lights.ts` — instancing, rim light
- [x] `render/src/post/` — bloom → grading → aberracja → ziarno → winieta, **0.297 ± 0.040 ms**
- [x] `render/src/debug-overlay.ts` — pudełka przez `SimRead.boxes()`, nie własną geometrią

---

- [x] `createView()` — widok nad **istniejącym** `SimState`, bez własnej pętli
- [x] `Pipeline.resize()` naprawione, potrójnie osieciowane (zgłoszenie #12)
- [x] **potok przechodzi pełny mecz** — `?render=pixi`, 9361 ticków, zero wyjątków
- [x] **potok jest warstwą DOMYŚLNĄ** — `npm run e2e` przechodzi pełny mecz
      ścieżką domyślną i asertuje `warstwa obrazu: pixi` + `warstwa nie zeszła
      awaryjnie`; grey-box zostaje jako `?render=greybox` i automatyczny fallback
- [x] `?scale=` — `renderScale` przekazywane przez `ViewDeps` (dźwignia 3.11×)

---

## M4 — rollback (wątek T3) · **kamień krytyczny**

Kryterium: mediana cofnięcia < 3 klatki przy 120 ms pingu, 0 desyncu w fuzzie.

- [x] `netcode/src/input-buffer.ts`, `prediction.ts`, `delay.ts`, `transport.ts`
- [x] `netcode/src/transport/loopback.ts` — wirtualny zegar, latencja, jitter, straty, duplikaty
- [x] `netcode/src/rollback.ts` — ring **preallokowany raz** na `stateBytes`, gorąca ścieżka na `snapshotInto`
- [x] `netcode/src/dev/toy-sim.ts` — poligon; `netcode/src/sync.ts`, `session.ts`, `transport/relay.ts`
- [x] **37/37 testów** (+4 pominięte: wymagają żywego serwera)
- [x] test: rollback przezroczysty — losowe cofanie daje ten sam checksum
- [x] test: 5% strat pakietów bez zablokowania klatki
- [x] test: wykrycie desyncu ≤ 30 klatek od popsucia bitu
- [x] **głębokość rollbacku przy 120 ms — M4 SPEŁNIONE**: 12 przebiegów × 3600 klatek,
      mediana cofnięcia **2 w każdym**, maksimum globalne **3** na 14 945 cofnięć
      (`ROLLBACK_FRAMES = 8` → 4× zapasu; głębokości 4–8 nie wystąpiły ani razu),
      `stalls = 0`, `overflows = 0`, RTT estymowany 117.8–122.4 ms przy zadanych 120
- [x] **budżet resymulacji zmierzony — ryzyko portu do Rusta ZAMKNIĘTE**:
      `tick()` 0.96 µs mediana / 1.29 µs p95 (budżet 1 ms, zapas 775×);
      klatka z cofnięciem o 8: 9.04 µs / 10.62 µs (budżet 4 ms, zapas **376×**);
      najgorsza obserwowana 0.126 ms (GC), wciąż 32× pod limitem
- [x] **mecz przez żywy serwer na :4003 — M5 SPEŁNIONE**: 1800 klatek (30.0 s,
      60.0 kl/s, zero spóźnionych), 61 punktów kontrolnych po obu stronach
      **zgodnych co do bitu**, 1.32 kB/s na gracza
- [x] `netcode/src/index.ts` — **brakował**, mimo że `package.json`, `tsconfig`
      i `apps/client/vite.config.ts` na niego wskazywały; klient nie mógł
      zaimportować z pakietu niczego
- [!] **niepokryte**: „prawdziwy serializator Phoenixa + niezerowa głębokość
      rollbacku". Na pętli lokalnej RTT = 0.9 ms, więc cofnięć było zero.
      To nie jest kryterium M5 (M4 mierzy się na zegarze wirtualnym), ale zostaje
      jako świadoma dziura — zamknięcie wymaga wstrzyknięcia opóźnienia na `RelayLink`.

---

## M5 — online (wątek T4)

- [x] Projekt Phoenix wygenerowany (`apps/vault`, bez Ecto/HTML/assets)
- [x] `mix compile --warnings-as-errors` — przechodzi czysto (Elixir 1.19.3 / OTP 28)
- [x] `Xenomachia.Wire` (327 l.) — roundtrip `hello`/`input`, odrzucenie nieznanego typu i obciętego ładunku
- [x] `Xenomachia.Hash` (50 l.) — **parytet FNV-1a z TS potwierdzony** (`""`, `"a"`, `"foobar"`)
- [x] `Xenomachia.Match`, `MatchRelay`, `Topics` — GenServer per mecz, DynamicSupervisor + Registry
- [x] `XenomachiaWeb.MatchChannel` + `user_socket.ex` — limit 90 ramek/s, prefiks `sim:match:<id>`
- [x] `Xenomachia.Replay` — zapis/odczyt `XNMR`, `prime_atoms/0`, odporność na obcięty plik
- [x] `Xenomachia.Telemetry` — ingest po meczu, agregacja ETS
- [x] REST: `POST /api/match`, `GET /api/match/:kod`, `GET /api/replay/:id`, `/api/stats`
- [x] **test parytetu** czytający `packages/proto/src/wire.ts`, z kontrolą negatywną
- [x] **parytet bajtowy** przez most do Node (`test/support/proto_bridge.mjs`)
- [x] **146/146 testów** (`mix test`)
- [x] Trzy defekty złapane, niewidoczne dla testów jednostkowych: drzewo nadzoru
      niewystartowane w `application.ex`, brak `socket "/socket", UserSocket`
      w endpoincie, port 4000 zamiast 4003
- [x] **`mix precommit` zielony** — credo `--strict`: 297 mods/funs, 0 uwag; 146 testów
- [x] **weryfikacja end-to-end na :4003 — 17/17, `ok: true`**, bajty na drucie:
      `WELCOME` 13 B, `INPUT` **22 B** (`identical: true`), `PING`/`PONG` ze stampem
      nietkniętym, limit 200→90 z `throttled{dropped:1}`, powrót w oknie z
      `welcome_identical: true`, wygaśnięcie po 30 007 ms → `MATCH_END` reason=1,
      brak `?vsn` → zamknięcie 1011
- [x] **gzip replaya zmierzony**: 14 428 B → **2 119 B (6,8×)**; poprzedni pomiar
      1 203 B (12,0×) **wycofany przez sam wątek jako zbyt optymistyczny**

---

## M6 — content, UI, klient (wątek T5)

- [x] `content/src/fixed.ts`, `tables.ts`, `schema.ts`, `compile.ts`
- [x] `content/characters/tzar-ekh.json` — pełna postać z GDD §8.2, 15 ruchów, 18 kości
- [x] `content/characters/vor-kal.json` — grappler/heavy, 16 ruchów
- [x] `content/arenas/` — null-chamber, slag-foundry, canopy-spires
- [x] **`hurtboxes` — domyślny zestaw z jawnym segmentem w obu postaciach** (po 6 pudełek)
- [x] test: round-trip compile → odczyt helperami z `proto`
- [x] test: hash stabilny i **niewrażliwy na sekcję `visual`** — tego testu nie było, dopisany
- [x] test: walidator odrzuca każdą regułę osobno — **82 z 82 kodów** ma własny
      przypadek (było 39). Jeden kod okazał się **martwy** i został usunięty:
      `char.tolerance.axis` sprawdzał przynależność osi do `ADAPT_WEIGHTS`, iterując
      po literale z dokładnie tymi czterema osiami — nieosiągalny dla żadnych danych
- [x] `ui/` — HUD: VIT, SURGE ×3, ADAPT, **A z rozbiciem per oś**, Integrity z frakturami
- [x] `ui/` — overlay treningowy, ekran wyboru postaci/areny z wyliczonym A, menu
- [x] `apps/client` — `vite.config.ts` (:5175), pętla klatki, mapowanie klawiszy
- [x] Vite wstaje na :5175 bez błędów
- [x] **`npm run e2e`** — pełny mecz FT2 z asercjami, kontrola negatywna działa
- [x] `greybox.collectBoxes()` **usunięte** na rzecz `createRead().boxes()` (851 → 686 linii)

---

## Co zostało

| Obszar | Stan |
|---|---|
| M3 — render | cząstki, światła, post-processing, `debug-overlay`, materiał `crystal`, `secondary` |
| M4 — netcode | `[!]` prawdziwy serializator Phoenixa **przy niezerowej głębokości rollbacku** |
| integracja | `Pipeline.resize()` **naprawione i potrójnie osieciowane** — potok jest kandydatem na domyślny; brakuje przekazania `renderScale` po stronie klienta |
| GDD | **decyzja o ADAPT** (Załącznik A pkt 5) — parametry §4.5 i §5.2 są sprzeczne |

### Potok renderu PRZECHODZI PEŁNY MECZ

`?render=pixi` — INTRO→FIGHT→KO→ROUND_END→INTRO→FIGHT→KO→ROUND_END→MATCH_END,
2–0, 2332 ticki, **zero wyjątków**. Zoom 0.954 identyczny z grey-boxem, bo obie
warstwy czytają `H_CAM_ZOOM`. `?render=pixi&training=1` rysuje pudełka przez
`setBoxes()`.

`apps/client/src/view.ts` — interfejs `View`, `main.ts` nie wie, którą warstwę
trzyma. Wybór przez `?render=greybox|pixi`, nieznana wartość → grey-box
z komunikatem.

**Zgłoszenie #12 zamknięte 2026-08-25.** Poprawka `Pipeline.resize()` była już
w repo — poprzednia sesja ją napisała i nie zdążyła zaraportować. Wątek renderu
**nie przyjął tego na słowo, tylko ją cofnął i sprawdził, czy defekt wraca**.
Wrócił co do linii, z tym samym śladem stosu co w zgłoszeniu.

Trzy sieci zamiast jednej:
- `test/resize.test.ts` — 17 testów bez GPU, na modelu pixi, z **własną kontrolą
  negatywną jako pierwszym testem w pliku**; na cofniętej poprawce pada 10 z 13,
- `capture.ts resize` — prawdziwy Chrome/GPU, `gl.getError()` po każdym kroku,
  kod wyjścia 0/1, dwa warianty (drugi przepuszcza ścieżkę z odczepem),
- pełny klient `?render=pixi` z trzema zmianami rozmiaru w trakcie meczu:
  **9361 ticków, zero wyjątków, bez zejścia awaryjnego**.

Grey-box zostaje domyślny do czasu, aż potok przejdzie `npm run e2e` jako
warstwa domyślna — brakuje przekazania `renderScale` po stronie klienta
(`apps/client/src/view.ts`, `ViewDeps`).

### Podłączenie renderu — przeszkoda zdjęta 2026-08-25

Wątek klienta zmierzył, że przy flagach używanych przez `npm run e2e`
**kontekstu WebGL nie ma w ogóle** — nie „wolno rasteryzuje", tylko
`getContext('webgl2')` zwraca `null`:

```
--headless=new --disable-gpu            → { webgl2: false, webgl1: false }
+ --enable-unsafe-swiftshader           → { webgl2: true, SwiftShader }
```

Podłączenie potoku bez tej flagi wywaliłoby `Pipeline.create()` przy starcie
klienta i **skasowało jedyny test przechodzący cały mecz** — z powodu niemającego
nic wspólnego z grą. Flaga i asercja `kontekst WebGL2 jest dostępny` weszły do
`tools/e2e/src/full-match.mjs` **zawczasu**; e2e nadal przechodzi (kod 0).

Druga przeszkoda jest miękka i zgłoszona uczciwie przez wątek klienta jako
korekta **własnej** wcześniejszej oceny („zamiana warstwy obrazu to jedna linia
konstruktora" — za optymistycznie): `render/src/dev/scene.ts` sam tworzy
i taktuje symulację, a w kliencie właścicielem `SimState` jest `main.ts`.
Trzeba rozciąć `createScene()` na „zbuduj widok nad ISTNIEJĄCYM stanem"
i „prowadź pętlę". Rachunek wątku: pół dnia na rozcięcie + ~2 h na overlay.
