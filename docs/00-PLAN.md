# XENOMACHIA — plan wykonawczy

**Dokument nadrzędny wobec kodu, podrzędny wobec [gdd.md](gdd.md).**
Wersja 1.0 · 2026-08-12

GDD mówi *co* budujemy. Ten dokument mówi *jak, w jakiej kolejności i czego
świadomie nie robimy*. Gdy kod nie zgadza się z tym dokumentem — kod jest błędny
albo dokument jest nieaktualny, ale nigdy „to nieistotne".

---

## 0. Jedna korekta GDD, którą trzeba zrobić przed pierwszą linijką kodu

GDD §11.5 zakłada pipeline assetów: Spine 2D, pre-render z Blendera, **150–220
animacji na postać, 6–10 tygodni pracy artysty na postać**. Sześć postaci to
przy tym założeniu 9–15 miesięcy pracy grafika, którego w tym projekcie nie ma.

To nie jest ryzyko — to jest twarda blokada. Projekt zbudowany na tym założeniu
kończy się jako silnik z dwoma szarymi prostokątami, bo animacje nigdy nie
powstaną.

**Decyzja: renderowanie proceduralne, shader-first. Zero plików z animacjami.**

| | GDD (odrzucone) | XENOMACHIA v1 (przyjęte) |
|---|---|---|
| Postać | atlas sprite'ów ze Spine | **rig kostny z danych** + siatka generowana w kodzie, skinning w vertex shaderze |
| Animacja | 150–220 klipów narysowanych | **pozy kluczowe w JSON-ie frame data** (8–20 poz na ruch), interpolacja w renderze |
| Materiał | pixele z atlasu | **fragment shader per gatunek** (chityna / kryształ / gaz / rój / grzybnia) |
| Tło | warstwy parallax narysowane | **fBm + domain warping w shaderze**, parametryzowane wektorem środowiska areny |
| Efekty | atlasy VFX | **cząstki instancjonowane na GPU** + łańcuch post-processingu |

Co na tym **zyskujemy** poza czasem: wektor środowiska areny (G, ρ, Λ, T) i stan
morfologii (fraktury) sterują wyglądem **bezpośrednio, jako uniformy** — złamana
kosa naprawdę odpada od siatki, gęsta atmosfera naprawdę rozprasza światło, wysoka
Λ naprawdę podbija emisję. W pipelinie sprite'owym to wymagałoby osobnych atlasów
na każdy stan. To jest ten sam ruch, który w EVOLUTIONS dał sprite'y z genomu
(patrz `aa/docs/11-TRESC-PROCEDURALNA.md`).

Co **tracimy** i trzeba to powiedzieć wprost: charakter ręcznej animacji.
Proceduralna postać wygląda jak dobra gra tech-demo, nie jak Guilty Gear.
Rekompensujemy to warstwą, w której procedura wygrywa z ręczną robotą:
**oświetlenie, deformacja, wtórny ruch, efekty trafień i kamera** (§5 w
[05-RENDER.md](05-RENDER.md)). „Super graficzna" w tym projekcie znaczy
*fizycznie reagujący obraz*, nie *dużo klatek animacji*.

Pipeline sprite'owy zostaje jako **ścieżka wymiany**: warstwa `render` czyta pozy
i segmenty z `sim`, więc podmiana skóry proceduralnej na atlas ze Spine jest
wymianą jednego modułu, nie przepisaniem gry. Nie zaczynamy od Spine „na wszelki
wypadek" — dokładnie tak, jak GDD §11.2 argumentuje przeciw startowi od Rusta.

---

## 1. Drugi kompromis: transport na start

GDD §11.3 mówi P2P/WebRTC i ma rację merytorycznie (relay dokłada RTT, a przy
rollbacku to podwójna strata). Ale WebRTC to signaling + ICE + TURN + NAT — kilka
tygodni, zanim pierwszy pakiet przeleci.

**Decyzja:** `Transport` jako interfejs od pierwszego dnia, trzy implementacje
w kolejności:

1. `LoopbackTransport` — dwie instancje w jednym procesie, syntetyczna latencja
   i jitter. **To jest środowisko, w którym powstaje i testuje się rollback.**
2. `RelayTransport` — Phoenix Channel, binarne ramki. Pierwszy prawdziwy mecz
   online. Dokłada ~RTT/2, akceptowalne dla casual i dla testów.
3. `WebRtcTransport` — docelowy dla Ranked. Elixir robi signaling + TURN.

Rollback nie wie, którym transportem jedzie. Zamiana to jedna linijka w bootstrapie.
Jeśli tego nie zrobimy w tej kolejności, będziemy debugować rollback i NAT naraz —
a to dwie najgorsze rzeczy do debugowania w tym projekcie, każda z osobna.

---

## 2. Granica, która nie podlega negocjacji

```
                    ┌──────────────────────────────────────┐
   wejście ───────► │  packages/sim   (Int32Array, Q16.16) │
                    │  czysta funkcja: (state, inputs)     │
                    │                  -> state'           │
                    └──────────────┬───────────────────────┘
                                   │ snapshot (ArrayBuffer, tylko do odczytu)
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                    ▼
       packages/render      packages/netcode      packages/ui
       (PixiJS, WebGL2)     (rollback)            (Svelte 5)
```

- `sim` **nie importuje niczego** spoza `sim` i `proto`. Zero DOM, zero `Date`,
  zero `Math.random`, zero `float`.
- `render`, `ui`, `netcode` **nie mają prawa zapisać** ani jednego bajtu stanu
  symulacji. Jedyne wejście do symulacji to bufor wejść gracza.
- Wszystko, co przechodzi przez tę granicę, jest zadeklarowane w `packages/proto`.

To jest ta sama zasada, która w `eliksir_game`, `homeland` i `evolutions_game`
utrzymała determinizm. Różnica: tam symulacja była w Elixirze i granicą był drut.
Tutaj granica jest w jednym procesie, więc **musi być pilnowana testem** (lint
zabraniający importów + test na brak `Math.random`/`Date.now` w zbudowanym
pakiecie), inaczej rozmyje się w dwa tygodnie.

---

## 3. Rola Elixira

Bez zmian wobec GDD §11.4 i to jest dobra decyzja: **Elixir nie symuluje ani
jednej klatki walki.** Robi to, w czym BEAM jest bezkonkurencyjny:

| Moduł | Priorytet | Uwaga |
|---|---|---|
| Relay/lobby (GenServer per mecz, DynamicSupervisor) | P0 | pierwszy mecz online |
| Signaling WebRTC (Phoenix Channel + Presence) | P1 | |
| Replay store (ziarno + strumień wejść, ~4 kB/mecz) | P0 | replay jest też narzędziem debugowania desyncu |
| Telemetria balansu (ingest + agregacja per patch) | P1 | GDD słusznie nazywa to killer feature |
| Matchmaking Glicko-2 | P2 | bez graczy nie ma czego kolejkować |
| Headless verifier (resymulacja replaya serwerowo) | P2 | wymaga portu `sim` do BEAM-a albo Portu do Node |

**Uwaga do P2 (headless verifier):** GDD zakłada resymulację serwerową. To znaczy
albo drugą implementację symulacji w Elixirze (parytet bit-w-bit — koszmar, patrz
`aa/docs/01-DETERMINIZM-BEAM.md`), albo `Port` do Node z tym samym kodem TS.
**Rekomendacja: Port do Node.** Jedna implementacja symulacji. Druga to gwarantowany
rozjazd — w `eliksir_game` parytet mulberry32 udało się utrzymać tylko dlatego,
że RNG to 6 linijek; całej bijatyki się tak nie utrzyma.

---

## 4. Porty i środowisko (ta maszyna)

Sprawdzone, nie zgadnięte — 2026-08-12:

| Co | Port | Dlaczego nie inny |
|---|---|---|
| Phoenix (`apps/vault`) | **4003** | 4000 zajmuje Cursor/homeland, 4001 EVOLUTIONS, 4002 HUNTRIX |
| Vite (`apps/client`) | **5175** | 5173 zajmuje kontener monster-slayer, 5174 HUNTRIX |

Toolchain zweryfikowany: Elixir 1.19.3 / OTP 28, Node v25.2.1, npm 11.6.2,
`phx_new` 1.8.9. **`pnpm` i `cargo` nie istnieją w PATH** — używamy `npm workspaces`
i nie planujemy rdzenia w Ruście (GDD §11.2 i tak zaleca start w TS).

---

## 5. Kamienie milowe

Roadmapa GDD §12 (24 sprinty) jest planem produktu. To jest plan **pierwszych
tygodni**, czyli tego, co realnie stoi między nami a grywalnością.

| M | Cel | Kryterium ukończenia (mierzalne) |
|---|---|---|
| **M0** | Szkielet + kontrakty | `npm test` przechodzi, `packages/proto` opisuje layout stanu i wejść |
| **M1** | Symulacja chodzi | dwie postacie chodzą/skaczą/blokują; `simulate(seed, inputs)` daje **identyczny checksum** w dwóch procesach Node |
| **M2** | Walka | hitboxy, hitstun/blockstun, combo scaling, VIT, KO, rundy — grywalny grey-box lokalnie na jednej klawiaturze |
| **M3** ✅ | Obraz | **BUDŻET SPEŁNIONY 2026-08-24**: Apple M2 / ANGLE Metal, zegar GPU, 1300 klatek — mediana **5.132 ms**, p95 5.345 ms przy budżecie 8 ms, zapas **1.5×**. Scena jest fill-bound: tło 77%, postacie 6%. Post-processing jeszcze nie istnieje i ma na siebie 2.88 ms. |
| **M4** ✅ | Rollback | **SPEŁNIONE 2026-08-24**: 12 przebiegów × 3600 klatek przy 120 ms ±8 ms jittera → mediana cofnięcia **2** w każdym, maksimum globalne **3** na 14 945 cofnięć (`ROLLBACK_FRAMES = 8`, czyli 4× zapasu). Głębokości 4–8 nie wystąpiły ani razu. `stalls = 0`, `overflows = 0`, brak rozjazdu. Fuzz 100 × 3600 → 0 rozjazdów. |
| **M5** ✅ | Online | **SPEŁNIONE 2026-08-24**: mecz 1800 klatek (30.0 s, 60.0 kl/s, zero spóźnionych) przez żywy serwer na :4003; 61 punktów kontrolnych po obu stronach **zgodnych co do bitu**; 1.32 kB/s na gracza — zgodne z szacunkiem §3 protokołu. |
| **M6** | Systemy GDD | adaptacja planetarna (A), Integrity/Rend/fraktury, SURGE, Adrenaline, Excision |

**Kamień krytyczny to M4**, nie M5. Rollback działający na loopbacku z jitterem
to 90% ryzyka technicznego projektu. Jeśli M4 nie wychodzi — zmieniamy netcode na
delay-based i mówimy to głośno, zamiast udawać, że dowieziemy.

---

## 6. Podział na równoległe wątki

Wątki są rozłączne **po plikach**, nie po tematach — to jedyny podział, który
nie kończy się konfliktem. Każdy wątek dostaje `packages/proto` jako kontrakt
tylko do odczytu.

| Wątek | Katalog na wyłączność | Dostarcza |
|---|---|---|
| **T1 — sim** | `packages/sim/` | Q16.16, RNG, layout stanu, maszyna stanów postaci, kolizje, hitstun, rundy |
| **T2 — render** | `packages/render/` | PixiJS v8 + WebGL2, rig proceduralny, shadery gatunków, tło z fBm, cząstki, post-processing, kamera |
| **T3 — netcode** | `packages/netcode/` | ring buffer wejść, predykcja, rollback, checksumy, `Transport` + loopback z latencją |
| **T4 — vault** | `apps/vault/` | Phoenix 1.8 na :4003, relay meczu, replay store, telemetria, test parytetu protokołu |
| **T5 — content + ui** | `packages/content/`, `packages/ui/`, `apps/client/` | schemat frame data + dwie postacie w danych, HUD, menu, tryb treningowy, bootstrap Vite |

Zasady współpracy wątków:

1. **Nikt nie edytuje `packages/proto`.** Zmiana kontraktu = zgłoszenie do wątku
   nadrzędnego, nie commit. Rozjazd kontraktu nie daje błędu kompilacji — daje
   ciche złe dane (patrz `aa/docs/03-PROTOKOL-KLIENT-SERWER.md`).
2. **Nikt nie edytuje plików spoza swojego katalogu.** Potrzebujesz zmiany
   u sąsiada → zaślepka u siebie + notatka w raporcie.
3. Każdy wątek zostawia po sobie **testy uruchamiane przez `npm test`**
   (albo `mix test` dla T4). Kod bez testu w tym projekcie nie istnieje, bo
   determinizmu nie da się sprawdzić okiem.

---

## 7. Ryzyka wykonawcze (inne niż ryzyka produktu z GDD §13)

| # | Ryzyko | Objaw, po którym poznamy | Reakcja |
|---|---|---|---|
| 1 | Renderowanie proceduralne wygląda tanio | „to wygląda jak debug view" po M3 | budżet 1 tygodnia na art direction pass; jeśli nie ratuje — jedna postać ręcznie w Spine jako test wartości |
| 2 | Q16.16 przepełnia się w mnożeniach | teleportacje postaci, ujemne prędkości znikąd | `mulQ` z 64-bitowym pośrednim (`BigInt` tylko w testach, w kodzie `Math.imul` + shift z jawnym testem zakresu) |
| 3 | ~~Rollback nie mieści się w budżecie~~ **ZAMKNIĘTE 2026-08-24** | — | Zmierzone na prawdziwym rdzeniu (patrz niżej). Zapas 376× przy p95. Rozmowa o Ruście jest bezprzedmiotowa. |
| 4 | Wątki rozjeżdżają się na kontrakcie | kompiluje się, ale gra pokazuje śmieci | test parytetu czytający pliki drugiej strony — sprawdzona metoda z trzech poprzednich projektów |
| 5 | `Graphics` przerysowywany co klatkę | 300+ ms/klatkę, symulacja pokazuje 0.1 ms i wygląda niewinnie | zakaz w [05-RENDER.md](05-RENDER.md) §7; ta pułapka kosztowała już jeden projekt (`aa/docs/08-...` §1) |

---

## 7a. Ryzyko 3 zamknięte — pomiar zamiast przypuszczenia

`docs/00-PLAN.md` zakładał, że rdzeń w TS może nie zmieścić się w budżecie i że
wtedy trzeba portu do Rusta. **Zmierzone 2026-08-24** na prawdziwej symulacji
(Node v25.2.1, darwin/arm64, `stateBytes = 2624`):

| Pomiar | Mediana | p95 | Budżet | Zapas (p95) |
|---|---:|---:|---:|---:|
| `tick()` w żywej rundzie | 0.96 µs | 1.29 µs | 1 ms | **775×** |
| pełna klatka z cofnięciem o 8 | 9.04 µs | 10.62 µs | 4 ms | **376×** |

`n = 14 400` klatek dla `tick()`, `n = 12 000` dla klatki z cofnięciem. Najgorsza
zaobserwowana klatka: **0.126 ms** (zatrzymanie GC) — wciąż 32× pod limitem.

**Wniosek kontrintuicyjny, który warto zapamiętać:** wąskim gardłem *nie jest*
kopiowanie stanu. `snapshotInto` to 4.5–7.0% kosztu resymulacji, `tick` 93–95.5%.
Gdyby budżet kiedyś zabolał, lekarstwem jest szybszy `tick`, **nie mniejszy stan**.
To odwraca intuicję, z którą projektowaliśmy layout (2.6 kB „żeby snapshot był tani").

Dwie pułapki, które pomiar musiał ominąć — obie zgłoszone przez wątek mierzący:
1. **Ścieżka pusta.** Po `MatchPhase.MatchEnd` `tick()` wychodzi pierwszym `if`-em.
   Wariant „8 ticków bez `restore`" pokazuje 0.025 µs/tick — **40× mniej niż prawda**.
   Każda próbka musi mieć świeży stan albo `restore`, a test asertuje fazę `Fight`
   na końcu.
2. **Narzut zegara** 0.04 µs (4% odczytu) jest odejmowany. Kontrola: pomiar
   per-klatkowy (0.96 µs) i jednym zegarem na 2400 klatek (0.92–0.97 µs) zgadzają
   się co do drugiego miejsca znaczącego.

Pomiary są **wpięte na stałe w `packages/netcode/test/real-sim.test.ts`**, żeby
liczby nie zgniły przy kolejnych zmianach rdzenia.

---

## 8. Co świadomie zostaje na później

Netcode P2P/WebRTC · matchmaking · Ranked i Glicko-2 · Ascension · tryb fabularny ·
edytor frame data z podglądem na żywo (v1: JSON + hot reload) · 4 z 6 postaci
startowych · monetyzacja i cokolwiek z nią związanego.

Nie dlatego, że to nieważne — dlatego, że **żadna z tych rzeczy nie jest testowalna,
dopóki dwie postacie nie biją się z rollbackiem**. Kolejność jest tu formą zarządzania
ryzykiem, nie preferencją.
