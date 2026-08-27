// KONTRAKT — ramki sieciowe. docs/03-PROTOKOL.md §3.
//
// UWAGA DLA WĄTKU ELIXIROWEGO: `WIRE_FIELDS` poniżej jest czytane przez test
// parytetu po stronie apps/vault (test/xenomachia/wire_parity_test.exs).
// Kolejność pól JEST kontraktem — nowe pola dopisujemy WYŁĄCZNIE na końcu.
// Rozjazd kolejności nie daje błędu kompilacji po żadnej stronie; daje ciche
// złe dane. Tę lekcję kupiliśmy już trzy razy (aa/docs/03-PROTOKOL-KLIENT-SERWER.md).

export const MsgType = {
  Hello: 0x01,
  Welcome: 0x02,
  Input: 0x03,
  Checksum: 0x04,
  Desync: 0x05,
  MatchEnd: 0x06,
  Ping: 0x07,
  Pong: 0x08,
  Signal: 0x10,
} as const;
export type MsgType = (typeof MsgType)[keyof typeof MsgType];

/**
 * Kolejność i typy pól każdej ramki. Format wpisu: [nazwa, typ].
 * Typy: u8 | u16 | u32 | i32 | bytes (długość poprzedzona u16).
 */
export const WIRE_FIELDS = {
  hello: [
    ['wire_version', 'u16'],
    ['layout_version', 'u16'],
    ['sim_version', 'u16'],
    ['content_hash', 'u32'],
    ['room_code', 'bytes'],
  ],
  welcome: [
    ['player_index', 'u8'],
    ['seed', 'u32'],
    ['arena_id', 'u16'],
    ['char0', 'u16'],
    ['char1', 'u16'],
    ['input_delay', 'u8'],
  ],
  input: [
    ['start_frame', 'u32'],
    ['count', 'u8'],
    // po nagłówku: count × u16 — surowe wejścia, bez rozstrzygniętego SOCD
  ],
  checksum: [
    ['frame', 'u32'],
    ['fnv1a', 'u32'],
  ],
  desync: [
    ['frame', 'u32'],
    ['seed', 'u32'],
    ['inputs0', 'bytes'],
    ['inputs1', 'bytes'],
  ],
  match_end: [
    ['reason', 'u8'],
    ['wins0', 'u8'],
    ['wins1', 'u8'],
    ['frames', 'u32'],
  ],
  ping: [['stamp', 'u32']],
  pong: [['stamp', 'u32']],
  signal: [['payload', 'bytes']],
} as const;

export const MatchEndReason = {
  Normal: 0,
  Disconnect: 1,
  Desync: 2,
  Forfeit: 3,
  VersionMismatch: 4,
} as const;

// ---------------------------------------------------------------------------
// Kodowanie / dekodowanie ramki INPUT — jedyna ramka w gorącej ścieżce.
// 4 + 1 + 2·count bajtów. Przy count=8 to 21 B, czyli ~1.3 kB/s na gracza.
// Bez potwierdzeń i bez kolejkowania: redundancja zastępuje retransmisję.
// ---------------------------------------------------------------------------

export function encodeInputFrame(startFrame: number, inputs: Uint16Array): Uint8Array {
  const buf = new Uint8Array(1 + 4 + 1 + inputs.length * 2);
  const view = new DataView(buf.buffer);
  view.setUint8(0, MsgType.Input);
  view.setUint32(1, startFrame >>> 0, true);
  view.setUint8(5, inputs.length);
  for (let i = 0; i < inputs.length; i++) {
    view.setUint16(6 + i * 2, inputs[i]! & 0xffff, true);
  }
  return buf;
}

export type InputFrame = { startFrame: number; inputs: Uint16Array };

export function decodeInputFrame(buf: Uint8Array): InputFrame | null {
  if (buf.length < 6 || buf[0] !== MsgType.Input) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const startFrame = view.getUint32(1, true);
  const count = view.getUint8(5);
  if (buf.length < 6 + count * 2) return null;
  const inputs = new Uint16Array(count);
  for (let i = 0; i < count; i++) inputs[i] = view.getUint16(6 + i * 2, true);
  return { startFrame, inputs };
}

// ---------------------------------------------------------------------------
// Koder generyczny — sterowany tabelą WIRE_FIELDS.
//
// Dopisany 2026-08-13 na zgłoszenie wątku netcode: wcześniej `proto` dawało
// koder wyłącznie dla ramki INPUT, więc pozostałe osiem ramek każda strona
// kodowała u siebie. Dwie niezależne implementacje tej samej tabeli to dokładnie
// ta sytuacja, przed którą ostrzega docs/03-PROTOKOL.md §1 — rozjazd kompiluje
// się poprawnie po obu stronach i daje ciche złe dane.
//
// Ramka INPUT zostaje przy ręcznym koderze wyżej: ma ogon zmiennej długości
// (count × u16) i jest jedyną w gorącej ścieżce, więc jej koszt liczymy osobno.
// ---------------------------------------------------------------------------

export type WireValue = number | Uint8Array;
export type WireMessage = Record<string, WireValue>;

/** MsgType → klucz w WIRE_FIELDS. */
export const MSG_NAME: Record<number, keyof typeof WIRE_FIELDS> = {
  [MsgType.Hello]: 'hello',
  [MsgType.Welcome]: 'welcome',
  [MsgType.Input]: 'input',
  [MsgType.Checksum]: 'checksum',
  [MsgType.Desync]: 'desync',
  [MsgType.MatchEnd]: 'match_end',
  [MsgType.Ping]: 'ping',
  [MsgType.Pong]: 'pong',
  [MsgType.Signal]: 'signal',
};

const SIZE: Record<string, number> = { u8: 1, u16: 2, u32: 4, i32: 4 };

function asBytes(v: WireValue | undefined, field: string): Uint8Array {
  if (!(v instanceof Uint8Array)) throw new Error(`pole ${field}: oczekiwano Uint8Array`);
  return v;
}

function asNumber(v: WireValue | undefined, field: string): number {
  if (typeof v !== 'number') throw new Error(`pole ${field}: oczekiwano liczby`);
  return v;
}

export function encodeMessage(type: MsgType, fields: WireMessage): Uint8Array {
  const name = MSG_NAME[type];
  if (name === undefined) throw new Error(`nieznany typ ramki: ${type}`);
  const spec = WIRE_FIELDS[name];

  let size = 1;
  for (const [f, t] of spec) {
    size += t === 'bytes' ? 2 + asBytes(fields[f], f).length : (SIZE[t] ?? 0);
  }

  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  view.setUint8(0, type);
  let o = 1;
  for (const [f, t] of spec) {
    if (t === 'bytes') {
      const b = asBytes(fields[f], f);
      view.setUint16(o, b.length, true);
      buf.set(b, o + 2);
      o += 2 + b.length;
    } else {
      const n = asNumber(fields[f], f);
      if (t === 'u8') view.setUint8(o, n & 0xff);
      else if (t === 'u16') view.setUint16(o, n & 0xffff, true);
      else if (t === 'u32') view.setUint32(o, n >>> 0, true);
      else view.setInt32(o, n | 0, true);
      o += SIZE[t] ?? 0;
    }
  }
  return buf;
}

export type DecodedMessage = { type: MsgType; name: keyof typeof WIRE_FIELDS; fields: WireMessage };

/** Zwraca `null` przy obciętej albo nieznanej ramce — nigdy nie rzuca na danych z sieci. */
export function decodeMessage(buf: Uint8Array): DecodedMessage | null {
  if (buf.length < 1) return null;
  const type = buf[0] as MsgType;
  const name = MSG_NAME[type];
  if (name === undefined) return null;

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const fields: WireMessage = {};
  let o = 1;
  for (const [f, t] of WIRE_FIELDS[name]) {
    if (t === 'bytes') {
      if (o + 2 > buf.length) return null;
      const len = view.getUint16(o, true);
      if (o + 2 + len > buf.length) return null;
      fields[f] = buf.slice(o + 2, o + 2 + len);
      o += 2 + len;
    } else {
      const w = SIZE[t] ?? 0;
      if (o + w > buf.length) return null;
      if (t === 'u8') fields[f] = view.getUint8(o);
      else if (t === 'u16') fields[f] = view.getUint16(o, true);
      else if (t === 'u32') fields[f] = view.getUint32(o, true);
      else fields[f] = view.getInt32(o, true);
      o += w;
    }
  }
  return { type, name, fields };
}

// ---------------------------------------------------------------------------
// FNV-1a — checksum stanu i hash contentu. Ta sama funkcja po obu stronach
// drutu (Elixir ma jej odpowiednik w Xenomachia.Hash; parytet pilnuje test).
// ---------------------------------------------------------------------------

export function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
