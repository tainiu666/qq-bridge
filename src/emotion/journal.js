import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const FORMAT_VERSION = 1;
const MAX_ENTRIES = 160;
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_BYTES = 4 * 1024 * 1024;
const OMIT = Symbol("omit");

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function defineKey(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function corrupt() {
  return new Error("journal data is corrupt");
}

function normalizeNow(now) {
  if (now === undefined) return Date.now();
  const value = Number(now);
  if (!Number.isFinite(value)) throw new TypeError("now must be a finite timestamp");
  return value;
}

// Clone into plain JSON data, dropping undefined object properties and rejecting cycles.
function sanitize(value, seen = new Set()) {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return OMIT;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint") throw new TypeError("journal data must be JSON-compatible");
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("journal data must not be circular");
    seen.add(value);
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = sanitize(value[i], seen);
      out[i] = item === OMIT ? null : item;
    }
    seen.delete(value);
    return out;
  }
  if (!isPlainObject(value)) throw new TypeError("journal data must contain only JSON objects and arrays");
  if (seen.has(value)) throw new TypeError("journal data must not be circular");
  seen.add(value);
  const out = {};
  for (const key of Object.keys(value)) {
    const item = sanitize(value[key], seen);
    if (item !== OMIT) defineKey(out, key, item);
  }
  seen.delete(value);
  return out;
}

function same(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!same(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key) || !same(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function diffArray(oldArr, newArr) {
  const oldLen = oldArr.length;
  const newLen = newArr.length;
  let prefix = 0;
  while (prefix < oldLen && prefix < newLen && same(oldArr[prefix], newArr[prefix])) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLen - prefix &&
    suffix < newLen - prefix &&
    same(oldArr[oldLen - 1 - suffix], newArr[newLen - 1 - suffix])
  ) suffix += 1;

  const candidates = [];
  const removed = oldLen - prefix - suffix;
  const inserted = newArr.slice(prefix, newLen - suffix);
  if (removed > 0 || inserted.length > 0) {
    const ops = [];
    if (inserted.length > 0) {
      ops.push([prefix, removed, inserted.map((item) => sanitize(item))]);
    } else {
      ops.push([prefix, removed]);
    }
    candidates.push(ops);
  }

  const overlap = Math.min(oldLen, newLen);
  for (let k = overlap; k >= 1; k -= 1) {
    const oldOffset = oldLen - k;
    let ok = true;
    for (let i = 0; i < k; i += 1) {
      if (!same(oldArr[oldOffset + i], newArr[i])) { ok = false; break; }
    }
    if (ok) {
      const ops = [];
      if (oldOffset > 0) ops.push([0, oldOffset]);
      const appended = newArr.slice(k);
      if (appended.length > 0) ops.push([k, 0, appended.map((item) => sanitize(item))]);
      if (ops.length > 0) candidates.push(ops);
      break;
    }
  }

  for (let k = overlap; k >= 1; k -= 1) {
    const newOffset = newLen - k;
    let ok = true;
    for (let i = 0; i < k; i += 1) {
      if (!same(oldArr[i], newArr[newOffset + i])) { ok = false; break; }
    }
    if (ok) {
      const ops = [];
      const prepended = newArr.slice(0, newLen - k);
      if (prepended.length > 0) ops.push([0, 0, prepended.map((item) => sanitize(item))]);
      const dropped = oldLen - k;
      if (dropped > 0) ops.push([newLen, dropped]);
      if (ops.length > 0) candidates.push(ops);
      break;
    }
  }

  let best = null;
  let bestLength = Infinity;
  for (const ops of candidates) {
    const length = JSON.stringify(ops).length;
    if (length < bestLength) { best = ops; bestLength = length; }
  }
  if (best === null) throw corrupt();
  return { t: "a", o: best };
}

function diff(oldValue, newValue) {
  if (same(oldValue, newValue)) return { t: "=" };
  if (Array.isArray(oldValue) && Array.isArray(newValue)) return diffArray(oldValue, newValue);
  if (isPlainObject(oldValue) && isPlainObject(newValue)) {
    const sets = [];
    const deletes = [];
    const newKeys = Object.keys(newValue);
    const newKeySet = new Set(newKeys);
    for (const key of Object.keys(oldValue)) {
      if (!newKeySet.has(key)) deletes.push(key);
    }
    for (const key of newKeys) {
      if (hasOwn(oldValue, key)) {
        const node = diff(oldValue[key], newValue[key]);
        if (node.t !== "=") sets.push([key, node]);
      } else {
        sets.push([key, { t: "v", v: sanitize(newValue[key]) }]);
      }
    }
    if (sets.length === 0 && deletes.length === 0) return { t: "=" };
    const node = { t: "o" };
    if (sets.length > 0) node.s = sets;
    if (deletes.length > 0) node.d = deletes;
    return node;
  }
  return { t: "v", v: sanitize(newValue) };
}

function applyDelta(base, node) {
  if (!isPlainObject(node) || typeof node.t !== "string") throw corrupt();
  if (node.t === "=") return sanitize(base);
  if (node.t === "v") {
    const value = sanitize(node.v);
    if (value === OMIT) throw corrupt();
    return value;
  }
  if (node.t === "a") {
    if (!Array.isArray(base) || !Array.isArray(node.o)) throw corrupt();
    let out = sanitize(base);
    for (const op of node.o) {
      if (!Array.isArray(op) || op.length < 2 || op.length > 3) throw corrupt();
      const start = op[0];
      const count = op[1];
      if (!Number.isInteger(start) || start < 0 || start > out.length) throw corrupt();
      if (!Number.isInteger(count) || count < 0 || start + count > out.length) throw corrupt();
      let items = [];
      if (op.length === 3) {
        if (!Array.isArray(op[2])) throw corrupt();
        items = sanitize(op[2]);
      }
      out = out.slice(0, start).concat(items, out.slice(start + count));
    }
    return out;
  }
  if (node.t === "o") {
    if (!isPlainObject(base)) throw corrupt();
    const out = sanitize(base);
    if (node.d !== undefined) {
      if (!Array.isArray(node.d)) throw corrupt();
      for (const key of node.d) {
        if (typeof key !== "string") throw corrupt();
        delete out[key];
      }
    }
    if (node.s !== undefined) {
      if (!Array.isArray(node.s)) throw corrupt();
      for (const pair of node.s) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") throw corrupt();
        if (!isPlainObject(pair[1]) || typeof pair[1].t !== "string") throw corrupt();
        const key = pair[0];
        let value;
        if (hasOwn(out, key)) value = applyDelta(out[key], pair[1]);
        else if (pair[1].t === "v") value = sanitize(pair[1].v);
        else throw corrupt();
        if (value === OMIT) throw corrupt();
        defineKey(out, key, value);
      }
    }
    return out;
  }
  throw corrupt();
}

function entryAt(entry) {
  return typeof entry.view.at === "number" && Number.isFinite(entry.view.at) ? entry.view.at : null;
}

function normalizeEntries(entries, now) {
  if (!Array.isArray(entries)) throw new TypeError("journal entries must be an array");
  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i];
    if (raw === undefined) continue;
    if (!isPlainObject(raw)) throw new TypeError("journal entry must be an object");
    if (typeof raw.key !== "string") throw new TypeError("journal entry key must be a string");
    if (!isPlainObject(raw.view)) throw new TypeError("journal entry view must be an object");
    const view = sanitize(raw.view);
    if (!isPlainObject(view)) throw new TypeError("journal entry view must be an object");
    const at = entryAt({ view });
    if (at !== null && now - at > TTL_MS) continue;

    let hasMessageId = false;
    let messageId;
    if (hasOwn(raw, "messageId")) {
      const value = sanitize(raw.messageId);
      if (value !== OMIT) { hasMessageId = true; messageId = value; }
    }

    let checkpoint = null;
    if (raw.checkpoint !== undefined && raw.checkpoint !== null) {
      checkpoint = sanitize(raw.checkpoint);
      if (!isPlainObject(checkpoint)) throw new TypeError("journal checkpoint must be an object or null");
    }
    out.push({ index: out.length, key: raw.key, view, at, hasMessageId, messageId, checkpoint });
  }
  return out;
}

function selectNewest(list, limit) {
  if (list.length <= limit) return list;
  const ranked = list.slice().sort((a, b) => {
    if (a.at === b.at) return b.index - a.index;
    if (a.at === null) return 1;
    if (b.at === null) return -1;
    return b.at - a.at;
  });
  return ranked.slice(0, limit).sort((a, b) => a.index - b.index);
}

function buildPayload(list) {
  const items = list.map((entry) => {
    const item = { k: entry.key, v: sanitize(entry.view), c: null };
    if (entry.hasMessageId) item.m = sanitize(entry.messageId);
    return item;
  });

  const groups = new Map();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].checkpoint === null) continue;
    let group = groups.get(list[i].key);
    if (!group) { group = []; groups.set(list[i].key, group); }
    group.push(i);
  }

  for (const indices of groups.values()) {
    indices.sort((a, b) => {
      if (list[a].at === list[b].at) return a - b;
      if (list[a].at === null) return 1;
      if (list[b].at === null) return -1;
      return list[a].at - list[b].at;
    });
    let previous = -1;
    for (const index of indices) {
      const checkpoint = list[index].checkpoint;
      if (previous === -1) {
        items[index].c = { t: "f", v: sanitize(checkpoint) };
      } else {
        items[index].c = { t: "d", p: previous, d: diff(list[previous].checkpoint, checkpoint) };
      }
      previous = index;
    }
  }
  return { v: FORMAT_VERSION, e: items };
}

function payloadHash(payload) {
  return createHash("sha256")
    .update(JSON.stringify({ v: payload.v, e: payload.e }))
    .digest("hex");
}

function withChecksum(payload) {
  return { v: payload.v, e: payload.e, h: payloadHash(payload) };
}

function packedSize(packed) {
  const json = JSON.stringify(packed);
  const bytes = Buffer.from(json, "utf8");
  if (bytes.length > MAX_BYTES) return Infinity;
  return deflateRawSync(bytes).length;
}

function fitPacked(list) {
  if (list.length === 0) return withChecksum({ v: FORMAT_VERSION, e: [] });
  // 常规批次直接编码一次，只有确实超限才搜索保留的后缀。
  const whole=withChecksum(buildPayload(list));
  if (packedSize(whole)<=MAX_BYTES) return whole;
  let low = 1;
  let high = list.length-1;
  let best = null;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const packed = withChecksum(buildPayload(selectNewest(list, count)));
    if (packedSize(packed) <= MAX_BYTES) {
      best = packed;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  if (best === null) throw new RangeError("journal exceeds 4 MiB limit");
  return best;
}

function prepare(entries, now) {
  const timestamp = normalizeNow(now);
  const valid = normalizeEntries(entries, timestamp);
  return fitPacked(selectNewest(valid, MAX_ENTRIES));
}

export function packJournal(entries, now) {
  return prepare(entries, now);
}

function verifyPacked(data) {
  if (!isPlainObject(data) || data.v !== FORMAT_VERSION || !Array.isArray(data.e) || typeof data.h !== "string") {
    throw corrupt();
  }
  if (data.e.length > MAX_ENTRIES) throw corrupt();
  const expected = payloadHash(data);
  if (expected !== data.h) throw corrupt();
  for (const item of data.e) {
    if (!isPlainObject(item) || typeof item.k !== "string" || !isPlainObject(item.v)) throw corrupt();
    if (item.c !== null && !isPlainObject(item.c)) throw corrupt();
    if (hasOwn(item, "m") && item.m === undefined) throw corrupt();
  }
  return data;
}

export function unpackJournal(data, now) {
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) return decodeJournal(Buffer.from(data), now);
  if (typeof data === "string") data = JSON.parse(data);
  const packed = verifyPacked(data);
  const timestamp = normalizeNow(now);
  const items = packed.e;
  const memo = new Array(items.length);
  const state = new Uint8Array(items.length);

  function resolve(index) {
    if (!Number.isInteger(index) || index < 0 || index >= items.length) throw corrupt();
    if (state[index] === 2) return memo[index];
    if (state[index] === 1) throw corrupt();
    state[index] = 1;
    const item = items[index];
    let value;
    if (item.c === null) {
      value = null;
    } else if (item.c.t === "f") {
      value = sanitize(item.c.v);
      if (!isPlainObject(value)) throw corrupt();
    } else if (item.c.t === "d") {
      if (!Number.isInteger(item.c.p) || item.c.p < 0 || item.c.p >= items.length) throw corrupt();
      if (items[item.c.p].k !== item.k) throw corrupt();
      value = applyDelta(resolve(item.c.p), item.c.d);
      if (!isPlainObject(value)) throw corrupt();
    } else {
      throw corrupt();
    }
    state[index] = 2;
    memo[index] = value;
    return value;
  }

  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const view = sanitize(item.v);
    if (!isPlainObject(view)) throw corrupt();
    const at = entryAt({ view });
    if (at !== null && timestamp - at > TTL_MS) continue;
    const entry = { key: item.k, view };
    if (hasOwn(item, "m")) defineKey(entry, "messageId", sanitize(item.m));
    defineKey(entry, "checkpoint", resolve(i));
    out.push(entry);
  }
  return out;
}

export function encodeJournal(entries, now) {
  const packed = prepare(entries, now);
  const raw = Buffer.from(JSON.stringify(packed), "utf8");
  const buffer = deflateRawSync(raw);
  if (raw.length > MAX_BYTES || buffer.length > MAX_BYTES) throw new RangeError("journal exceeds 4 MiB limit");
  return buffer;
}

export function decodeJournal(buffer, now) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new TypeError("journal buffer must be a Buffer or Uint8Array");
  }
  const compressed = Buffer.from(buffer);
  if (compressed.length === 0 || compressed.length > MAX_BYTES) throw new RangeError("journal buffer exceeds 4 MiB limit");
  let raw;
  try {
    raw = inflateRawSync(compressed, { maxOutputLength: MAX_BYTES });
  } catch (error) {
    throw new Error("journal buffer could not be decoded", { cause: error });
  }
  if (raw.length > MAX_BYTES) throw new RangeError("journal expansion exceeds 4 MiB limit");
  const parsed = JSON.parse(raw.toString("utf8"));
  return unpackJournal(parsed, now);
}
