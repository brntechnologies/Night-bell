// Twilio request validation (HMAC-SHA1 of URL + sorted POST params, keyed with the auth token).
// Enabled with VALIDATE_TWILIO_SIGNATURE=true. Never logs the token or the signature.
import crypto from "node:crypto";

export function computeSignature(authToken: string, url: string, params: Record<string, string> = {}): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return crypto.createHmac("sha1", authToken).update(Buffer.from(data, "utf-8")).digest("base64");
}

export function validateSignature(authToken: string, signature: string | undefined, url: string, params: Record<string, string> = {}): boolean {
  if (!signature) return false;
  const expected = computeSignature(authToken, url, params);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Validation for the ConversationRelay WebSocket handshake: signature over the wss URL, no params. */
export function validateWsSignature(authToken: string, signature: string | undefined, wssUrl: string): boolean {
  return validateSignature(authToken, signature, wssUrl, {});
}
