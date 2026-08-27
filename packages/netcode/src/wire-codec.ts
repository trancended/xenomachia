// Cienka nakładka na koder z `@xeno/proto`.
//
// HISTORIA: ten plik miał wcześniej własny koder sterowany `WIRE_FIELDS`. Od
// 2026-08-13 `proto` eksportuje `encodeMessage`/`decodeMessage`, więc kodera tu
// NIE MA — zostały wyłącznie typy i tagowana unia, której potrzebuje `session.ts`
// do dispatchu. Powód jest ten sam, dla którego kodera w ogóle prosiliśmy o
// przeniesienie: test parytetu po stronie Elixira czyta `packages/proto/src/wire.ts`
// i musi porównywać się z JEDNYM źródłem prawdy. Dwie implementacje tej samej
// tabeli to dokładnie sytuacja z docs/03-PROTOKOL.md §1 — rozjazd kompiluje się
// po obu stronach i daje ciche złe dane.
//
// Jeśli kiedykolwiek pojawi się tu pętla po polach ramki, to znaczy, że ktoś
// właśnie odtworzył ten błąd.

import { MsgType, WIRE_FIELDS, encodeMessage, decodeMessage, decodeInputFrame } from '@xeno/proto';

type FieldSpec = readonly (readonly [string, string])[];
type ValueOf<T> = T extends 'bytes' ? Uint8Array : number;
type RecordOf<F extends FieldSpec> = { [E in F[number] as E[0]]: ValueOf<E[1]> };

export type HelloFrame = RecordOf<typeof WIRE_FIELDS.hello>;
export type WelcomeFrame = RecordOf<typeof WIRE_FIELDS.welcome>;
export type ChecksumFrame = RecordOf<typeof WIRE_FIELDS.checksum>;
export type DesyncFrame = RecordOf<typeof WIRE_FIELDS.desync>;
export type MatchEndFrame = RecordOf<typeof WIRE_FIELDS.match_end>;
export type PingFrame = RecordOf<typeof WIRE_FIELDS.ping>;
export type PongFrame = RecordOf<typeof WIRE_FIELDS.pong>;
export type SignalFrame = RecordOf<typeof WIRE_FIELDS.signal>;

type AnyRecord = Record<string, number | Uint8Array>;

// ---------------------------------------------------------------------------
// Kodery — wyłącznie nazwane opakowania `encodeMessage`, dla typowania w miejscu
// wywołania. Ramka INPUT nie ma tu opakowania: ma ogon zmiennej długości i jest
// jedyną w gorącej ścieżce, więc `session.ts` woła `encodeInputFrame` z `proto`
// wprost, bez warstwy pośredniej.
// ---------------------------------------------------------------------------

export const encodeHello = (f: HelloFrame): Uint8Array =>
  encodeMessage(MsgType.Hello, f as unknown as AnyRecord);
export const encodeWelcome = (f: WelcomeFrame): Uint8Array =>
  encodeMessage(MsgType.Welcome, f as unknown as AnyRecord);
export const encodeChecksum = (f: ChecksumFrame): Uint8Array =>
  encodeMessage(MsgType.Checksum, f as unknown as AnyRecord);
export const encodeDesync = (f: DesyncFrame): Uint8Array =>
  encodeMessage(MsgType.Desync, f as unknown as AnyRecord);
export const encodeMatchEnd = (f: MatchEndFrame): Uint8Array =>
  encodeMessage(MsgType.MatchEnd, f as unknown as AnyRecord);
export const encodePing = (f: PingFrame): Uint8Array =>
  encodeMessage(MsgType.Ping, f as unknown as AnyRecord);
export const encodePong = (f: PongFrame): Uint8Array =>
  encodeMessage(MsgType.Pong, f as unknown as AnyRecord);
export const encodeSignal = (f: SignalFrame): Uint8Array =>
  encodeMessage(MsgType.Signal, f as unknown as AnyRecord);

// ---------------------------------------------------------------------------
// Dekoder — tagowana unia, żeby `switch (msg.kind)` w session.ts był wyczerpujący.
// ---------------------------------------------------------------------------

export type NetMessage =
  | ({ kind: 'hello' } & HelloFrame)
  | ({ kind: 'welcome' } & WelcomeFrame)
  | { kind: 'input'; startFrame: number; inputs: Uint16Array }
  | ({ kind: 'checksum' } & ChecksumFrame)
  | ({ kind: 'desync' } & DesyncFrame)
  | ({ kind: 'match_end' } & MatchEndFrame)
  | ({ kind: 'ping' } & PingFrame)
  | ({ kind: 'pong' } & PongFrame)
  | ({ kind: 'signal' } & SignalFrame);

/** @returns null dla ramki nieznanej albo obciętej — wołający liczy porzucenia. */
export function decodeFrame(buf: Uint8Array): NetMessage | null {
  if (buf.byteLength < 1) return null;
  // INPUT idzie ręcznym dekoderem z `proto` — ogon zmiennej długości (count × u16)
  // nie mieści się w tabeli WIRE_FIELDS i koder generyczny go nie zna.
  if (buf[0] === MsgType.Input) {
    const f = decodeInputFrame(buf);
    return f === null ? null : { kind: 'input', startFrame: f.startFrame, inputs: f.inputs };
  }
  const m = decodeMessage(buf);
  if (m === null) return null;
  return { kind: m.name, ...m.fields } as unknown as NetMessage;
}

// ---------------------------------------------------------------------------
// Drobne konwersje
// ---------------------------------------------------------------------------

const TEXT_ENC = new TextEncoder();
const TEXT_DEC = new TextDecoder();

export const encodeText = (s: string): Uint8Array => TEXT_ENC.encode(s);
export const decodeText = (b: Uint8Array): string => TEXT_DEC.decode(b);

/** Strumień wejść → bajty LE (do zrzutu desyncu i do replaya). */
export function inputsToBytes(inputs: Uint16Array): Uint8Array {
  const out = new Uint8Array(inputs.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < inputs.length; i++) view.setUint16(i * 2, inputs[i]!, true);
  return out;
}

export function bytesToInputs(bytes: Uint8Array): Uint16Array {
  const n = bytes.byteLength >> 1;
  const out = new Uint16Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) out[i] = view.getUint16(i * 2, true);
  return out;
}
