# XENOMACHIA — determinizm

Wersja 1.0 · 2026-08-12

**To jest jedyny dokument w projekcie, którego zasady nie podlegają wyjątkom.**
Rollback wymaga symulacji bit-identycznej na obu klientach. Każde odstępstwo
ujawnia się jako desync — a desync objawia się kilkaset klatek po przyczynie
i jest najdroższym błędem w gamedevie.

Kontekst z poprzednich projektów: `aa/docs/01-DETERMINIZM-BEAM.md`. Tamte pułapki
dotyczyły BEAM-a (kolejność iteracji po mapach atomowych). Tutaj język jest inny,
ale klasa błędu identyczna: **coś, co nie wygląda na źródło losowości, nim jest**.

---

## 1. Zakazy w `packages/sim` (egzekwowane testem i lintem)

| Zakazane | Dlaczego | Zamiast tego |
|---|---|---|
| `number` jako float w stanie | IEEE-754 jest deterministyczne, ale `Math.sin/cos/sqrt/pow` **nie są zdefiniowane co do bitu** w specyfikacji ECMAScript — silniki mogą się różnić | Q16.16 w `Int32Array` |
| `Math.random()` | oczywiste | `Rng.next(state)` — xorshift32 w buforze stanu |
| `Date.now()`, `performance.now()` | czas ścienny nie jest wejściem symulacji | numer klatki z bufora |
| `Math.sin`, `cos`, `sqrt`, `atan2`, `pow` | jw. — brak gwarancji bitowej | tablice lookupowe generowane raz, deterministycznie, w `sim/src/tables.ts` |
| iteracja po `Object.keys()`, `Map`, `Set`, `for...in` | kolejność zależy od historii obiektu | pętla `for (let i = 0; i < N; i++)` po typed array |
| `Array.prototype.sort` bez komparatora totalnego | sort nie jest stabilny między silnikami dla równych elementów | komparator rozstrzygający remisy indeksem |
| import czegokolwiek spoza `sim`/`proto` | jedno `import { thing } from '../render'` i po determinizmie | zaślepka + zgłoszenie zmiany kontraktu |
| alokacja w `tick()` | GC w środku 8 resymulacji = spadek klatek | wszystko preallokowane w buforze |
| `console.log` w gorącej ścieżce | log w resymulacji zmienia timing i maskuje błąd | licznik diagnostyczny poza buforem stanu |

Ostatni punkt jest subtelny i wart zapamiętania: **symulacja nie ma prawa
zachowywać się inaczej, gdy jest resymulowana.** Żadnych cache'y, żadnych
liczników „ile razy mnie wywołano", żadnego stanu poza buforem.

---

## 2. Q16.16 — arytmetyka stałoprzecinkowa

Jedna liczba to `int32`: 16 bitów całkowitych ze znakiem, 16 bitów ułamka.
Zakres ±32768.0, najmniejszy krok 1/65536 ≈ 0.0000153.

```ts
const Q = 16;
const ONE = 1 << Q;                    // 65536

fromInt(n)   → n << Q
toFloat(q)   → q / ONE                 // TYLKO w renderze/testach
mulQ(a, b)   → (a * b) / ONE           // uwaga poniżej
divQ(a, b)   → (a * ONE) / b
```

### Pułapka #1: mnożenie przepełnia się cicho

`a * b` dla dwóch Q16.16 to wynik Q32.32 — potrzeba 64 bitów. JS ma tylko 53
bity mantysy w `number` i 32 w operacjach bitowych. Naiwne `(a * b) >> 16`
przepełnia się przy `|a| > 2^15` i daje **teleportujące się postacie**.

Poprawnie — rozbicie na połówki:

```ts
function mulQ(a: number, b: number): number {
  const ah = a >> 16, al = a & 0xffff;
  const bh = b >> 16, bl = b & 0xffff;
  return ((Math.imul(ah, bh) << 16) + Math.imul(ah, bl) + Math.imul(al, bh)
          + ((Math.imul(al, bl) >>> 16))) | 0;
}
```

Test obowiązkowy: `mulQ` porównany z `BigInt` na 100 000 losowych par
(BigInt **tylko w teście**, nigdy w symulacji — jest wolny i alokuje).

### Pułapka #2: dzielenie i zaokrąglanie ujemnych

`(a * ONE) / b` w JS daje float; `| 0` obcina **w stronę zera**, nie w dół.
Dla wartości ujemnych `-1.5 | 0 === -1`, a `Math.floor(-1.5) === -2`. Jeśli część
kodu używa jednego, a część drugiego, pojawia się asymetria: postać idąca w lewo
porusza się minimalnie inaczej niż idąca w prawo. Wygląda to na błąd balansu,
a jest błędem arytmetyki.

**Reguła: w całej symulacji obcinamy w stronę zera (`| 0`), konsekwentnie.**
Udokumentowane, testowane symetrią: `tick` z lustrzanymi wejściami musi dać
lustrzany stan.

### Pułapka #3: funkcje trygonometryczne

Zero `Math.sin`. Tablica 1024 wpisów sinusa w Q16.16, generowana **raz przy
starcie z tego samego kodu na obu klientach** — a najlepiej wpisana do repo jako
wygenerowany plik, żeby nie zależeć nawet od `Math.sin` przy inicjalizacji.
`sqrt` — algorytm całkowitoliczbowy (Newton na intach) albo tablica + interpolacja.

---

## 3. RNG

xorshift32, stan w buforze symulacji (bo rollback musi go cofać):

```ts
next(s: number): number {
  s ^= s << 13; s |= 0;
  s ^= s >>> 17;
  s ^= s << 5;  s |= 0;
  return s;
}
```

Ziarno = hash meczu (kod pokoju + numer rundy), ustalane przed startem i zapisane
w replayu. **RNG w bijatyce jest używane oszczędnie** — losowość w grze
kompetytywnej jest wrogiem. Realne zastosowania: rozrzut cząstek roju NNIX
(który jest w symulacji, bo wpływa na hurtboxy), wariacja hazardów areny.

> Reguła z EVOLUTIONS: jeśli RNG wybiera element z listy **po indeksie**, to
> kolejność tej listy jest częścią determinizmu. Lista musi pochodzić z bufora
> contentu (stała kolejność), nigdy z `Object.keys()`.

---

## 4. Checksum i wykrywanie desyncu

- FNV-1a 32-bit po całym buforze stanu, liczony **co 30 klatek**.
- Wysyłany do peera razem z numerem klatki i do Elixira (telemetria).
- Rozjazd → natychmiast:
  1. zamrożenie meczu i komunikat „rozjazd symulacji",
  2. zrzut obu strumieni wejść + ziarna + hashu contentu do pliku,
  3. wysłanie zrzutu do `apps/vault` (tam jest reprodukowalny headlessowo).

**Checksum wchodzi w M1, nie „później".** GDD §13 ryzyko 3 mówi to samo i ma
rację: dopisany później nie ma wartości, bo nie wiadomo, od kiedy stan był zły.

---

## 5. Harness antydesyncowy w CI

```
tools/headless fuzz --matches 10000 --seed-base <N> --frames 3600
```

Dla każdego meczu: losowe (ale z ziarna!) wejścia dla obu graczy, symulacja
w **dwóch osobnych procesach Node**, porównanie checksumów co 30 klatek.
Pierwszy rozjazd → zapis przypadku do `tools/headless/failures/`.

Dwa procesy, nie dwie instancje w jednym — inaczej nie złapiemy błędów zależnych
od stanu globalnego modułu (najczęstsze źródło: tablice lookupowe budowane leniwie).

Rozszerzenie na M4: ten sam harness z **losowo wstrzykiwanym rollbackiem** —
co N klatek cofnij się o k∈[1,8] i zresymuluj. Wynik musi być identyczny z przebiegiem
bez rollbacku. To jest test, który realnie broni netcode'u; sam fuzz go nie zastąpi.

---

## 6. Rzeczy, które wyglądają niewinnie, a psują determinizm

Lista pisana pod ten projekt, uzupełniana przy każdym złapanym błędzie:

1. **Leniwa inicjalizacja tablic lookupowych** — pierwszy tick po starcie robi
   coś innego niż tysięczny. Buduj tablice w module `tables.ts` przy imporcie
   albo trzymaj jako wygenerowany plik.
2. **Kolejność rozstrzygania kolizji** — gdy dwa hitboxy trafiają w tej samej
   klatce, wynik zależy od kolejności iteracji. Musi być narzucona indeksem
   gracza, potem indeksem hitboxa. Nigdy „ten, który znalazł się pierwszy".
3. **Wejście z klawiatury przetwarzane w handlerze zdarzenia** — patrz
   [01-ARCHITEKTURA.md](01-ARCHITEKTURA.md) §2.
4. **`structuredClone` / spread zamiast `slice`** na buforze — działa, ale
   alokuje i potrafi zgubić typ tablicy przy refaktorze.
5. **Interpolacja renderu wracająca do symulacji** — zwykle przez „pomocniczą"
   funkcję współdzieloną między pakietami.
6. **Nierówne klatki**: `tick()` wywoływane 0, 1 lub 2 razy w ramce jest OK.
   `tick()` z argumentem „ile czasu minęło" — nie jest. Krok symulacji jest stały.
7. **Porównywanie kątów ze stałą wpisaną ręcznie** — w `eliksir_game` przycięta
   stała π zawiesiła tick meczu w nieskończonej rekurencji. Tu kąty są w Q16.16
   i całkowitoliczbowe (0..4095 = pełny obrót), co ten problem likwiduje z definicji.

---

## 7. Wersjonowanie

```
LAYOUT_VERSION   — zmiana układu bufora stanu   → stare replaye nieodtwarzalne
SIM_VERSION      — zmiana logiki symulacji      → stare replaye odtwarzalne, ale wynik może się różnić
CONTENT_HASH     — hash bufora frame data       → mecz między różnymi wersjami niemożliwy
```

Wszystkie trzy jadą w nagłówku replaya i w handshake'u meczu. Odmowa startu meczu
przy rozjeździe jest **funkcją, nie błędem** — alternatywą jest desync w połowie
rundy i gracz, który nie wie, dlaczego przegrał.
