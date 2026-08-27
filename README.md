# XENOMACHIA

Bijatyka 2D 1v1, 60 Hz, rollback netcode. Osiem tysięcy lat temu megastruktura
zwana Skarbcem zaczęła zbierać próbki biosfer — apeksowe drapieżniki obcych
planet biją się w rekonstrukcjach własnych światów o to, czyj gatunek zostanie
zarchiwizowany.

Hook mechaniczny: **arena to nie tło, arena to zestaw parametrów fizycznych,
który zmienia twoje statystyki.**

---

## Dokumentacja

Czytaj w tej kolejności:

| | |
|---|---|
| [docs/gdd.md](docs/gdd.md) | **Game Design Document** — źródło prawdy o grze |
| [docs/00-PLAN.md](docs/00-PLAN.md) | plan wykonawczy, kamienie milowe, podział na wątki, jedna korekta GDD |
| [docs/01-ARCHITEKTURA.md](docs/01-ARCHITEKTURA.md) | pakiety, granice, pętla klatki |
| [docs/02-DETERMINIZM.md](docs/02-DETERMINIZM.md) | **zasady bez wyjątków** — od tego zależy rollback |
| [docs/03-PROTOKOL.md](docs/03-PROTOKOL.md) | wejście na drucie, ramki, replay, telemetria |
| [docs/04-CONTENT.md](docs/04-CONTENT.md) | frame data jako dane, walidacja, hot reload |
| [docs/05-RENDER.md](docs/05-RENDER.md) | warstwa graficzna — kierunek artystyczny, potok, budżet |
| [docs/06-KONWENCJE.md](docs/06-KONWENCJE.md) | uruchamianie, testy, definition of done |

Wspólny notatnik problemów dla wszystkich gier w tym katalogu:
[`../docs/`](../docs/README.md).

---

## Uruchomienie

```bash
npm install
npm run dev          # Vite na :5175
npm test             # testy wszystkich pakietów
npm run typecheck
npm run fuzz         # harness antydesyncowy

cd apps/vault && mix setup && PORT=4003 mix phx.server
```

Porty **4003** (Phoenix) i **5175** (Vite) są sprawdzone jako wolne na tej
maszynie — 4000/4001/4002 i 5173/5174 zajmują inne projekty z `aa/`.

---

## Struktura

```
packages/proto      kontrakty: layout stanu, wejście, ramki, format contentu   ← nikt nie edytuje sam
packages/sim        deterministyczny rdzeń, Int32Array + Q16.16, zero floatów
packages/render     PixiJS v8 / WebGL2, rig proceduralny, shadery, post-processing
packages/netcode    rollback, predykcja, transport
packages/content    frame data postaci i aren, walidator, kompilator do bufora
packages/ui         Svelte 5: menu, HUD, overlay treningowy
apps/client         Vite + bootstrap pętli klatki
apps/vault          Elixir/Phoenix: relay, replaye, telemetria
tools/headless      symulacja bez okna: fuzz determinizmu, weryfikacja replayów, balans
```

Zależności są jednokierunkowe. `sim` importuje wyłącznie `proto`. Nikt poza `sim`
nie zapisuje ani jednego bajtu stanu symulacji.

---

## Trzy rzeczy, o których trzeba wiedzieć przed pierwszym commitem

1. **Determinizm nie podlega negocjacji.** Rollback wymaga symulacji identycznej
   co do bitu na obu klientach. Zero floatów w stanie, zero `Math.random`,
   zero `Date.now`, zero iteracji po `Object.keys`. Cała lista:
   [docs/02-DETERMINIZM.md](docs/02-DETERMINIZM.md) §1.
2. **Kolejność pól protokołu jest kontraktem.** Rozjazd nie daje błędu
   kompilacji — daje ciche złe dane. Nowe pola wyłącznie na końcu, w obu
   implementacjach naraz, plus test parytetu czytający plik drugiej strony.
3. **Grafika jest proceduralna, bo nie ma grafika.** Zero plików z animacjami:
   rig kostny z danych, skinning w vertex shaderze, materiały per gatunek,
   tła z fBm sterowane wektorem środowiska areny. Uzasadnienie i koszty:
   [docs/00-PLAN.md](docs/00-PLAN.md) §0.

## Status

Wczesny. Kontrakty (`packages/proto`) stoją i są przetestowane; reszta pakietów
powstaje. Kamień milowy krytyczny to **M4 — rollback przy 120 ms syntetycznego
pingu**, nie „pierwszy mecz online". Jeśli M4 nie wyjdzie, zmieniamy netcode na
delay-based i mówimy to głośno.
