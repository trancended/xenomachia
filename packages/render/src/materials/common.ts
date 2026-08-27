// Wspólne fragmenty GLSL dla shaderów gatunków (05-RENDER §3).
//
// Trzymamy je w jednym miejscu, bo każdy materiał potrzebuje tego samego szumu
// i tego samego modelu światła — różni się dopiero warstwą powierzchni. Tekst
// shadera jest sklejany raz, przy tworzeniu materiału, nigdy w pętli.

/** Szum wartościowy + fBm. Tani, deterministyczny, bez tekstur. */
export const GLSL_NOISE = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

// szum wartościowy z interpolacją smoothstep
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// fBm — liczba oktaw jest stałą kompilacji, żeby pętla się rozwinęła
float fbm(vec2 p, int oct) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    s += a * vnoise(p);
    p = p * 2.03 + vec2(17.0, 9.0);
    a *= 0.5;
  }
  return s;
}

// grzbietowy wariant — daje żyły i pęknięcia zamiast chmur
float ridged(vec2 p, int oct) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 8; i++) {
    if (i >= oct) break;
    float n = 1.0 - abs(vnoise(p) * 2.0 - 1.0);
    s += a * n * n;
    p = p * 2.11 + vec2(5.0, 31.0);
    a *= 0.5;
  }
  return s;
}
`;

/**
 * Model światła wspólny dla wszystkich gatunków. Normalna wynika Z GEOMETRII
 * KOŚCI (05-RENDER §6) — kończyna wygląda na walec, bo shader wie, że jest
 * walcem: `v` to współrzędna poprzeczna −1..1, więc n.z = sqrt(1 − v²).
 */
export const GLSL_LIGHTING = /* glsl */ `
// do 8 świateł punktowych: xy = pozycja w przestrzeni modelu, z = zasięg, w = moc
uniform vec4 uLights[8];
uniform vec3 uLightCol[8];
uniform int uLightCount;
uniform vec3 uKeyDir;      // kierunek światła kluczowego
uniform vec3 uKeyCol;
uniform vec3 uAmbient;
uniform vec3 uRimCol;
// Pas rim lightu leży WEWNĄTRZ sylwetki, nie na jej konturze: uRimInner to
// |v|, od którego pas się zaczyna. Na samym konturze wygasza go alfa krawędzi
// (skin.ts), więc rim narysowany dokładnie na krawędzi jest niewidoczny.
uniform float uRimInner;
// Kierunek światła obrysowego w przestrzeni modelu — dzięki niemu pas jest
// mocniejszy od strony, z której świeci, a nie równomierny po obu bokach.
uniform vec2 uRimDir;

vec3 accumLights(vec2 modelPos, vec3 n) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    if (i >= uLightCount) break;
    vec4 L = uLights[i];
    vec2 d = L.xy - modelPos;
    float dist = length(d);
    float att = max(0.0, 1.0 - dist / max(0.001, L.z));
    att *= att;
    vec3 ldir = normalize(vec3(d, 0.85));
    sum += uLightCol[i] * (att * L.w * max(0.0, dot(n, ldir)));
  }
  return sum;
}
`;
