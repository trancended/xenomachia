# XENOMACHIA — konwencje pracy

Wersja 1.0 · 2026-08-12

---

## 1. Uruchamianie

```bash
npm install                 # workspaces; pnpm NIE istnieje na tej maszynie
npm run dev                 # Vite na :5175
npm test                    # testy wszystkich pakietów (node --test)
npm run typecheck           # tsc --noEmit, strict
npm run fuzz                # harness antydesyncowy
npm run e2e                 # pełny mecz w prawdziwej przeglądarce (~35 s)

cd apps/vault && mix setup && PORT=4003 mix phx.server
cd apps/vault && mix precommit      # compile --warnings-as-errors + format + credo --strict + test
```

### W kontenerach

```bash
docker compose up --build     # cały stos
#  klient  →  http://localhost:5175
#  serwer  →  http://localhost:4003/api/stats
```

Ten sam podział portów co przy uruchomieniu lokalnym — **celowo**. Instrukcja,
która w kontenerze mówi co innego niż na hoście, jest instrukcją, w którą po
tygodniu nikt nie wierzy.

Dwie rzeczy nieoczywiste w tym stosie:
- **Kontekstem budowania klienta jest katalog główny repo**, nie `apps/client`.
  Klient jest częścią workspace'u npm i importuje `@xeno/*` po aliasach; kopiowanie
  samego `apps/client` dałoby build bez symulacji, contentu i renderu.
- **Healthcheck vaulta uderza w `/api/stats`, nie w `/`.** Otwarte gniazdo znaczy
  tylko, że BEAM wstał. Drzewo nadzoru niewystartowane w `application.ex` było
  w tym projekcie realnym defektem — sprawdzenie, które przez nie przechodzi,
  jest warte więcej niż sprawdzenie portu.

Porty są zajęte przez inne projekty w `aa/` — **4003 i 5175 są sprawdzone jako
wolne** (2026-08-12), reszta nie jest. Nie zmieniaj ich bez sprawdzenia `lsof`.

## 2. TypeScript

- `strict: true`, `noUncheckedIndexedAccess: true`, brak `any` poza granicą FFI.
- Bez transpilera w testach: `node --test` + `--experimental-strip-types`.
  Uwaga (z `monster_slayer`): stripowanie typów **nie obsługuje** `enum`,
  przestrzeni nazw i dekoratorów. Stąd `const` + `as const` zamiast `enum`.
- Nazwy plików `kebab-case.ts`, eksporty nazwane, zero `export default`.
- W `packages/sim`: zero klas. Funkcje operujące na `Int32Array`. Klasa kusi
  polem pomocniczym poza buforem stanu, a to jest desync.

## 3. Testy — co musi być pokryte

| Obszar | Test, bez którego kod nie wchodzi |
|---|---|
| arytmetyka Q16.16 | parytet z `BigInt` na 100 tys. losowych par |
| symulacja | ten sam seed + wejścia → ten sam checksum, w **dwóch procesach** |
| rollback | przebieg z losowym cofaniem == przebieg bez cofania |
| protokół | Elixir czyta `packages/proto/src/wire.ts` i porównuje kolejność pól |
| content | walidator odrzuca każdą regułę z [04-CONTENT.md](04-CONTENT.md) §6 |
| render | pomiar ms/klatkę + zrzut ekranu do `docs/shots/` |
| klient | `npm run e2e` — pełny mecz FT2 z asercjami na sekwencję faz i wynik |

**Test, który nie potrafi upaść, nie jest testem.** `npm run e2e` ma wbudowaną
kontrolę negatywną: `E2E_TIMEOUT_MS=8000 npm run e2e` skraca limit tak, że mecz
nie zdąży się skończyć — i musi zwrócić kod 1. Sprawdzone: normalnie 0,
pod kontrolą negatywną 1.

### Pułapka, która wygląda jak zepsuty render, a nią nie jest

Objaw: `?render=pixi` schodzi na grey-box z komunikatem
`Failed to fetch dynamically imported module: …/packages/render/src/index.ts`.

**To nie jest defekt potoku.** Sprawdzone, zanim postawiono diagnozę: moduł
serwuje się po HTTP (200), wszystkie 21 jego bezpośrednich importów też (200),
a `optimizeDeps.include: ['pixi.js']` jest w configu.

Przyczyna: **uszkodzony cache optymalizatora zależności w `node_modules/.vite`**,
zostawiony przez Vite ubitego w trakcie pre-bundlingu — co przy pracy z wieloma
równoległymi sesjami zdarza się regularnie.

```bash
rm -rf node_modules/.vite      # po tym trzy przebiegi z rzędu przechodzą
```

Warto to znać, bo objaw jest maksymalnie mylący: klient **poprawnie** schodzi
na warstwę awaryjną i raportuje czytelny powód, więc wszystko wygląda na błąd
w kodzie renderu.

Dwie pułapki wbudowane w ten test, każda kosztowała po podejściu:
1. **Przy włączonym HMR Chrome headless wisi bez końca** — otwarty websocket Vite
   sprawia, że strona nigdy nie jest „załadowana", a `--screenshot` na to czeka.
   Stąd `apps/client/vite.shot.config.ts` z `hmr: false` na porcie 5178.
2. **Chrome bez GPU rasteryzuje programowo.** Żadna liczba fps stamtąd nie jest
   pomiarem wydajności. Ten test sprawdza **zasady gry**, nie budżet klatki.

Metoda „test czytający plik drugiej strony" pochodzi z `eliksir_game` i `homeland`
i jest jedyną znaną nam rzeczą, która realnie łapie rozjazd protokołu — bo rozjazd
kompiluje się poprawnie po obu stronach.

## 4. Elixir

Reguły przeniesione z poprzednich projektów, obowiązują od pierwszego commita:
`sim:` przed tematami PubSub · `prime_atoms/0` przed `binary_to_term(:safe)` ·
żadnego `String.to_atom/1` na danych z sieci · zadania Mixa robiące raporty
zaczynają od `Mix.Task.run("compile")` · nowe pola protokołu tylko na końcu krotki.

## 5. Język

Dokumentacja, komentarze i komunikaty w kodzie — **po polsku**, zgodnie z resztą
`aa/`. Identyfikatory w kodzie — po angielsku. Nazwy z GDD (VOR'KAL, SURGE, Rend,
Brace, Integrity) zostają w oryginale również w polskim tekście.

## 6. Definition of done dla wątku roboczego

1. Kod kompiluje się w `strict` bez ostrzeżeń.
2. Testy z §3 dla twojego obszaru przechodzą.
3. Nie dotknąłeś pliku spoza swojego katalogu (`packages/proto` włącznie).
4. W raporcie: co działa, co jest zaślepką, co wymaga zmiany kontraktu.

Punkt 4 jest najważniejszy. Zaślepka opisana jest długiem; zaślepka nieopisana
jest bombą, którą znajdzie ktoś inny za dwa tygodnie.
