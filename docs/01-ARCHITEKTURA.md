# XENOMACHIA — architektura

Wersja 1.0 · 2026-08-12 · uzupełnia [gdd.md](gdd.md) §11 i [00-PLAN.md](00-PLAN.md)

---

## 1. Drzewo

```
xenomachia/
  docs/                    ← ten katalog; gdd.md jest źródłem prawdy o grze
  packages/
    proto/                 ← KONTRAKTY. Layout stanu, wejścia, wire, schemat contentu.
                             Zero logiki, zero zależności. Nikt tego nie edytuje sam.
    sim/                   ← deterministyczny rdzeń. Int32Array + Q16.16.
    render/                ← PixiJS v8 / WebGL2. Czyta snapshot, nie dotyka go.
    netcode/               ← rollback, predykcja, transport.
    content/               ← frame data postaci i aren (JSON → walidacja → bufor binarny)
    ui/                    ← Svelte 5: menu, HUD, overlay treningowy
  apps/
    client/                ← Vite + bootstrap, składa sim+render+netcode+ui (port 5175)
    vault/                 ← Elixir/Phoenix: relay, replaye, telemetria (port 4003)
  tools/
    headless/              ← runner symulacji bez okna (CI, fuzz determinizmu, balans)
```

Zależności są **jednokierunkowe** i to jest sprawdzane testem:

```
proto  ←── sim
proto  ←── render  ←── sim (tylko typy + funkcje odczytu snapshotu)
proto  ←── netcode ←── sim
proto  ←── content
proto  ←── ui
                     apps/client → wszystko
```

`sim` nie importuje `render`, `netcode` ani `content`. Content wchodzi do `sim`
jako **bufor binarny przekazany przy inicjalizacji**, nie jako import.

---

## 2. Pętla klatki

```
requestAnimationFrame
  │
  ├─ 1. odczyt wejścia          (klawiatura + Gamepad API, poll TUŻ przed tickiem)
  ├─ 2. netcode.advance()       (potwierdzenia od peera → ewentualny rollback →
  │                              resymulacja N klatek → predykcja bieżącej)
  ├─ 3. sim.tick() × K          (K = 0..2, akumulator czasu; symulacja to 60 Hz stałe)
  ├─ 4. render.draw(snapshot,α) ( α = interpolacja między klatkami symulacji )
  └─ 5. ui.sync(snapshot)       (HUD; Svelte czyta model widoku, nie surowy bufor)
```

Punkty, które w bijatyce decydują o „czuciu" i które łatwo zepsuć:

- **Wejście odczytujemy tuż przed tickiem, nie w evencie.** `keydown` przychodzi
  asynchronicznie; jeśli zapiszemy go do stanu w handlerze, ta sama klatka raz
  go widzi, a raz nie — to jest niedeterminizm wejścia, najgorszy do złapania.
  Handler tylko odkłada bit do „edge bufferu", tick go konsumuje.
- **Gamepad API wymaga pollingu.** `navigator.getGamepads()` woła się co klatkę,
  inaczej stan jest nieaktualny. To jest znane +1 klatka opóźnienia przeglądarki
  (GDD §13 ryzyko 6).
- **Renderowanie nigdy nie napędza symulacji.** Zegar akumulowany z `deltaMS`
  nie dobija do końca fazy przy dławionych klatkach — ta pułapka zabrała wynik
  minigry w HUNTRIX (`aa/docs/12-PHOENIX-KANALY-I-CZAS.md`). Tutaj skutek byłby
  gorszy: rozjazd z peerem.
- **Interpolacja jest wyłącznie kosmetyczna.** `α` nigdy nie wraca do symulacji.
  Hitboxy, kolizje i trafienia liczą się na klatkach całkowitych.

---

## 3. Model stanu

Cały stan meczu to **jeden `ArrayBuffer`**. Nie ma obiektów, nie ma klas, nie ma
`Map`. Snapshot to `buffer.slice(0)`, porównanie to pętla po `Int32Array`,
checksum to FNV-1a po bajtach.

Powód jest jeden i wystarczający: rollback wykonuje do 8 resymulacji w jednej
ramce. Przy stanie w obiektach każda resymulacja to alokacja i praca GC w środku
budżetu 16.6 ms. Bufor to `slice()` — jedna kopia pamięci 2.6 kB.

Layout jest zadeklarowany w `packages/proto/src/layout.ts` jako nazwane stałe
i **to jest jedyne miejsce, gdzie wolno go zmienić**. Zmiana layoutu unieważnia
wszystkie zapisane replaye — dlatego layout ma wersję, a replay ją zapisuje.

Czego w buforze **nie ma**, bo nie może:
- czasu ściennego, identyfikatorów sesji, nazw graczy,
- czegokolwiek, co czyta tylko render (pozycje cząstek, fazy animacji kosmetycznych),
- wskaźników i indeksów do struktur po stronie JS.

---

## 4. Content: dane, nie kod

Postać w XENOMACHII to **plik JSON**, nie klasa. Kod symulacji nie wie, że
istnieje TZAR-EKH — wie, że istnieje postać o `charId=2`, która ma listę ruchów
o zadanych klatkach, hitboxach i przypisaniach do segmentów morfologii.

```
content/characters/tzar-ekh.json   ← źródło, edytowalne ręcznie i przez edytor
        ↓  walidacja schematem (buduje też typy TS)
        ↓  kompilacja do bufora binarnego (stała kolejność pól!)
sim.init(contentBuffer)            ← symulacja dostaje bajty
```

Kompilacja do bufora nie jest optymalizacją przedwczesną — jest **warunkiem
determinizmu**: iteracja po `Object.keys()` w JS ma kolejność zależną od historii
obiektu, a to jest dokładnie ta klasa błędu, która w EVOLUTIONS zmieniła wynik
120-minutowej symulacji z 16 gatunków na 47 (`aa/docs/01-DETERMINIZM-BEAM.md` §1).
W symulacji iterujemy **wyłącznie po indeksach tablic**.

Hash contentu (FNV-1a po buforze) jedzie w handshake'u meczu. Różne wersje
frame data = odmowa startu meczu, nie desync w 400. klatce.

---

## 5. Sim ↔ Render: co dokładnie przechodzi przez granicę

Render nie dostaje „obiektu gracza". Dostaje snapshot i zestaw funkcji odczytu
z `proto`:

```ts
readPlayerX(snap, p)        // Q16.16 → number (float dozwolony PO stronie renderu)
readPlayerState(snap, p)    // enum stanu (idle/walk/attack/hitstun/…)
readPlayerStateFrame(snap, p)
readSegmentIntegrity(snap, p, seg)
readActiveMove(snap, p)     // id ruchu + numer klatki → render wie, którą pozę interpolować
```

Render **wolno** używać floatów, `Math.random()` (na czysto kosmetyczne cząstki
przy stałym ziarnie z klatki, żeby replay wyglądał tak samo) i wszystkiego z DOM.
To jest cała różnica między tymi dwoma światami i dlatego są to osobne pakiety.

**Pozy** nie są w symulacji. Symulacja zna hitboxy i stan; poza (kąty kości) jest
w content i interpolowana w renderze. Zaleta: zmiana wyglądu ruchu nie wymaga
resymulacji replayów. Ryzyko: poza może „kłamać" o hitboxie — dlatego tryb
treningowy rysuje hitboxy z symulacji, nie z pozy (patrz [05-RENDER.md](05-RENDER.md) §8).

---

## 6. Netcode: gdzie kończy się sim

```
netcode trzyma:                       sim udostępnia:
  ring buffer 12 snapshotów             tick(state, in0, in1) -> void   (in-place)
  ring buffer wejść (własne + peer)     snapshot(state) -> ArrayBuffer
  ostatnia potwierdzona klatka          restore(state, snapshot) -> void
  predykcja: powtórz ostatnie wejście   checksum(state) -> u32
```

Rollback to pętla: `restore(confirmed)` → `tick × N` z poprawionymi wejściami.
Symulacja nie wie, że jest resymulowana — **i to jest wymóg**. Jeśli jakikolwiek
kod w `sim` zachowa się inaczej przy resymulacji (log, licznik, cache), rollback
przestaje być przezroczysty i mamy desync, którego objaw pojawi się kilkaset
klatek po przyczynie.

Checksum co 30 klatek → do peera i do Elixira. Rozjazd = natychmiastowy zrzut
obu strumieni wejść do pliku. Bez tego debugowanie desyncu jest zgadywanką
(GDD §13 ryzyko 3).

---

## 7. Elixir: granica odpowiedzialności

`apps/vault` widzi mecz jako **strumień bajtów wejść i ziarno**. Nie zna pojęcia
„hitbox". Struktura:

```
Xenomachia.Match          GenServer per mecz (DynamicSupervisor + Registry)
Xenomachia.MatchRelay     przekazywanie ramek wejść między dwoma graczami
Xenomachia.Replay         zapis: seed + content_hash + strumień wejść (~4 kB)
Xenomachia.Telemetry      ingest zdarzeń balansowych, agregacja per patch
XenomachiaWeb.MatchChannel   "match:<kod>" — binarne ramki, limit 90/s/gracz
```

Reguły wyniesione z poprzednich projektów, obowiązujące tu od pierwszego commita:

- Temat PubSub **z prefiksem** `sim:match:<id>`, nigdy równy nazwie kanału —
  równy temat wywala proces kanału na `handle_out/3` (`aa/docs/12-...`).
- `binary_to_term(:safe)` przy wczytaniu replaya **wymaga `prime_atoms/0`** —
  poprawny plik wygląda na uszkodzony, bo Mix ładuje moduły leniwie. Trzy projekty
  na tym poległy.
- Żadnego `String.to_atom/1` na danych z sieci.
- Kolejność pól w krotkach protokołu jest kontraktem — nowe pola **tylko na końcu**,
  w obu implementacjach naraz, plus test parytetu czytający plik TS.
- `mix precommit` = `compile --warnings-as-errors` + `format` + `credo --strict` + `test`.

---

## 8. Tryb headless (`tools/headless`)

Ten sam kod symulacji, uruchamiany w Node bez okna. Trzy zastosowania, wszystkie
zwróciły się w poprzednich projektach:

| Zadanie | Po co |
|---|---|
| `fuzz` | 10 000 meczów z losowymi wejściami × 2 procesy → porównanie checksumów. **Jedyny sposób**, żeby złapać desync zanim złapie go gracz. |
| `replay` | odtworzenie pliku replaya + weryfikacja końcowego checksumu |
| `balance` | boty vs boty, statystyka win-rate per postać per arena (GDD §13 ryzyko 7) |

W `homeland` i `evolutions_game` raport balansu znalazł zakleszczenia, których
testy jednostkowe nie widziały. Tu znajdzie coś innego: **czy Rend nie snowballuje**
(GDD §13 ryzyko 4) — bez tego balansujemy na przeczucie.

> Pułapka z dwóch projektów: zadanie Mixa/skrypt uruchamiające raport **musi
> najpierw skompilować kod**. Inaczej zmieniasz balans, odpalasz raport i oglądasz
> poprzednią wersję.
