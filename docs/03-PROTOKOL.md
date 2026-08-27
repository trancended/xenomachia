# XENOMACHIA — protokół

Wersja 1.0 · 2026-08-12

**Źródłem prawdy jest kod w `packages/proto/src/`, nie ten dokument.**
Dokument tłumaczy decyzje; kod definiuje bajty. Rozjazd rozstrzyga kod, a test
parytetu po stronie Elixira pilnuje, żeby rozjazdu nie było.

---

## 1. Zasada z trzech poprzednich projektów

Krotki pozycyjne są ~3× tańsze od map, ale **rozjazd kolejności pól nie daje
błędu — daje ciche złe dane**. Stąd trzy reguły obowiązujące bez wyjątku
(`aa/docs/03-PROTOKOL-KLIENT-SERWER.md`):

1. Nowe pola dopisujemy **wyłącznie na końcu**, w obu implementacjach naraz.
2. Kolejność pól jest zadeklarowana w jednym miejscu (`proto`), a druga strona
   ma **test, który czyta plik TS** i porównuje kolejność ze swoją.
3. Każdy ładunek ma wersję. Odmowa połączenia przy rozjeździe wersji jest
   funkcją, nie awarią.

---

## 2. Wejście gracza — 16 bitów na klatkę

Jedna klatka jednego gracza to `uint16`. To jest najgorętsza struktura w grze:
leci 60×/s, redundantnie za ostatnie 8 klatek, i wchodzi do bufora rollbacku.

| Bit | Znaczenie |
|---|---|
| 0 | ↑ (up) |
| 1 | ↓ (down) |
| 2 | ← (left) |
| 3 | → (right) |
| 4 | `L` light |
| 5 | `M` medium |
| 6 | `H` heavy |
| 7 | `R` rend |
| 8 | makro `Grab` (L+M na padzie z makrem) |
| 9 | makro `Brace` (M+H) |
| 10 | taunt |
| 11–15 | rezerwa (nie wysyłamy, ale nie wolno ich reużyć bez bumpa wersji) |

**Kierunki są surowe (U/D/L/R), nie numpadowe.** Powód: notacja numpad zależy od
strony, na której stoi postać, a strona zmienia się w trakcie meczu. Symulacja
zamienia surowe na relatywne, znając facing — więc ten sam strumień wejść odtwarza
się poprawnie niezależnie od tego, kto był po lewej. Makra 8 i 9 są osobnymi
bitami, a nie wywnioskowane z 4–7, bo pad z makrem naciska je w tej samej klatce,
a klawiatura w dwóch — i to jest realna różnica mechaniczna, której nie wolno zgubić.

Rozstrzyganie SOCD (lewo+prawo naraz): **neutral**, ostatnie wciśnięcie **nie**
wygrywa. To jest decyzja turniejowa (zgodna z współczesnym standardem FGC) i musi
być zrobiona w symulacji, nie w warstwie wejścia — inaczej dwa różne kontrolery
dają dwa różne stany gry.

---

## 3. Ramki sieciowe

Binarne, `ArrayBuffer`, little-endian. Pierwszy bajt to typ ramki.

| Typ | Nazwa | Kierunek | Ładunek |
|---|---|---|---|
| `0x01` | `HELLO` | klient → serwer | wersja protokołu, `LAYOUT_VERSION`, `SIM_VERSION`, `CONTENT_HASH`, kod pokoju |
| `0x02` | `WELCOME` | serwer → klient | indeks gracza (0/1), ziarno meczu, konfiguracja meczu |
| `0x03` | `INPUT` | ↔ | `startFrame:u32` + `count:u8` + `count × u16` (redundancja ostatnich 8 klatek) |
| `0x04` | `CHECKSUM` | ↔ | `frame:u32` + `fnv1a:u32` |
| `0x05` | `DESYNC` | klient → serwer | pełny zrzut: ziarno, oba strumienie wejść, klatka rozjazdu |
| `0x06` | `MATCH_END` | ↔ | wynik rund, długość meczu |
| `0x07` | `PING` / `0x08` `PONG` | ↔ | znacznik czasu nadawcy (do estymacji RTT, **nie** do symulacji) |
| `0x10` | `SIGNAL` | ↔ | opaque SDP/ICE dla przyszłego WebRTC (serwer tylko przekazuje) |

`INPUT` jest jedyną ramką w gorącej ścieżce: 1 (typ) + 4 + 1 + 16 = **22 bajty**,
60×/s = ~1.3 kB/s na gracza.

> Poprawka 2026-08-13: wcześniej stało tu „21 bajtów" — suma pomijała bajt typu
> ramki. Znalazł to wątek elixirowy, kodując ramkę po swojej stronie i porównując
> bajt w bajt z `encodeInputFrame`. Parytet był zachowany (obie strony dawały to
> samo), błędna była **dokumentacja**. Dokładnie po to robi się parytet bajtowy,
> a nie parytet „wg opisu".

Pasmo nie jest problemem, latencja jest — dlatego ramki wejść lecą **bez
potwierdzeń i bez kolejkowania**, a redundancja zastępuje retransmisję.

---

## 4. Kanał Phoenix

`match:<kod>` — dołączenie wymaga tokenu z REST-owego `POST /api/match`.

- Serwer trzyma GenServer per mecz i **tylko przekazuje bajty**. Nie parsuje
  wejść, nie zna zasad gry.
- Prefiks tematu PubSub: `sim:match:<id>`. **Nigdy** temat równy nazwie kanału —
  to wywala proces kanału na nieistniejącym `handle_out/3` (kosztowało dzień
  w HUNTRIX, `aa/docs/12-PHOENIX-KANALY-I-CZAS.md`).
- Limit: 90 ramek/s/gracz. Powyżej — odrzucenie z licznikiem, nie rozłączenie
  (jitter potrafi zlepić ramki).
- Rozłączenie gracza: mecz żyje 30 s, czekając na powrót; potem `MATCH_END`
  z powodem `disconnect`.

---

## 5. Replay

```
nagłówek:  magic "XNMR" | replay_version:u16 | layout_version:u16 | sim_version:u16
           | content_hash:u32 | seed:u32 | arena_id:u16 | char0:u16 | char1:u16
           | frames:u32
ciało:     frames × (input0:u16, input1:u16)
```

Mecz trzyrundowy ≈ 3600 klatek = **14 428 B** surowo (GDD szacował 4 kB — realnie
więcej, bo liczymy pełne 60 s gry).

**Zmierzone 2026-08-24** prawdziwym `Replay.save/1`, nie modelem formatu:
gzip zbija to do **2 119 B (6,8×)**. Czułość na styl gry: przycisk trzymany
0–3 klatki daje 1 905–2 022 B, czyli **~1,9–2,1 kB w całym wiarygodnym zakresie**.

> Wcześniejszy szacunek „1–2 kB" się broni co do rzędu wielkości, ale wynik siedzi
> przy **górnej krawędzi** widełek, nie w środku. Pierwszy pomiar wątku elixirowego
> dawał 1 203 B (12,0×) i został przez niego samego wycofany jako zbyt optymistyczny
> — różnica siedziała wyłącznie w entropii modelu wejść, nie w formacie.
>
> Pułapka przy powtarzaniu tego pomiaru: **pliki z `priv/replays/` się nie nadają**.
> To artefakty sondy z powtarzaną ramką i kompresują się 138×, bo wejście jest
> zdegenerowane. Mierz na realistycznym strumieniu wejść albo dostaniesz liczbę,
> która nic nie znaczy.

Replay jest **narzędziem debugowania desyncu**, nie tylko funkcją dla graczy.
Dlatego zapisujemy go po stronie serwera dla każdego meczu online, nawet jeśli
nikt go nie obejrzy.

---

## 6. Telemetria balansu

Zdarzenia agregowane po stronie klienta i wysyłane **po meczu**, nie w trakcie
(w trakcie liczy się tylko latencja walki):

```
{ match_id, char, opponent, arena, adapt_A,
  hits, whiffs, blocks, brace_success, throws,
  fractures_caused, fractures_taken, excisions,
  surge_spent, rounds_won, round_lengths }
```

> **Uwaga na nazwę pola areny.** Telemetria używa `arena`, a REST-owe tworzenie
> meczu (`POST /api/match`) używa `arena_id`. Pomyłka daje `422 bad_field: arena`,
> co jest mylące, bo pole *istnieje* — tylko w drugim endpoincie. Rozjazd jest
> zamierzony (telemetria opisuje rozegrany mecz, REST zamawia nowy), ale trzeba
> o nim wiedzieć; znalezione przy weryfikacji end-to-end 2026-08-24.

To jest to, co GDD §11.4 słusznie nazywa killer feature Elixira. Bez tego balans
6 postaci × 8 aren (48 kontekstów, 21 par matchupów) robi się na przeczucie.
Agregacja per patch, publiczny dashboard win-rate — community balansuje razem z nami.
