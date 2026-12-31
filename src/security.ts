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

/** v19: outbound calls fail closed unless an admin token is configured and the request presents it. */
export function isOutboundAdminAuthorized(headers: { authorization?: string | string[]; "x-admin-token"?: string | string[] }, env: NodeJS.ProcessEnv = process.env): boolean {
  const expected = env.NIGHTBELL_ADMIN_TOKEN;
  if (!expected || !expected.trim()) return false;
  const matches = (candidate: unknown): boolean => {
    if (typeof candidate !== "string" || !candidate) return false;
    const a = crypto.createHash("sha256").update(candidate).digest();
    const b = crypto.createHash("sha256").update(expected).digest();
    return crypto.timingSafeEqual(a, b);
  };
  const auth = headers.authorization;
  const bearer = typeof auth === "string" ? auth.match(/^Bearer\s+(.+)$/i)?.[1] : undefined;
  const bearerOk = matches(bearer);
  const headerOk = matches(headers["x-admin-token"]);
  return bearerOk || headerOk;
}
