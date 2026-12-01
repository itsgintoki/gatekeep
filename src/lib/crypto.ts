import crypto from "node:crypto";
import { httpError } from "./http";

const ALGORITHM = "aes-256-gcm";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEX_RE = /^[0-9a-fA-F]+$/;

export function encryptText(plainText: string, passphrase: string): string {
  const rand = crypto.randomBytes(SALT_BYTES + IV_BYTES);
  const salt = rand.subarray(0, SALT_BYTES);
  const iv = rand.subarray(SALT_BYTES);
  const key = crypto.scryptSync(passphrase, salt, KEY_BYTES);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const enc = cipher.update(plainText, "utf8");
  const fin = cipher.final();
  const ctHex = fin.length === 0 ? enc.toString("hex") : Buffer.concat([enc, fin]).toString("hex");
  return `${salt.toString("hex")}:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ctHex}`;
}

export function decryptText(payload: string, passphrase: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4) throw httpError(400, "Invalid encrypted payload format");

  const [saltHex, ivHex, authTagHex, ctHex] = parts;
  if (
    saltHex.length !== SALT_BYTES * 2 ||
    ivHex.length !== IV_BYTES * 2 ||
    authTagHex.length !== TAG_BYTES * 2 ||
    (ctHex.length & 1) !== 0 ||
    !HEX_RE.test(saltHex) ||
    !HEX_RE.test(ivHex) ||
    !HEX_RE.test(authTagHex) ||
    (ctHex.length > 0 && !HEX_RE.test(ctHex))
  ) {
    throw httpError(400, "Invalid encrypted payload format");
  }

  const key = crypto.scryptSync(passphrase, Buffer.from(saltHex, "hex"), KEY_BYTES);
  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
    const dec = decipher.update(Buffer.from(ctHex, "hex"));
    const fin = decipher.final();
    return fin.length === 0 ? dec.toString("utf8") : Buffer.concat([dec, fin]).toString("utf8");
  } catch {
    throw httpError(400, "Decryption failed. Invalid passphrase or corrupted data");
  }
}
