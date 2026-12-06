/**
 * tlv.js — Tag-Length-Value payload encoding used by the LMP binary protocol.
 *
 * Layer: Application (Protocol B payload syntax).
 *
 * Wire format of one field:   [tag: 1 byte][length: unsigned LEB128 varint][value: length bytes]
 *   - tag     → field id from schema.js (names are never sent, unlike JSON)
 *   - length  → varint, so short fields cost 1 length byte (protobuf-style)
 *   - value   → u8/u16/u32/u64 big-endian fixed width, bool = 1 byte (0|1), str = UTF-8,
 *               b64 = raw bytes (no base64 inflation), u32list = n × 4 bytes,
 *               obj = nested TLV, list = repeated [varint itemLength][nested TLV item]
 * Fields are written in ascending tag order; absent optional fields are simply omitted.
 * Decoding is strict: unknown tag, duplicated tag, wrong fixed width or truncation → error.
 */

import { ErrorCode, ProtocolError } from './errors.js';
import { tagMapOf } from './schema.js';
import { utf8Encode, utf8Decode, toBase64, fromBase64 } from './bytes.js';

const TWO_32 = 4294967296;
const FIXED_WIDTH = { u8: 1, u16: 2, u32: 4, u64: 8, bool: 1 };

/** Growable byte buffer with big-endian writers. */
export class ByteWriter {
  constructor(initial = 128) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
    this.len = 0;
  }
  ensure(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v) {
    this.ensure(1);
    this.buf[this.len++] = v;
  }
  u16(v) {
    this.ensure(2);
    this.view.setUint16(this.len, v);
    this.len += 2;
  }
  u32(v) {
    this.ensure(4);
    this.view.setUint32(this.len, v);
    this.len += 4;
  }
  /** 64-bit unsigned as two u32 halves (avoids BigInt; values are ≤ 2^53). */
  u64(v) {
    this.ensure(8);
    this.view.setUint32(this.len, Math.floor(v / TWO_32));
    this.view.setUint32(this.len + 4, v >>> 0);
    this.len += 8;
  }
  /** Unsigned LEB128: 7 bits per byte, high bit = "more bytes follow". */
  varint(v) {
    while (v >= 0x80) {
      this.u8((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    this.u8(v);
  }
  bytes(b) {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  result() {
    return this.buf.subarray(0, this.len);
  }
}

// Schema fields sorted by tag, cached per schema object.
const sortedCache = new WeakMap();
function sortedFields(schema) {
  let s = sortedCache.get(schema);
  if (!s) {
    s = [...tagMapOf(schema).entries()].sort((a, b) => a[0] - b[0]).map(([, nf]) => nf);
    sortedCache.set(schema, s);
  }
  return s;
}

/**
 * Encode an object (already validated) as a TLV byte sequence.
 * @param {object} schema field schema from schema.js
 * @param {object} obj
 * @returns {Uint8Array}
 */
export function encodeObject(schema, obj) {
  const w = new ByteWriter();
  for (const [name, f] of sortedFields(schema)) {
    const v = obj[name];
    if (v === undefined || v === null) continue;
    w.u8(f.tag);
    switch (f.type) {
      case 'u8':
        w.varint(1);
        w.u8(v);
        break;
      case 'u16':
        w.varint(2);
        w.u16(v);
        break;
      case 'u32':
        w.varint(4);
        w.u32(v);
        break;
      case 'u64':
        w.varint(8);
        w.u64(v);
        break;
      case 'bool':
        w.varint(1);
        w.u8(v ? 1 : 0);
        break;
      case 'str': {
        const b = utf8Encode(v);
        w.varint(b.length);
        w.bytes(b);
        break;
      }
      case 'b64': {
        const b = fromBase64(v); // JSON carries base64 text; LMP carries the raw bytes
        w.varint(b.length);
        w.bytes(b);
        break;
      }
      case 'u32list':
        w.varint(v.length * 4);
        for (const x of v) w.u32(x);
        break;
      case 'obj': {
        const b = encodeObject(f.of, v);
        w.varint(b.length);
        w.bytes(b);
        break;
      }
      case 'list': {
        const inner = new ByteWriter();
        for (const item of v) {
          const b = encodeObject(f.of, item);
          inner.varint(b.length);
          inner.bytes(b);
        }
        const b = inner.result();
        w.varint(b.length);
        w.bytes(b);
        break;
      }
      default:
        throw new Error(`schema bug: unknown type ${f.type}`);
    }
  }
  return w.result();
}

function truncated(what) {
  return new ProtocolError(ErrorCode.BAD_FRAME, `truncated ${what}`);
}

/** Read an unsigned LEB128 varint (max 5 bytes → fits u32). Returns [value, nextPos]. */
function readVarint(buf, pos, end) {
  let result = 0;
  let mul = 1;
  for (let i = 0; i < 5; i++) {
    if (pos >= end) throw truncated('varint');
    const b = buf[pos++];
    result += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return [result, pos];
    mul *= 128;
  }
  throw new ProtocolError(ErrorCode.BAD_FRAME, 'varint too long');
}

function decodeValue(f, buf, view, pos, len, name) {
  const fixed = FIXED_WIDTH[f.type];
  if (fixed !== undefined && len !== fixed) {
    throw new ProtocolError(ErrorCode.VALIDATION, `${name}: expected ${fixed} bytes, got ${len}`);
  }
  switch (f.type) {
    case 'u8':
      return buf[pos];
    case 'u16':
      return view.getUint16(pos);
    case 'u32':
      return view.getUint32(pos);
    case 'u64': {
      const v = view.getUint32(pos) * TWO_32 + view.getUint32(pos + 4);
      if (!Number.isSafeInteger(v))
        throw new ProtocolError(ErrorCode.VALIDATION, `${name}: u64 too large`);
      return v;
    }
    case 'bool':
      if (buf[pos] > 1)
        throw new ProtocolError(ErrorCode.VALIDATION, `${name}: bool must be 0 or 1`);
      return buf[pos] === 1;
    case 'str':
      try {
        return utf8Decode(buf.subarray(pos, pos + len));
      } catch {
        throw new ProtocolError(ErrorCode.VALIDATION, `${name}: invalid UTF-8`);
      }
    case 'b64':
      return toBase64(buf.subarray(pos, pos + len));
    case 'u32list': {
      if (len % 4 !== 0)
        throw new ProtocolError(ErrorCode.VALIDATION, `${name}: bad u32 list length`);
      const out = [];
      for (let p = pos; p < pos + len; p += 4) out.push(view.getUint32(p));
      return out;
    }
    case 'obj':
      return decodeObject(f.of, buf, view, pos, pos + len);
    case 'list': {
      const out = [];
      let p = pos;
      const end = pos + len;
      while (p < end) {
        if (f.max !== undefined && out.length >= f.max) {
          throw new ProtocolError(ErrorCode.TOO_LARGE, `${name}: too many items`);
        }
        let itemLen;
        [itemLen, p] = readVarint(buf, p, end);
        if (p + itemLen > end) throw truncated(`${name} item`);
        out.push(decodeObject(f.of, buf, view, p, p + itemLen));
        p += itemLen;
      }
      return out;
    }
    default:
      throw new Error(`schema bug: unknown type ${f.type}`);
  }
}

/**
 * Decode TLV bytes buf[start, end) into an object using `schema`.
 * @param {object} schema
 * @param {Uint8Array} buf
 * @param {DataView} view DataView over the same bytes as buf (offset 0 = buf[0])
 */
export function decodeObject(schema, buf, view, start, end) {
  const out = {};
  const tags = tagMapOf(schema);
  let p = start;
  while (p < end) {
    const tag = buf[p++];
    let len;
    [len, p] = readVarint(buf, p, end);
    if (p + len > end) throw truncated(`field tag ${tag}`);
    const entry = tags.get(tag);
    if (!entry) throw new ProtocolError(ErrorCode.VALIDATION, `unknown field tag ${tag}`);
    const [name, f] = entry;
    if (Object.hasOwn(out, name))
      throw new ProtocolError(ErrorCode.VALIDATION, `duplicate field ${name}`);
    out[name] = decodeValue(f, buf, view, p, len, name);
    p += len;
  }
  return out;
}
