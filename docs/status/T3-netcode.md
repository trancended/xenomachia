# T3 — netcode
Ostatnia aktualizacja: 2026-08-24, sesja 5

- [x] gotowe I URUCHOMIONE   - [~] napisane, nieprzetestowane   - [ ] nietknięte

## Stan

- [x] `src/prediction.ts` — powtórz ostatnie wejście; używane przez wszystkie testy
- [x] `src/input-buffer.ts` — ring wejść + `InputLog`; pokryte testami rollbacku
- [x] `src/dev/toy-sim.ts` — poligon; `stateBytes` i `snapshotInto` (kontrakt z 2026-08-13)
- [x] `src/transport.ts` — interfejs (send/onMessage/close/stats)
- [x] `src/transport/loopback.ts` — wirtualny zegar, latencja/jitter/utrata/duplikaty
- [x] `src/rollback.ts` — ring **preallokowany raz** po `sim.stateBytes`, gorąca ścieżka na `snapshotInto`
- [x] `src/wire-codec.ts` — nakładka na `proto`; własnego kodera nie ma
- [x] `src/delay.ts` — `DelayController` + `InputScheduler` (licznik monotoniczny)
- [x] `src/sync.ts` — checksumy co `CHECKSUM_INTERVAL`, wykrycie rozjazdu, zrzut wg ramki `Desync`
- [x] `src/session.ts` — transport + opóźnienie + rollback + checksumy w jednej pętli klatki
- [x] `src/transport/relay.ts` — surowy WebSocket + ręczny `phx_join`, **sprawdzony na żywym serwerze**
- [x] `src/index.ts` — publiczna powierzchnia pakietu (patrz „Naprawione wejście pakietu")
- [x] `test/helpers.ts`, `test/rollback.test.ts`, `test/toy-sim.test.ts`, `test/session.test.ts`
- [x] `test/relay.test.ts` — relay na wstrzykniętym gnieździe (bez sieci)
- [x] `test/real-sim.test.ts` — M4 + budżet klatki na **prawdziwej** symulacji
- [x] `test/live-relay.test.ts` — M5 przez **żywy** serwer Elixira

## Co uruchomione w tej sesji

```
node --test --experimental-strip-types "packages/netcode/test/**/*.test.ts"
  → 42/42 pass, 0 fail, 0 skipped   (serwer na :4003 podniesiony)
npm test  (cały workspace)
  → 147/147 pass, 0 fail, 0 skipped
tsc --noEmit -p tsconfig.json  → zero błędów w packages/netcode
fuzz 100 × 3600 → 100/100 zgodnych, 0 rozjazdów
```

Bez serwera te same testy dają 38/42 pass + 4 pominięte z powodem — pominięcie
jest wypisywane osobną linią, żeby nie dało się go pomylić z sukcesem.

---

# 1. BUDŻET KLATKI — ZMIERZONY. MIEŚCIMY SIĘ Z ZAPASEM ~400×

`docs/00-PLAN.md` §1 zakłada: sim ≤ 1 ms na tick, ≤ 4 ms przy ośmiu
resymulacjach. **Oba budżety są spełnione z zapasem trzech rzędów wielkości.
Ryzyko 3 z `docs/00-PLAN.md` §7 (port rdzenia do Rusta) jest zamknięte** —
nie ma o czym rozmawiać, dopóki symulacja nie spuchnie ~400 razy.

Node v25.2.1, darwin/arm64, `createSim()` + `buildDefault()`, `stateBytes = 2624`.

| pomiar | mediana | p95 | budżet | zapas (na p95) |
|---|---:|---:|---:|---:|
| `tick()` w żywej rundzie | **0.00096 ms** (0.96 µs) | **0.00129 ms** (1.29 µs) | 1 ms | **775×** |
| pełna klatka z cofnięciem o 8 | **0.00904 ms** (9.04 µs) | **0.01062 ms** (10.62 µs) | 4 ms | **376×** |

`n = 14 400` klatek dla `tick()` (6 świeżych stanów × 2400 klatek — powyżej
progu 10 000), `n = 12 000` dla klatki z cofnięciem. Maksimum obserwowane
w klatce z cofnięciem: **0.126 ms** — to zatrzymanie GC, wciąż 32× pod limitem.

## Rozbiór ośmiu resymulacji: to jest koszt `tick`, nie kopiowania stanu

```
restore + 8×tick                    = 7.93–8.50 µs
restore + 8×(snapshotInto + tick)   = 8.47–8.89 µs
→ snapshotInto = 4.5–7.0 % kosztu, tick = 93.0–95.5 %
(rozrzut z czterech przebiegów; udział snapshotu nigdzie nie zbliżył się do 10%)
```

| operacja | mediana |
|---|---:|
| `snapshotInto` (2624 B) | 0.05 µs |
| `restore` (2624 B) | 0.05 µs |
| `checksum` | 3.06 µs — ale **raz na `CHECKSUM_INTERVAL` = 30 klatek**, czyli 0.10 µs/klatkę amortyzowane |

Ring rollbacku: `SNAPSHOT_RING` = 12 × 2624 B = **31 488 B**, alokowany raz
w konstruktorze. Gorąca ścieżka nie alokuje ani bajtu.

Wniosek osobno, bo jest kontrintuicyjny: **wąskim gardłem nie jest kopiowanie
stanu.** Snapshot to 4.5–7% kosztu resymulacji. Gdyby budżet kiedyś zaczął boleć,
rozwiązaniem jest szybszy `tick`, a nie mniejszy stan ani rzadszy snapshot.

## Wiarygodność pomiaru — dwie pułapki, w które ten pomiar NIE wpadł

1. **Ścieżka pusta.** Runda trwa `ROUND_TIME_FRAMES` = 5940 klatek; po
   `MatchPhase.MatchEnd` `tick()` wychodzi pierwszym `if`-em. Pętla pomiarowa
   dłuższa niż mecz mierzy więc `frame++`, nie symulację. Zmierzone, ile to
   kosztuje: wariant „osiem ticków bez `restore`" pokazuje **0.025 µs na tick**
   — czterdzieści razy mniej niż prawda. Dlatego każda próbka to świeży stan
   albo `restore` na początku iteracji, a test **twierdzi na koniec, że stan
   jest nadal w `MatchPhase.Fight`**; jeśli zmiana contentu skróci rundę, test
   powie o tym wprost zamiast po cichu zacząć mierzyć pustą ścieżkę.
2. **Narzut zegara.** Para `hrtime.bigint()` kosztuje **0.04 µs** — przy ticku
   rzędu 1 µs to 4% odczytu. Jest odejmowany od każdej próbki, a wartość idzie
   na konsolę. Kontrola poprawności: pomiar per-klatkowy (0.96 µs) i pomiar
   jednym zegarem na całe okno 2400 klatek (0.92–0.97 µs) **zgadzają się co do
   drugiego miejsca** — czyli korekta jest prawidłowa, a nie dopasowana.

---

# 2. GŁĘBOKOŚĆ ROLLBACKU PRZY 120 ms — KRYTERIUM M4 SPEŁNIONE

Prawdziwa symulacja, 3600 klatek, latencja 60 ms w jedną stronę, jitter ±8 ms.
**Nie jeden przebieg, tylko dwanaście** — zamiatanie po ziarnach obu generatorów
naraz (meczu i łącza), bo „mediana < 3" z jednej próbki to anegdota.

```
[M4 · 12 ziaren] cofnięć łącznie=14945 najgorsza mediana=2 maksimum globalne=3
                 (ROLLBACK_FRAMES=8) histogram zbiorczy=[0,954,12763,1228,0,0,0,0,0]
```

| kryterium | wymagane | zmierzone |
|---|---|---|
| mediana cofnięcia | < 3 | **2** — w **każdym** z 12 przebiegów |
| maksimum cofnięcia | ≤ `ROLLBACK_FRAMES` = 8 | **3** — globalnie, przez 14 945 cofnięć |

Histogram zbiorczy czyta się tak: głębokość 1 → 954, głębokość 2 → 12 763,
głębokość 3 → 1228, **głębokości 4–8 → zero**. Ring 12 klatek ma cztery razy
więcej zapasu, niż potrzeba.

Poza tym w każdym z 12 przebiegów: `stalls = 0`, `overflows = 0`,
`desyncFrame = -1`, 120 wspólnych punktów kontrolnych bez ani jednego rozjazdu,
estymowany RTT 117.8–122.4 ms przy rzeczywistych 120 ms, `inputDelay` ustabilizowany na 2.

Osobno, przy **5% straty pakietów** (`INPUT_REDUNDANCY` = 8): mediana 2,
maksimum 5, `stalls = 0`. Redundancja zastępuje retransmisję — w gorącej ścieżce
nie ma ani jednego potwierdzenia.

---

# 3. MECZ PRZEZ ŻYWY SERWER — KRYTERIUM M5 SPEŁNIONE

Dwie niezależne instancje w Node, każda z własnym gniazdem WebSocket, własnym
`RelayLink`, własną `NetSession` i własnym stanem prawdziwej symulacji, grają
ten sam mecz przez Elixira na `:4003`.

**Mecz 1800 klatek (30.0 s realnego czasu, 60.0 kl/s, zero spóźnionych klatek):**

```
[live · M5] kod=T5ZXPB klatek=1800 czas=29.99s punkty kontrolne A=61 B=61
[live · M5 · A] cofnięcia=0 stalls=0 rtt=0.92ms jitter=0.50ms delay=2
                porzucone=0 transport=1922↑/1922↓ bajtów=40568↑/40432↓
[live · M5] pasmo: 22.5 B/klatkę → 1.32 kB/s na gracza
[live · M5] serwer: status=ended klatek=1801 replay=T5ZXPB-1787558383
```

**61 punktów kontrolnych po każdej stronie, wszystkie zgodne co do bitu.**
Zero rozjazdów, zero zaciętych klatek, zero ramek porzuconych przez transport,
zero zdławień przez serwer, zero ramek malformed. `MATCH_END` przez drut
zamknął mecz i serwer zapisał replay.

Co przeleciało po drucie: `POST /api/match` → `phx_join` (tekstowy JSON z tokenem
i trzema wersjami kontraktu) → `phx_reply{status:ok, player_index}` → binarny push
`WELCOME` (13 B) → 1800 klatek ramek `INPUT` (22 B) w obie strony → `CHECKSUM`
co 30 klatek → `PING`/`PONG` → `MATCH_END` → `GET /api/match/:kod`.

Zmierzone pasmo **22.5 B/klatkę = 1.32 kB/s na gracza** potwierdza szacunek
z `docs/03-PROTOKOL.md` §3 (~1.3 kB/s). Ramka `INPUT` przy `count=8` ma
**22 bajty** na żywym drucie — trzeci niezależny pomiar tej samej liczby.

Pozostałe trzy testy żywego serwera też przechodzą: odmowa przy złym tokenie
(`bad_token`, gniazdo zostaje otwarte), rozjazd wersji jako odmowa dołączenia
(`version_mismatch (sim_version: serwer 1, klient 999)`) zamiast desyncu
w połowie rundy, oraz uścisk dłoni z `WELCOME` i ramką `INPUT` 22 B.

## Kontrakt kanału z T4 zgadza się w każdym punkcie

`docs/status/T4-vault.md` opisuje kontrakt wyczerpująco i **nie znalazłem ani
jednej rozbieżności między opisem a zachowaniem serwera.** Wszystkie cztery
pułapki, które T4 zgłosił do mnie imiennie, były w `relay.ts` już obsłużone
i teraz są potwierdzone na żywo:

1. `?vsn=2.0.0` w URL-u gniazda — bez tego zamknięcie kodem 1011 bez wiadomości.
2. Asymetria ramki V2: klient→serwer ma **cztery** bajty długości (z `ref`),
   serwer→klient **trzy** (bez `ref`).
3. `WELCOME` to osobny push binarny **po** `phx_reply`, nie odpowiedź na join.
4. Odmowa dołączenia nie zamyka gniazda — trzeba ją czytać ze `status: "error"`.

Żadnego defektu serwera do zgłoszenia.

## Czego test M5 nie mierzy (świadomie)

Na pętli lokalnej RTT to 0.9 ms, więc **cofnięć było zero** i ścieżka
resymulacji nie została przez żywy serializator przećwiczona. To nie jest
kryterium M5 (M4 mierzy się na `LoopbackLink` z wirtualnym zegarem, gdzie
120 ms jest zadane, a nie wyproszone od systemu) — ale zostaje jako **jedyna
niepokryta kombinacja: prawdziwy serializator Phoenixa + niezerowa głębokość
rollbacku**. Zamknięcie tego wymaga wstrzyknięcia opóźnienia na `RelayLink`
albo `tc`/`dummynet` na pętli lokalnej.

---

## Naprawione wejście pakietu

`packages/netcode/package.json` deklarował `"main": "./src/index.ts"`,
`tsconfig.json` mapował `@xeno/netcode` → `packages/netcode/src/index.ts`,
`apps/client/vite.config.ts` aliasował tam samo, a **pliku nie było** —
`apps/client` (który ma `@xeno/netcode` w zależnościach) nie mógł zaimportować
z tego pakietu niczego. Dopisany `src/index.ts` z **wyliczanką eksportów,
nie `export *`**: `export *` wyciągnąłby na zewnątrz to, co moduły
re-eksportują z `@xeno/proto` (np. `MsgType`), i `@xeno/netcode` stałby się
drugim, gorszym wejściem do kontraktu. Kontrakt ma jedno źródło prawdy.
`src/dev/toy-sim.ts` celowo **nie** jest eksportowany — to poligon testowy,
nie ma prawa trafić do paczki klienta.

## Sprzątanie

Usunięte pliki diagnostyczne, wszystkie zrobiły swoje:
`probe.tmp.ts` (zastąpiony przez `test/live-relay.test.ts`),
`dbg.ts` (porażki sesji 3 — rozwiązane i opisane w sesji 4),
`dbg2.ts` (opóźnienie wykrycia rozjazdu — pokryte testem `desync: jeden
popsuty bit wykryty w ≤ CHECKSUM_INTERVAL klatek`).
Katalog `packages/netcode/` ma teraz tylko `package.json`, `src/` i `test/`.

## Następny krok

Netcode nie ma otwartych zadań własnych. Do wzięcia, gdy będzie potrzebne:
wstrzyknięcie opóźnienia na `RelayLink`, żeby zamknąć kombinację
„żywy serializator + niezerowy rollback" (patrz wyżej).

## Zgłoszenia do kontraktu (packages/proto)

Trzy wcześniejsze zgłoszenia **przyjęte i wykorzystane**:
1. `stateBytes` + `snapshotInto` — ring rollbacku alokuje się raz
   w konstruktorze, gorąca ścieżka nie alokuje ani bajtu.
2. `encodeMessage`/`decodeMessage`/`MSG_NAME` w `proto` — `wire-codec.ts`
   już nie ma własnego kodera, parytet Elixira ma jedno źródło prawdy.
3. `packages/proto/src/wire.ts` linia 78 — komentarz mówi „Przy count=8 to 21 B".
   Jest **22 B** (1 typ + 4 startFrame + 1 count + 16 danych); `encodeInputFrame`
   alokuje poprawnie `1 + 4 + 1 + 2·count`, więc to wyłącznie komentarz.
   `docs/03-PROTOKOL.md` §3 jest już poprawiony. **T4 potwierdził tę samą liczbę
   niezależnie, na żywym drucie** (`sent_len: 22`, `received_len: 22`).
   Nie ruszam `proto` sam.
