import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Mutual proof between controller and worker (docs/spec-nodes.md section 4).
// The secret is never sent after pairing; each side proves it over fresh nonces.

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
