import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { packJournal, unpackJournal, encodeJournal, decodeJournal } from "../src/emotion/journal.js";

const HOUR = 60 * 60 * 1000;
const TTL = 6 * HOUR;
const BASE = 1_800_000_000_000;

function makeEntry(key, at, history, options = {}) {
  const checkpoint = options.checkpoint === undefined
    ? {
        state: {
          convs: { [key]: { history, seen: options.seen ?? ["s1"] } },
          users: { u1: { history: options.userHistory ?? ["u1"], seen: ["x"] } },
        },
        input: options.input ?? { text: "hello", flags: { active: true } },
      }
    : options.checkpoint;
  const entry = { key, view: { id: `${key}:${at}`, at, ...(options.view ?? {}) }, messageId: options.messageId ?? `m:${at}` };
  if (options.omitMessageId) delete entry.messageId;
  entry.checkpoint = checkpoint;
  return entry;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

test("packJournal round-trips entries with undefined holes, null prototypes, and null checkpoints", () => {
  const nullProtoView = Object.assign(Object.create(null), {
    id: "v1",
    at: BASE,
    meta: Object.assign(Object.create(null), { tags: ["a", "b"], count: 2 }),
  });
  const checkpoint = {
    state: {
      convs: { g1: { history: ["a", "b"], seen: null } },
      users: { u1: { history: ["x"], seen: [] } },
    },
    input: { text: "hi", nested: { keep: true, drop: undefined } },
  };
  const firstEntry = Object.assign(Object.create(null), {
    key: "g1", view: nullProtoView, messageId: "m1", checkpoint,
  });
  const entries = [
    firstEntry,
    undefined,
    { key: "g1", view: { id: "v2", at: BASE + 1000 }, messageId: "m2", checkpoint: null },
    ,
    { key: "g1", view: { id: "v3", at: BASE + 2000 }, checkpoint: { ...checkpoint, input: { text: "bye" } } },
  ];
  const expected = [
    { key: "g1", view: { id: "v1", at: BASE, meta: { tags: ["a", "b"], count: 2 } }, messageId: "m1", checkpoint: cloneJson(checkpoint) },
    { key: "g1", view: { id: "v2", at: BASE + 1000 }, messageId: "m2", checkpoint: null },
    { key: "g1", view: { id: "v3", at: BASE + 2000 }, checkpoint: { ...cloneJson(checkpoint), input: { text: "bye" } } },
  ];

  const packed = packJournal(entries, BASE + 3000);
  const restored = unpackJournal(packed, BASE + 3000);
  assert.deepEqual(restored, expected);
  assert.equal(Object.getPrototypeOf(restored[0].view), Object.prototype);
  assert.deepEqual(unpackJournal(JSON.parse(JSON.stringify(packed)), BASE + 3000), expected);
  assert.deepEqual(unpackJournal(JSON.stringify(packed), BASE + 3000), expected);
});

test("TTL is six hours at pack and unpack boundaries", () => {
  const entries = [
    makeEntry("g", BASE - TTL - 1, ["too-old"]),
    makeEntry("g", BASE - TTL, ["border"]),
    makeEntry("g", BASE - 1000, ["recent"]),
    makeEntry("g", BASE, ["now"]),
  ];
  const packed = packJournal(entries, BASE);
  const atPack = unpackJournal(packed, BASE);
  assert.deepEqual(atPack.map((entry) => entry.checkpoint.state.convs.g.history[0]), ["border", "recent", "now"]);

  const beforeBoundary = unpackJournal(packed, BASE + 1000);
  assert.deepEqual(beforeBoundary.map((entry) => entry.view.at), [BASE - 1000, BASE]);
  const atBoundary = unpackJournal(packed, BASE + TTL);
  assert.deepEqual(atBoundary.map((entry) => entry.view.at), [BASE]);
  const afterBoundary = unpackJournal(packed, BASE + TTL + 1);
  assert.deepEqual(afterBoundary, []);
});

test("journal keeps at most the 160 newest entries and restores their order", () => {
  const entries = [];
  for (let i = 0; i < 200; i += 1) {
    entries.push(makeEntry("g", BASE + i * 1000, [`h${i}`], { seen: [`s${i}`] }));
  }
  const now = BASE + 200 * 1000;
  const packed = packJournal(entries, now);
  const restored = unpackJournal(packed, now);
  assert.equal(restored.length, 160);
  assert.equal(restored[0].messageId, "m:" + (BASE + 40 * 1000));
  assert.equal(restored[159].messageId, "m:" + (BASE + 199 * 1000));
  assert.deepEqual(restored, entries.slice(40));
});

test("sliding history and seen windows compress incrementally and round-trip exactly", () => {
  const entries = [];
  const windowSize = 150;
  for (let i = 0; i < 30; i += 1) {
    const history = [];
    for (let j = 0; j < windowSize; j += 1) {
      history.push({ id: i + j, text: "x".repeat(220), tags: [i + j, "tag"] });
    }
    const seen = [];
    for (let j = 0; j < 80; j += 1) seen.push({ id: i + j, value: j, label: "seen-" + (i + j) });
    const userHistory = [];
    for (let j = 0; j < 60; j += 1) userHistory.push({ id: i + j, text: "user".repeat(40) });
    entries.push(makeEntry("group-1", BASE + i * 1000, history, { seen: seen, userHistory: userHistory }));
  }

  const rawBytes = Buffer.byteLength(JSON.stringify(entries), "utf8");
  const packed = packJournal(entries, BASE + 60_000);
  const packedBytes = Buffer.byteLength(JSON.stringify(packed), "utf8");
  assert.ok(packedBytes < rawBytes * 0.25, `expected delta compression, raw=${rawBytes}, packed=${packedBytes}`);
  assert.deepEqual(unpackJournal(packed, BASE + 60_000), entries);

  const buffer = encodeJournal(entries, BASE + 60_000);
  assert.ok(Buffer.isBuffer(buffer));
  assert.ok(buffer.length <= 4 * 1024 * 1024);
  assert.deepEqual(decodeJournal(buffer, BASE + 60_000), entries);
});

test("out-of-order entries are chained by timestamp and keep their original array order", () => {
  const chronological = [];
  for (let i = 0; i < 12; i += 1) {
    const baseHistory = [];
    for (let j = 0; j < 30; j += 1) baseHistory.push({ id: i * 30 + j, text: "msg" + j });
    chronological.push(makeEntry(i % 2 === 0 ? "g0" : "g1", BASE + i * 1000, baseHistory, { seen: ["seed", "s" + i] }));
  }
  const shuffled = [7, 0, 11, 3, 5, 9, 1, 10, 2, 8, 4, 6].map((index) => chronological[index]);
  const now = BASE + 20_000;
  const packed = packJournal(shuffled, now);
  const restored = unpackJournal(packed, now);
  assert.deepEqual(restored, shuffled);
  assert.deepEqual(restored.map((entry) => entry.view.at), shuffled.map((entry) => entry.view.at));
});

test("unpack reconstructs deltas before applying TTL to an expired baseline", () => {
  const first = makeEntry("g", BASE - TTL, ["base"], { input: { version: 1, flags: { a: true } } });
  const second = makeEntry("g", BASE - TTL + 1000, ["base", "next"], { input: { version: 2, flags: { a: true, b: true } } });
  const packed = packJournal([first, second], BASE);
  const restored = unpackJournal(packed, BASE + 1000);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].view.at, second.view.at);
  assert.deepEqual(restored[0].checkpoint, second.checkpoint);
});

test("corrupt or malformed journal data is rejected instead of partially applied", () => {
  const entries = [
    makeEntry("g", BASE, ["a"], { input: { n: 1 } }),
    makeEntry("g", BASE + 1000, ["a", "b"], { input: { n: 2 } }),
  ];
  const packed = packJournal(entries, BASE + 2000);

  const tamperedView = cloneJson(packed);
  tamperedView.e[0].v.id = "tampered";
  assert.throws(() => unpackJournal(tamperedView, BASE + 2000), /corrupt/);

  const tamperedDelta = cloneJson(packed);
  tamperedDelta.e[1].c.d = { t: "o", s: [["state", { t: "v", v: { convs: {}, users: {} } }]] };
  assert.throws(() => unpackJournal(tamperedDelta, BASE + 2000), /corrupt/);

  const truncated = cloneJson(packed);
  truncated.h = truncated.h.slice(0, -1);
  assert.throws(() => unpackJournal(truncated, BASE + 2000), /corrupt/);

  const buffer = encodeJournal(entries, BASE + 2000);
  const badBuffer = Buffer.from(buffer);
  badBuffer[Math.floor(badBuffer.length / 2)] ^= 0xff;
  assert.throws(() => decodeJournal(badBuffer, BASE + 2000));
  assert.throws(() => decodeJournal("not a buffer", BASE + 2000), TypeError);
  assert.throws(() => unpackJournal(null, BASE + 2000), /corrupt/);
});

test("__proto__ and constructor keys survive round-trip without polluting prototypes", () => {
  const firstCheckpoint = JSON.parse(
    '{"state":{"convs":{"__proto__":{"history":[1],"seen":["a"]}},"users":{"__proto__":{"history":["u"]}}},"input":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safe":1}}'
  );
  const secondCheckpoint = JSON.parse(
    '{"state":{"convs":{"__proto__":{"history":[1,2],"seen":["a","b"]}},"users":{"__proto__":{"history":["u","v"]}}},"input":{"__proto__":{"polluted":"changed"},"constructor":{"prototype":{"polluted":"changed"}},"safe":2}}'
  );
  const entries = [
    { key: "__proto__", view: { id: "v1", at: BASE }, messageId: "p1", checkpoint: firstCheckpoint },
    { key: "__proto__", view: { id: "v2", at: BASE + 1000 }, messageId: "p2", checkpoint: secondCheckpoint },
  ];
  const expected = [
    { key: "__proto__", view: { id: "v1", at: BASE }, messageId: "p1", checkpoint: cloneJson(firstCheckpoint) },
    { key: "__proto__", view: { id: "v2", at: BASE + 1000 }, messageId: "p2", checkpoint: cloneJson(secondCheckpoint) },
  ];

  const restored = unpackJournal(packJournal(entries, BASE + 2000), BASE + 2000);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.hasOwn(restored[0].checkpoint.input, "__proto__"), true);
  assert.equal(Object.hasOwn(restored[1].checkpoint.input, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(restored[1].checkpoint.input), Object.prototype);
  assert.equal(restored[1].checkpoint.input.__proto__.polluted, "changed");
  assert.deepEqual(restored, expected);
});

test("oversized journals trim oldest entries to 4 MiB and still round-trip", () => {
  const entries = [];
  for (let i = 0; i < 12; i += 1) {
    const chunk = randomBytes(384 * 1024).toString("base64");
    entries.push(makeEntry("big", BASE + i * 1000, ["h"], { input: { chunk } }));
  }
  const now = BASE + 20_000;
  const packed = packJournal(entries, now);
  const packedBytes = Buffer.byteLength(JSON.stringify(packed), "utf8");
  assert.ok(packedBytes <= 4 * 1024 * 1024);
  assert.ok(packed.e.length > 0 && packed.e.length < entries.length);
  const restored = unpackJournal(packed, now);
  assert.equal(restored.length, packed.e.length);
  assert.deepEqual(restored, entries.slice(entries.length - restored.length));

  const buffer = encodeJournal(entries, now);
  assert.ok(buffer.length <= 4 * 1024 * 1024);
  assert.deepEqual(decodeJournal(buffer, now), restored);

  const tooLarge = makeEntry("huge", BASE, ["h"], { input: { chunk: randomBytes(4 * 1024 * 1024).toString("base64") } });
  assert.throws(() => packJournal([tooLarge], BASE + 1000), RangeError);
});

test("decodeJournal refuses oversized compressed input and excessive expansion", () => {
  assert.throws(() => decodeJournal(Buffer.alloc(4 * 1024 * 1024 + 1), BASE), /4 MiB/);

  const tinyValid = JSON.stringify(packJournal([], BASE));
  const expanded = tinyValid + " ".repeat(4 * 1024 * 1024 + 16);
  const bomb = deflateRawSync(Buffer.from(expanded, "utf8"));
  assert.ok(bomb.length <= 4 * 1024 * 1024);
  assert.throws(() => decodeJournal(bomb, BASE), /decoded|expansion/);
});
