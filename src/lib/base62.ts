import crypto from "node:crypto";

const CHARSET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const CODES = Buffer.from(CHARSET, "ascii");
const CHUNK_BASE = 218_340_105_584_896n; // 62^8 < 2^53
const POW62 = [1n, 62n, 3844n, 238328n, 14776336n, 916132832n, 56800235584n, 3521614606208n, CHUNK_BASE] as const;
const DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < 62; i++) DECODE[CHARSET.charCodeAt(i)] = i;

const POOL_SIZE = 4096;
const randPool = Buffer.allocUnsafe(POOL_SIZE);
let randOffset = POOL_SIZE;
const scratch = Buffer.allocUnsafe(128);

function nextRandomByte(): number {
  if (randOffset >= POOL_SIZE) {
    crypto.randomFillSync(randPool);
    randOffset = 0;
  }
  return randPool[randOffset++];
}

export function generateSlug(length = 7): string {
  if (length <= 0) return "";
  const out = length <= 128 ? scratch : Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) {
    let b = nextRandomByte();
    while (b >= 248) b = nextRandomByte();
    out[i] = CODES[b % 62];
  }
  return out.toString("ascii", 0, length);
}

function encodeSafe(v: number, pad = 0): string {
  if (v === 0 && pad === 0) return "0";
  let pos = 128;
  while (v > 0) {
    const r = v % 62;
    scratch[--pos] = CODES[r];
    v = (v - r) / 62;
  }
  const target = 128 - pad;
  while (pos > target) scratch[--pos] = 48; // '0'
  return scratch.toString("ascii", pos, 128);
}

export function encodeBase62(num: bigint | number): string {
  if (typeof num === "number") {
    if (!Number.isSafeInteger(num) || num < 0) throw new RangeError("Expected a non-negative safe integer");
    return encodeSafe(num);
  }
  if (num < 0n) throw new RangeError("Expected a non-negative integer");
  if (num <= 0x1fffffffffffffn) return encodeSafe(Number(num));

  const chunks: string[] = [];
  for (let v = num; v > 0n; ) {
    const q = v / CHUNK_BASE;
    chunks.push(encodeSafe(Number(v - q * CHUNK_BASE), q > 0n ? 8 : 0));
    v = q;
  }
  return chunks.reverse().join("");
}

export function decodeBase62(str: string): bigint {
  const len = str.length;
  if (len === 0) throw new Error("Invalid Base62 string: empty");

  let result = 0n;
  for (let start = 0; start < len; start += 8) {
    const end = Math.min(start + 8, len);
    let acc = 0;
    for (let i = start; i < end; i++) {
      const code = str.charCodeAt(i);
      const digit = code < 128 ? DECODE[code] : -1;
      if (digit === -1) throw new Error(`Invalid Base62 character: ${str[i]}`);
      acc = acc * 62 + digit;
    }
    result = start === 0 ? BigInt(acc) : result * POW62[end - start] + BigInt(acc);
  }
  return result;
}
