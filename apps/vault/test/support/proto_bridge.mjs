// Most do prawdziwego kodera z packages/proto — używany przez
// test/xenomachia/wire_node_parity_test.exs.
//
// Po co to istnieje: test parytetu czytający WIRE_FIELDS jako tekst sprawdza
// DEKLARACJĘ. Nie sprawdza, czy koder TS faktycznie układa bajty tak, jak ta
// deklaracja obiecuje. Te dwie rzeczy mogą się rozjechać (np. ktoś ręcznie
// „optymalizuje" encodeMessage). aa/docs/12-PHOENIX-KANALY-I-CZAS.md §3 mówi
// wprost: testy jednostkowe po obu stronach osobno tego nie złapią — muszą się
// spotkać na jednym ciągu bajtów.
//
// Import jest relatywny do TEGO pliku (import.meta.url), a nie do cwd procesu —
// ExUnit odpala node'a z katalogu apps/vault i bez tego ścieżka by nie trafiła.
// Ta pułapka jest opisana w aa/docs/12 §3.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const wire = await import(resolve(here, '../../../../packages/proto/src/wire.ts'));

const hex = (u8) => Buffer.from(u8).toString('hex');
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const toB64 = (u8) => Buffer.from(u8).toString('base64');

// Pola typu `bytes` przychodzą z Elixira jako {b64: "..."} — JSON nie ma binarek.
function materialize(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = v !== null && typeof v === 'object' && 'b64' in v ? fromB64(v.b64) : v;
  }
  return out;
}

function run(job) {
  switch (job.op) {
    case 'encode':
      return { hex: hex(wire.encodeMessage(job.type, materialize(job.fields))) };

    case 'encodeInput':
      return { hex: hex(wire.encodeInputFrame(job.startFrame, Uint16Array.from(job.inputs))) };

    case 'decode': {
      const got = wire.decodeMessage(fromB64(job.b64));
      if (got === null) return { decoded: null };
      const fields = {};
      for (const [k, v] of Object.entries(got.fields)) {
        fields[k] = v instanceof Uint8Array ? { b64: toB64(v) } : v;
      }
      return { decoded: { type: got.type, name: got.name, fields } };
    }

    case 'decodeInput': {
      const got = wire.decodeInputFrame(fromB64(job.b64));
      return {
        decoded: got === null ? null : { startFrame: got.startFrame, inputs: [...got.inputs] },
      };
    }

    case 'fnv1a':
      return { value: wire.fnv1a(fromB64(job.b64)) };

    // Zrzut tabeli kontraktu prosto z modułu — do porównania z tym, co z tego
    // samego pliku wyparsował regexpami wire_parity_test.exs. Jeśli te dwa
    // odczyty się różnią, to parser tekstowy kłamie i cały tamten test jest wart tyle,
    // co nic.
    case 'contract':
      return {
        wireFields: wire.WIRE_FIELDS,
        msgType: wire.MsgType,
        msgName: wire.MSG_NAME,
        matchEndReason: wire.MatchEndReason,
      };

    default:
      throw new Error(`nieznana operacja: ${job.op}`);
  }
}

const jobs = JSON.parse(process.argv[2]);
process.stdout.write(JSON.stringify(jobs.map(run)));
