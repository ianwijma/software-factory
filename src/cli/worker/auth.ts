import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Mutual proof between controller and worker (docs/spec-nodes.md section 4).
// The secret is never sent after pairing; each side proves it over fresh nonces.

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 8 Crockford base32 characters (40 bits of crypto randomness). */
export function createPairingCode(): string {
  // 256 is a multiple of 32, so `& 31` is unbiased.
  return Array.from(randomBytes(8), (byte) => CROCKFORD[byte & 31]).join("");
}

/** `ABCD-EFGH` for display. */
export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Uppercase, no dashes or spaces, and the Crockford look-alikes I/L -> 1 and O -> 0. */
export function normalisePairingCode(input: string): string {
  return input.toUpperCase().replace(/[-\s]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

/** sha256(salt || code): the only form in which a code is stored. */
export function hashPairingCode(salt: Uint8Array, code: string): Buffer {
  return createHash("sha256").update(salt).update(code).digest();
}

/** Constant-time compare of a stored code hash with a typed (already normalised) code. */
export function pairingCodeMatches(salt: Uint8Array, storedHash: Uint8Array, code: string): boolean {
  return timingSafeEqual(Buffer.from(storedHash), hashPairingCode(salt, code));
}

/** 32 random bytes, base64url. */
export function createNonce(): string {
  return randomBytes(32).toString("base64url");
}

/** Hex HMAC-SHA256 over `${role}|${first}|${second}`. Controller: ("c", nonceW, nonceC). Worker: ("w", nonceC, nonceW). */
export function makeProof(secret: Uint8Array, role: "c" | "w", first: string, second: string): string {
  return createHmac("sha256", secret).update(`${role}|${first}|${second}`).digest("hex");
}

/** Constant-time check of a proof from the other side. */
export function checkProof(secret: Uint8Array, role: "c" | "w", first: string, second: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const expected = Buffer.from(makeProof(secret, role, first, second));
  const actual = Buffer.from(given);
  // timingSafeEqual needs equal lengths; a proof's length is public (64 hex chars).
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
