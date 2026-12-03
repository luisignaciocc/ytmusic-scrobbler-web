/**
 * The win-back email: one email, once, to users who left, telling them that
 * the YouTube Music session no longer expires within hours (cookie rotation,
 * see cookie-rotation.service.ts). Sent by hand, in waves, from the most
 * recent leavers to the oldest, so a bad wave can be stopped before it hurts
 * the sending domain. Nothing calls it on a schedule.
 *
 * On the VPS, from the repo root (dry run by default: counts and a preview,
 * no email and no database write):
 *   node --env-file=.env -e "require('./apps/worker/dist/winback').runWinbackWave({ segment: 'recent', limit: 50 })"
 * Add `send: true` to send. Results so far:
 *   node --env-file=.env -e "require('./apps/worker/dist/winback').printWinbackStats()"
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { createHmac } from "crypto";
import { Resend } from "resend";

const APP_URL = "https://scrobbler.bocono-labs.com";
const SUPPORT_EMAIL = "scrobbler@support.bocono-labs.com";
/** A subdomain of its own, so a bad wave does not drag down noreply@bocono-labs.com. */
const DEFAULT_FROM = "YTMusic Scrobbler <news@updates.bocono-labs.com>";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Gmail treats ~5,000 a day as a bulk sender, for good; stay far below. */
export const MAX_PER_RUN = 1000;
/** Resend's batch API takes at most 100 emails per call. */
const BATCH_SIZE = 100;

export const WINBACK_SEGMENTS = ["recent", "lapsed", "old", "never"] as const;
export type WinbackSegment = (typeof WINBACK_SEGMENTS)[number];

/**
 * Who is in each wave. All of them: inactive, not deleted, notices not turned
 * off, not unsubscribed, never sent this email, and no email from us in the
 * last 30 days (the expired-session email promises no more reminders).
 */
export function winbackWhere(segment: WinbackSegment, now = new Date()): Prisma.UserWhereInput {
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const bySegment: Record<WinbackSegment, Prisma.UserWhereInput> = {
    recent: { lastSuccessfulScrobble: { gte: ago(90) } },
    lapsed: { lastSuccessfulScrobble: { gte: ago(365), lt: ago(90) } },
    old: { lastSuccessfulScrobble: { lt: ago(365) } },
    // Signed up in the last six months and never finished: the older ones
    // never used the service and are the likeliest to report spam.
    never: { lastSuccessfulScrobble: null, createdAt: { gte: ago(180) } },
  };
  return {
    isActive: false,
    deletedAt: null,
    notificationsEnabled: true,
    productEmailsOptOut: false,
    winbackSentAt: null,
    OR: [{ lastNotificationSent: null }, { lastNotificationSent: { lt: ago(30) } }],
    ...bySegment[segment],
  };
}

/** Same scheme as apps/web/lib/unsubscribe.ts, which verifies it. */
export function createUnsubscribeToken(userId: string): string {
  const secret = process.env.UNSUBSCRIBE_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("UNSUBSCRIBE_SECRET / NEXTAUTH_SECRET is not set");
  return `${userId}.${createHmac("sha256", secret).update(`unsubscribe:${userId}`).digest("base64url")}`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface WinbackRecipient {
  id: string;
  email: string;
  name: string;
  lastFmConnected: boolean;
}

export function winbackEmail(user: WinbackRecipient, segment: WinbackSegment) {
  const firstName = user.name.trim().split(/\s+/)[0] || "there";
  const setupUrl = `${APP_URL}/setup?ref=winback-${segment}`;
  const unsubscribeUrl = `${APP_URL}/api/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(user.id))}`;

  const opening =
    segment === "never"
      ? "You signed up for YTMusic Scrobbler but never finished connecting YouTube Music. If you gave up because the connection kept dropping, that is what changed."
      : "YTMusic Scrobbler stopped scrobbling for you a while ago. For almost everyone the reason was the same: the YouTube Music session it uses expired within hours or days, and the only fix was pasting a new cookie again and again.";
  const fix =
    "That is fixed. The scrobbler now keeps your YouTube Music session alive by itself, the way your browser does, so a connection no longer expires after a few hours.";
  const steps = `To start again, open ${setupUrl} and follow the guide: copy the cookie from a private (incognito) window and close that window without signing out.${
    user.lastFmConnected ? " Your Last.fm account is still connected, so that is the only step." : ""
  }`;
  const closing = `This is the only email we will send about it. Questions? Just reply.`;
  const postal = process.env.WINBACK_POSTAL_ADDRESS?.trim();

  const subject =
    segment === "never"
      ? "Connecting YouTube Music to Last.fm now stays connected"
      : "Your YouTube Music scrobbling no longer stops after a few hours";

  const text = [
    `Hi ${firstName},`,
    opening,
    fix,
    steps,
    closing,
    "— YTMusic Scrobbler",
    `Unsubscribe from product emails: ${unsubscribeUrl}${postal ? `\n${postal}` : ""}`,
  ].join("\n\n");

  const p = (s: string) => `<p>${s}</p>`;
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;max-width:560px;color:#111">
${p(`Hi ${escapeHtml(firstName)},`)}
${p(escapeHtml(opening))}
${p(escapeHtml(fix))}
${p(
  `To start again, ${link(setupUrl, "open the setup guide")} and follow it: copy the cookie from a private (incognito) window and close that window without signing out.${
    user.lastFmConnected ? " Your Last.fm account is still connected, so that is the only step." : ""
  }`,
)}
${p(escapeHtml(closing))}
${p("— YTMusic Scrobbler")}
<p style="font-size:12px;color:#666">${link(unsubscribeUrl, "Unsubscribe from product emails")}${postal ? `<br>${escapeHtml(postal)}` : ""}</p>
</div>`;

  return {
    subject,
    text,
    html,
    headers: {
      // RFC 8058 one-click unsubscribe, which Gmail and Yahoo require.
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

type BatchSender = Pick<Resend, "batch">;

export interface WaveOptions {
  segment: WinbackSegment;
  limit: number;
  send?: boolean;
  now?: Date;
  log?: (line: string) => void;
}

/**
 * Sends one wave. Each batch is claimed in the database (winbackSentAt) before
 * it is sent and released if the send fails, so running the same wave twice,
 * or after a crash, never emails anyone twice. Stops at the first failure.
 */
export async function sendWinbackWave(
  prisma: PrismaClient,
  resend: BatchSender | null,
  // eslint-disable-next-line no-console -- run by hand from a shell
  { segment, limit, send = false, now = new Date(), log = console.log }: WaveOptions,
): Promise<{ eligible: number; sent: number }> {
  if (!WINBACK_SEGMENTS.includes(segment)) throw new Error(`Unknown segment "${segment}"`);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PER_RUN) {
    throw new Error(`limit must be between 1 and ${MAX_PER_RUN}`);
  }

  const where = winbackWhere(segment, now);
  const eligible = await prisma.user.count({ where });
  const users = await prisma.user.findMany({
    where,
    orderBy: segment === "never" ? { createdAt: "desc" } : { lastSuccessfulScrobble: "desc" },
    take: limit,
    select: { id: true, email: true, name: true, lastFmSessionKey: true },
  });
  const recipients: WinbackRecipient[] = users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    lastFmConnected: Boolean(u.lastFmSessionKey),
  }));

  log(`Win-back "${segment}": ${eligible} eligible, this run takes ${recipients.length}.`);
  if (!send || !resend) {
    if (recipients[0]) {
      const preview = winbackEmail(recipients[0], segment);
      log(`Dry run, nothing sent. Preview:\n\nSubject: ${preview.subject}\n\n${preview.text}`);
    }
    return { eligible, sent: 0 };
  }

  const from = process.env.WINBACK_FROM || DEFAULT_FROM;
  const replyTo = process.env.SUPPORT_REPLY_TO || SUPPORT_EMAIL;
  let sent = 0;
  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const slice = recipients.slice(i, i + BATCH_SIZE);
    await prisma.user.updateMany({
      where: { id: { in: slice.map((u) => u.id) }, winbackSentAt: null },
      data: { winbackSentAt: now, winbackSegment: segment },
    });
    // Only the ones this run claimed: another run may have taken some.
    const claimed = new Set(
      (
        await prisma.user.findMany({
          where: { id: { in: slice.map((u) => u.id) }, winbackSentAt: now },
          select: { id: true },
        })
      ).map((u) => u.id),
    );
    const batch = slice.filter((u) => claimed.has(u.id));
    if (batch.length === 0) continue;
    const ids = batch.map((u) => u.id);

    let failure: string | undefined;
    try {
      const { error } = await resend.batch.send(
        batch.map((user) => {
          const { subject, text, html, headers } = winbackEmail(user, segment);
          return {
            from,
            to: user.email,
            replyTo,
            subject,
            text,
            html,
            headers,
            tags: [
              { name: "campaign", value: "winback" },
              { name: "segment", value: segment },
            ],
          };
        }),
        { idempotencyKey: `winback-${segment}-${ids[0]}-${ids.length}` },
      );
      if (error) failure = error.message;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    if (failure) {
      await prisma.user.updateMany({
        where: { id: { in: ids }, winbackSentAt: now },
        data: { winbackSentAt: null, winbackSegment: null },
      });
      log(`Batch ${i / BATCH_SIZE + 1} failed (${failure}); stopped. ${sent} sent before it.`);
      return { eligible, sent };
    }
    sent += batch.length;
    log(`Batch ${i / BATCH_SIZE + 1}: ${batch.length} sent (${sent}/${recipients.length}).`);
    // Resend allows 10 requests a second; one batch a second is plenty.
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { eligible, sent };
}

/** Per wave: how many were sent, came back (scrobbled after the email) and unsubscribed. */
export async function collectWinbackStats(prisma: PrismaClient) {
  return prisma.$queryRaw<
    { segment: string; sent: number; came_back: number; active_now: number; unsubscribed: number }[]
  >`
    SELECT "winbackSegment" AS segment,
      count(*)::int AS sent,
      count(*) FILTER (WHERE "lastSuccessfulScrobble" > "winbackSentAt")::int AS came_back,
      count(*) FILTER (WHERE "isActive")::int AS active_now,
      count(*) FILTER (WHERE "productEmailsOptOut")::int AS unsubscribed
    FROM "User" WHERE "winbackSentAt" IS NOT NULL
    GROUP BY 1 ORDER BY 1`;
}

export async function runWinbackWave(options: Omit<WaveOptions, "now" | "log">) {
  const prisma = new PrismaClient();
  try {
    const apiKey = process.env.RESEND_API_KEY;
    if (options.send && !apiKey) throw new Error("RESEND_API_KEY is not set");
    const result = await sendWinbackWave(prisma, apiKey ? new Resend(apiKey) : null, options);
    // eslint-disable-next-line no-console -- run by hand from a shell
    console.log(result);
  } finally {
    await prisma.$disconnect();
  }
}

export async function printWinbackStats() {
  const prisma = new PrismaClient();
  try {
    // eslint-disable-next-line no-console -- run by hand from a shell
    console.table(await collectWinbackStats(prisma));
  } finally {
    await prisma.$disconnect();
  }
}
