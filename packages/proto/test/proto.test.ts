import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  InputBit,
  resolveSocd,
  toNumpad,
  expandMacros,
  isGrab,
  isBrace,
} from '../src/input.ts';
import {
  STATE_BYTES,
  STATE_WORDS,
  PLAYER_SIZE,
  P_SEG_FLAGS,
  playerBase,
  OFF_PROJECTILES,
  H_ARENA,
  H_ARENA_INDEX,
} from '../src/layout.ts';
import { MAX_SEGMENTS, MAX_PLAYERS } from '../src/constants.ts';
import {
  encodeInputFrame,
  decodeInputFrame,
  fnv1a,
  WIRE_FIELDS,
  MsgType,
  MSG_NAME,
  encodeMessage,
  decodeMessage,
} from '../src/wire.ts';
import {
  MV_DIRECTION,
  MOVE_RECORD_SIZE,
  MV_INVULN_START,
  MV_INVULN_END,
  MV_INVULN_KIND,
  MV_ARMOR_HITS,
  MV_ARMOR_START,
  MV_ARMOR_END,
  MV_ENV_SENSITIVE,
  CH_HURTBOX_OFF,
  CH_HURTBOX_COUNT,
  CH_PUSH_H,
  CHAR_RECORD_SIZE,
  charOffset,
  findCharIndex,
  segmentOffset,
  boneOffset,
  moveOffset,
  hitboxOffset,
  charHurtboxOffset,
  charHurtboxCount,
  arenaOffset,
  findArenaIndex,
  hazardOffset,
} from '../src/content-buffer.ts';

test('SOCD: przeciwne kierunki dają neutral, ostatnie wciśnięcie nie wygrywa', () => {
  assert.equal(resolveSocd(InputBit.Left | InputBit.Right) & 0xf, 0);
  assert.equal(resolveSocd(InputBit.Up | InputBit.Down) & 0xf, 0);
  // przyciski nietknięte
  assert.equal(resolveSocd(InputBit.Left | InputBit.Right | InputBit.H), InputBit.H);
});

test('numpad jest względny wobec facing', () => {
  assert.equal(toNumpad(InputBit.Right, 1), 6);
  assert.equal(toNumpad(InputBit.Right, -1), 4, 'to samo wejście, postać odwrócona');
  assert.equal(toNumpad(InputBit.Down | InputBit.Right, 1), 3);
  assert.equal(toNumpad(InputBit.Down | InputBit.Right, -1), 1);
  assert.equal(toNumpad(0, 1), 5);
  assert.equal(toNumpad(InputBit.Up | InputBit.Left, 1), 7);
});

test('makra rozwijają się na przyciski składowe', () => {
  const g = expandMacros(InputBit.Grab);
  assert.ok((g & InputBit.L) !== 0 && (g & InputBit.M) !== 0);
  const b = expandMacros(InputBit.Brace);
  assert.ok((b & InputBit.M) !== 0 && (b & InputBit.H) !== 0);
});

test('Grab/Brace wykrywane obiema drogami: makro i składowe', () => {
  assert.ok(isGrab(InputBit.Grab, 0), 'pad z makrem');
  assert.ok(isGrab(InputBit.L | InputBit.M, 0), 'klawiatura');
  assert.ok(!isGrab(InputBit.L | InputBit.M, InputBit.L | InputBit.M), 'trzymanie to nie wciśnięcie');
  assert.ok(isBrace(InputBit.M | InputBit.H, InputBit.M));
});

test('layout: bufor stanu mieści się w rozsądnym rozmiarze i nie ma kolizji bloków', () => {
  assert.equal(STATE_BYTES, STATE_WORDS * 4);
  assert.ok(STATE_BYTES < 8192, `stan ${STATE_BYTES} B — snapshot robimy 8× na klatkę`);
  // bloki graczy nie nachodzą na sekcję pocisków
  assert.ok(playerBase(MAX_PLAYERS - 1) + PLAYER_SIZE <= OFF_PROJECTILES);
  // ostatnie pole gracza mieści się w bloku
  assert.ok(P_SEG_FLAGS + MAX_SEGMENTS <= PLAYER_SIZE);
});

test('ramka INPUT: round-trip', () => {
  const inputs = new Uint16Array([1, 2, 4, 8, 16, 0, 0xffff, 513]);
  const enc = encodeInputFrame(12345, inputs);
  assert.equal(enc.length, 6 + 16, 'ramka INPUT ma 22 B przy 8 klatkach');
  const dec = decodeInputFrame(enc);
  assert.ok(dec);
  assert.equal(dec.startFrame, 12345);
  assert.deepEqual(Array.from(dec.inputs), Array.from(inputs));
});

test('decodeInputFrame odrzuca obcięte i obce ramki', () => {
  assert.equal(decodeInputFrame(new Uint8Array([0x99, 0, 0, 0, 0, 0])), null);
  const enc = encodeInputFrame(1, new Uint16Array([1, 2, 3]));
  assert.equal(decodeInputFrame(enc.subarray(0, 8)), null);
});

test('FNV-1a zgadza się z wartościami referencyjnymi', () => {
  const enc = new TextEncoder();
  assert.equal(fnv1a(enc.encode('')), 0x811c9dc5);
  assert.equal(fnv1a(enc.encode('a')), 0xe40c292c);
  assert.equal(fnv1a(enc.encode('foobar')), 0xbf9cf968);
});

test('WIRE_FIELDS: każde pole ma znany typ (kontrakt dla testu parytetu w Elixirze)', () => {
  const known = new Set(['u8', 'u16', 'u32', 'i32', 'bytes']);
  for (const [msg, fields] of Object.entries(WIRE_FIELDS)) {
    for (const [name, type] of fields) {
      assert.ok(known.has(type), `${msg}.${name} ma nieznany typ ${type}`);
    }
  }
});

// --- koder generyczny (dopisany 2026-08-13 na zgłoszenie wątku netcode) ---

test('encodeMessage/decodeMessage: round-trip dla ramek o polach stałych', () => {
  const enc = encodeMessage(MsgType.Checksum, { frame: 900, fnv1a: 0xdeadbeef });
  const dec = decodeMessage(enc);
  assert.ok(dec);
  assert.equal(dec.name, 'checksum');
  assert.equal(dec.fields.frame, 900);
  assert.equal(dec.fields.fnv1a, 0xdeadbeef);
});

test('encodeMessage: pole bytes ma prefiks długości i przeżywa round-trip', () => {
  const code = new TextEncoder().encode('RUK-42');
  const enc = encodeMessage(MsgType.Hello, {
    wire_version: 1,
    layout_version: 1,
    sim_version: 1,
    content_hash: 0x12345678,
    room_code: code,
  });
  const dec = decodeMessage(enc);
  assert.ok(dec);
  assert.deepEqual(Array.from(dec.fields.room_code as Uint8Array), Array.from(code));
  assert.equal(dec.fields.content_hash, 0x12345678);
});

test('decodeMessage nie rzuca na danych z sieci — zwraca null', () => {
  assert.equal(decodeMessage(new Uint8Array(0)), null, 'pusta ramka');
  assert.equal(decodeMessage(new Uint8Array([0x99])), null, 'nieznany typ');
  const enc = encodeMessage(MsgType.MatchEnd, { reason: 0, wins0: 2, wins1: 1, frames: 5000 });
  assert.equal(decodeMessage(enc.subarray(0, 4)), null, 'obcięta ramka');
});

test('MSG_NAME pokrywa każdy MsgType — inaczej ramka jest nieodkodowalna', () => {
  for (const [label, type] of Object.entries(MsgType)) {
    assert.ok(MSG_NAME[type] !== undefined, `${label} (${type}) nie ma wpisu w MSG_NAME`);
    assert.ok(WIRE_FIELDS[MSG_NAME[type]!] !== undefined, `${label} nie ma pól w WIRE_FIELDS`);
  }
});

test('MV_DIRECTION mieści się w rekordzie ruchu', () => {
  assert.ok(MV_DIRECTION < MOVE_RECORD_SIZE);
});

test('rekord ruchu mieści okna invuln/armor i maskę środowiskową', () => {
  for (const idx of [MV_DIRECTION, MV_INVULN_START, MV_INVULN_END, MV_INVULN_KIND,
                     MV_ARMOR_HITS, MV_ARMOR_START, MV_ARMOR_END, MV_ENV_SENSITIVE]) {
    assert.ok(idx < MOVE_RECORD_SIZE, `indeks ${idx} wychodzi poza rekord`);
  }
  // indeksy muszą być unikalne — nakładka to cicha utrata danych, nie błąd
  const all = [MV_DIRECTION, MV_INVULN_START, MV_INVULN_END, MV_INVULN_KIND,
               MV_ARMOR_HITS, MV_ARMOR_START, MV_ARMOR_END, MV_ENV_SENSITIVE];
  assert.equal(new Set(all).size, all.length, 'indeksy pól ruchu się nakładają');
});

test('rekord postaci ma jawny zestaw domyślnych hurtboxów', () => {
  // Bez tego combat.ts musi zgadywać segment trafienia po skutkach fraktury,
  // a wtedy Rend uszkadza nie tę część ciała, w którą trafiono.
  assert.ok(CH_HURTBOX_OFF < CHAR_RECORD_SIZE);
  assert.ok(CH_HURTBOX_COUNT < CHAR_RECORD_SIZE);
  assert.notEqual(CH_HURTBOX_OFF, CH_HURTBOX_COUNT);
  assert.ok(CH_PUSH_H < CH_HURTBOX_OFF, 'nowe pola muszą iść na KOŃCU rekordu');
});

test('H_ARENA_INDEX i alias H_ARENA wskazują to samo słowo', () => {
  // Alias istnieje wyłącznie po to, żeby nie łamać kodu, który już go używa.
  // Nazwa `H_ARENA` kłamie — pole trzyma INDEKS w buforze contentu, nie `arenaId`.
  assert.equal(H_ARENA, H_ARENA_INDEX);
});

test('helpery adresowania pokrywają wszystkie sekcje bufora contentu', () => {
  // Brak pary helperów zmusza wątki do liczenia offsetu z palca, a pomyłka
  // w arytmetyce adresowania nie daje błędu — daje odczyt sąsiedniego pola.
  for (const fn of [
    charOffset, findCharIndex, segmentOffset, boneOffset, moveOffset, hitboxOffset,
    charHurtboxOffset, charHurtboxCount, arenaOffset, findArenaIndex, hazardOffset,
  ]) {
    assert.equal(typeof fn, 'function');
  }
});
