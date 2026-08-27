// Shadery gatunków — tabela z 05-RENDER §3.
//
// Każdy materiał to WYŁĄCZNIE ciało funkcji `surface()`. Reszta programu
// (skinning w VS, model światła, rim, pęknięcia sterowane Integrity) jest
// wspólna i mieszka w `skin.ts` + `common.ts`. Dzięki temu nowy gatunek kosztuje
// jedną funkcję, a nie nowy potok.
//
// Kontrakt funkcji:
//
//   vec4 surface(
//     vec2 uv,        // u wzdłuż kości 0..1, v w poprzek −1..1
//     vec3 n,         // normalna z geometrii kości
//     vec2 mp,        // pozycja w przestrzeni modelu (jednostki świata)
//     float thick,    // połowa grubości kości w tym punkcie
//     float integ,    // Integrity segmentu 0..1
//     float bone      // indeks kości (do rozróżnienia kończyn)
//   )
//
// Zwraca kolor liniowy (bez tone mappingu — ten jest w post).

import { MaterialId } from '@xeno/proto';

/**
 * CHITYNA — TZAR-EKH, VOR'KAL. Warstwowa: matowa podstawa, anizotropowy
 * odblask wzdłuż kości, subsurface na cienkich częściach, pęknięcia z mapy
 * proceduralnej sterowanej Integrity segmentu.
 */
export const MAT_CHITIN = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  // płytki chitynowe: pasy wzdłuż kości, przesunięte fazowo per kość
  float plate = fract(uv.x * 6.0 + bone * 0.37);
  float plateEdge = smoothstep(0.0, 0.08, plate) * smoothstep(1.0, 0.92, plate);
  float grain = fbm(mp * 9.0 + bone * 3.1, 4);

  vec3 deep = uBaseA;
  vec3 shell = uBaseB;
  vec3 base = mix(deep, shell, 0.35 + 0.5 * plateEdge + 0.15 * grain);

  // światło kluczowe
  float ndl = max(0.0, dot(n, normalize(uKeyDir)));
  float wrap = (ndl + 0.35) / 1.35; // wrapped diffuse — chityna nie ma twardego terminatora
  vec3 lit = base * (uAmbient + uKeyCol * wrap);
  lit += base * accumLights(mp, n);

  // anizotropowy odblask WZDŁUŻ kości: Kajiya-Kay po stycznej T = (1,0,0) w
  // przestrzeni kości, więc sin(T,H) sprowadza się do składowych poprzecznych
  vec3 h = normalize(normalize(uKeyDir) + vec3(0.0, 0.0, 1.0));
  float th = h.x;                       // dot(T, H) — T jest osią u kości
  float sinTH = sqrt(max(0.0, 1.0 - th * th));
  float aniso = pow(sinTH, 48.0) * pow(max(0.0, n.z), 1.5);
  lit += uKeyCol * aniso * 0.9 * plateEdge;

  // subsurface: cienkie części (czułki, kosy) przepuszczają światło
  float thin = smoothstep(0.14, 0.02, thick);
  lit += uSubsurface * thin * (0.25 + 0.5 * pow(1.0 - abs(n.z), 2.0));

  // pęknięcia — im niższa Integrity, tym szersza sieć; przy 0 świecą
  float crackMap = ridged(mp * 14.0 + bone * 7.0, 3);
  float crackT = mix(0.92, 0.34, 1.0 - integ);
  float crack = smoothstep(crackT, crackT + 0.06, crackMap) * (1.0 - integ);
  lit = mix(lit, lit * 0.18, crack);
  lit += uFractureCol * crack * (1.0 - integ) * 1.4;

  return vec4(lit, 1.0);
}
`;

/**
 * KRYSZTAŁ — KHRYSOL (05-RENDER §3, wiersz „kryształ"; GDD §8.1).
 *
 * TRZY RZECZY, KTÓRE TEN MATERIAŁ MA ROBIĆ, I JAK KAŻDA Z NICH JEST ZROBIONA:
 *
 * 1. REFRAKCJA SCREEN-SPACE Z BUFORA TŁA. Do 2026-08-25 była UDAWANA — brała
 *    się z normalnej, nie z żadnego bufora, więc przez kryształ nie było widać
 *    tła, tylko jego imitację. Teraz `uRefract` to prawdziwa kopia warstwy tła
 *    (`Pipeline.setRefraction`), próbkowana po `gl_FragCoord`, z przesunięciem
 *    wzdłuż poprzecznej składowej normalnej. Kryształ jest wypukły, więc
 *    przesunięcie rośnie ku krawędziom kości — dokładnie tak, jak zbiera
 *    światło walec o współczynniku załamania > 1.
 *
 * 2. ROZSZCZEPIENIE CHROMATYCZNE. Każdy kanał ma własny współczynnik załamania,
 *    więc każdy próbkuje tło z INNYM przesunięciem. To jest dyspersja z definicji
 *    i wygląda jak dyspersja; wersja poprzednia rozszczepiała samo światło
 *    kluczowe, czyli robiła kolorowy odblask, a nie tęczę na krawędzi.
 *
 * 3. PĘKNIĘCIA TRWAŁE. Sieć jest w materiale ZAWSZE, a Integrity steruje
 *    wyłącznie jej jasnością i głębokością. KHRYSOL nie regeneruje Integrity
 *    w ogóle (GDD §8.1: „kryształ nie leczy się"), więc pęknięcie, które raz
 *    weszło, ma zostać do końca rundy — także wtedy, gdyby ktoś kiedyś
 *    podniósł mu Integrity z powrotem.
 *
 * `uRefractOn` = 0 sprowadza materiał do wariantu bez odczepu (podgląd contentu,
 * tryb czytelności) — wtedy zamiast próbki tła idzie barwa własna kryształu.
 */
export const MAT_CRYSTAL = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  // ścianki kryształu: dwie rodziny płaszczyzn cięcia, ostre krawędzie
  float p1 = uv.x * 3.0 + uv.y * 0.5 + bone * 0.21;
  float p2 = uv.x * 5.0 - uv.y * 0.8;
  float f1 = abs(fract(p1) - 0.5);
  float f2 = abs(fract(p2) - 0.5);
  float facet = smoothstep(0.02, 0.2, min(f1, f2));

  // KAŻDA ŚCIANKA MA WŁASNE NACHYLENIE. Bez tego kryształ jest gładką rurką
  // z ciemnymi szwami w miejscu krawędzi — a to, co odróżnia kryształ od szkła,
  // to właśnie płaskie ścianki łapiące światło pod różnymi kątami. Numer
  // ścianki wychodzi z pary płaszczyzn, więc jest stały w obrębie ścianki
  // i skacze na krawędzi.
  float faceId = floor(p1) * 7.0 + floor(p2);
  float jit = fract(sin(faceId * 12.9898 + 4.1) * 43758.5453) - 0.5;
  vec3 nf = normalize(n + vec3(jit * 0.34, jit * 0.19, 0.0));

  float ndl = max(0.0, dot(nf, normalize(uKeyDir)));
  // Fresnel: przy patrzeniu wzdłuż normalnej widać PRZEZ kryształ, przy
  // patrzeniu stycznie — odbicie. To on decyduje, ile refrakcji wchodzi.
  float fres = pow(1.0 - abs(n.z), 3.0);

  // --- [1] refrakcja screen-space + [2] rozszczepienie chromatyczne --------
  //
  // Kierunek przesunięcia to poprzeczna składowa normalnej: w środku kości
  // (n.xy ≈ 0) tło idzie prosto, przy krawędziach jest ściągane najmocniej.
  // Ścianki dokładają załamanie na krawędzi fasety, żeby kryształ nie wyglądał
  // jak gładka rurka ze szkła.
  vec2 dir = nf.xy * (1.0 + 0.9 * (1.0 - facet));
  // grubsza kość załamuje mocniej — droga optyczna jest dłuższa
  float grubosc = clamp(thick * 5.0, 0.25, 1.6);
  vec2 base_off = dir * uRefractStrength * uRefractTexel * grubosc;

  vec2 uvScreen = gl_FragCoord.xy * uRefractTexel;
  // Trzy współczynniki załamania: R najsłabszy, B najmocniejszy — tak rozkłada
  // się dyspersja w ośrodku o normalnej dyspersji (n rośnie ku fioletowi).
  vec3 refr = vec3(
    texture(uRefract, clamp(uvScreen + base_off * 0.82, vec2(0.002), vec2(0.998))).r,
    texture(uRefract, clamp(uvScreen + base_off, vec2(0.002), vec2(0.998))).g,
    texture(uRefract, clamp(uvScreen + base_off * 1.22, vec2(0.002), vec2(0.998))).b
  );
  // Bez odczepu (uRefractOn = 0) nie ma czego próbkować — wchodzi barwa własna.
  refr = mix(uBaseA, refr, uRefractOn);

  vec3 base = mix(uBaseA, uBaseB, facet);

  // Ile tła przechodzi. DWA OGRANICZENIA NARAZ, i drugie z nich jest twarde:
  //
  //  * fizyka — najwięcej przez cienkie części i przy patrzeniu prostopadle;
  //    na stycznych krawędziach wygrywa odbicie (Fresnel),
  //  * §1 i §9 — POSTAĆ MA BYĆ JASNA, świat ciemny. Kryształ, przez który widać
  //    tło w całości, przestaje być sylwetką i przestaje się czytać. Pierwsza
  //    wersja puszczała 72 % tła i postać znikała w tle (zrzut kontrolny).
  //    Refrakcja PRZYCIEMNIA i zniekształca własną barwę kryształu, a nie
  //    zastępuje jej.
  //
  // Próg cienkości dobrany do PRAWDZIWYCH kości: halfW leży w tych postaciach
  // w przedziale 0.045-0.16, więc próg 0.34 dawał 0.9 na każdej kości
  // i „cienkość" nie znaczyła nic.
  float cienkosc = smoothstep(0.17, 0.05, thick);
  float transmisja = (1.0 - fres) * (0.20 + 0.38 * cienkosc);

  // Jasność bazowa jest CELOWO niższa niż w chitynie. Pierwsza wersja mnożyła
  // barwę bliską bieli przez ambient 1.7 i światło kluczowe 0.34 + 0.78 * ndl,
  // czyli wychodziła powyżej 1.0 na całej powierzchni — po tone mappingu
  // w poście dawało to płaską białą sylwetkę, w której nie było widać ani
  // ścianek, ani refrakcji (zrzut kontrolny). Refrakcji nie da się zobaczyć
  // na czymś, co i tak jest ścięte do bieli.
  vec3 lit = base * (uAmbient * 1.25 + uKeyCol * (0.18 + 0.52 * ndl));
  lit = mix(lit, lit * 0.35 + refr * 2.1, transmisja);
  lit += base * accumLights(mp, nf);

  // Odblask kluczowy — wąski, jak na twardej powierzchni.
  lit += uKeyCol * pow(ndl, 26.0) * 0.9;
  lit += uSubsurface * fres * 0.55;            // wewnętrzne odbicia na krawędzi

  // --- [3] pęknięcia TRWAŁE ------------------------------------------------
  float crackMap = ridged(mp * 11.0 + bone * 4.0, 3);
  float crack = smoothstep(0.80, 0.87, crackMap);
  float lost = 1.0 - integ;
  lit = mix(lit, lit * 0.35, crack * (0.26 + 0.74 * lost));
  lit += uFractureCol * crack * lost * 2.0;

  return vec4(lit, 1.0);
}
`;

/**
 * ZAŚLEPKA — GAZ (OKUL-VAR). Plan docelowy: raymarch 8 kroków po SDF kości,
 * gęstość = stan kondensacji z symulacji, prawie niewidoczny w fazie gazowej.
 * Tu: półprzezroczysta chmura z fBm, żeby sylwetka w ogóle istniała.
 */
export const MAT_GAS = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  float d = fbm(mp * 5.0 + vec2(uTime * 0.15, 0.0), 5);
  float body = smoothstep(0.35, 0.75, d) * smoothstep(1.0, 0.4, abs(uv.y));
  vec3 lit = mix(uBaseA, uBaseB, d) * (uAmbient + uKeyCol * 0.5);
  lit += accumLights(mp, n) * 0.4;
  return vec4(lit, body * (0.25 + 0.55 * integ));
}
`;

/**
 * ZAŚLEPKA — RÓJ (NNIX). Plan docelowy: 200–1200 instancji sterowanych
 * kośćmi-attraktorami, POZYCJE Z SYMULACJI (tworzą hurtboxy), orientacja
 * z renderu. To będzie osobny system instancingu, nie ten shader.
 */
export const MAT_SWARM = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  float cells = vnoise(mp * 26.0 + vec2(uTime * 2.0, bone));
  float body = step(0.62, cells);
  vec3 lit = mix(uBaseA, uBaseB, cells) * (uAmbient + uKeyCol * max(0.0, dot(n, normalize(uKeyDir))));
  return vec4(lit, body * integ);
}
`;

/**
 * ZAŚLEPKA — GRZYBNIA (BOLE). Plan docelowy: siatka rosnąca po arenie,
 * parametr `t` wzrostu Z SYMULACJI (nie z czasu renderu).
 */
export const MAT_MYCELIUM = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  float fib = ridged(mp * 18.0, 4);
  vec3 base = mix(uBaseA, uBaseB, fib);
  vec3 lit = base * (uAmbient + uKeyCol * max(0.0, dot(n, normalize(uKeyDir))));
  lit += accumLights(mp, n) * base;
  return vec4(lit, smoothstep(0.15, 0.45, fib) * 0.9 + 0.1);
}
`;

/**
 * ZAŚLEPKA — PASOŻYT/TRUP (VESK). Plan docelowy: dwuwarstwowy — shader
 * gospodarza plus nakładka pasożyta, przełączana przy porzuceniu ciała.
 */
export const MAT_PARASITE = /* glsl */ `
vec4 surface(vec2 uv, vec3 n, vec2 mp, float thick, float integ, float bone) {
  float host = fbm(mp * 7.0, 4);
  float para = ridged(mp * 21.0 + 3.0, 3);
  vec3 base = mix(uBaseA, uBaseB, step(0.7, para));
  vec3 lit = base * (uAmbient + uKeyCol * max(0.0, dot(n, normalize(uKeyDir))) * (0.6 + 0.4 * host));
  lit += uFractureCol * smoothstep(0.75, 0.9, para) * 0.6;
  return vec4(lit, 1.0);
}
`;

export function materialSource(id: number): string {
  switch (id) {
    case MaterialId.Crystal:
      return MAT_CRYSTAL;
    case MaterialId.Gas:
      return MAT_GAS;
    case MaterialId.Swarm:
      return MAT_SWARM;
    case MaterialId.Mycelium:
      return MAT_MYCELIUM;
    case MaterialId.Parasite:
      return MAT_PARASITE;
    case MaterialId.Chitin:
    default:
      return MAT_CHITIN;
  }
}

/** Czy materiał wymaga mieszania alfa (zaślepki gazu i roju wymagają). */
export function materialNeedsBlend(id: number): boolean {
  return id === MaterialId.Gas || id === MaterialId.Swarm || id === MaterialId.Mycelium;
}

/**
 * Czy materiał czyta BUFOR TŁA (`uRefract`). Od tego zależy, czy `Pipeline`
 * w ogóle rozbija klatkę na dwie fazy i płaci za odczep — a płacić ma tylko
 * ta obsada, w której ktoś przez ten bufor patrzy.
 */
export function materialNeedsRefraction(id: number): boolean {
  return id === MaterialId.Crystal;
}

export type MaterialPalette = {
  baseA: [number, number, number];
  baseB: [number, number, number];
  subsurface: [number, number, number];
  fracture: [number, number, number];
};

/**
 * Palety postaci. Reguła z 05-RENDER §1: postać jest JASNA (górne 60%
 * luminancji), świat jest ciemny. Kolor pęknięć nie jest cyjanem ani magentą —
 * te są zarezerwowane dla informacji mechanicznej (§1, §9).
 */
export const PALETTES: Record<number, MaterialPalette> = {
  [MaterialId.Chitin]: {
    baseA: [0.16, 0.15, 0.19],
    baseB: [0.82, 0.78, 0.7],
    subsurface: [0.62, 0.24, 0.14],
    fracture: [1.0, 0.55, 0.2],
  },
  [MaterialId.Crystal]: {
    baseA: [0.2, 0.26, 0.36],
    baseB: [0.86, 0.92, 1.0],
    subsurface: [0.35, 0.6, 0.9],
    fracture: [0.95, 0.85, 0.55],
  },
  [MaterialId.Gas]: {
    baseA: [0.2, 0.3, 0.28],
    baseB: [0.75, 0.9, 0.85],
    subsurface: [0.4, 0.8, 0.7],
    fracture: [0.9, 0.9, 0.6],
  },
  [MaterialId.Swarm]: {
    baseA: [0.18, 0.16, 0.12],
    baseB: [0.9, 0.8, 0.4],
    subsurface: [0.7, 0.5, 0.2],
    fracture: [1.0, 0.7, 0.3],
  },
  [MaterialId.Mycelium]: {
    baseA: [0.14, 0.18, 0.14],
    baseB: [0.78, 0.85, 0.7],
    subsurface: [0.5, 0.7, 0.4],
    fracture: [0.85, 0.95, 0.5],
  },
  [MaterialId.Parasite]: {
    baseA: [0.19, 0.14, 0.16],
    baseB: [0.8, 0.72, 0.72],
    subsurface: [0.7, 0.3, 0.35],
    fracture: [1.0, 0.4, 0.4],
  },
};
