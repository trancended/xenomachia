# XENOMACHIA — warstwa graficzna

Wersja 1.0 · 2026-08-12 · specyfikacja `packages/render`

To jest dokument, który odpowiada na „super graficzna gra". Decyzja bazowa
(renderowanie proceduralne zamiast pipeline'u sprite'owego) i jej uzasadnienie —
[00-PLAN.md](00-PLAN.md) §0.

---

## 1. Kierunek artystyczny

**Xenobiologia oglądana przez aparaturę pomiarową.** Nie „kosmici w kolorowej
walce" — *próbki w komorze testowej*. Trzy reguły, z których wynika reszta:

1. **Postać jest jasna, świat jest ciemny.** Areny operują w dolnych 30%
   luminancji, postacie w górnych 60%. To nie jest wybór stylistyczny — to
   warunek czytelności, bez którego bijatyka jest niegrywalna (§9).
2. **Światło pochodzi ze środowiska i mówi o nim prawdę.** Wektor areny
   `E = (G, ρ, Λ, T)` steruje kolorem, rozproszeniem i emisją. Gracz ma widzieć,
   że jest na wrogiej planecie, zanim spojrzy na wskaźnik `A`.
3. **Materia jest różna dla różnych gatunków.** Chityna, kryształ, gaz, rój
   i grzybnia mają osobne shadery, nie osobne tekstury. To jest to, co odróżnia
   ten roster od „ludzi w gumowych kostiumach" (GDD §8.1).

Paleta: bazowo desaturowana, akcenty ze skrajów widma (cyjan/magenta) zarezerwowane
**wyłącznie dla informacji mechanicznej** — okno Brace, klatki nietykalności,
próg fraktury, dostępny Excision. Kolor niosący znaczenie nigdy nie pojawia się
jako dekoracja. Ta reguła jest ważniejsza niż jakikolwiek efekt w tym dokumencie.

---

## 2. Potok renderowania

```
 [1] tło          — fullscreen mesh, fBm + domain warping, uniformy z E areny
 [2] warstwa dalsza — parallax, sylwetki geometrii, mgła zależna od ρ
 [3] scena         — postacie (skinned mesh), pociski, hazardy
 [4] cząstki       — jeden instanced draw call na typ, addytywne i alfa osobno
 [5] światło       — akumulacja świateł punktowych do bufora, mnożenie przez normalne
 [6] composite     — złożenie 1–5 do RT w rozdzielczości wewnętrznej
 [7] post          — bloom → aberracja → zniekształcenie → grading → ziarno → winieta
 [8] HUD/UI        — poza post-processingiem, zawsze ostre, zawsze czytelne
```

Punkt [8] jest osobny celowo: HUD przepuszczony przez bloom i ziarno przestaje
być czytelny, a w bijatyce pasek życia i licznik klatek to informacja krytyczna.

Rozdzielczość wewnętrzna jest **skalowalna** (`renderScale` 0.5–1.0). Przy spadku
klatek obniżamy ją zanim wyłączymy efekty — utrata ostrości jest mniej szkodliwa
niż zniknięcie efektu, który niesie informację o trafieniu.

---

## 3. Postać: rig proceduralny

**Nie ma plików z animacjami.** Jest szkielet i pozy kluczowe w `content`.

```
kość:   { id, parent, długość, grubość_u_nasady, grubość_u_końca, segment_morfologii }
poza:   { klatka, [kąt kości w Q12 (0..4095)], skala, offset_root }
ruch:   sekwencja poz + krzywa interpolacji (linear / ease / snap)
```

- Siatka jest generowana **raz**, przy wczytaniu postaci: każda kość → quad strip
  (4–12 segmentów zależnie od długości), wagi skinningu przypisane do kości i sąsiada.
- Deformacja liczy się **w vertex shaderze** z tablicy macierzy kości (uniform,
  max 32 kości). Zero przebudowy bufora wierzchołków w czasie gry.
- Kość zna swój **segment morfologii** (GDD §4.2). Fraktura segmentu = zmiana
  uniformu, nie zmiana geometrii: kość dostaje pęknięcia w shaderze, przy
  `Sever: Molt` odpada jako osobny obiekt fizyczny (kosmetyczny, poza symulacją).

### Wtórny ruch (to jest miejsce, w którym procedura wygrywa z ręczną animacją)

Na wierzchu pozy działa warstwa czysto kosmetyczna, liczona w renderze:
- **inercja kości** — sprężyna tłumiona per kość, siła proporcjonalna do
  przyspieszenia roota; im większe `G` areny, tym mocniejsze opadanie kończyn,
- **oddech** — sinusoida o niskiej amplitudzie w stanach neutralnych, zanikająca
  przy niskim VIT (postać dysząca to darmowa informacja o stanie),
- **reakcja na trafienie** — impuls do sprężyn w kierunku knockbacku,
- **dryf** w gęstej atmosferze (`ρ > 2.0`): kończyny „płyną" z opóźnieniem.

Ta warstwa **nigdy** nie wpływa na hitboxy. Hitbox jest z symulacji, poza jest
z contentu, wtórny ruch jest z renderu. Trzy osobne rzeczy, jedna kolejność.

### Shadery gatunków

| Gatunek | Technika | Co robi shader |
|---|---|---|
| chityna (TZAR-EKH, VOR'KAL) | warstwowy | anizotropowy odblask wzdłuż kości, subsurface na cienkich częściach, pęknięcia z mapy proceduralnej sterowanej Integrity |
| kryształ (KHRYSOL) | refrakcja | screen-space refraction z bufora tła, rozszczepienie chromatyczne, wewnętrzne odbicia; pęknięcia **trwałe** (GDD §8.1) |
| gaz (OKUL-VAR) | wolumetryczny fake | raymarch 8 kroków po SDF kości, gęstość = stan kondensacji, prawie niewidoczny w fazie gazowej |
| rój (NNIX) | instancing | 200–1200 instancji sterowanych kośćmi-attraktorami; **pozycje z symulacji** (wpływają na hurtboxy), orientacja z renderu |
| grzybnia (BOLE) | wzrost | siatka rosnąca po arenie, parametr `t` z symulacji |
| pasożyt/trup (VESK) | dwuwarstwowy | shader gospodarza + nakładka pasożyta, przełączana przy porzuceniu |

---

## 4. Areny: tło generowane z wektora środowiska

Tło to **jeden fullscreen mesh** z fragment shaderem, nie warstwy bitmap:

```glsl
uniform vec4 uEnv;      // G, rho, lambda, T
uniform float uTime;
uniform float uSeed;    // z ziarna meczu → to samo tło w replayu
```

- **fBm + domain warping** (5–6 oktaw) daje strukturę geologiczną/organiczną.
  Kształt bazowy jest per-arena (funkcja podpisu), ale parametry idą z `E`.
- **ρ steruje mgłą i rozproszeniem**: przy `ρ = 3.2` (Trench Vent) dalszy plan
  ginie w zawiesinie, kontrast spada, kolor przesuwa się w sinie.
  Przy `ρ = 0.3` (Prism Flats) horyzont jest ostry aż do krawędzi.
- **Λ steruje emisją** — wysoka energia otoczenia to świecące żyły w skale
  i wyraźniejszy bloom. Gracz widzi, że SURGE ładuje się szybciej.
- **T steruje gradientem barwnym** i zjawiskami: >1.5 drgania powietrza
  (heat haze jako zniekształcenie UV w post), <0.3 kryształy szronu i para z oddechu.
- **G steruje** zachowaniem pyłu/opadu w tle (kierunek i prędkość) — subtelne,
  ale sprzedaje, że skok będzie inny.

**Null Chamber** (arena turniejowa, `E = 1,1,1,1`) jest wizualnie ascetyczna:
neutralna siatka, brak parallaxu, brak hazardów, maksymalny kontrast sylwetek.
To nie jest brak treści — to **projekt pod czytelność turniejową** i tak trzeba
go opisać graczowi.

---

## 5. Wrażenie uderzenia (game feel)

Bijatyka stoi na tym bardziej niż na czymkolwiek w tym dokumencie. Każdy element
jest **funkcją danych z symulacji**, nie stałą:

| Element | Sterowanie | Zakres |
|---|---|---|
| **Hitstop** | klasa ruchu + counter hit | L 3f · M 5f · H 8f · CH ×1.5 · Surge 14f |
| **Trząśnięcie kamery** | siła trafienia, kierunek knockbacku | amplituda 2–14 px, tłumienie wykładnicze, **zawsze wzdłuż wektora uderzenia** |
| **Zoom** | dystans między graczami + moment KO | 0.85–1.25; przy KO najazd na przegranego przez 40f |
| **Aberracja chromatyczna** | hitstop | impuls do 3 px, zanik w 6 klatek |
| **Rozmycie promieniste** | wyłącznie na Surge Art i Excision | nigdy na zwykłym trafieniu — inaczej gubi się czytelność |
| **Błysk trafienia** | segment morfologii, w który poszło | kolor segmentu, kształt z kierunku hitboxa |
| **Cząstki** | atrybut ruchu (`Rend` vs zwykły) | Rend = odłamki materii gatunku, zwykły = iskry/rozbryzg |
| **Speed lines** | prędkość roota | maska radialna, tylko przy dash/lunge |

Reguła nadrzędna: **hitstop czyta się z symulacji, nie z renderu.** Zatrzymanie
klatek jest częścią mechaniki (wpływa na okna reakcji), więc żyje w `sim`.
Render tylko o nim wie i dokłada warstwę wizualną.

Osobno: **Excision** (GDD §7.4) dostaje pełną oprawę — spowolnienie do 0.15×,
przejście palety do monochromu z jednym akcentem, kamera na segment, który
odpada. To jedyne miejsce, gdzie łamiemy regułę czytelności, bo runda jest już
rozstrzygnięta.

---

## 6. Oświetlenie 2D

Bez ręcznie malowanych map normalnych (nie ma kto ich zrobić):

- Normalna dla postaci wynika **z geometrii kości** — kierunek i grubość kości
  dają gradient poprzeczny. Kończyna wygląda na walec, bo shader wie, że jest walcem.
- Światła punktowe (max 8 aktywnych): pociski, wyładowania Surge, hazardy areny,
  emisja tła. Akumulacja do osobnego bufora, mnożenie przy composite.
- **Rim light** w kolorze przeciwnym do tła areny, zawsze włączony na obu
  postaciach. To jest najtańszy i najskuteczniejszy mechanizm czytelności
  sylwetki, jaki istnieje w grach 2D.
- Cienie: pojedynczy blob pod postacią, skalowany wysokością i `G`. Żadnych
  cieni rzucanych — koszt niewspółmierny do wartości w rzucie bocznym.

---

## 7. Budżet i twarde zakazy wydajnościowe

**Budżet klatki: 16.6 ms.** Podział docelowy: sim ≤ 1 ms (przy 8 resymulacjach
rollbacku ≤ 4 ms), render ≤ 8 ms, reszta zapas.

### ZMIERZONE 2026-08-24 — mieścimy się

Apple M2 przez ANGLE Metal, WebGL 2.0, 1280×720, `renderScale` 1.0, 5 draw calli.
Zegar GPU (`EXT_disjoint_timer_query_webgl2`), 1300 klatek w tempie vsync:

| | ms |
|---|---:|
| mediana | **5.132** |
| p95 | 5.345 |
| budżet | 8.000 |
| **zapas** | **1.5×** |

Rozbicie na etapy (ablacja blokowa, 260 próbek na konfigurację):

| Etap | ms | udział |
|---|---:|---:|
| **tło (fBm + domain warping)** | **3.928** | **77%** |
| composite + clear | 0.573 | 11% |
| podłoga + postacie | 0.622 | 12% |
| — w tym same postacie | 0.314 | 6% |
| post-processing | 0 | jeszcze nie istnieje |

**Scena jest fill-bound, nie geometry-bound.** To odwraca intuicję, z którą
projektowaliśmy rig: liczba trójkątów postaci prawie nic nie kosztuje (6%),
a prawie wszystko idzie na pełnoekranowy shader tła. Pozostałe **2.88 ms** to
cały przyszły budżet post-processingu, a najtańsza droga do niego prowadzi przez
**cięcie oktaw tła**, nie przez upraszczanie postaci.

`renderScale` jest zmierzoną dźwignią: 1.0 → 4.971 ms, 0.5 → 1.597 ms (**3.11×**).
Potwierdza to regułę z §2: przy spadku klatek najpierw obniżamy rozdzielczość
wewnętrzną, dopiero potem wyłączamy efekty.

### Dwie pułapki pomiarowe, obie kosztowały podejście

1. **Zegar ścienny w tym środowisku kłamie.** Kontrola „narysuj scenę dwa razy
   w jednej klatce" musi dać ~2×. Zegar GPU dał **1.87×** (wiarygodny), zegar
   ścienny **0.94×** (odrzucony) — widzi tylko submit z CPU, bo `gl.finish()`
   tu nie synchronizuje. Każdy pomiar bez takiej kontroli jest zgadywaniem.
2. **Wyłączenie podłogi PODNOSI czas GPU** (5.122 → 6.721 ms). Apple renderuje
   kafelkowo i pomija fragmenty tła zasłonięte przez nieprzezroczystą podłogę.
   Dlatego **kosztu podłogi nie wolno liczyć jako `pełna − bez_podłogi`** —
   ablacja na GPU kafelkowym potrafi dać wynik ujemny i nie jest to błąd pomiaru.

Surowe dane: `docs/shots/bench.json`.

| Zakaz | Powód |
|---|---|
| **`Graphics` odbudowywany co klatkę** | przebudowa buforów GPU: zmierzone 353 ms/klatkę w `monster_slayer` (`aa/docs/08-WYDAJNOSC-RENDEROWANIA-2D.md` §1). Symulacja pokazuje wtedy 0.1 ms i wygląda niewinnie. Geometria zmienna = `Mesh` z aktualizowanym buforem albo shader. |
| Nowy `Sprite`/`Container` w pętli | alokacja + GC; wszystko z puli |
| Osobny draw call na cząstkę | jeden instanced draw na typ, bufor preallokowany na maksimum |
| Filtr na kontenerze z wieloma dziećmi | PixiJS renderuje wtedy do tekstury pośredniej per kontener; post-processing robimy **raz**, na całej scenie |
| `texture.update()` per klatka | jw. |
| Odczyt z GPU (`readPixels`, `extract`) | synchronizacja potoku, kilkanaście ms |

Profilowanie **przed** optymalizacją: warstwy wyłączane przez `visible = false`
pojedynczo, pomiar `render` osobno od `tick`. Metoda z `aa/docs/08-...` §2 —
w minutę wskazuje winowajcę, zamiast tygodnia zgadywania.

---

## 8. Tryb treningowy (P0 wg GDD §10)

To jest warstwa renderu, ale **rysuje wyłącznie dane z symulacji**:

- hitboxy (czerwony), hurtboxy (niebieski), pushbox (żółty), throwbox (fiolet) —
  z bufora stanu, nie z pozy. Rozjazd między nimi a grafiką jest wtedy widoczny
  gołym okiem, co jest dokładnie tym, czego chcemy.
- licznik klatek: startup / active / recovery / advantage on block,
- podświetlenie segmentu morfologii i jego Integrity nad postacią,
- wykres `A` (adaptacja) z rozbiciem per oś — GDD §13 ryzyko 5 wymaga, żeby gracz
  **rozumiał**, dlaczego jest słabszy,
- wizualizacja rollbacku: liczba klatek cofnięcia i predykcji, oś czasu wejść.

---

## 9. Czytelność kontra efektowność — reguła rozstrzygająca

Bijatyka przegrywa, gdy gracz nie widzi, co się dzieje. Przy każdym efekcie
zadajemy jedno pytanie: **czy ten efekt zasłania sylwetkę, hitbox albo timing?**
Jeśli tak — efekt idzie za postać, pod nią, albo wcale.

Konkretnie:
- Cząstki na pierwszym planie mają **limit pokrycia** ekranu; przekroczenie
  ścina alfę, nie liczbę cząstek (mniej migotania).
- Tło desaturuje się o 25% w promieniu wokół postaci (maska w composite).
- Efekty przeciwnika nigdy nie zasłaniają twojej postaci — warstwa VFX ma
  osobne podwarstwy per gracz, obie **pod** sceną postaci przy dużym pokryciu.
- Tryb `--reduce-effects` (i osobno: tryb turniejowy) wyłącza bloom, ziarno,
  aberrację i trząśnięcie, zostawiając hitstop i błyski trafień. Nie jest to
  tryb „gorszy" — na wysokim poziomie będzie preferowany i trzeba to zaakceptować.

---

## 10. Kolejność wdrożenia (dla wątku T2)

1. **Szkielet potoku**: PixiJS v8, RT w rozdzielczości wewnętrznej, composite,
   pusty post — plus dwie kapsuły zamiast postaci. Cel: mierzalny `render` w ms.
2. **Rig i skinning**: kości z contentu, siatka z kości, deformacja w VS,
   interpolacja poz. Cel: postać macha ręką z danych JSON.
3. **Kamera i game feel**: śledzenie, zoom, hitstop, trząśnięcie. Cel: uderzenie
   „czuć" jeszcze zanim będzie ładne.
4. **Tło z fBm** + reakcja na `E`. Cel: dwie różne areny wyglądają na dwie planety.
5. **Materiały gatunków**: chityna → kryształ → reszta.
6. **Cząstki i światła.**
7. **Post-processing** w kolejności: bloom → grading → aberracja → ziarno/winieta.
8. **Overlay treningowy.**

Po każdym punkcie: pomiar czasu renderowania i zrzut ekranu do `docs/shots/`.
Regresja wizualna bez zrzutów jest niewykrywalna.
