# XENOMACHIA — Game Design Document

**Wersja:** 0.1 (draft koncepcyjny)
**Gatunek:** 2D plane fighter, 1v1, 60 Hz, rollback netcode
**Platformy:** Web (WASM/WebGL) + natywne buildy (Tauri) dla trybu rankingowego
**Stack:** TypeScript (deterministyczny sim core, Q16.16) / PixiJS v8 (render) / Svelte 5 (meta-UI) / Elixir-Phoenix (matchmaking, ranking, replaye, telemetria)

---

## 1. High concept

Osiem tysięcy lat temu megastruktura zwana **Skarbcem** (*The Vault*) zaczęła zbierać próbki biosfer. Ze skanowanych planet porywa jednego apeksowego drapieżnika i wystawia go na arenie. Gatunek zwycięzcy zostaje zarchiwizowany — planeta przetrwa jako dane. Gatunek przegranego jest kasowany razem ze światem.

To nie jest turniej sztuk walki. To **proces selekcji**, w którym stwory z niekompatybilnych biologii tłuką się w rekonstrukcjach własnych planet. I to jest cały hook mechaniczny: **arena to nie tło, arena to zestaw parametrów fizycznych, który zmienia twoje statystyki.**

---

## 2. Filary projektowe

| Filar | Opis | Czym różni się od referencji |
|---|---|---|
| **P1. Adaptacja planetarna** | Każda arena ma wektor fizyczny (G, ρ, Λ, T). Każdy stwór ma natywny wektor i tolerancję. Rozbieżność → kara/bonus do statystyk (−20% … +15%). | Smash ma counterpicki stagów, ale bez systemowych liczb. Tu counterpick to policzalna warstwa metagry. |
| **P2. Morfologia jako zasób** | Ciało dzieli się na segmenty z własnym **Integrity**. Ataki z atrybutem **Rend** je niszczą. Złamana kończyna = utrata narzędzi, nie utrata HP. | MK ma X-raye kosmetyczne. Tekken nie ma tego wcale. Tu uszkodzenia zmieniają movelistę w trakcie meczu. |
| **P3. Footsies naziemne, nie anime** | Brak uniwersalnego air-dasha, brak uniwersalnych 6-hitowych gatlingów. Długie normale, spacing, whiff punish. Mobilność powietrzna to cecha postaci, modulowana przez G i ρ areny. | Bliżej Tekkena niż GG. PixiJS nie udźwignie 3D sidestepu — rekompensujemy głębią przestrzeni 2D. |
| **P4. Biologia zamiast karate** | Zero humanoidalnych rigów jako defaultu. Rój, gaz, kryształ, pasożyt na trupie gospodarza. Każdy body plan wymusza inny system ruchu. | Roster jest treścią projektową, nie skinami. |

**Anty-filar (czego świadomie nie robimy):** brak trybu 4-osobowego party (to nie Smash), brak fatality jako oddzielnego minigame'a (finisher jest wynikiem systemu Rend, nie osobnym inputem-hasłem), brak mechanik gacha.

---

## 3. Format walki

- **Płaszczyzna:** czyste 2D. *Odrzucona alternatywa:* system 2–3 pasów głębi (Fatal Fury / GG Isuka). Uczciwie: pasy historycznie psują footsies, bo zamieniają whiff punish w lotto. Zostawiamy jako możliwy tryb poboczny, nie jako core.
- **Runda:** FT2 (best of 3), timer 99 s (~35 s realnej gry na rundę przy docelowym tempie).
- **Przyciski:** `L` `M` `H` `R` + `Grab` (L+M) + `Brace` (M+H). Motion inputs: 236, 214, 623, 41236, 63214 + double-QCF dla Surge.
- **Docelowy input delay:** 2 klatki + rollback do 8 klatek.

### 3.1 Ruch

| Akcja | Klatki | Uwagi |
|---|---|---|
| Pre-jump | 4f | Uniwersalne, blokowalne opcje anti-air istnieją |
| Backdash | 22f total, i1–7 invuln | Nie jest airborne — nie ucieka przed grabami po 7f |
| Dash forward | 16f min, cancelable od i8 | Postać zależnie: run vs. dash |
| Air options | per-postać | Double jump / air dash / glide / brak — cecha gatunkowa |

Wysokość skoku i prędkość opadania są **liczone z G areny**, nie hardcodowane:

```
h_apex = v0² / (2 · g_base · G)
v_fall(t) = v_term · tanh(g_base · G · t / v_term)
```

Na Thelume (G 0.4) skok trwa ~2.3× dłużej. Na Khaal-9 (G 2.4) skok to niemal ryzyko samobójcze. To zmienia całą matematykę anti-airów w zależności od areny — i to jest zamierzone.

### 3.2 Konwencje frame data

| Klasa | Startup | Active | Recovery | On block | Baza dmg |
|---|---|---|---|---|---|
| Light | 5–7f | 2 | 8–11 | +2 … −2 | 22–30 |
| Medium | 9–13f | 3 | 15–20 | −3 … −6 | 45–60 |
| Heavy | 14–20f | 3–5 | 24–32 | −8 … −14 | 75–100 |
| Rend (`R`) | 12–18f | 4–6 | 22–30 | −5 … −11 | 30–50 + wysoki Rend |
| Command grab | 6–12f | 2 | 34–42 | — | 60–110 |
| Reversal DP | 3–6f (i1–7 inv) | 6 | 30–38 | −20 … −26 | 85–110 |

**Zasada `R`:** ataki Rend robią **mało obrażeń VIT, dużo obrażeń Integrity**. Nie da się wygrać rundy samym Rendem. Da się natomiast rozmontować przeciwnikowi movelistę i wygrać rundę 3.

### 3.3 Obrona

- **Blok:** trzymanie tyłu. High/low/overhead standardowo. Chip damage tylko od Surge Arts.
- **Brace (`M+H`, 3f startup, 12f total, 18f recovery przy whiffie):** absorpcja jednego hita. Sukces → +25 SURGE, przeciwnik +4f recovery. To nie jest parry z ramką 1f — celowo, żeby nie zabijało pressure'u.
- **Throw break:** `Grab` w oknie 8f po złapaniu. Command grabów nie da się breakować (to jest ich sens).
- **Burst:** brak. Zamiast tego **Adrenaline** (patrz 4.3) — comeback jest nagrodą za przyjęte uszkodzenia, nie darmowym zasobem.

---

## 4. Zasoby

### 4.1 VIT (Vitality)

Baza 1000, per-postać 850–1150. Docelowo ~4 pełne komba na zabicie. BnB combo: 180–260. Optymalne z metrem: 340–400.

### 4.2 Integrity (morfologia)

Ciało = 4–6 **segmentów**, per-postać. Przykład (TZAR-EKH): `Prawa Kosa`, `Lewa Kosa`, `Odwłok`, `Nogi`, `Głowogruź`.

- Każdy segment ma 100 Integrity.
- Ataki z atrybutem Rend zdejmują Integrity segmentu, w który trafiły (hurtbox ma przypisany segment).
- **0 Integrity → Fraktura.** Efekty:
  - Wszystkie ruchy używające segmentu: **−25% dmg, +2f startup**, tracą jedną własność (np. armor, wallsplat, launcher).
  - Segment `Nogi` sfrakturowany → −20% walk speed, backdash traci invuln.
  - Segment `Głowogruź` sfrakturowany → tracisz Brace.
- **Persystencja między rundami:** TAK, ale na starcie rundy przegrany odzyskuje 40% brakującego Integrity, wygrany 20%.

> **Ryzyko #1 tego systemu:** snowball. Mitygacja poniżej (Adrenaline) jest projektowana konkretnie po to. To wymaga playtestów, nie da się tego wyliczyć na papierze. Zakładam 2–3 pełne iteracje balansu na tym module.

### 4.3 Adrenaline

Za każdą **własną** frakturę dostajesz permanentnie na mecz:
- +15% generacji SURGE,
- +1 do maksymalnego stacka Surge (cap 3 → 4 przy dwóch frakturach),
- odblokowanie **Sever Art** — jednorazowego per rundę super-ruchu dostępnego tylko dla postaci z ≥1 frakturą.

Sens: przegrywanie wojny morfologicznej daje ci broń, której przeciwnik nie ma. Klasyczny rubber band, ale opłacony czytelnym stanem wizualnym (widzisz odpadniętą kosę).

### 4.4 SURGE (super meter)

0–300 (3 bary). Gain:
```
ΔSURGE = base_gain × (0.85 + 0.30 · Λ) × (1 + 0.15 · liczba_własnych_fraktur)
```
- Zadany hit: 3% dmg w SURGE
- Otrzymany hit: 5% dmg w SURGE
- Whiff: 2 SURGE
- Udany Brace: 25 SURGE

### 4.5 ADAPT (0–100)

Wypełnia się **tylko wtedy, gdy jesteś na wrogim środowisku** (A < 1.0), tempem `(1 − A) × 1.8 / s`. Po napełnieniu: `Acclimation` — 8 s z `A = 1.0` + 10% speed. To jest zawór bezpieczeństwa dla counterpicków: przegrany matchup stagowy dostaje okno na odwrócenie rundy.

---

## 5. Adaptacja planetarna — matematyka

### 5.1 Wektor środowiska

Arena definiuje **E = (G, ρ, Λ, T)**:

| Symbol | Znaczenie | Zakres | Wpływ globalny |
|---|---|---|---|
| **G** | grawitacja | 0.3–2.6 | wysokość skoku, fall speed, tor knockbacku, długość juggli |
| **ρ** | gęstość atmosfery | 0.2–3.2 | drag pocisków, dryf w powietrzu, prędkość air-dasha |
| **Λ** | energia otoczenia | 0.4–1.6 | tempo generacji SURGE |
| **T** | temperatura | 0.0–2.0 | reakcje specyficzne dla postaci (burn/freeze) |

Pociski:
```
v(t) = v0 · e^(−k · ρ · t),  k = 0.35
```
Na Tal-Ophyr (ρ 3.2) zonerzy praktycznie nie istnieją. Na Vitreum (ρ 0.3) pocisk leci przez cały ekran bez straty.

### 5.2 Współczynnik adaptacji

Stwór ma natywny wektor **N** i wektor tolerancji **σ** (per-oś). Rozbieżność:

```
z_i = |E_i − N_i| / σ_i
Δ    = sqrt( Σ w_i · z_i² ),   w = (0.35, 0.25, 0.15, 0.25)
A    = clamp(1.15 − 0.15 · Δ, 0.80, 1.15)
```

**A stosuje się tylko do zadeklarowanego podzbioru statystyk danej postaci**, nie do wszystkiego. To kluczowe — inaczej to jest płaski mnożnik i nudy.

Przykład:
- **SYRRA** (latająca, niska G natywna): A modyfikuje `air_accel`, `glide_duration`, `j.dmg`. Na Khaal-9 (G 2.4, Δ ≈ 2.1) → A = 0.84 → skrzydła praktycznie bezużyteczne, musi grać naziemnie ruchami, których prawie nie ma.
- **VOR'KAL** (ciężki, wysoka G natywna): A modyfikuje `armor_hits`, `ground_pound_radius`, `walk_speed`. Na Thelume (G 0.4) → A = 0.81 → traci armor na command grabie, jego jedyny mixup.

### 5.3 Null Chamber — integralność turniejowa

Arena `The Vault: Null Chamber` ma **E = (1.0, 1.0, 1.0, 1.0)** i twarde `A = 1.00` dla wszystkich. To jest **domyślna i jedyna arena w trybie Ranked powyżej rangi Gold** oraz standard turniejowy.

Bez tego cały system P1 zamienia gre kompetytywną w loterię stage'ową. Adaptacja jest treścią trybów casual, Ascension i drużynowych — nie fundamentem rankingu. Świadoma decyzja, nie kompromis.

---

## 6. Formuła obrażeń

```
D_n = D_base · P_start · S(n) · M_adapt · M_frac · M_counter · M_def
```

| Człon | Wartość |
|---|---|
| `P_start` | proration startera: L 0.90 / M 0.80 / H 0.75 / launcher 0.70 / cmd grab 0.65 |
| `S(n)` | `max(0.10, 0.92^max(0, n−3))` — pierwsze 3 hity bez skalowania |
| `M_adapt` | A, jeśli ruch jest oznaczony jako env-sensitive; inaczej 1.0 |
| `M_frac` | 0.75 jeśli użyty segment jest sfrakturowany |
| `M_counter` | 1.20 (counter hit), 1.35 (punish counter — trafienie w recovery) |
| `M_def` | per-postać 0.92–1.08 (defense stat) |

Obrażenia Integrity **nie skalują się** combo scalingiem — skalują się osobno: `max(0.5, 0.9^(n−1))`. Chodzi o to, żeby długie komba nie były jednocześnie optymalne pod VIT i pod Rend. Musisz wybrać ścieżkę.

---

## 7. Warunki zwycięstwa

1. **VIT przeciwnika = 0** → normalne KO.
2. **Timeout** → wygrywa wyższy % VIT.
3. **Hazard KO** → wypchnięcie w strefę śmierci areny (tylko wybrane areny).
4. **EXCISION** → jeśli przeciwnik ma ≥3 sfrakturowane segmenty **i** VIT < 20%, twój `H` w bliskim dystansie staje się finisherem. Nie ma osobnego inputu-hasła. To jest nagroda za grę pod Rend przez cały mecz, a nie osobny minigame.

---

## 8. Roster startowy

Projektujemy 12. **Shipujemy 6.** (uzasadnienie w §13).

| # | Stwór | Planeta | N = (G, ρ, Λ, T) | Archetyp | Zasób własny | Ship v1 |
|---|---|---|---|---|---|---|
| 1 | **VOR'KAL** | Khaal-9 | (2.4, 1.1, 0.5, 1.6) | Grappler / heavy | Mass (stacki armoru) | ✅ |
| 2 | **SYRRA** | Thelume | (0.4, 1.8, 0.7, 0.9) | Aerial rushdown | Lift (zapas lotu) | ✅ |
| 3 | **TZAR-EKH** | Ruk | (1.1, 0.9, 0.6, 0.7) | Footsies / whiff punish | — (czysta postać) | ✅ |
| 4 | **MU'HAAN** | Tal-Ophyr | (1.3, 3.2, 0.9, 0.5) | Zoner / space control | Pressure (ładunek macek) | ✅ |
| 5 | **KHRYSOL** | Vitreum | (1.0, 0.3, 1.4, 0.4) | Defensive zoner | Lattice (pancerz kruszy się trwale) | ✅ |
| 6 | **NNIX** | Hive-Vess | (0.8, 1.0, 1.2, 1.1) | Puppet / swarm | Biomass (= HP = amunicja) | ✅ |
| 7 | **QOTH** | Meridian-4 | (0.9, 0.6, 0.8, 1.0*) | Stance switcher | Gradient termiczny | DLC 1 |
| 8 | **OKUL-VAR** | Jovis-Rhen | (1.6, 2.4, 1.1, 1.3) | Unconventional / phase | Density | DLC 1 |
| 9 | **GRIMSHA** | Sköl | (1.0, 1.0, 0.6, 0.2) | Duo puppet | Bond (drugi organizm) | DLC 2 |
| 10 | **VESK** | brak (pasożyt) | wektor gospodarza | Setplay / trap | Host durability | DLC 2 |
| 11 | **BOLE** | Verd | (1.0, 1.4, 1.1, 1.0) | Installer / grzybnia | Mycelium (siatka na arenie) | DLC 3 |
| 12 | **IKRA-9** | Sarcus (martwa) | (1.2, 0.8, 1.5, 0.8) | Charge / resource conversion | Core temp | DLC 3 |
| B | **KURATOR** | Skarbiec | neutralny | Boss (nie do gry / unlock) | — | — |

\* Meridian-4 jest tidally locked — T jest bimodalne (0.1 / 1.9). QOTH jako jedyny ma **dwa** wektory natywne i przełącza się między nimi stance'em.

### 8.1 Notatki morfologiczne (dlaczego to nie są ludzie w gumowych kostiumach)

- **NNIX** nie ma HP w normalnym sensie. Ma masę roju. Trafienia AoE odrywają fizycznie renderowane osobniki. Przy 30% Biomass rój nie utrzymuje kształtu humanoidalnego i przechodzi na formę rozproszoną — inna moveliste, inna hurtbox topologia.
- **OKUL-VAR** w stanie gazowym jest niemal nietrafialny, ale **nie może zadawać obrażeń**. Musi kondensować się (18f), żeby uderzyć. Cała postać to zarządzanie ryzykiem okna kondensacji.
- **KHRYSOL** ma Integrity, które **nie regeneruje się w ogóle** — kryształ nie leczy się. Za to jego bazowe Integrity to 200/segment i odbija pociski pod kątem padania.
- **VESK** to pasożyt sterujący truchłem. Może **porzucić gospodarza** (Surge Lv2), przez ~4 s jest bezbronnym robakiem z 1 HP, po czym przejmuje najbliższy obiekt sceny lub trupa — z inną movelistą. Najtrudniejsza postać w grze i wiem, że będzie sprawiać problemy z balansem.

### 8.2 Przykładowa pełna karta: TZAR-EKH

> Modliszkowaty apeks z Ruk. Najdłuższe normale w grze, najniższe VIT. Postać dla ludzi, którzy w Tekkenie grają Bryanem i nie chcą, żeby system im pomagał.

**Statystyki:** VIT 900 · walk 3.4 · dash 6.1 · defense 1.06 · Integrity 90/segment
**Segmenty:** R.Kosa · L.Kosa · Odwłok · Nogi · Głowogruź
**Air options:** double jump, brak air dash
**Env-sensitive:** `dash_speed`, `5H range`, `Chitin Snap invuln frames`

| Ruch | Input | Start | Act | Rec | OB | Dmg | Rend | Uwagi |
|---|---|---|---|---|---|---|---|---|
| Jab | 5L | 5 | 2 | 9 | +2 | 28 | 0 | chain do 5M |
| Slice | 5M | 9 | 3 | 17 | −3 | 55 | 4 | |
| Cleave | 5H | 15 | 4 | 26 | −9 | 88 | 12 | wallsplat na CH |
| Scythe Sweep | 5R | 13 | 5 | 24 | −7 | 40 | 28 | low |
| Low Jab | 2L | 5 | 2 | 10 | +1 | 24 | 0 | low |
| Shin Cut | 2M | 11 | 3 | 19 | −5 | 50 | 8 | low |
| Reap | 2H | 17 | 3 | 30 | −14 | 80 | 6 | launcher |
| Impale | 6H | 20 | 2 | 28 | −6 | 95 | 34 | przebija Brace |
| Mantis Lunge | 236M | 16 | 3 | 20 | +1 | 70 | 10 | advance 3.2u |
| Blade Guard | 214M | 3 | i3–14 parry | 22 | — | — | — | sukces → free 6H |
| Chitin Snap | 623H | 6 | 6 | 34 | −22 | 90 | 0 | i1–7 invuln |
| Silent Step | 214L | — | — | 18 | — | — | — | i8–14 invuln, brak hitboxa |
| **Thousand Cuts** | 236236 L+M (100) | 8 | — | — | −18 | 210 | 60 | Surge Lv1 |
| **Apex Predator** | 236236 H+R (300) | 12 | — | — | — | — | — | install 12s: +15% speed, wszystkie normale +10 Rend |
| **Sever: Molt** | 214214 R (1 fraktura) | 5 | — | — | — | 0 | — | odrzuca sfrakturowany segment: usuwa debuffy, +180 VIT |

**BnB:** `2M > 5M > 236M` — 148 dmg / 14 Rend
**Punish counter:** `2H > j.M > j.H > 623H` — 268 dmg
**Rend route:** `5R > 6H` — 121 dmg / **62 Rend** (dwie takie sekwencje = fraktura segmentu)

---

## 9. Areny

| Arena | Planeta | G | ρ | Λ | T | Hazard |
|---|---|---|---|---|---|---|
| Slag Foundry | Khaal-9 | 2.4 | 1.1 | 0.5 | 1.6 | wyrzuty magmy, ring-out w dół |
| Canopy Spires | Thelume | 0.4 | 1.8 | 0.7 | 0.9 | brak podłogi na 1/3 z każdej strony, podmuchy |
| Prism Flats | Vitreum | 1.0 | 0.3 | 1.4 | 0.4 | podłoga odbija pociski (+1 odbicie) |
| Trench Vent | Tal-Ophyr | 1.3 | 3.2 | 0.9 | 0.5 | podwodna, ekstremalny drag |
| Terminator Line | Meridian-4 | 0.9 | 0.6 | 0.8 | 0.1↔1.9 | arena scrolluje między półkulami co 20 s |
| Spore Basin | Verd | 1.0 | 1.4 | 1.1 | 1.0 | chmury zarodników: −30% Rend resist |
| Brood Shelf | Hive-Vess | 0.8 | 1.0 | 1.2 | 1.1 | podłoga organiczna, spowalnia dashe |
| **Null Chamber** | Skarbiec | 1.0 | 1.0 | 1.0 | 1.0 | **brak — A = 1.00, arena turniejowa** |

---

## 10. Tryby gry

| Tryb | Opis | Priorytet |
|---|---|---|
| **Training** | Frame data overlay, hitbox viewer, record/playback dummy, rollback simulator (sztuczny ping/jitter) | **P0** — bez tego nie ma community |
| **Versus (lokalny/online casual)** | Wybór areny, adaptacja ON | P0 |
| **Ranked** | Glicko-2, Null Chamber only ≥ Gold, adaptacja OFF | P1 |
| **ASCENSION** (roguelite) | 12–18 walk pod rząd, między nimi wybór mutacji (permanentne modyfikatory movelisty), rosnące Λ i losowe wektory aren. Integrity **nie regeneruje się** między walkami — musisz wydawać zasoby na naprawy. | **P0** — to jest realny driver retencji, patrz §13 |
| **Replay theater** | Odtwarzanie ze strumienia inputów, scrub po klatkach, export | P1 |
| **Kroniki** | Story mode: 6 ścieżek postaci, ~40 min każda, statyczne panele + walki | P2 |

> **Ascension jest ważniejsze niż tryb fabularny.** Indie bijatyki umierają na braku graczy online. Tryb solo o wartości powtarzalnej to jedyna rzecz, która trzyma gracza w grze przez pierwsze 3 miesiące, kiedy kolejki są puste.

---

## 11. Architektura techniczna

### 11.1 Podział odpowiedzialności

```
packages/
  sim/          # deterministyczny rdzeń — ZERO floatów, ZERO Date.now(), ZERO Math.random()
  render/       # PixiJS v8, czyta snapshot symulacji, nie ma prawa go modyfikować
  netcode/      # rollback, prediction, WebRTC DataChannel transport
  content/      # frame data JSON, hitbox/hurtbox, atlasy — generowane z edytora
  editor/       # narzędzie do frame data (Svelte 5, osobna aplikacja)
  ui/           # Svelte 5 — menu, netplay lobby, replay browser
apps/
  client/       # Vite bundle + Tauri shell
  vault/        # Elixir/Phoenix
```

### 11.2 Determinizm — twarde wymagania

To jest **jedyna rzecz w tym projekcie, która nie podlega negocjacji**. Rollback wymaga bit-identycznej symulacji na obu klientach.

- **Cała arytmetyka w Q16.16 fixed-point** na `Int32Array`. Mnożenie przez `Math.imul` + shift. Zero `Math.sin/cos/sqrt` — tablice lookupowe generowane deterministycznie.
- **State w jednym `ArrayBuffer`** (~6 KB). Snapshot = `buffer.slice()`. Ring buffer 10 klatek.
- **RNG:** xorshift32 zasiane hashem meczu, wysiewane z tego samego stanu, w snapshotcie.
- **Zero iteracji po `Object.keys()`** w logice — kolejność musi być wymuszona przez indeksy w typed arrays.
- **Checksum** (FNV-1a po całym buforze) co 30 klatek → wysyłany do peera i do Elixira. Rozjazd = natychmiastowy log + zapis obu strumieni inputów do analizy.

> **Uczciwa alternatywa:** rdzeń w Rust → WASM. Daje 3–5× zapas wydajności (rollback to do 8 resymulacji w jednej ramce, budżet ~1 ms) i eliminuje ryzyko, że jakiś optymalizator JIT zrobi coś nieoczekiwanego. Koszt: drugi język w projekcie i mostek WASM↔JS na granicy snapshotów.
>
> **Rekomendacja:** start w TS z twardą granicą `packages/sim` (brak importów spoza pakietu, brak DOM API). Jeśli profiler pokaże, że nie mieścisz się w budżecie przy 8-klatkowym rollbacku — port do Rusta jest wtedy mechaniczny, bo API jest już czysto bufferowe. Nie zaczynaj od Rusta „na wszelki wypadek".

### 11.3 Netcode

- **Topologia P2P** (WebRTC DataChannel, unreliable/unordered). Serwer-relay dodaje RTT i przy rollbacku jest przeciwskuteczny.
- **Input packet:** 2 bajty/klatka/gracz, wysyłane redundantnie ostatnie 8 klatek → ~20 B × 60/s = **1.2 KB/s**. Bandwidth to nie jest problem, latencja to jest problem.
- **Delay:** 2f bazowe, adaptacyjne do 4f przy jitterze > 8 ms.
- **Rollback window:** 8 klatek (~133 ms). Powyżej — desync recovery przez pełny state transfer.
- **Elixir** obsługuje sygnalizację (SDP/ICE przez Phoenix Channel) i **TURN fallback** dla symetrycznych NAT-ów.

### 11.4 Rola Elixira (realna, nie dekoracyjna)

| Moduł | Uzasadnienie |
|---|---|
| **Matchmaking** | Jeden GenServer na region + rating bucket. Glicko-2, poszerzanie okna co 10 s. BEAM świetnie znosi tysiące długo żyjących kolejek. |
| **Lobby/Room** | GenServer per pokój, supervisor per region. Restart pokoju nie ubija meczu. |
| **Sygnalizacja WebRTC** | Phoenix Channels, presence dla listy graczy. |
| **Replay store** | Replay = tylko strumień inputów + seed + hash contentu. **Mecz 3-rundowy ≈ 4 KB.** Milion replayów to 4 GB. |
| **Weryfikacja i anty-cheat** | Headless runner symulacji (Port do node/rustlera) resymuluje replay serwerowo. Wynik ≠ zgłoszony → ranking unieważniony. Da się to robić asynchronicznie na pulę workerów. |
| **Telemetria balansu** | Ingest zdarzeń (hit/whiff/blok/fraktura per postać per arena). Agregacja per patch. **To jest killer feature Elixira tutaj** — bez tego balansujesz na przeczucie. |
| **Sezony, brackety, leaderboardy** | Standardowy Phoenix + Postgres. |

Czego Elixir **nie** robi: nie prowadzi symulacji walki. Ani jednej klatki. Round-trip do serwera przy 60 Hz to śmierć gatunku.

### 11.5 Pipeline assetów

**Problem:** rój, gaz i kryształ nie rigują się jak humanoid.

| Postać | Technika | Uzasadnienie |
|---|---|---|
| VOR'KAL, TZAR-EKH, SYRRA, GRIMSHA, VESK | Spine 2D (skeletal) | Tanio, iteracyjnie, mesh deform starcza |
| KHRYSOL, IKRA-9 | Pre-render 3D → atlas sprite'ów (Blender, stała kamera ortho) | Twarde powierzchnie, refleksy — skeletal wygląda źle |
| NNIX | Particle system sterowany szkieletem-attractorem | Rój to nie animacja, to symulacja (ale **deterministyczna**, w sim, nie w renderze) |
| OKUL-VAR, MU'HAAN | Shader + soft-body approximation | Gaz i macki |

**Koszt na postać:** 150–220 animacji (bijatyka bez animacji przejściowych wygląda tanio). Realny szacunek: **6–10 tygodni pracy artysty na postać.**

### 11.6 Narzędzia (nie pomijaj tego)

**Edytor frame data** to osobna aplikacja Svelte 5, nie „potem sobie zrobię JSON-a ręcznie":
- timeline klatek z hitbox/hurtbox per klatka
- przypisanie hurtboxa do segmentu morfologii
- podgląd w silniku na żywo (hot reload contentu)
- eksport do binarnego formatu ładowanego przez `sim`
- diff frame data między patchami

**Szacunek: 4–6 tygodni.** Bez tego balansowanie 6 postaci będzie fizycznie niewykonalne.

---

## 12. Roadmap — 24 sprinty × 2 tyg. (~12 mies.)

| Sprint | Zakres | Deliverable |
|---|---|---|
| 1–2 | `packages/sim`: Q16.16, ECS na typed arrays, bufor inputów, state machine postaci | Dwa szare prostokąty chodzą i skaczą, deterministycznie |
| 3–4 | Hitbox/hurtbox, kolizje, hitstun/blockstun, combo counter | Grywalny grey-box 1v1 lokalnie |
| 5–6 | **Edytor frame data** | Postać definiowana z danych, nie z kodu |
| 7–8 | Rollback: snapshoty, resymulacja, prediction. Harness desyncowy (2 instancje + sztuczna latencja) | Rollback działa lokalnie przy 120 ms syntetycznego pingu |
| 9–10 | Elixir: signaling, lobby GenServer, WebRTC transport, TURN fallback | **Pierwszy mecz online** |
| 11–13 | TZAR-EKH + VOR'KAL pełni (animacje, dźwięk, VFX). Pipeline Spine → atlas | Dwie prawdziwe postacie |
| 14–15 | System adaptacji + 3 areny + Null Chamber | P1 działa i jest mierzalny |
| 16–17 | Morfologia/Rend: segmenty, Integrity, fraktury, Adrenaline, Excision | P2 działa |
| 18–19 | SYRRA + MU'HAAN | 4 postacie |
| 20–21 | **ASCENSION** (roguelite): mutacje, progresja, meta-unlocki | Tryb solo o wartości powtarzalnej |
| 22 | KHRYSOL + NNIX | 6 postaci = roster startowy |
| 23 | Ranked (Glicko-2), replaye, telemetria, headless verifier | Infrastruktura kompetytywna |
| 24 | Polish, tutorial, buildy Tauri, closed beta | **Beta zamknięta, ~200 graczy** |

**Kamień milowy krytyczny: sprint 10.** Jeśli do sprintu 10 nie ma działającego meczu online z rollbackiem, projekt trzeba przeskopować lub zabić. Nie da się „dodać netcode później" — to przepisanie całego silnika.

---

## 13. Ryzyka — bez owijania

| # | Ryzyko | Waga | Mitygacja |
|---|---|---|---|
| 1 | **Cold start / brak graczy.** To zabija ~90% indie bijatyk. Bijatyka z 40 graczami online to bijatyka martwa. | **Krytyczna** | F2P z rotacyjnym rosterem (3 darmowe postacie/tydzień). Ascension jako retencja solo. Crossplay web↔native od dnia 1. Wybieranie startu pod jedną konkretną społeczność (np. FGC discord regionalny), nie „szeroko". |
| 2 | **Koszt animacji.** 150–220 anim × 12 postaci = nierealne solo. | **Krytyczna** | **Ship 6, nie 12.** Reszta jako DLC po walidacji. Pre-render 3D dla postaci twardych powierzchni (tańszy niż ręczna animacja). |
| 3 | **Bugi determinizmu.** Najtrudniejszy debugging w gamedevie — desync ujawnia się 400 klatek po przyczynie. | Wysoka | Checksum co 30 klatek od dnia 1 (nie „później"). Automatyczny harness: 10k losowych meczów nocnie w CI, porównanie hashy. GitLab CI to udźwignie. |
| 4 | **Snowball systemu Rend.** Przegrywasz → tracisz narzędzia → przegrywasz mocniej. | Wysoka | Adrenaline + częściowa regeneracja między rundami. **Ale to wymaga playtestów.** Zaplanuj, że ten moduł przejdzie 2–3 pełne przeprojektowania. |
| 5 | **Adaptacja jako źródło poczucia niesprawiedliwości.** „Przegrałem, bo wybrał stage." | Średnia | Null Chamber jako domyślny ranked. Widoczny wskaźnik A na HUD z rozbiciem per-oś (gracz musi rozumieć, dlaczego jest słabszy). |
| 6 | **Latencja przeglądarki.** Browser dokłada 1–3 klatki (rAF, keyboard events, Gamepad API polling) względem natywnego. W bijatyce 1 klatka to różnica. | Wysoka | Buildy Tauri dla ranked. Web jako demo/onboarding. Gamepad polling w osobnej pętli na `requestAnimationFrame` z odczytem tuż przed tickiem symulacji. |
| 7 | **Balans bez danych.** 6 postaci × 8 aren = 48 kontekstów + matchup matrix 21 par. | Średnia | Telemetria Elixirowa od bety. Publiczne dashboardy win-rate — community balansuje z tobą. |

---

## 14. Monetyzacja

**Rekomendacja: F2P, nie premium.** Wiem, że wolisz model jednorazowego wsparcia — tutaj on nie zadziała, bo problemem nie jest przychód, tylko masa krytyczna graczy. Bijatyka premium za 80 zł z 200 graczami jednocześnie jest niegrywalna na wysokich rangach.

| Element | Cena | Uwagi |
|---|---|---|
| Rotacja darmowa | — | 3 postacie/tydzień, pełny dostęp do Training i Ascension |
| Postać (za walutę zdobywaną w grze) | ~8–12 h gry | Wszystko odblokowywalne bez płacenia |
| Postać (za gotówkę) | 22 zł | |
| Founder's Pack | 89 zł | Cały roster startowy + skin + kosmetyka |
| Season Pass | 45 zł/sezon | Kosmetyka, ramki, tytuły, **zero wpływu na balans** |

**Twarde zasady:** żadnej postaci ani mechaniki wyłącznie za gotówkę. Wszystkie postacie dostępne w Training od dnia 1 (nie da się nauczyć matchupu przeciw postaci, której nie możesz przetestować). Zero lootboxów.

---

## 15. Metryki sukcesu (beta → launch)

| Metryka | Próg minimalny | Cel |
|---|---|---|
| D7 retention | 18% | 30% |
| D30 retention | 7% | 14% |
| Mediana czasu do znalezienia meczu (peak) | < 45 s | < 15 s |
| % meczów bez desyncu | > 99.5% | > 99.9% |
| Mediana rollback frames | < 3 | < 2 |
| Win-rate spread rosteru (Null Chamber, ≥Gold) | ±6 pp | ±4 pp |
| Sesji Ascension / gracz / tydzień | 3 | 6 |
| Konwersja F2P → płacący | 2.5% | 5% |

---

## Załącznik A — Otwarte pytania projektowe

1. **Czy Integrity powinno przechodzić między rundami?** Obecny projekt mówi tak. Jest silny argument, że to przekombinowane i że reset na rundę + Adrenaline wystarczy. Do rozstrzygnięcia playtestami, nie na papierze.
2. **Czy Brace powinien mieć okno parry 1f (jak Third Strike) na dodatkowej mechanice?** Podnosi sufit umiejętności, ale ryzykuje zabicie całej presji na wysokim poziomie.
3. **VESK (porzucanie gospodarza)** — czy to w ogóle da się zbalansować, czy to postać, która zawsze będzie albo bezużyteczna, albo zakazana turniejowo? Odłożyć do DLC 2 i zdecydować po danych z rosteru startowego.
4. **Pasy głębi** — czy warto wracać do tego jako trybu 2v2, gdzie footsies i tak są rozmyte?
5. **[ZNALEZIONE W IMPLEMENTACJI 2026-08-24] ADAPT nie da się napełnić w rundzie.**
   §4.5 daje tempo `(1 − A) · 1.8/s` i zakres 0–100, a §5.2 ogranicza `A` z dołu
   do 0.80. Maksymalne tempo to więc `0.2 · 1.8 = 0.36/s`, czyli **278 s do pełna
   przy rundzie 99 s**. Na realnym contencie VOR'KAL na Canopy Spires (A = 0.8091,
   najgorszy matchup stagowy w obecnym rosterze) potrzebuje 291 s. Zawór
   bezpieczeństwa dla counterpicków nigdy się nie otwiera. Trzy parametry są ze
   sobą sprzeczne — do rozstrzygnięcia który zmienić: `ADAPT_MAX`, mnożnik 1.8,
   czy `A_MIN`. Symulacja implementuje §4.5 dosłownie i czeka na decyzję.

6. **Ile aren w Ranked?** Obecnie: tylko Null Chamber ≥ Gold. Alternatywa: pula 3 aren „turniejowo legalnych" o łagodnych wektorach (Δ < 0.8 dla każdej postaci) — więcej różnorodności bez loterii.