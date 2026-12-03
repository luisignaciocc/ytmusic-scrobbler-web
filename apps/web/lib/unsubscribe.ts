import { createHmac, timingSafeEqual } from "crypto";

/**
 * Tokens for the unsubscribe link of product emails (the win-back email sent
 * by apps/worker/src/winback.ts, which signs them with its own copy of
 * `sign`; tests/unsubscribe.test.ts checks the two agree).
 *
 * They never expire: an unsubscribe link has to keep working for as long as
 * the email sits in someone's inbox.
 */
function sign(userId: string): string {
  const secret = process.env.UNSUBSCRIBE_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("UNSUBSCRIBE_SECRET / NEXTAUTH_SECRET is not set");
  return createHmac("sha256", secret).update(`unsubscribe:${userId}`).digest("base64url");
}

export function createUnsubscribeToken(userId: string): string {
  return `${userId}.${sign(userId)}`;
}

/** Returns the userId if the token is authentic, else null. */
export function verifyUnsubscribeToken(token: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const userId = token.slice(0, dot);
  const expected = Buffer.from(sign(userId));
  const given = Buffer.from(token.slice(dot + 1));
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return userId;
}
