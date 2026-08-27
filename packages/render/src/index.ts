// packages/render — wejście publiczne.
//
// Render CZYTA stan symulacji i nie zapisuje w nim ani jednego bajtu
// (01-ARCHITEKTURA §2).
//
// GŁÓWNE WEJŚCIE TO `createView()`. Buduje widok nad ISTNIEJĄCYM `SimState`
// i ma jedną metodę klatki: `draw(state, alpha)`. Nie tworzy symulacji, nie
// prowadzi pętli i nie zna zegara ściennego — właścicielem stanu jest ten,
// kto woła. Reszta eksportów to elementy składowe dla poligonu i testów.
//
// ODCZYT IDZIE PRZEZ `SimRead` Z `@xeno/sim` (`createRead()`). Do 2026-08-24
// ten pakiet miał WŁASNĄ implementację odczytu (`src/read.ts`) z czternastoma
// metodami spoza kontraktu — czyli drugi kod czytający ten sam bufor, w tym
// własne, syntetyczne hurtboxy. Kontrakt został rozszerzony, implementacja
// usunięta. Dwie implementacje czytania jednego bufora rozjeżdżają się po
// cichu, bo overlay wygląda tak samo, kiedy kłamie.

export { Pipeline, LAYERS, WORLD_VIEW_HEIGHT, type LayerName, type PipelineOptions, type RenderStats } from './pipeline.ts';
export { Background, type EnvVector } from './background.ts';
export { Floor, type FloorOptions } from './floor.ts';
export { Camera, type CameraOptions } from './camera.ts';
export { Feel, type FeelState } from './feel.ts';
export { Actor, type ActorOptions, type CharacterSource } from './character.ts';
export { CharacterView, buildSkinGeometry, type SkinOptions, type SkinGeometry } from './skin.ts';
export { buildSkinArrays, segmentsFor, type SkinArrays } from './skin-build.ts';
export { createView, type View, type ViewContent, type ViewOptions } from './view.ts';

// Powierzchnia odczytu — REEKSPORT, nie druga implementacja.
export { createRead, createBoxList } from '@xeno/sim';
export { BoxKind, type BoxList, type SimRead, type SimState } from '@xeno/proto';

export { Lights, MAX_LIGHTS, type LightsOptions } from './lights.ts';
export { Particles, ParticleKind, type ParticleKindId, type ParticlesOptions } from './particles.ts';
export { DebugOverlay } from './debug-overlay.ts';
export {
  PostStack,
  PostStage,
  POST_ALL,
  POST_REDUCED,
  GRADE_PALETTES,
  type GradePalette,
  type PostOptions,
} from './post/index.ts';
export {
  Secondary,
  chainLag,
  MAX_OFFSET_Q12,
  DRIFT_RHO,
  type SecondaryOptions,
  type SecondaryFrame,
} from './secondary.ts';

export {
  MAX_BONES,
  readSkeleton,
  compilePoseTrack,
  samplePose,
  loopFrame,
  computeBones,
  boneTip,
  invApply,
  type Skeleton,
  type RigExtras,
  type PoseKeySrc,
  type PoseTrack,
  type PoseSample,
} from './rig.ts';

export {
  PROFILES,
  PROFILE_TZAR_EKH,
  PROFILE_VOR_KAL,
  fallbackProfile,
  restFromProfile,
  type BoneProfile,
  type BoneRole,
  type RigProfile,
  type RestAngles,
} from './rig-profiles.ts';

export {
  LOOPING_TRACKS,
  STATE_TRACKS,
  buildStanceTracks,
  contentTracks,
  type ContentPoseTrack,
} from './stance.ts';

export {
  materialSource,
  materialNeedsBlend,
  PALETTES,
  type MaterialPalette,
} from './materials/index.ts';

export * from './math.ts';
