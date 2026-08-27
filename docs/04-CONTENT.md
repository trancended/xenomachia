# XENOMACHIA — format treści (frame data)

Wersja 1.0 · 2026-08-12 · dotyczy `packages/content`

**Postać to plik danych, nie klasa.** Symulacja nie wie, że istnieje TZAR-EKH.
Wie, że istnieje postać `charId=2` z listą ruchów o zadanych klatkach.

Wynika to z GDD §11.6: bez edytora i danych balansowanie 6 postaci jest fizycznie
niewykonalne. Edytor przyjdzie później; **format danych musi być dobry od razu**,
bo migracja frame data po fakcie unieważnia wszystkie replaye i cały playtest.

---

## 1. Ścieżka danych

```
content/characters/*.json      ← źródło (człowiek + przyszły edytor)
content/arenas/*.json
        │  validate()  — schemat; błąd = twardy stop, nie ostrzeżenie
        │  compile()   — stała kolejność, indeksy zamiast nazw
        ▼
     ArrayBuffer  ──►  sim.init(buffer)          hash FNV-1a ──► handshake meczu
```

Kompilacja nie jest optymalizacją — jest **warunkiem determinizmu**. W buforze
kolejność jest jawna; w obiekcie JS zależy od historii obiektu. To ta sama klasa
błędu, która w EVOLUTIONS zmieniła wynik symulacji przez dopisanie martwej gałęzi
`cond` (`aa/docs/01-DETERMINIZM-BEAM.md` §1).

---

## 2. Postać

```jsonc
{
  "id": 2,
  "name": "TZAR-EKH",
  "planet": "Ruk",
  "native": { "G": 1.1, "rho": 0.9, "lambda": 0.6, "T": 0.7 },
  "tolerance": { "G": 0.9, "rho": 1.2, "lambda": 1.4, "T": 1.0 },

  "stats": { "vit": 900, "walk": 3.4, "dash": 6.1, "defense": 1.06,
             "jumpVel": 14.2, "airOptions": ["doubleJump"] },

  "segments": [                       // GDD §4.2 — 4–6 sztuk
    { "id": "r_scythe", "integrity": 90, "onFracture": ["loseArmor"] },
    { "id": "l_scythe", "integrity": 90, "onFracture": ["loseArmor"] },
    { "id": "abdomen",  "integrity": 90, "onFracture": [] },
    { "id": "legs",     "integrity": 90, "onFracture": ["walkSpeed-20", "backdashNoInvuln"] },
    { "id": "head",     "integrity": 90, "onFracture": ["loseBrace"] }
  ],

  "envSensitive": ["dashSpeed", "move:5H.range", "move:chitinSnap.invuln"],

  "bones": [                          // rig proceduralny — patrz 05-RENDER.md §3
    { "id": "root",  "parent": null,   "len": 0,  "w0": 0,  "w1": 0,  "segment": null },
    { "id": "thorax","parent": "root", "len": 34, "w0": 22, "w1": 18, "segment": "abdomen" }
    // …
  ],

  "hurtboxes": [                      // domyślny zestaw — patrz uwaga niżej
    { "x": -14, "y": -78, "w": 28, "h": 26, "segment": "head" },
    { "x": -18, "y": -52, "w": 40, "h": 34, "segment": "abdomen" },
    { "x": -16, "y": -18, "w": 34, "h": 18, "segment": "legs" }
  ],

  "moves": [ /* §3 */ ],
  "poses":  { /* §4 */ }
}
```

**`hurtboxes` (dopisane 2026-08-24) to zestaw obowiązujący, gdy ruch nie ma
nadpisań** — czyli w bezczynności, chodzeniu, blockstunie i wszystkim, co nie
jest atakiem. Wcześniej format wymagał segmentu tylko dla `hurtboxOverrides`,
więc symulacja musiała **zgadywać**, w który segment poszło trafienie w postać
stojącą bezczynnie — i zgadywała po skutkach ubocznych fraktury („segment z karą
do chodzenia to Nogi", „segment odbierający Brace to Głowa").

To działa dokładnie do momentu, w którym dwa segmenty dostaną tę samą karę.
Potem system Rend zaczyna uszkadzać **nie tę część ciała, w którą trafiono** —
po cichu, bez błędu, w mechanice będącej filarem P2 gry. Podmiana jednej
heurystyki na drugą niczego nie rozstrzyga; rozstrzyga jawna definicja w danych.

Wektory `native`/`tolerance` wchodzą wprost do wzoru adaptacji z GDD §5.2.
`envSensitive` jest **listą jawną** — GDD słusznie zaznacza, że `A` stosowane
do wszystkiego jest płaskim mnożnikiem i nudą.

---

## 3. Ruch

```jsonc
{
  "id": "5H",
  "name": "Cleave",
  "input": { "motion": "none", "buttons": ["H"], "stance": "ground" },
  "startup": 15, "active": 4, "recovery": 26,
  "onBlock": -9, "onHit": 4,
  "damage": 88, "rend": 12,
  "proration": 0.75,
  "attribute": ["high"],              // high | low | overhead | unblockable | pierceBrace
  "cancels": { "onHit": ["special", "surge"], "onBlock": ["surge"] },
  "properties": ["wallsplatOnCounter"],
  "sourceSegment": "r_scythe",        // fraktura tego segmentu psuje ten ruch
  "hitboxes": [
    { "frames": [15, 18], "x": 42, "y": -30, "w": 66, "h": 26,
      "hitstun": 21, "blockstun": 14,
      "knockback": { "x": 5.2, "y": -1.0 }, "hitstop": 8 }
  ],
  "hurtboxOverrides": [
    { "frames": [12, 20], "boxes": [ { "x": 10, "y": -40, "w": 40, "h": 50, "segment": "r_scythe" } ] }
  ],
  "poseTrack": "cleave",
  "direction": "6",
  "invuln": { "frames": [1, 7], "kind": ["strike", "throw"] },
  "armor": { "hits": 1, "frames": [8, 14] },
  "envSensitive": ["range", "invulnFrames"]
}
```

Cztery ostatnie pola dopisano 2026-08-13, na zgłoszenia z wątków roboczych:

- **`direction`** — kierunek w notacji numpad **względem facing**, osobno od
  przycisków. `MotionId` opisuje sekwencje (236, 623), ale 6H „Impale", 2H czy 4M
  to nie sekwencje, tylko normale kierunkowe. Mieszanie kierunku z przyciskiem
  w jednej masce było niejawne i myliło dwa różne pojęcia.
- **`invuln` / `armor`** — okna klatek, nie flaga. GDD §8.2 opisuje je właśnie
  oknami (`Chitin Snap i1–7 invuln`, `Silent Step i8–14`, `Blade Guard i3–14 parry`).
  Sama flaga „ten ruch ma nietykalność" nie wyraża trzech z piętnastu ruchów
  jedynej w pełni zaprojektowanej postaci.
- **`envSensitive` per ruch** — GDD §5.2 wymienia pozycje per ruch („`5H range`",
  „`Chitin Snap invuln frames`"). Maska per postać znaczyłaby, że adaptacja dotyka
  albo wszystkich ruchów, albo żadnego — czyli płaskiego mnożnika, przed którym
  GDD wprost ostrzega. Maska per postać zostaje dla statystyk globalnych.

Reguły, które format wymusza:

- **Każdy hurtbox ma przypisany segment morfologii.** Bez tego system Rend
  (GDD §4.2) nie ma jak działać — trafienie musi wiedzieć, co uszkadza.
- **Każdy ruch ma `sourceSegment`.** Fraktura → `−25% dmg, +2f startup` i utrata
  jednej własności; symulacja stosuje to automatycznie, nie per ruch ręcznie.
- Jednostki: **klatki** (60 Hz) i **jednostki świata** (1 u = 1/64 szerokości
  areny). Nigdy piksele — rozdzielczość renderu nie ma prawa dotknąć mechaniki.
- Liczby zmiennoprzecinkowe w JSON są dozwolone; `compile()` zamienia je na
  Q16.16 **jednym, wspólnym zaokrągleniem** (w stronę zera). Zaokrąglanie w dwóch
  miejscach różnymi regułami to gotowy desync.

---

## 4. Pozy

```jsonc
"poses": {
  "cleave": {
    "keys": [
      { "f": 0,  "angles": { "thorax": 40, "r_upper": 300, "r_scythe": 210 } },
      { "f": 15, "angles": { "thorax": 10, "r_upper": 120, "r_scythe": 60  }, "ease": "snap" },
      { "f": 26, "angles": { "thorax": 30, "r_upper": 260, "r_scythe": 180 } }
    ]
  }
}
```

- Kąty w **Q12: 0..4095 = pełny obrót** (nie stopnie, nie radiany). Powód:
  całkowitoliczbowe, bez problemu porównywania z przyciętą stałą π, który zawiesił
  tick meczu w `eliksir_game`.
- Pozy **nie są w symulacji**. Zmiana wyglądu ruchu nie unieważnia replayów.
- `"ease": "snap"` (przeskok bez interpolacji) jest istotny dla wrażenia
  uderzenia — animacja bijatyki żyje na nagłych zmianach, nie na płynności.

---

## 5. Arena

```jsonc
{
  "id": 7, "name": "Null Chamber", "planet": "Skarbiec",
  "env": { "G": 1.0, "rho": 1.0, "lambda": 1.0, "T": 1.0 },
  "forceAdaptOne": true,              // GDD §5.3 — integralność turniejowa
  "width": 64, "ceiling": 40,
  "walls": "hard",                    // hard | ringout | mixed
  "hazards": [],
  "visual": { "seedSalt": 1337, "palette": "null", "parallaxLayers": 0 }
}
```

`visual` jest jedyną sekcją, której symulacja **nie czyta**. Renderowi wolno
z niej korzystać dowolnie; zmiana `visual` nigdy nie wpływa na `CONTENT_HASH`
używany w handshake'u meczu (osobny hash: `contentHashSim` vs `contentHashAll`).

---

## 6. Walidacja — czego szuka i dlaczego

Walidator jest tańszy niż playtest, więc sprawdza rzeczy, które inaczej znajdzie
dopiero gracz:

| Reguła | Powód |
|---|---|
| każdy `sourceSegment` i `segment` istnieje w `segments` | literówka = ruch nietykalny na Rend |
| klatki hitboxa mieszczą się w `[startup, startup+active)` | hitbox poza oknem aktywnym to niewidzialny błąd balansu |
| `onBlock` zgadza się z `recovery − active − blockstun` | frame data w GDD jest ręczna; sprzeczność = kłamstwo w trybie treningowym |
| każdy `poseTrack` istnieje i pokrywa całą długość ruchu | ruch bez pozy = postać zamarza |
| każda kość ma istniejącego rodzica, brak cykli | pętla w rigu wiesza render |
| suma `integrity` segmentów w rozsądnym przedziale | GDD §4.2 zakłada 4–6 segmentów po ~90–200 |
| każdy ruch jest osiągalny (input nie jest cieniem innego) | martwy ruch w movelist to zmarnowana praca |

Ostatnia reguła to lekcja z HUNTRIX: „atrybut bez miejsca odczytu w symulacji"
i „węzeł nieprzechodni startową garderobą" znalazły się dopiero narzędziem, nie
testem jednostkowym.

---

## 7. Hot reload

W trybie dev zmiana pliku JSON przeładowuje content **bez restartu meczu**:
`sim.reloadContent(buffer)` w stanie `idle`/`training`. W meczu online — zabronione
(rozjazd `CONTENT_HASH`). To jest różnica między iteracją balansu w minuty
a w godziny, więc wchodzi w M2, nie „później".
