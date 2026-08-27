// Surowy klient WebSocket do weryfikacji end-to-end serwera na :4003.
//
// Celowo BEZ biblioteki `phoenix` i bez żadnej zależności — dokładnie tak, jak
// robi to `packages/netcode/src/transport/relay.ts`. Testy kanałowe Phoenixa
// omijają transport, więc to jest jedyne miejsce, w którym sprawdza się
// naprawdę: uścisk dłoni HTTP, negocjację serializatora, ramkowanie binarne
// i deklarację `socket "/socket"` w Endpoincie.
//
// Wypisuje na stdout jeden obiekt JSON z transkryptem. Bajty są w hex, żeby
// asercje po stronie Elixira były na bajtach, a nie na intencjach.

const BASE = process.env.XNM_BASE ?? "http://127.0.0.1:4003";
const WS_URL = BASE.replace(/^http/, "ws") + "/socket/websocket";

// --- serializator V2 Phoenixa, ręcznie ------------------------------------
//
// UWAGA na asymetrię: ramka binarna KLIENT→SERWER ma cztery bajty długości
// (join_ref, ref, topic, event), a ramka SERWER→KLIENT typu push ma tylko trzy
// (join_ref, topic, event) — serwer NIE odsyła `ref`. Pomylenie tych dwóch
// układów daje przesunięcie o jeden bajt, czyli ładunek zaczynający się od
// ostatniego bajtu nazwy zdarzenia. Objawia się „dziwnymi" wartościami wejść,
// nie błędem.

const KIND_PUSH = 0;
const KIND_REPLY = 1;
const KIND_BROADCAST = 2;

const enc = new TextEncoder();

function encodeBinaryPush({ joinRef, ref, topic, event, data }) {
  const j = enc.encode(joinRef);
  const r = enc.encode(ref);
  const t = enc.encode(topic);
  const e = enc.encode(event);

  const out = new Uint8Array(5 + j.length + r.length + t.length + e.length + data.length);
  let o = 0;
  out[o++] = KIND_PUSH;
  out[o++] = j.length;
  out[o++] = r.length;
  out[o++] = t.length;
  out[o++] = e.length;
  out.set(j, o); o += j.length;
  out.set(r, o); o += r.length;
  out.set(t, o); o += t.length;
  out.set(e, o); o += e.length;
  out.set(data, o);
  return out;
}

function decodeBinary(buf) {
  const b = new Uint8Array(buf);
  const kind = b[0];
  const dec = new TextDecoder();

  if (kind === KIND_PUSH) {
    const joinRefSize = b[1], topicSize = b[2], eventSize = b[3];
    let o = 4;
    const joinRef = dec.decode(b.subarray(o, o + joinRefSize)); o += joinRefSize;
    const topic = dec.decode(b.subarray(o, o + topicSize)); o += topicSize;
    const event = dec.decode(b.subarray(o, o + eventSize)); o += eventSize;
    return { kind: "push", joinRef, topic, event, data: b.subarray(o) };
  }

  if (kind === KIND_REPLY) {
    const joinRefSize = b[1], refSize = b[2], topicSize = b[3], statusSize = b[4];
    let o = 5;
    const joinRef = dec.decode(b.subarray(o, o + joinRefSize)); o += joinRefSize;
    const ref = dec.decode(b.subarray(o, o + refSize)); o += refSize;
    const topic = dec.decode(b.subarray(o, o + topicSize)); o += topicSize;
    const status = dec.decode(b.subarray(o, o + statusSize)); o += statusSize;
    return { kind: "reply", joinRef, ref, topic, status, data: b.subarray(o) };
  }

  if (kind === KIND_BROADCAST) {
    const topicSize = b[1], eventSize = b[2];
    let o = 3;
    const topic = dec.decode(b.subarray(o, o + topicSize)); o += topicSize;
    const event = dec.decode(b.subarray(o, o + eventSize)); o += eventSize;
    return { kind: "broadcast", topic, event, data: b.subarray(o) };
  }

  return { kind: "unknown:" + kind, data: b };
}

const hex = (u8) => Buffer.from(u8).toString("hex");

// --- kodery ramek gry (niezależne od packages/proto, celowo) ---------------
// Ta ramka jest tu złożona ręcznie z docs/03-PROTOKOL.md §3, żeby test nie
// dowodził zgodności kodera z samym sobą.

function inputFrame(startFrame, inputs) {
  const out = new Uint8Array(1 + 4 + 1 + inputs.length * 2);
  const dv = new DataView(out.buffer);
  out[0] = 0x03;
  dv.setUint32(1, startFrame, true);
  out[5] = inputs.length;
  inputs.forEach((v, i) => dv.setUint16(6 + i * 2, v, true));
  return out;
}

function pingFrame(stamp) {
  const out = new Uint8Array(5);
  new DataView(out.buffer).setUint32(1, stamp, true);
  out[0] = 0x07;
  return out;
}

// --- klient ----------------------------------------------------------------

class Client {
  constructor(name, vsn = "2.0.0") {
    this.name = name;
    this.vsn = vsn;
    this.inbox = [];
    this.waiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = `${WS_URL}?vsn=${this.vsn}`;
      this.ws = new WebSocket(url);
      this.ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => reject(new Error("timeout uścisku dłoni")), 5000);

      this.ws.onopen = () => { clearTimeout(timer); resolve(); };
      this.ws.onerror = (e) => { clearTimeout(timer); reject(new Error("blad ws: " + (e.message ?? e.type))); };
      this.ws.onclose = (e) => { this.closed = { code: e.code, reason: e.reason }; };
      this.ws.onmessage = (ev) => {
        const msg = typeof ev.data === "string"
          ? { kind: "text", json: JSON.parse(ev.data) }
          : decodeBinary(ev.data);
        this.inbox.push(msg);
        const w = this.waiters.shift();
        if (w) w();
      };
    });
  }

  // Czeka na pierwszą wiadomość spełniającą predykat; zużywa ją ze skrzynki.
  async take(pred, label, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(i, 1)[0];
      if (Date.now() > deadline) {
        throw new Error(`${this.name}: brak wiadomosci "${label}"; skrzynka: ${JSON.stringify(this.inbox.map(summarize))}`);
      }
      await new Promise((r) => { this.waiters.push(r); setTimeout(r, 50); });
    }
  }

  join(topic, payload, joinRef = "1") {
    this.joinRef = joinRef;
    this.topic = topic;
    this.ws.send(JSON.stringify([joinRef, joinRef, topic, "phx_join", payload]));
  }

  sendBinary(data, ref) {
    this.ws.send(encodeBinaryPush({
      joinRef: this.joinRef, ref, topic: this.topic, event: "f", data,
    }));
  }

  close() { try { this.ws.close(); } catch {} }
}

function summarize(m) {
  if (m.kind === "text") return { kind: "text", json: m.json };
  return { kind: m.kind, event: m.event, status: m.status, data: hex(m.data ?? new Uint8Array()) };
}

// --- przebieg --------------------------------------------------------------

const result = { steps: [], ok: false };
const step = (name, extra = {}) => result.steps.push({ name, ...extra });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const postJSON = async (path, body) =>
  (await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })).json();

// Świeży mecz z dwoma tokenami — każdy scenariusz dostaje własny, żeby limit
// tempa z jednego nie zatruwał kubełka w następnym.
async function newMatch(opts = {}) {
  const created = await postJSON("/api/match", opts);
  const joined = await postJSON("/api/match", { code: created.code });
  return { code: created.code, topic: created.topic, t0: created.token, t1: joined.token };
}

const VERSIONS = { wire_version: 1, layout_version: 1, sim_version: 1, content_hash: 0 };

// Dołącza klienta i zwraca [klient, odpowiedź phx_reply, ramka WELCOME].
async function joinedClient(name, topic, token, joinRef = "1") {
  const c = new Client(name);
  await c.connect();
  c.join(topic, { token, ...VERSIONS }, joinRef);
  const reply = await c.take((m) => m.kind === "text" && m.json[3] === "phx_reply", `phx_reply ${name}`);
  if (reply.json[4].status !== "ok") {
    throw new Error(`${name}: join odrzucony: ${JSON.stringify(reply.json[4].response)}`);
  }
  const welcome = await c.take((m) => m.kind === "push" && m.event === "f", `WELCOME ${name}`);
  return [c, reply, welcome];
}

try {
  // 1. REST wydaje kod pokoju i dwa tokeny.
  const created = await (await fetch(`${BASE}/api/match`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seed: 123456, arena_id: 3, char0: 1, char1: 2 }),
  })).json();

  const joined = await (await fetch(`${BASE}/api/match`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: created.code }),
  })).json();

  step("rest_match", { code: created.code, socket: created.socket, topic: created.topic,
                       index0: created.player_index, index1: joined.player_index });

  const topic = created.topic;
  const versions = { wire_version: 1, layout_version: 1, sim_version: 1, content_hash: 0 };

  // 2. Uścisk dłoni WebSocket — prawdziwy, po HTTP, na prawdziwym porcie.
  const a = new Client("A");
  await a.connect();
  step("ws_open_a", { url: `${WS_URL}?vsn=2.0.0` });

  // 3. phx_join tekstowym JSON-em, ręcznie.
  a.join(topic, { token: created.token, ...versions });
  const replyA = await a.take((m) => m.kind === "text" && m.json[3] === "phx_reply", "phx_reply A");
  step("phx_join_a", { status: replyA.json[4].status, response: replyA.json[4].response });

  // 4. WELCOME przychodzi jako binarna ramka push.
  const welcome = await a.take((m) => m.kind === "push" && m.event === "f", "WELCOME A");
  step("welcome_a", {
    kind: welcome.kind, event: welcome.event, topic: welcome.topic,
    bytes: hex(welcome.data), len: welcome.data.length, type_byte: welcome.data[0],
  });

  // 5. Drugi gracz.
  const b = new Client("B");
  await b.connect();
  b.join(topic, { token: joined.token, ...versions }, "7");
  const replyB = await b.take((m) => m.kind === "text" && m.json[3] === "phx_reply", "phx_reply B");
  const welcomeB = await b.take((m) => m.kind === "push" && m.event === "f", "WELCOME B");
  step("phx_join_b", {
    status: replyB.json[4].status, response: replyB.json[4].response,
    welcome_bytes: hex(welcomeB.data),
  });

  // 6. INPUT z A do B — bajt w bajt.
  const input = inputFrame(100, [1, 2, 3, 4, 5, 6, 7, 8]);
  a.sendBinary(input, "2");
  const relayed = await b.take((m) => m.kind === "push" && m.event === "f", "INPUT u B");
  step("input_a_to_b", {
    sent: hex(input), sent_len: input.length,
    received: hex(relayed.data), received_len: relayed.data.length,
    identical: hex(input) === hex(relayed.data),
  });

  // 7. INPUT z B do A — drugi kierunek.
  const input2 = inputFrame(200, [0xbeef, 0x0102]);
  b.sendBinary(input2, "3");
  const relayed2 = await a.take((m) => m.kind === "push" && m.event === "f", "INPUT u A");
  step("input_b_to_a", {
    sent: hex(input2), received: hex(relayed2.data),
    identical: hex(input2) === hex(relayed2.data),
  });

  // 8. PING → PONG, znacznik nietknięty.
  a.sendBinary(pingFrame(0x0badf00d), "4");
  const pong = await a.take((m) => m.kind === "push" && m.event === "f", "PONG u A");
  step("ping_pong", {
    sent: hex(pingFrame(0x0badf00d)), received: hex(pong.data),
    type_byte: pong.data[0],
  });

  // 9. Metryczka meczu przez REST po ruchu na kanale.
  const info = await (await fetch(`${BASE}/api/match/${created.code}`)).json();
  step("rest_info", { status: info.status, players: info.players, frames: info.frames });

  a.close();
  b.close();

  // 10. Odmowy dołączenia. Rozjazd wersji i zły token to `phx_reply` ze statusem
  //     "error" — gniazdo ZOSTAJE otwarte, nie ma zamknięcia z kodem. Klient musi
  //     to czytać z odpowiedzi, a nie z `onclose`.
  {
    const mt = await newMatch({ seed: 7, arena_id: 1 });

    const bad = new Client("bad-token");
    await bad.connect();
    bad.join(mt.topic, { token: "nie-ten-token", ...VERSIONS });
    const r1 = await bad.take((m) => m.kind === "text" && m.json[3] === "phx_reply", "reply bad token");
    await sleep(200);
    step("join_bad_token", {
      status: r1.json[4].status, response: r1.json[4].response,
      socket_still_open: bad.ws.readyState === 1, closed: bad.closed ?? null,
    });
    bad.close();

    const ver = new Client("bad-version");
    await ver.connect();
    ver.join(mt.topic, { token: mt.t0, ...VERSIONS, sim_version: 999 });
    const r2 = await ver.take((m) => m.kind === "text" && m.json[3] === "phx_reply", "reply bad version");
    await sleep(200);
    step("join_version_mismatch", {
      status: r2.json[4].status, response: r2.json[4].response,
      socket_still_open: ver.ws.readyState === 1,
    });
    ver.close();

    const badCode = new Client("bad-code");
    await badCode.connect();
    badCode.join("match:zzz", { token: mt.t0, ...VERSIONS });
    const r3 = await badCode.take((m) => m.kind === "text" && m.json[3] === "phx_reply", "reply bad code");
    step("join_bad_code", { status: r3.json[4].status, response: r3.json[4].response });
    badCode.close();
  }

  // 11. Limit tempa: 90 ramek/s, kubełek żetonów o pojemności 90. Zalewamy 200
  //     ramkami bez przerwy i sprawdzamy, że serwer DŁAWI (zdarzenie "throttled"
  //     + ramki nie docierają), a NIE rozłącza — jitter nie ma karać gracza.
  {
    const m = await newMatch({ seed: 11, arena_id: 2 });
    const [ra] = await joinedClient("rate-A", m.topic, m.t0, "1");
    const [rb] = await joinedClient("rate-B", m.topic, m.t1, "2");

    const FLOOD = 200;
    for (let i = 0; i < FLOOD; i++) ra.sendBinary(inputFrame(i, [i & 0xffff]), String(100 + i));

    const throttled = await ra.take(
      (x) => x.kind === "text" && x.json[3] === "throttled", "zdarzenie throttled");

    // Czekamy na ciszę: liczymy, aż skrzynka B przestanie rosnąć.
    let prev = -1;
    for (let i = 0; i < 20 && prev !== rb.inbox.length; i++) {
      prev = rb.inbox.length;
      await sleep(150);
    }
    const delivered = rb.inbox.filter((x) => x.kind === "push" && x.event === "f").length;

    step("rate_limit", {
      sent: FLOOD,
      delivered_to_peer: delivered,
      throttled_payload: throttled.json[4],
      dropped_reported: throttled.json[4].dropped,
      limit_reported: throttled.json[4].limit,
      sender_socket_open: ra.ws.readyState === 1,
      sender_closed: ra.closed ?? null,
      // Kontrakt: dławienie odrzuca ramki, nie zrywa połączenia.
      enforced: delivered < FLOOD && ra.ws.readyState === 1,
    });

    ra.close();
    rb.close();
  }

  // 12. Powrót w oknie 30 s. Ten sam token wchodzi drugi raz na ten sam slot —
  //     to jest mechanizm wznowienia. Mecz NIE kończy się w oknie łaski.
  {
    const m = await newMatch({ seed: 12, arena_id: 0 });
    const [ca, , welcome1] = await joinedClient("resume-A", m.topic, m.t0, "1");
    const [cb] = await joinedClient("resume-B", m.topic, m.t1, "2");

    ca.close();
    await sleep(1500);

    const endedEarly = cb.inbox.some(
      (x) => x.kind === "push" && x.event === "f" && x.data[0] === 0x06);
    const infoDuring = await (await fetch(`${BASE}/api/match/${m.code}`)).json();

    // Powrót tym samym tokenem, nowe gniazdo.
    const [ca2, reply2, welcome2] = await joinedClient("resume-A2", m.topic, m.t0, "9");

    // Mecz żyje: ramka od wznowionego gracza dociera do przeciwnika.
    const probe = inputFrame(500, [0x1234]);
    ca2.sendBinary(probe, "20");
    const got = await cb.take((x) => x.kind === "push" && x.event === "f", "INPUT po wznowieniu");

    step("reconnect_within_grace", {
      match_end_during_grace: endedEarly,
      status_during_grace: infoDuring.status,
      players_during_grace: infoDuring.players,
      rejoin_status: reply2.json[4].status,
      rejoin_response: reply2.json[4].response,
      welcome_first: hex(welcome1.data),
      welcome_again: hex(welcome2.data),
      // Kontrakt mowi "ta sama metryczka" — wiec ja porownujemy, a nie zakladamy.
      // WELCOME jest nosnikiem ziarna/areny/obsady; gdyby wznowienie wydalo inne,
      // klient wznowilby symulacje z innego stanu poczatkowego niz przeciwnik.
      welcome_identical: hex(welcome1.data) === hex(welcome2.data),
      relay_after_resume_sent: hex(probe),
      relay_after_resume_received: hex(got.data),
      resumed:
        hex(probe) === hex(got.data) &&
        !endedEarly &&
        hex(welcome1.data) === hex(welcome2.data),
    });

    ca2.close();
    cb.close();
  }

  // 13. Wygaśnięcie okna łaski → MATCH_END z powodem `disconnect` (1).
  //     Kosztuje ponad 30 s realnego czasu, więc domyślnie pominięte;
  //     `XNM_SLOW=1 node ws_probe.mjs` je uruchamia.
  if (process.env.XNM_SLOW === "1") {
    const m = await newMatch({ seed: 13, arena_id: 1 });
    const [ca] = await joinedClient("grace-A", m.topic, m.t0, "1");
    const [cb] = await joinedClient("grace-B", m.topic, m.t1, "2");

    ca.sendBinary(inputFrame(0, [1, 2, 3]), "30");
    await cb.take((x) => x.kind === "push" && x.event === "f", "INPUT przed zerwaniem");

    const t0 = Date.now();
    ca.close();

    const end = await cb.take(
      (x) => x.kind === "push" && x.event === "f" && x.data[0] === 0x06,
      "MATCH_END po wygaśnięciu łaski", 45000);

    const dv = new DataView(end.data.buffer, end.data.byteOffset, end.data.byteLength);
    step("grace_expiry", {
      waited_ms: Date.now() - t0,
      bytes: hex(end.data),
      type_byte: end.data[0],
      reason: end.data[1],
      wins0: end.data[2], wins1: end.data[3],
      frames: dv.getUint32(4, true),
      peer_socket_open: cb.ws.readyState === 1,
    });

    const after = await (await fetch(`${BASE}/api/match/${m.code}`)).json();
    step("grace_expiry_rest", {
      status: after.status, end_reason: after.end_reason, replay_id: after.replay_id,
    });
    cb.close();
  }

  // 14. Pułapka `vsn`: BRAK parametru = serializator V1, nie V2. Phoenix
  //     przyjmuje takie gniazdo bez słowa skargi, a ramkowanie binarne jest inne.
  //     Klient MUSI wysłać `?vsn=2.0.0`.
  {
    const m = await newMatch({ seed: 14 });
    const v1 = new Client("no-vsn");
    let openErr = null;
    try {
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(`${WS_URL}`);
        ws.binaryType = "arraybuffer";
        v1.ws = ws;
        const timer = setTimeout(() => reject(new Error("timeout")), 5000);
        ws.onopen = () => { clearTimeout(timer); resolve(); };
        ws.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message ?? e.type)); };
        ws.onclose = (e) => { v1.closed = { code: e.code, reason: e.reason }; };
        ws.onmessage = (ev) => {
          v1.inbox.push(typeof ev.data === "string"
            ? { kind: "text", json: JSON.parse(ev.data) }
            : decodeBinary(ev.data));
          const w = v1.waiters.shift(); if (w) w();
        };
      });
      // V2 wysyła tablicę 5-elementową; V1 oczekuje obiektu. Sprawdzamy, co robi
      // serwer z ramką V2 na gnieździe wynegocjowanym jako V1.
      v1.joinRef = "1"; v1.topic = m.topic;
      v1.ws.send(JSON.stringify(["1", "1", m.topic, "phx_join", { token: m.t0, ...VERSIONS }]));
      await sleep(800);
    } catch (err) {
      openErr = err.message;
    }
    step("vsn_missing_is_v1", {
      note: "brak ?vsn => Phoenix negocjuje 1.0.0 (phoenix/lib/phoenix/socket.ex:499)",
      open_error: openErr,
      closed: v1.closed ?? null,
      inbox: v1.inbox.map(summarize),
    });
    v1.close();
  }

  result.ok = true;
} catch (err) {
  result.error = err.message;
  result.stack = err.stack;
}

process.stdout.write(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
