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
 * Add `send: true` to send. If a run stops with users pending (Resend's answer
 * was lost), list the pending batches, check each in Resend's log (tag
 * `batch`), and settle it with runSettlePendingWinback({ batch, delivered }):
 *   node --env-file=.env -e "require('./apps/worker/dist/winback').runSettlePendingWinback({})"
 * Results so far:
 *   node --env-file=.env -e "require('./apps/worker/dist/winback').printWinbackStats()"
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { createHash, createHmac, randomBytes } from "crypto";
import { Resend } from "resend";

import { validNotificationEmail } from "./utils/notification-email";

const APP_URL = "https://scrobbler.bocono-labs.com";
const SUPPORT_EMAIL = "scrobbler@support.bocono-labs.com";
/** The maintainer signs it: a person reads as less of a campaign than a brand. */
const SENDER_NAME = "Ignacio";
/** A subdomain of its own, so a bad wave does not drag down noreply@bocono-labs.com. */
const DEFAULT_FROM = `${SENDER_NAME} from YTMusic Scrobbler <ignacio@updates.bocono-labs.com>`;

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
 * lastNotificationSent is reset on reconnect, hence lastEmailedAt too.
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
    AND: [
      { OR: [{ lastNotificationSent: null }, { lastNotificationSent: { lt: ago(30) } }] },
      { OR: [{ lastEmailedAt: null }, { lastEmailedAt: { lt: ago(30) } }] },
    ],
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
  const closing = `This is the only email I will send about it. Questions? Just reply.`;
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
    `— ${SENDER_NAME}, who builds YTMusic Scrobbler`,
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
${p(`— ${escapeHtml(SENDER_NAME)}, who builds YTMusic Scrobbler`)}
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

/** A claimed batch: "pending:<wave>:<batch key>", so each batch is settled on its own. */
const pending = (segment: WinbackSegment, batch: string) => `pending:${segment}:${batch}`;

/** Resend errors after which the batch may still have been accepted. */
const UNCERTAIN_ERRORS = new Set(["application_error", "internal_server_error"]);

/**
 * Claims, in one statement, the users of `ids` still eligible right now
 * (they may have unsubscribed, reconnected or been emailed since the wave was
 * loaded) and returns the ones this run owns: a row another run claimed
 * first fails the `winbackSentAt IS NULL` check.
 */
async function claimBatch(prisma: PrismaClient, ids: string[], marker: string, now: Date) {
  const since = new Date(now.getTime() - 30 * DAY_MS);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "User" SET "winbackSentAt" = ${now}, "winbackSegment" = ${marker}
    WHERE "id" IN (${Prisma.join(ids)})
      AND "winbackSentAt" IS NULL AND NOT "isActive" AND "deletedAt" IS NULL
      AND "notificationsEnabled" AND NOT "productEmailsOptOut"
      AND ("lastNotificationSent" IS NULL OR "lastNotificationSent" < ${since})
      AND ("lastEmailedAt" IS NULL OR "lastEmailedAt" < ${since})
    RETURNING "id"`;
  return new Set(rows.map((r) => r.id));
}

/**
 * Sends one wave, in batches of 100. Each batch is claimed in the database as
 * "pending:<wave>" before it goes out, marked sent once Resend accepts it, and
 * released only when Resend rejected it for sure. When the outcome is unknown
 * (a network error, a 5xx, a crash) the batch stays pending and the run stops:
 * check Resend's log for that batch's `batch` tag, then settle it with
 * settlePendingWinback(). Each batch is settled on its own, so two runs that
 * overlap cannot settle each other's batches. No wave starts while anything is
 * pending, so a forgotten batch is not buried under new ones.
 */
export async function sendWinbackWave(
  prisma: PrismaClient,
  resend: BatchSender | null,
  // eslint-disable-next-line no-console -- run by hand from a shell
  { segment, limit, send = false, now = new Date(), log = console.log }: WaveOptions,
): Promise<{ eligible: number; sent: number; pending: number }> {
  if (!WINBACK_SEGMENTS.includes(segment)) throw new Error(`Unknown segment "${segment}"`);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PER_RUN) {
    throw new Error(`limit must be between 1 and ${MAX_PER_RUN}`);
  }
  const unsettled = await prisma.user.count({ where: { winbackSegment: { startsWith: "pending:" } } });
  if (unsettled > 0) {
    throw new Error(
      `${unsettled} users are pending from an earlier run whose outcome is unknown. runSettlePendingWinback({}) lists the batches; check each in Resend, then settle it.`,
    );
  }

  const where = winbackWhere(segment, now);
  const eligible = await prisma.user.count({ where });
  // Page past users without a usable address (they stay eligible), or the
  // same unusable rows would fill every run and block everyone behind them.
  const recipients: WinbackRecipient[] = [];
  let skipped = 0;
  for (let offset = 0; recipients.length < limit; ) {
    const page = await prisma.user.findMany({
      where,
      orderBy: [segment === "never" ? { createdAt: "desc" } : { lastSuccessfulScrobble: "desc" }, { id: "asc" }],
      skip: offset,
      take: limit,
      select: { id: true, email: true, notificationEmail: true, name: true, lastFmSessionKey: true },
    });
    for (const u of page) {
      if (recipients.length >= limit) break;
      const email = validNotificationEmail(u);
      if (!email) skipped++;
      else recipients.push({ id: u.id, email, name: u.name, lastFmConnected: Boolean(u.lastFmSessionKey) });
    }
    if (page.length < limit) break;
    offset += page.length;
  }

  log(
    `Win-back "${segment}": ${eligible} eligible, this run takes ${recipients.length}` +
      (skipped ? ` (${skipped} without a usable address skipped)` : "") +
      ".",
  );
  if (!send || !resend) {
    if (recipients[0]) {
      const preview = winbackEmail(recipients[0], segment);
      log(`Dry run, nothing sent. Preview:\n\nSubject: ${preview.subject}\n\n${preview.text}`);
    }
    return { eligible, sent: 0, pending: 0 };
  }

  const from = process.env.WINBACK_FROM || DEFAULT_FROM;
  const replyTo = process.env.SUPPORT_REPLY_TO || SUPPORT_EMAIL;
  // Part of every batch marker, so two overlapping runs never share one.
  const runId = randomBytes(4).toString("hex");
  let sent = 0;
  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const label = `Batch ${i / BATCH_SIZE + 1}`;
    const slice = recipients.slice(i, i + BATCH_SIZE);
    // Derived from the IDs, so a retry of the same batch gets the same key and
    // Resend deduplicates it within its 24 hours.
    const key = createHash("sha256")
      .update(slice.map((u) => u.id).sort().join(","))
      .digest("hex")
      .slice(0, 24);
    const batchId = `${runId}-${key}`;
    const marker = pending(segment, batchId);
    const claimed = await claimBatch(prisma, slice.map((u) => u.id), marker, now);
    const batch = slice.filter((u) => claimed.has(u.id));
    if (batch.length === 0) continue;
    const ids = batch.map((u) => u.id);
    const release = () =>
      prisma.user.updateMany({
        where: { id: { in: ids }, winbackSegment: marker },
        data: { winbackSentAt: null, winbackSegment: null },
      });

    let emails;
    try {
      emails = batch.map((user) => {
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
            // The key alone: a retry must send exactly the same payload for
            // Resend's idempotency to apply.
            { name: "batch", value: key },
          ],
        };
      });
    } catch (error) {
      await release(); // nothing left this machine
      throw error;
    }

    const idempotencyKey = `winback-${segment}-${key}`;
    let outcome: "sent" | "rejected" | "unknown";
    let detail = "";
    try {
      const { error } = await resend.batch.send(emails, { idempotencyKey });
      if (!error) outcome = "sent";
      else {
        outcome = UNCERTAIN_ERRORS.has(error.name) ? "unknown" : "rejected";
        detail = `${error.name}: ${error.message}`;
      }
    } catch (error) {
      outcome = "unknown";
      detail = error instanceof Error ? error.message : String(error);
    }

    if (outcome === "rejected") {
      await release();
      log(`${label} rejected by Resend (${detail}); released and stopped. ${sent} sent before it.`);
      return { eligible, sent, pending: 0 };
    }
    if (outcome === "unknown") {
      log(
        `${label}: outcome unknown (${detail}); its ${ids.length} users stay pending and the run stopped. ` +
          `Check Resend for tag batch=${key}, then runSettlePendingWinback({ batch: "${batchId}", delivered: true | false }).`,
      );
      return { eligible, sent, pending: ids.length };
    }

    await prisma.user.updateMany({
      where: { id: { in: ids }, winbackSegment: marker },
      data: { winbackSegment: segment, lastEmailedAt: now },
    });
    sent += batch.length;
    log(`${label}: ${batch.length} sent (${sent}/${recipients.length}).`);
    // Resend allows 10 requests a second; one batch a second is plenty.
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { eligible, sent, pending: 0 };
}

/** Batches left pending by runs that could not tell whether Resend accepted them. */
export async function listPendingWinback(prisma: PrismaClient) {
  const rows = await prisma.user.groupBy({
    by: ["winbackSegment"],
    where: { winbackSegment: { startsWith: "pending:" } },
    _count: { _all: true },
    _min: { winbackSentAt: true },
  });
  return rows.map((r) => {
    const [, segment, batch] = (r.winbackSegment ?? "").split(":");
    return { segment, batch, users: r._count._all, claimedAt: r._min.winbackSentAt };
  });
}

/**
 * Settles one pending batch after checking Resend's log for its `batch` tag:
 * `delivered: true` marks it sent, `false` makes its users eligible again.
 */
export async function settlePendingWinback(prisma: PrismaClient, batch: string, delivered: boolean) {
  const found = (await listPendingWinback(prisma)).find((r) => r.batch === batch);
  if (!found) throw new Error(`No pending batch "${batch}"`);
  const where = { winbackSegment: pending(found.segment as WinbackSegment, batch) };
  if (delivered) {
    // All users of a batch were claimed by one run, at one time. GREATEST: a
    // support email sent since then must not be moved back.
    return prisma.$executeRaw`
      UPDATE "User" SET "winbackSegment" = ${found.segment},
        "lastEmailedAt" = GREATEST("lastEmailedAt", ${found.claimedAt})
      WHERE "winbackSegment" = ${where.winbackSegment}`;
  }
  const { count } = await prisma.user.updateMany({
    where,
    data: { winbackSentAt: null, winbackSegment: null },
  });
  return count;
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
      -- Confirmed sends only; listPendingWinback() reports the rest.
      AND "winbackSegment" NOT LIKE 'pending:%'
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

export async function runSettlePendingWinback({ batch, delivered }: { batch?: string; delivered?: boolean }) {
  const prisma = new PrismaClient();
  try {
    if (!batch || typeof delivered !== "boolean") {
      // eslint-disable-next-line no-console -- run by hand from a shell
      console.table(await listPendingWinback(prisma));
      return;
    }
    const count = await settlePendingWinback(prisma, batch, delivered);
    // eslint-disable-next-line no-console -- run by hand from a shell
    console.log(`${count} users of batch ${batch} settled as ${delivered ? "sent" : "not sent"}`);
  } finally {
    await prisma.$disconnect();
  }
}
