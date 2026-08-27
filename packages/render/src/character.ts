// Aktor: szkielet + siatka + wybór pozy ze stanu symulacji.
//
// Podział odpowiedzialności z 05-RENDER §3, którego ten plik pilnuje:
//   hitbox jest z SYMULACJI · poza jest z CONTENTU · ruch wtórny jest z RENDERU.
// Trzy osobne rzeczy, jedna kolejność. Ten plik robi wyłącznie drugą i trzecią;
// pierwszej nawet nie dotyka.
//
// Wszystko, co aktor wie o stanie meczu, przechodzi przez `SimRead` — kontrakt
// z `proto/sim-api.ts`, implementowany przez `createRead()` w `packages/sim`.
// Ani jednego odczytu pola bufora wprost i ani jednej WŁASNEJ implementacji
// tego odczytu: druga implementacja rozjedzie się z `combat.ts` po cichu.

import { Container, type TextureSource } from 'pixi.js';
import {
  BN_PARENT,
  PlayerState,
  SegmentFlag,
  boneOffset,
  charOffset,
  findCharIndex,
  type SimRead,
  type SimState,
} from '@xeno/proto';
import {
  readSkeleton,
  loopFrame,
  samplePose,
  type PoseSample,
  type PoseTrack,
  type RigExtras,
  type Skeleton,
} from './rig.ts';
import { CharacterView } from './skin.ts';
import { PROFILES, fallbackProfile, restFromProfile, type RestAngles } from './rig-profiles.ts';
import { LOOPING_TRACKS, STATE_TRACKS, buildStanceTracks, contentTracks, type ContentPoseTrack } from './stance.ts';
import { Secondary } from './secondary.ts';
import { clamp, expApproach } from './math.ts';

/** Metadane postaci potrzebne renderowi — z `CharacterMeta` kompilatora contentu. */
export type CharacterSource = {
  id: number;
  name: string;
  /** nazwy kości w kolejności rekordów w buforze */
  bones: string[];
  poseTracks: ContentPoseTrack[];
};

export type ActorOptions = {
  rimColor?: [number, number, number];
  rimStrength?: number;
  /** siła warstwy ruchu wtórnego; 0 wyłącza ją całkowicie */
  secondaryStrength?: number;
  /**
   * Bufor tła dla refrakcji (`Pipeline.refraction`). Podaje go `view.ts` i tylko
   * wtedy, gdy materiał postaci go czyta — reszta obsady nie ma powodu za odczep
   * płacić.
   */
  refraction?: TextureSource;
  /**
   * PODGLĄD MATERIAŁU, którego nie ma jeszcze w rosterze — narzędzie do zrzutów,
   * nie mechanizm gry. Roster ma dziś dwie postacie i obie są z chityny, więc
   * shader kryształu (KHRYSOL), gazu (OKUL-VAR) i roju (NNIX) nie da się
   * zobaczyć inaczej niż podstawiając materiał pod istniejący rig.
   *
   * Nadpisuje `CH_MATERIAL` z contentu. Nie wolno tego wołać z gry: materiał
   * jest DANYMI postaci, a nie ustawieniem widoku.
   */
  debugMaterial?: number;
};

/** Stany, w których postać oddycha (05-RENDER §3 — „w stanach neutralnych"). */
const NEUTRAL_STATES = new Set<number>([
  PlayerState.Idle,
  PlayerState.WalkFwd,
  PlayerState.WalkBack,
  PlayerState.Crouch,
]);

/** Jak szybko gaśnie błysk trafienia w segment (1/s). */
const FLASH_DECAY = 9;

export class Actor {
  readonly view: CharacterView;
  readonly skel: Skeleton;
  readonly rest: RestAngles;
  readonly player: number;
  readonly name: string;
  /** Warstwa kosmetyczna: sprężyny, oddech, dryf (05-RENDER §3). */
  readonly secondary: Secondary;

  /** kąty próbkowane ze ścieżki — bufor, nie alokacja per klatka */
  private readonly sampled: Float32Array;
  private readonly rootOut: PoseSample = { rx: 0, ry: 0 };
  private readonly flash: Float32Array;
  private lastHitSeq = -1;
  private segCount = 0;

  constructor(content: Int32Array, src: CharacterSource, player: number, opts: ActorOptions = {}) {
    this.player = player;
    this.name = src.name;

    // Kolejność jest istotna: rest/attach trzeba znać ZANIM `readSkeleton`
    // policzy bind pose, bo z bind pose wypala się siatka.
    const profile = PROFILES[src.id] ?? fallbackProfile(src.bones);
    const parents = readParents(content, src);
    this.rest = restFromProfile(profile, src.bones, parents);

    const poses = {
      ...buildStanceTracks(this.rest),
      ...contentTracks(src.poseTracks, src.bones, this.rest),
    };

    const extras: RigExtras = {
      attach: this.rest.attach,
      rest: this.rest.local,
      boneNames: src.bones,
      poses,
      looping: [...LOOPING_TRACKS],
      stateTracks: STATE_TRACKS,
      moveTracks: src.poseTracks.map((t) => t.name),
    };

    this.skel = readSkeleton(content, src.id, extras);
    if (opts.debugMaterial !== undefined) this.skel.material = opts.debugMaterial;
    this.sampled = new Float32Array(this.skel.count);
    this.flash = new Float32Array(8);

    const viewOpts: ConstructorParameters<typeof CharacterView>[1] = { boneNames: src.bones };
    if (opts.rimColor !== undefined) viewOpts.rimColor = opts.rimColor;
    if (opts.rimStrength !== undefined) viewOpts.rimStrength = opts.rimStrength;
    if (opts.refraction !== undefined) viewOpts.refraction = opts.refraction;
    this.view = new CharacterView(this.skel, viewOpts);

    const secOpts: ConstructorParameters<typeof Secondary>[1] = {
      // Polityka oddechu mieszka w `secondary.ts` — tu idą same NAZWY.
      // Do 2026-08-25 wagi liczył ten plik, czyli plik ciągnący pixi.js,
      // przez co reguła „nogi nie oddychają" nie miała jak mieć testu.
      boneNames: src.bones,
    };
    if (opts.secondaryStrength !== undefined) secOpts.strength = opts.secondaryStrength;
    this.secondary = new Secondary(this.skel, secOpts);
  }

  /** Wektor środowiska areny — steruje opadaniem kończyn (G) i dryfem (ρ). */
  setEnv(G: number, rho: number): void {
    this.secondary.setEnv(G, rho);
  }

  addTo(layer: Container): void {
    layer.addChild(this.view.mesh);
  }

  /**
   * Jedna klatka renderowania. `alpha` to ułamek klatki symulacji (interpolacja
   * jest KOSMETYCZNA — 01-ARCHITEKTURA §5 — więc może iść w renderze).
   */
  update(read: SimRead, s: SimState, dt: number, alpha: number, time: number): void {
    const p = this.player;
    const state = read.playerState(s, p);
    const track = this.trackFor(read, s, p, state);
    const frame = this.frameFor(read, s, p, state, alpha);

    if (track !== undefined) {
      const f = track.loop ? loopFrame(track, frame) : frame;
      samplePose(track, f, this.sampled, this.rootOut);
      this.view.local.set(this.sampled);
    } else {
      for (let i = 0; i < this.skel.count; i++) this.view.local[i] = this.rest.local[i] ?? 0;
      this.rootOut.rx = 0;
      this.rootOut.ry = 0;
    }

    // Pozycja postaci jest ze STANU; offset roota z pozy jest kosmetyczny
    // i dokładany po odbiciu facing, żeby wypad szedł w stronę patrzenia.
    const pos = read.playerPos(s, p);
    const facing = read.playerFacing(s, p);

    // Ruch wtórny NA WIERZCHU pozy. Momenty liczą się z kierunków kości
    // z POPRZEDNIEJ klatki (`view.xf` jeszcze nieprzeliczone) — dla warstwy
    // kosmetycznej opóźnienie o klatkę jest niewidoczne, a oszczędza drugie
    // przejście kinematyki.
    const vel = read.playerVel(s, p);
    const vit = read.playerVit(s, p);
    this.secondary.step(dt, {
      xf: this.view.xf,
      velX: vel.x,
      velY: vel.y,
      facing,
      vitFrac: vit.cur / vit.max,
      neutral: NEUTRAL_STATES.has(state),
      time,
    });
    this.secondary.applyTo(this.view.local);

    this.view.applyBones(this.rootOut.rx, -this.skel.hipHeight + this.rootOut.ry);
    this.view.setPosition(pos.x, pos.y, facing);
    this.view.setTime(time);

    this.updateSegments(read, s, p, dt);
    this.updateInvuln(read, s, p);
  }

  /** Ile jest segmentów morfologii — potrzebne overlayowi i błyskom. */
  get segments(): number {
    return this.segCount;
  }

  /** Zerowanie warstw kosmetycznych — start rundy albo rollback. */
  reset(): void {
    this.secondary.reset();
    this.flash.fill(0);
    this.lastHitSeq = -1;
    this.segCount = 0;
  }

  private trackFor(read: SimRead, s: SimState, p: number, state: number): PoseTrack | undefined {
    if (state === PlayerState.Attack) {
      const mv = read.playerMove(s, p);
      const ti = read.poseTrackOfMove(s, p, mv.id);
      const name = ti >= 0 ? this.skel.moveTracks[ti] : undefined;
      if (name !== undefined) {
        const t = this.skel.tracks.get(name);
        if (t !== undefined) return t;
      }
    }
    const stateName = this.skel.stateTracks[state];
    return stateName === undefined ? undefined : this.skel.tracks.get(stateName);
  }

  /**
   * Klatka wewnątrz ścieżki. Dla ataku liczy się klatka RUCHU (bo ścieżka jest
   * zsynchronizowana ze startupem/active/recovery z contentu), dla reszty —
   * klatka stanu.
   */
  private frameFor(read: SimRead, s: SimState, p: number, state: number, alpha: number): number {
    if (state === PlayerState.Attack) {
      const mv = read.playerMove(s, p);
      if (mv.id >= 0) return mv.frame + alpha;
    }
    return read.playerStateFrame(s, p) + alpha;
  }

  /**
   * Integrity segmentów → uniform shadera (pęknięcia) + błysk trafienia.
   * Fraktura segmentu to ZMIANA UNIFORMU, nie zmiana geometrii (05-RENDER §3).
   */
  private updateSegments(read: SimRead, s: SimState, p: number, dt: number): void {
    // Liczba segmentów idzie ze STANU, nie z cache'u przy pierwszym wywołaniu:
    // `segmentCount(s, p)` dostało argument `SimState` właśnie po to, żeby
    // odczyt nie musiał pamiętać, która postać gra na slocie `p`.
    if (this.segCount === 0) this.segCount = Math.min(8, read.segmentCount(s, p));

    const seq = read.hitsparkSeq(s);
    const hitSeg = read.lastHitSegment(s, p);
    if (seq !== this.lastHitSeq) {
      this.lastHitSeq = seq;
      if (hitSeg >= 0 && hitSeg < this.flash.length) this.flash[hitSeg] = 1;
    }

    for (let seg = 0; seg < this.segCount; seg++) {
      const cur = this.flash[seg] ?? 0;
      const next = cur > 0.001 ? expApproach(cur, 0, FLASH_DECAY, dt) : 0;
      this.flash[seg] = next;

      const maxInteg = Math.max(1, read.segmentIntegrityMax(s, p, seg));
      const integ = clamp(read.segmentIntegrity(s, p, seg) / maxInteg, 0, 1);
      const flags = read.segmentFlags(s, p, seg);
      // segment sfrakturowany świeci pęknięciami nawet przy dodatniej Integrity
      const shown = (flags & SegmentFlag.Fractured) !== 0 ? Math.min(integ, 0.12) : integ;
      this.view.setSegment(seg, shown, next);
    }
  }

  /**
   * Okna nietykalności: cyjan, bo to informacja MECHANICZNA (05-RENDER §1, §9).
   * Wartość jest z symulacji (`P_INVULN`), nie z zegara renderu — inaczej
   * obwódka kłamałaby o tym, kiedy cios przechodzi.
   */
  private updateInvuln(read: SimRead, s: SimState, p: number): void {
    this.view.setInvuln(read.playerInvuln(s, p) !== 0 ? 1 : 0);
  }
}


/**
 * Rodzice kości z bufora contentu. Potrzebni ZANIM powstanie `Skeleton`, bo
 * kąt spoczynkowy jest autorowany w przestrzeni świata i zamiana na lokalny
 * wymaga znajomości rodzica (rig-profiles.ts).
 */
function readParents(content: Int32Array, src: CharacterSource): Int32Array {
  const ci = findCharIndex(content, src.id);
  const charOff = charOffset(content, Math.max(0, ci));
  const out = new Int32Array(src.bones.length);
  for (let i = 0; i < out.length; i++) {
    out[i] = content[boneOffset(content, charOff, i) + BN_PARENT] ?? -1;
  }
  return out;
}
