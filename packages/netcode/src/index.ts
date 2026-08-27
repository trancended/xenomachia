// Publiczna powierzchnia `@xeno/netcode`.
//
// ==========================================================================
// DLACZEGO WYLICZANKA, A NIE `export *`
// ==========================================================================
// `export * from './session.ts'` wyciągnąłby na zewnątrz także to, co te moduły
// re-eksportują z `@xeno/proto` (np. `MsgType`) — i `@xeno/netcode` zacząłby
// być drugim, gorszym wejściem do kontraktu. Kontrakt ma jedno źródło prawdy
// i jest nim `@xeno/proto`; klient importuje typy ramek STAMTĄD. Tutaj wychodzi
// wyłącznie to, co ten pakiet sam wnosi: pętla sesji, rdzeń rollbacku,
// transporty i kodek nakładkowy.
//
// Konsekwencja praktyczna: dopisanie eksportu do modułu NIE poszerza API
// pakietu, dopóki nie dopiszesz go tutaj. To jest zamierzone.
//
// ==========================================================================
// CZEGO TU CELOWO NIE MA
// ==========================================================================
// `src/dev/toy-sim.ts` — poligon do testów mechanizmu rollbacku. Nie jest grą,
// nie ma FSM ani contentu i nie ma prawa trafić do paczki klienta. Testy
// sięgają po niego ścieżką względną i tak ma zostać.

// --- pętla sesji: to, z czym rozmawia klient ------------------------------
export {
  CONTENT_HASH_UNSET,
  HelloCheck,
  NetSession,
  SessionPhase,
  buildHello,
  checkHello,
  helloCheckToReason,
} from './session.ts';
export type { SessionOptions, SessionStats } from './session.ts';

// --- rdzeń rollbacku (przydatny osobno: replay, testy, tryb widza) --------
export { AdvanceResult, RollbackCore } from './rollback.ts';
export type { RollbackOptions, RollbackStats } from './rollback.ts';

// --- bufor wejść i predykcja ----------------------------------------------
export { INPUT_RING, InputBuffer, InputLog, InputOrigin } from './input-buffer.ts';
export type { InputBufferCounters, InputBufferOptions } from './input-buffer.ts';
export { predictNeutral, predictRepeatLast } from './prediction.ts';
export type { InputHistory, Predictor } from './prediction.ts';

// --- opóźnienie wejścia ----------------------------------------------------
export { DelayController, InputScheduler } from './delay.ts';
export type { DelayOptions, EmitFn, SchedulerCounters } from './delay.ts';

// --- checksumy i wykrywanie rozjazdu --------------------------------------
export { SyncTracker } from './sync.ts';
export type { ChecksumPoint, ChecksumSource, DesyncReport, SyncOptions, SyncStats } from './sync.ts';

// --- transport: interfejs + dwie implementacje -----------------------------
export { emptyTransportStats } from './transport.ts';
export type { MessageHandler, Transport, TransportStats } from './transport.ts';
export { LoopbackLink } from './transport/loopback.ts';
export type { LoopbackOptions } from './transport/loopback.ts';
export {
  MATCH_EVENT,
  PHX_VSN,
  RelayLink,
  RelayState,
  decodeBinary,
  defaultSocketFactory,
  encodeBinaryPush,
  requestMatchSlot,
  socketUrlFromHttp,
  systemTimers,
} from './transport/relay.ts';
export type {
  MatchRequest,
  MatchSlot,
  RelayOptions,
  RelayStats,
  SocketCloseInfo,
  SocketFactory,
  SocketLike,
  SocketMessage,
  TimerApi,
} from './transport/relay.ts';

// --- kodek nakładkowy na `proto` -------------------------------------------
// Same `encode*`/`decodeFrame` — surowe tabele pól zostają w `@xeno/proto`.
export {
  bytesToInputs,
  decodeFrame,
  encodeChecksum,
  encodeDesync,
  encodeHello,
  encodeMatchEnd,
  encodePing,
  encodePong,
  encodeSignal,
  encodeWelcome,
  inputsToBytes,
} from './wire-codec.ts';
export type {
  ChecksumFrame,
  DesyncFrame,
  HelloFrame,
  MatchEndFrame,
  NetMessage,
  PingFrame,
  PongFrame,
  SignalFrame,
  WelcomeFrame,
} from './wire-codec.ts';
