import { PrismaClient } from "@prisma/client";

import { verifyUnsubscribeToken } from "@/lib/unsubscribe";

/**
 * Unsubscribe from product emails (the win-back email). The link in the email
 * and its List-Unsubscribe header both point here with `?token=`.
 *
 * - GET shows a confirm button: mail scanners that prefetch links must not
 *   unsubscribe anyone.
 * - POST unsubscribes. Gmail and Yahoo send it by themselves for the
 *   one-click button (RFC 8058: body `List-Unsubscribe=One-Click`, token in
 *   the URL); the confirm form sends the token in the body.
 *
 * It only sets productEmailsOptOut: notices about the user's own connection
 * (an expired YouTube Music session) still follow notificationsEnabled.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const prisma = new PrismaClient();

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200) {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px"><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

const invalid = () =>
  page("Link not valid", "<p>Use the unsubscribe link in the email, or reply to it and we will take you off the list.</p>", 400);

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (!verifyUnsubscribeToken(token)) return invalid();
  return page(
    "Unsubscribe from YTMusic Scrobbler news?",
    `<p>You will not get product emails from us any more. If your YouTube Music connection expires, we will still tell you, unless you turned those notices off in your dashboard.</p>
<form method="POST"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" style="padding:10px 16px;background:#111;color:#fff;border:0;border-radius:6px;cursor:pointer">Unsubscribe</button></form>`,
  );
}

export async function POST(request: Request) {
  let token = new URL(request.url).searchParams.get("token");
  if (!token) {
    const form = await request.formData().catch(() => null);
    token = String(form?.get("token") ?? "");
  }
  const userId = verifyUnsubscribeToken(token);
  if (!userId) return invalid();

  // updateMany: no error when the account was deleted meanwhile.
  await prisma.user.updateMany({ where: { id: userId }, data: { productEmailsOptOut: true } });
  return page("You are unsubscribed", "<p>You will not get product emails from YTMusic Scrobbler any more.</p>");
}
