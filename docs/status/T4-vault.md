# T4 — vault (Elixir/Phoenix)
Ostatnia aktualizacja: 2026-08-24 (czwarte wznowienie)

- [x] gotowe I URUCHOMIONE   - [~] napisane, nieprzetestowane   - [ ] nietknięte

## Stan

- [x] `mix precommit` — **zielone**: `compile --warnings-as-errors` +
      `format --check-formatted` + `credo --strict` + `test`.
      **146 testów, 0 porażek.** Credo: „297 mods/funs, found no issues".
      Progów w `.credo.exs` nie trzeba było ruszać — te podniesione wcześniej
      (`CyclomaticComplexity` 16, `Nesting` 3, `FunctionArity` 6, `AliasUsage`
      wyłączone) mają uzasadnienia w nagłówku pliku i wystarczyły.
- [x] **Weryfikacja end-to-end na żywym serwerze `:4003`** — przeszła w całości,
      surowym klientem WebSocket bez biblioteki `phoenix`.
      Sonda: `test/support/ws_probe.mjs` — **17 kroków**, przebieg powtórzony
      w tej sesji na serwerze podniesionym przez wątek T3 (netcode).
      Bajty i przebieg — patrz „Dowód end-to-end" niżej.
- [x] `Xenomachia.Wire` (327 l.) — parytet z `WIRE_FIELDS` potwierdzony testem
- [x] `Xenomachia.Hash` (50 l.) — `""`=0x811C9DC5, `"a"`=0xE40C292C, `"foobar"`=0xBF9CF968
- [x] test parytetu `wire_parity_test.exs` — czyta `packages/proto/src/wire.ts`,
      parsuje `WIRE_FIELDS`/`MsgType`/`MSG_NAME`/`MatchEndReason` regexpami.
      **Sprawdzony kontrolą negatywną**: zamiana `char0`↔`char1` w `Wire.@fields`
      wywala test z czytelnym diffem. Test ma też asercję „parser znalazł 9 ramek",
      żeby zepsuty parser nie przeszedł na pustej liście.
- [x] `wire_node_parity_test.exs` — parytet **bajtowy**: te same wartości koduje
      Elixir i prawdziwy `encodeMessage`/`encodeInputFrame` z TS (Node v25 wykonuje
      `.ts` bez build-stepu). Most: `test/support/proto_bridge.mjs`.
- [x] Drzewo nadzoru — `MatchRegistry`, `MatchSupervisor`, `Telemetry` **nie były
      wystartowane** w `application.ex` (zastane). Bez tego `Match.create/1` padał.
- [x] `socket "/socket", UserSocket` — **nie było zadeklarowane** w `endpoint.ex`.
      Kanał był nieosiągalny z transportu; testy kanałowe tego nie widzą.
- [x] Port 4003 w `dev.exs` + domyślny `PORT` w `runtime.exs` (było 4000 = kolizja)
- [x] `Xenomachia.Match` — odpięcie idempotentne; okno łaski 30 s **zmierzone
      na żywo** (30 007 / 30 018 / 30 062 ms w trzech przebiegach do `MATCH_END`),
      powrót tym samym tokenem działa
- [x] `Xenomachia.MatchRelay` — przekazanie bajt w bajt potwierdzone na drucie
- [x] `XenomachiaWeb.MatchChannel` — limit 90/s **zmierzony na żywo**
      (200 wysłanych → 90 dostarczonych, bez rozłączenia)
- [x] `Xenomachia.Replay` — zapis/odczyt + gzip **przemierzony prawdziwym
      koderem** (patrz „Kompresja" — poprzednia liczba była za optymistyczna)
- [x] `Xenomachia.Telemetry` — agregacja per postać per arena sprawdzona
      na obsadzie z contentu (VOR'KAL=0, TZAR-EKH=2, 3 areny)
- [x] REST: `POST /api/match`, `GET /api/match/:kod`, `GET /api/replay/:id`,
      `GET /api/replay/:id/meta`, `POST /api/telemetry`, `GET /api/stats`

---

# KONTRAKT KANAŁU — dla klienta (T3 netcode)

Wszystko poniżej **zmierzone na żywym serwerze**, nie odczytane z kodu.
Da się to zaimplementować bez zaglądania do Elixira.

## 1. Uścisk dłoni

```
ws://127.0.0.1:4003/socket/websocket?vsn=2.0.0
```

**`?vsn=2.0.0` jest OBOWIĄZKOWE.** Bez niego Phoenix negocjuje serializator
`1.0.0` (`phoenix/lib/phoenix/socket.ex:499` — `params["vsn"] || "1.0.0"`),
który ma inne ramkowanie binarne. Zmierzone: gniazdo bez `vsn` **otwiera się
normalnie**, po czym serwer zamyka je kodem **1011 z pustym powodem i bez
jednej wiadomości**. Nie ma tu żadnego komunikatu diagnostycznego — jeśli
połączenie umiera zaraz po otwarciu, to jest pierwsza rzecz do sprawdzenia.

Ograniczenia gniazda: `max_frame_size: 65536`, `longpoll: false`
(jedyny transport to WebSocket), `connect_info: [:peer_data]`.
`connect/3` nie sprawdza niczego — **autoryzacja jest na kanale, nie na gnieździe**.

## 2. `phx_join` — ramka TEKSTOWA

Dołączenie idzie zwykłym JSON-em (nie binarnie):

```json
["<join_ref>", "<ref>", "match:<KOD>", "phx_join", {
  "token": "<z POST /api/match>",
  "wire_version": 1, "layout_version": 1, "sim_version": 1, "content_hash": 0
}]
```

- Temat: `match:<KOD>`, kod to **6 znaków** z alfabetu `ABCDEFGHJKMNPQRSTUVWXYZ23456789`
  (bez `0/O/1/I/L` — mylą się przy dyktowaniu).
- `token` — string, max 128 B. Bez niego odmowa `missing_token`.
- Pola wersji są **opcjonalne** i sprawdzane tylko te, które przyślesz.
  Muszą być liczbami całkowitymi; cokolwiek innego jest ignorowane.

Odpowiedź sukcesu:

```json
["<join_ref>","<ref>","match:<KOD>","phx_reply",
 {"status":"ok","response":{"player_index":0}}]
```

`player_index` to `0` albo `1` — **to jedyne miejsce, gdzie przychodzi
w odpowiedzi na join**; ta sama wartość jest w ramce `WELCOME`.

## 3. Odmowy dołączenia — gniazdo ZOSTAJE OTWARTE

To jest najważniejsza pułapka po tej stronie: odmowa **nie zamyka gniazda**
i nie ma kodu zamknięcia. Trzeba ją czytać ze `status: "error"` w `phx_reply`,
a nie z `onclose`. Zmierzone (`socket_still_open: true` w każdym przypadku):

| powód | `response.reason` |
|---|---|
| zły/nieznany token | `"bad_token"` |
| brak pola `token` | `"missing_token"` |
| kod pokoju nie z alfabetu / zła długość | `"bad_code"` |
| slot już zajęty przez inne gniazdo | `"slot_busy"` |
| mecz zakończony | `"ended"` |
| nie ma takiego meczu | `"not_found"` |
| rozjazd wersji | `"version_mismatch (sim_version: serwer 1, klient 999)"` |

`version_mismatch` niesie **czytelny dla człowieka opis wszystkich** rozjechanych
pól, po przecinku. Jest przeznaczony do pokazania graczowi („zaktualizuj grę"),
nie do parsowania. Jeśli potrzebujesz go maszynowo — powiedz, dołożę pole
strukturalne; **dziś parsowanie tego stringa byłoby błędem**.

## 4. Ramki gry — jedno zdarzenie `"f"`, ładunek binarny

Nazwa zdarzenia to **dokładnie `"f"`** (jeden bajt). Zmierzone: push
ze zdarzeniem o innej nazwie (np. `"input"`) jest **po cichu porzucany** —
nie ma błędu, nie ma odpowiedzi, przeciwnik nic nie dostaje.

### Klient → serwer (serializator V2, `kind = 0`)

```
[0][len(join_ref)][len(ref)][len(topic)][len(event)]
  join_ref  ref  topic  event  ...ładunek binarny...
```

`ref` **może być pustym stringiem** (`len(ref) = 0`) — zmierzone, serwer
przyjmuje i przekazuje normalnie. Serwer **nie odsyła `phx_reply` na ramki
binarne** (zmierzone: zero odpowiedzi). Nie czekaj na potwierdzenie ramki.

### Serwer → klient (`kind = 0`, push)

```
[0][len(join_ref)][len(topic)][len(event)]
  join_ref  topic  event  ...ładunek binarny...
```

**Asymetria: w kierunku serwer→klient NIE MA pola `ref`** — trzy bajty długości,
nie cztery. Pomylenie tego daje przesunięcie o jeden bajt, czyli ładunek
zaczynający się od ostatniego bajtu nazwy zdarzenia. Objawia się „dziwnymi"
wartościami wejść, **nie błędem**.

Zmierzona ramka relayu (INPUT od gracza 1 do gracza 0):

```
00 01 0c 01 32 6d617463683a43544337574: kind=0, joinRef="2",
                                          topic="match:CTC7WC", event="f"
03 07000000 01 aa00                     : ładunek INPUT
```

### Ładunek — wartości zmierzone na drucie

| ramka | bajty (hex) | znaczenie |
|---|---|---|
| `WELCOME` gracz 0 | `02 00 40e20100 0300 0100 0200 02` | typ=2, idx=0, seed=123456, arena=3, char0=1, char1=2, delay=2 — **13 B** |
| `WELCOME` gracz 1 | `02 01 40e20100 0300 0100 0200 02` | jak wyżej, idx=1 |
| `INPUT` | `03 64000000 08 0100 0200 0300 0400 0500 0600 0700 0800` | typ=3, start_frame=100, count=8, 8×u16 — **22 B** |
| `PING` | `07 0df0ad0b` | typ=7, stamp=0x0BADF00D |
| `PONG` | `08 0df0ad0b` | typ=8, **stamp NIETKNIĘTY** |
| `MATCH_END` | `06 01 00 00 03000000` | typ=6, reason=1(disconnect), wins 0/0, frames=3 — **8 B** |

Wszystko little-endian. Pierwszy bajt to typ ramki.

**Przekazanie jest bajt w bajt.** Zmierzone w obu kierunkach: `identical: true`.
Serwer nie przepisuje ramki `INPUT` — nie ma własnego kodera w gorącej ścieżce.

### `WELCOME` przychodzi OSOBNO, po odpowiedzi na join

Kolejność na drucie: `phx_reply{status:ok}` → **dopiero potem** binarny push
z `WELCOME`. To dwie różne wiadomości. `WELCOME` jest nośnikiem kontraktu
(ziarno, arena, postacie, `input_delay`); `phx_reply` niesie tylko `player_index`.
Nie zaczynaj symulacji na samym `phx_reply`.

### Co serwer przyjmuje od klienta

Tylko typy: `HELLO`(1), `INPUT`(3), `CHECKSUM`(4), `DESYNC`(5), `MATCH_END`(6),
`PING`(7), `PONG`(8), `SIGNAL`(0x10). **`WELCOME`(2) od klienta jest odrzucane** —
generuje je wyłącznie serwer.

- `INPUT`, `CHECKSUM`, `SIGNAL`, `DESYNC` → przekazywane przeciwnikowi.
- `PING` → serwer odsyła `PONG` **do nadawcy**, z niezmienionym `stamp`.
  Nie idzie do przeciwnika: RTT mierzysz do serwera. Zegar serwera nie wchodzi
  do symulacji.
- `MATCH_END` → kończy mecz, zapisuje replay, rozgłasza `MATCH_END` obu stronom.
- `HELLO` → pochłaniany (wersje idą w `phx_join`).

Nieznany bajt typu, ramka pusta, ramka > 64 kB, ramka nie-binarna na `"f"`:
**po cichu porzucone, bez rozłączenia** (zmierzone: gniazdo żyje).

**Nadawca nie dostaje echa własnej ramki** (`broadcast_from`).

## 5. Limit tempa — 90 ramek/s, dławienie NIE rozłącza

Kubełek żetonów: pojemność 90, uzupełnianie 90/s. Pełny kubełek przyjmuje
zlepek do 90 ramek naraz, więc jitter nie kosztuje ani jednej ramki.

**Zmierzone:** 200 ramek wysłanych bez przerwy → **dokładnie 90 dotarło**
do przeciwnika, 110 odrzuconych, **gniazdo nadawcy zostało otwarte**
(`sender_socket_open: true`, `sender_closed: null`).

Przy odrzuceniu serwer wypycha zdarzenie **tekstowe** `"throttled"`:

```json
["<join_ref>", null, "match:<KOD>", "throttled", {"dropped": 1, "limit": 90}]
```

Uwaga na `dropped`: to licznik narastający od początku sesji, ale **raportowany
najwyżej raz na sekundę**. Pierwsze zgłoszenie ma więc `dropped: 1`, nawet jeśli
w tej samej chwili odrzucono 110 ramek — kolejne 109 mieści się w oknie ciszy.
Nie licz z tego strat; to sygnał „dławię cię", nie metryka.

Nadmiar ramek jest karany **odrzuceniem**, nigdy rozłączeniem — jitter potrafi
zlepić kilka ramek i rozłączanie za to karałoby gracza za sieć, a nie za nadużycie.

## 6. Rozłączenie i powrót — okno 30 s

**Zmierzone na żywo, oba przypadki.**

Powrót w oknie (`reconnect_within_grace`):
- gniazdo gracza pada → mecz **NIE kończy się**, `status` zostaje `"running"`,
  `players` spada do 1, przeciwnik **nie dostaje** żadnej ramki;
- **ten sam token** wchodzi ponownie na ten sam slot z **nowego gniazda**
  (nowy `join_ref` jest w porządku) → `phx_reply{status:ok}` z tym samym
  `player_index`, po nim **ponowny `WELCOME`**, bajt w bajt taki sam jak
  pierwszy (`welcome_identical: true` — sonda **porównuje** oba, wcześniej to
  było tylko twierdzenie). To jest istotne: gdyby wznowienie wydało inne ziarno
  albo obsadę, klient wznowiłby symulację z innego stanu początkowego niż
  przeciwnik — czyli desync tuż po powrocie;
- przekazywanie działa dalej: ramka od wznowionego gracza dotarła do przeciwnika
  bajt w bajt.

Token jest więc **wielorazowy dla wznowienia**, ale jednoczesne wejście dwóch
gniazd na ten sam slot daje `slot_busy`.

Wygaśnięcie okna (`grace_expiry`):
- po **30 062 ms** (nominalnie 30 000) przeciwnik dostaje binarny push
  `06 01 00 00 03000000` = `MATCH_END`, `reason = 1` (`disconnect`);
- gniazdo przeciwnika **zostaje otwarte** — serwer go nie zamyka;
- `GET /api/match/:kod` pokazuje wtedy `status: "ended"`,
  `end_reason: "disconnect"`, `replay_id: "<KOD>-<unix>"`.

Mecz zostaje w pamięci jeszcze 300 s po zakończeniu, żeby REST miał co odpowiedzieć.

## 7. Kody zamknięcia

| kod | kiedy | uwaga |
|---|---|---|
| — | odmowa `phx_join` | **gniazdo NIE jest zamykane** |
| — | dławienie 90/s | **gniazdo NIE jest zamykane** |
| — | nieznany typ ramki / śmieci | **gniazdo NIE jest zamykane** |
| 1011 | brak `?vsn` lub nieobsługiwana wersja | bez powodu, bez wiadomości |
| 1000 | zamknięcie przez klienta | uruchamia okno łaski 30 s |

Krótko: **serwer praktycznie nigdy nie zamyka gniazda z powodów aplikacyjnych.**
Jeśli gniazdo padło, to albo `vsn`, albo sieć.

## 8. REST — to, co poprzedza kanał

`POST /api/match` — bez `code` **tworzy** mecz, z `code` **dołącza**.
Opcjonalne: `seed`, `content_hash`, `layout_version`, `sim_version`,
`wire_version`, `arena_id`, `char0`, `char1`, `input_delay` (wszystkie
liczbami, z sufitami zakresu).

```json
201/200 → {"code":"M6TT9D", "token":"…", "player_index":0,
           "socket":"/socket", "topic":"match:M6TT9D"}
```

`socket` i `topic` są w odpowiedzi celowo — nie sklejaj tematu u siebie.
Błędy: `400 bad_code` / `400 bad_param:<pole>`, `404 not_found`,
`409 full`, `409 ended`.

**Token wychodzi wyłącznie tutaj i wyłącznie raz.** `GET /api/match/:kod`
go nie zwraca — inaczej znajomość 6-znakowego kodu wystarczyłaby do przejęcia
cudzego slotu.

Reszta: `GET /api/match/:kod` (metryczka), `GET /api/replay/:id` (surowa binarka
`.xnmr`), `GET /api/replay/:id/meta` (JSON), `POST /api/telemetry` → `202 {"ok":true}`,
`GET /api/stats`.

---

## Dowód end-to-end (`XNM_SLOW=1 node test/support/ws_probe.mjs`)

**17 kroków, wszystkie zielone, `ok: true`** — przebieg z tej sesji, przeciwko
serwerowi `PORT=4003 mix phx.server` (instancja podniesiona przez wątek T3;
port sprawdzony `lsof -nP -iTCP:4003 -sTCP:LISTEN`, drugiej nie startowałem).

Sonda jest **celowo bez biblioteki `phoenix`** i ma **własny, ręczny koder ramek**
złożony z `docs/03-PROTOKOL.md` §3 — żeby nie dowodziła zgodności kodera z samym
sobą.

```
rest_match              code=KKGQTW topic=match:KKGQTW idx 0/1
ws_open_a               ws://127.0.0.1:4003/socket/websocket?vsn=2.0.0
phx_join_a              status=ok  response={player_index:0}
welcome_a               020040e2010003000100020002   (13 B, typ=2)
phx_join_b              status=ok  welcome=020140e2010003000100020002
input_a_to_b            03640000000801000200030004000500060007000800 (22 B) identical=true
input_b_to_a            03c800000002efbe0201                          identical=true
ping_pong               070df0ad0b → 080df0ad0b      (stamp nietknięty)
rest_info               status=running players=2 frames=201
join_bad_token          error/bad_token              socket_still_open=true
join_version_mismatch   error/"version_mismatch (sim_version: serwer 1, klient 999)"
join_bad_code           error/bad_code
rate_limit              200 wysłane → 90 dostarczone, throttled{dropped:1,limit:90},
                        sender_socket_open=true, enforced=true
reconnect_within_grace  match_end_during_grace=false, status=running, players=1,
                        rejoin ok idx=0, welcome_identical=true,
                        relay po wznowieniu identical, resumed=true
grace_expiry            po 30007 ms: 0601000003000000 (MATCH_END reason=1),
                        peer_socket_open=true
grace_expiry_rest       status=ended end_reason=disconnect replay_id=M65KND-1787558406
vsn_missing_is_v1       zamknięte kodem 1011, zero wiadomości
```

Krok `grace_expiry` kosztuje ponad 30 s realnego czasu i jest domyślnie
pominięty; włącza go `XNM_SLOW=1`.

## Kompresja replaya — zmierzone PRAWDZIWYM koderem (poprawka!)

`docs/03-PROTOKOL.md` §5 szacuje ~1–2 kB dla meczu 3-rundowego.

**Poprzedni wpis w tym pliku (1 203 B, ratio 12,0×) był ZA OPTYMISTYCZNY i został
wycofany.** Tamten pomiar szedł po strumieniu modelowanym w osobnym skrypcie.
Ten idzie przez **prawdziwe `Replay.save/1`** — mierzy plik, który serwer
faktycznie zapisuje na dysk. Rozmiar surowy zgadza się co do bajta (14 428 B dla
3600 klatek), więc różnica jest wyłącznie w entropii modelu wejść, nie w formacie.

gzip (`:zlib`, `deflateInit` z `16+15`), kierunek trzymany 4–20 klatek:

| klatki | surowy | gzip | ratio | kontekst |
|---:|---:|---:|---:|---|
| 1800 | 7 228 B | **1 146 B** | 6,3× | 1 runda, ~30 s |
| 3600 | 14 428 B | **2 119 B** | 6,8× | 3 rundy, ~60 s — przypadek z §5 |
| 7200 | 28 828 B | **4 123 B** | 7,0× | 5 rund, ~120 s |

Czułość na model przycisku (3600 klatek) — przycisk trzymany 0/1/2/3 klatki daje
**1 905 / 2 004 / 2 012 / 2 022 B**. Czyli w całym wiarygodnym zakresie modelu
mecz 3-rundowy wychodzi **~1,9–2,1 kB, ratio ~7×**.

**Werdykt: rząd wielkości z §5 się broni, ale wynik siedzi przy GÓRNEJ krawędzi
widełek 1–2 kB, a nie w środku.** Jeśli §5 ma być sufitem, a nie widełkami,
trzeba go podnieść do ~2,5 kB. Nie ruszałem dokumentu — to nie mój plik.

### Czego ten pomiar NIE jest

To wciąż **model wejść**, nie zapis prawdziwej rozgrywki — takiego strumienia
jeszcze nie ma, bo nikt nie zagrał pełnego meczu. Liczba jest mocno czuła na
entropię wejść i należy ją czytać jako rząd wielkości.

Skala czułości: ten sam plik 14 428 B schodzi do **67 B**, jeśli wejście jest
zdegenerowane (ta sama ramka w kółko). **Pliki w `priv/replays/` są właśnie takie**
— to artefakty sondy WS, np. 17 344 B → 125 B (138×). **Nie wolno na nich mierzyć
kompresji**; wpadka jest łatwa, bo to jedyne prawdziwe `.xnmr` na dysku.

**Kompresji nadal nie włączyłem w `Replay`** — `GET /api/replay/:id` oddaje surowe
`.xnmr`. Przy 14 kB na mecz to nie jest dziś problem, a gzip na wyjściu HTTP
załatwi to bez zmiany formatu pliku, gdy będzie trzeba.

## Telemetria — sprawdzona na żywym serwerze w tej sesji

30 meczów (60 zgłoszeń) wysłanych `POST /api/telemetry` na `:4003`, obsada
z contentu (VOR'KAL=0, TZAR-EKH=2), areny 0/1/2, z TZAR-EKHEM celowo
faworyzowanym na arenie 2. `GET /api/stats` **rozróżnia areny**:

```
TZAR-EKH arena 0: win_rate 0.5   VOR'KAL arena 0: 0.5
TZAR-EKH arena 1: win_rate 0.5   VOR'KAL arena 1: 0.5
TZAR-EKH arena 2: win_rate 0.8   VOR'KAL arena 2: 0.2
zwinięte:  TZAR-EKH 0.6 | VOR'KAL 0.4
matches: 30   records: 60
```

Ponowiona wysyłka tego samego `{match_id, char}` zwraca `202 {"ok":true}`
i **nie podwaja** statystyk (`records` zostało 60).

**Uwaga na nazwę pola: `arena`, nie `arena_id`.** REST meczowy używa `arena_id`,
telemetria `arena` — łatwo się pomylić, a odpowiedź to `422 bad_field: arena`.
Wymagane pola: `match_id` (string), `char`, `opponent`, `arena` (int ≥ 0),
`rounds_won`, `round_lengths`. Brak któregokolwiek → `422 bad_field: <pole>`.

**Poprawka znaleziona przy tym pomiarze (wcześniejsza sesja, nadal aktualna):**
pole `matches` w `/api/stats` liczyło **rekordy**, nie mecze — 30 rozegranych
meczów raportowało się jako `matches: 60`, bo każdy mecz daje dwa zgłoszenia
(po jednym z perspektywy gracza). Rozdzielone: `records` = zgłoszenia,
`matches` = różnych `match_id`. Kubełkowe `matches` w `by_char_arena` było
i zostaje poprawne (tam rekord = mecz danej postaci). Test `telemetry_test.exs`
pilnuje obu liczb naraz.

## Zaślepki i świadome braki

1. **Brak testu obciążeniowego.** Sprawdzone dwa gniazda naraz. Nie wiem, jak to
   się zachowa przy 50 równoległych meczach — nie mierzyłem i nie zgaduję.
2. **`grace_expiry` nie jest w `mix test`** — 30 s realnego czasu w zestawie
   testów jednostkowych to zły interes. Siedzi w sondzie za `XNM_SLOW=1`
   i wymaga żywego serwera.
3. **Sonda WS nie jest wpięta w `mix precommit`** — potrzebuje serwera na :4003,
   a `precommit` musi działać bez sieci. Uruchamiana ręcznie.
4. **`content_hash` domyślnie 0** po obu stronach, więc kontrola tego pola dziś
   nic nie łapie. Zacznie działać, gdy content zacznie liczyć swój hash.
5. **`SIGNAL`(0x10) jest tylko przekazywany** — serwer nie zna jego semantyki.
   Jeśli ma coś znaczyć (np. rematch), trzeba to dopisać.
6. **Kompresja replaya niezaimplementowana** — zmierzona, świadomie odłożona.
   Sam pomiar jest **modelem wejść**, nie zapisem prawdziwej rozgrywki; do czasu,
   aż ktoś rozegra pełny mecz, liczbę czytać jako rząd wielkości (~2 kB), nie jako
   fakt. Liczniki bojowe (`hits`, `blocks`, `throws`…) w `/api/stats` są dziś
   **zerowe** — nikt ich jeszcze nie wysyła, agregacja jest gotowa i czeka.
7. **`version_mismatch` niesie string dla człowieka**, nie strukturę. Do zmiany,
   gdy klient będzie chciał to czytać maszynowo.

## Zgłoszenia do kontraktu (packages/proto)

1. **`docs/03-PROTOKOL.md` §3: „4 + 1 + 16 = 21 bajtów" dla ramki INPUT jest błędne
   — jest 22.** Suma pomija bajt typu ramki. Prawdziwy `encodeInputFrame` alokuje
   `1 + 4 + 1 + 2·count`. Zmierzone uruchomieniem obu koderów, nie odczytane:
   `03 64000000 08 0100…0800` = 22 B. **Potwierdzone teraz po raz trzeci, na
   żywym drucie** (`sent_len: 22`, `received_len: 22`). **Parytet jest zachowany**
   — obie strony dają 22 B — więc to błąd w dokumencie, nie w kodzie. Szacunek
   pasma (~1.3 kB/s) zostaje w mocy. Nie ruszałem `wire.ts` ani dokumentu; test
   pilnuje liczby zmierzonej i ma komentarz, żeby nikt nie „poprawił" kodera
   pod dokument.

2. Drobiazg, bez wpływu na bajty: `WIRE_FIELDS.input` deklaruje tylko nagłówek
   (`start_frame`, `count`), a ogon `count × u16` jest wyłącznie w komentarzu.
   Po stronie Elixira odpowiada temu osobna tabela `@trailing`. Do rozważenia,
   gdyby doszła druga ramka ze zmienną długością — na razie działa.

3. **Do T3 (netcode): `?vsn=2.0.0` w URL-u gniazda.** Bez tego Phoenix po cichu
   negocjuje serializator 1.0.0 i zamyka połączenie kodem 1011 bez wiadomości.
   To nie jest udokumentowane w `docs/03-PROTOKOL.md` — jeśli `relay.ts` skleja
   URL sam, to jest pierwsze miejsce do sprawdzenia przy „połączenie umiera
   od razu".

4. **Do T3: asymetria ramki V2.** Klient→serwer ma **cztery** bajty długości
   (`join_ref`, `ref`, `topic`, `event`), serwer→klient **trzy** (bez `ref`).
   Objawia się przesunięciem ładunku o jeden bajt, nie błędem.

5. **Do T3: `WELCOME` nie jest odpowiedzią na `phx_join`.** To osobny push
   binarny, który przychodzi **po** `phx_reply`. Start symulacji na samym
   `phx_reply` da brak ziarna i obsady.

---

## Ślad po tej sesji na serwerze T3

Telemetrię mierzyłem na **współdzielonej** instancji `:4003` (podniesionej przez
wątek netcode), więc jej stan w pamięci zawiera teraz 30 meczów o `match_id`
z prefiksem **`T4PROBE-`** oraz replaye z sondy w `priv/replays/`. Telemetria
i replaye nie dotykają ścieżki kanału, więc dla testów `relay.ts` to obojętne —
ale jeśli T3 zajrzy w `GET /api/stats` i zobaczy nieswoje liczby, to są moje.
Restart serwera je czyści (stan jest wyłącznie w pamięci, bez Ecto).
