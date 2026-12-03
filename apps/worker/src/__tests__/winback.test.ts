import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  listPendingWinback,
  MAX_PER_RUN,
  sendWinbackWave,
  settlePendingWinback,
  winbackEmail,
  winbackWhere,
} from "../winback";

process.env.UNSUBSCRIBE_SECRET = "test-secret";

const now = new Date("2026-12-10T12:00:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);

describe("winbackWhere", () => {
  it("always skips active, deleted, opted-out, already-sent and recently emailed users", () => {
    for (const segment of ["recent", "lapsed", "old", "never"] as const) {
      const where = winbackWhere(segment, now);
      expect(where).toMatchObject({
        isActive: false,
        deletedAt: null,
        notificationsEnabled: true,
        productEmailsOptOut: false,
        winbackSentAt: null,
        AND: [
          { OR: [{ lastNotificationSent: null }, { lastNotificationSent: { lt: daysAgo(30) } }] },
          { OR: [{ lastEmailedAt: null }, { lastEmailedAt: { lt: daysAgo(30) } }] },
        ],
      });
    }
  });

  it("splits users by their last successful scrobble", () => {
    expect(winbackWhere("recent", now).lastSuccessfulScrobble).toEqual({ gte: daysAgo(90) });
    expect(winbackWhere("lapsed", now).lastSuccessfulScrobble).toEqual({ gte: daysAgo(365), lt: daysAgo(90) });
    expect(winbackWhere("old", now).lastSuccessfulScrobble).toEqual({ lt: daysAgo(365) });
    expect(winbackWhere("never", now)).toMatchObject({
      lastSuccessfulScrobble: null,
      createdAt: { gte: daysAgo(180) },
    });
  });
});

describe("winbackEmail", () => {
  const user = { id: "cuser1", email: "a@example.com", name: "Ana <b>María</b>", lastFmConnected: true };

  it("carries one-click unsubscribe headers and a visible unsubscribe link", () => {
    const email = winbackEmail(user, "recent");
    expect(email.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const url = email.headers["List-Unsubscribe"].slice(1, -1);
    expect(url).toMatch(/^https:\/\/scrobbler\.bocono-labs\.com\/api\/unsubscribe\?token=cuser1\./);
    expect(email.text).toContain(url);
    expect(email.html).toContain("Unsubscribe from product emails");
  });

  it("escapes the name in the HTML and mentions Last.fm only when it is connected", () => {
    expect(winbackEmail(user, "recent").html).not.toContain("<b>");
    expect(winbackEmail(user, "recent").text).toContain("Hi Ana,");
    expect(winbackEmail(user, "recent").text).toContain("Last.fm account is still connected");
    expect(winbackEmail({ ...user, lastFmConnected: false }, "recent").text).not.toContain("Last.fm account");
  });

  it("speaks to people who never finished setting up", () => {
    expect(winbackEmail(user, "never").text).toContain("never finished connecting");
    expect(winbackEmail(user, "lapsed").text).toContain("stopped scrobbling for you");
  });
});

type Row = { id: string; email: string; notificationEmail: string | null; name: string; lastFmSessionKey: string | null; winbackSentAt: Date | null; winbackSegment: string | null; lastEmailedAt: Date | null; optOut: boolean };

/** In-memory users with just enough of Prisma for sendWinbackWave. */
function fakePrisma(count: number) {
  const rows = new Map<string, Row>(
    Array.from({ length: count }, (_, i) => [
      `u${i}`,
      {
        id: `u${i}`,
        email: `u${i}@example.com`,
        notificationEmail: null,
        name: `User ${i}`,
        lastFmSessionKey: i % 2 ? "k" : null,
        winbackSentAt: null,
        winbackSegment: null,
        lastEmailedAt: null,
        optOut: false,
      },
    ]),
  );
  const prisma = {
    user: {
      count: vi.fn(async ({ where }: { where: { winbackSegment?: unknown } }) =>
        where.winbackSegment
          ? [...rows.values()].filter((r) => r.winbackSegment?.startsWith("pending:")).length
          : rows.size,
      ),
      findMany: vi.fn(async ({ skip = 0, take }: { skip?: number; take: number }) =>
        [...rows.values()].filter((r) => r.winbackSentAt === null).slice(skip, skip + take),
      ),
      groupBy: vi.fn(async () => {
        const groups = new Map<string, Row[]>();
        for (const r of rows.values()) {
          if (r.winbackSegment?.startsWith("pending:")) {
            groups.set(r.winbackSegment, [...(groups.get(r.winbackSegment) ?? []), r]);
          }
        }
        return [...groups].map(([winbackSegment, rs]) => ({
          winbackSegment,
          _count: { _all: rs.length },
          _min: { winbackSentAt: rs[0].winbackSentAt },
        }));
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      updateMany: vi.fn(async ({ where, data }: any) => {
        for (const id of where.id?.in ?? [...rows.keys()]) {
          const r = rows.get(id)!;
          if (where.winbackSegment !== undefined && r.winbackSegment !== where.winbackSegment) continue;
          if (where.winbackSentAt !== undefined && r.winbackSentAt !== where.winbackSentAt) continue;
          Object.assign(r, data);
        }
        return { count: 0 };
      }),
    },
    // Settling a delivered batch: values are [wave, claimedAt, marker].
    $executeRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const [segment, at, marker] = values as [string, Date, string];
      let count = 0;
      for (const r of rows.values()) {
        if (r.winbackSegment !== marker) continue;
        r.winbackSegment = segment;
        r.lastEmailedAt = r.lastEmailedAt && r.lastEmailedAt > at ? r.lastEmailedAt : at;
        count++;
      }
      return count;
    }),
    // The atomic claim: values are [now, "pending:<wave>", Prisma.join(ids), since, since].
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const [at, segment, joined] = values as [Date, string, { values: string[] }];
      const claimed = [];
      for (const id of joined.values) {
        const r = rows.get(id)!;
        if (r.winbackSentAt !== null || r.optOut) continue;
        Object.assign(r, { winbackSentAt: at, winbackSegment: segment });
        claimed.push({ id });
      }
      return claimed;
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { prisma: prisma as any, rows };
}

describe("sendWinbackWave", () => {
  const log = () => {};
  let send: ReturnType<typeof vi.fn>;
  const resend = () => ({ batch: { send } }) as never;
  const wave = (limit: number) => ({ segment: "recent" as const, limit, send: true, now, log });
  beforeEach(() => {
    send = vi.fn(async () => ({ data: { data: [] }, error: null }));
  });

  it("is a dry run unless told to send", async () => {
    const { prisma, rows } = fakePrisma(3);
    const result = await sendWinbackWave(prisma, resend(), { segment: "recent", limit: 3, now, log });
    expect(result).toEqual({ eligible: 3, sent: 0, pending: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect([...rows.values()].every((r) => r.winbackSentAt === null)).toBe(true);
  });

  it("sends in batches of 100 and marks everyone sent, with the time of the email", async () => {
    const { prisma, rows } = fakePrisma(150);
    const result = await sendWinbackWave(prisma, resend(), wave(150));
    expect(result).toEqual({ eligible: 150, sent: 150, pending: 0 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toHaveLength(100);
    expect(send.mock.calls[0][0][0]).toMatchObject({
      to: "u0@example.com",
      headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    expect(
      [...rows.values()].every((r) => r.winbackSentAt === now && r.winbackSegment === "recent" && r.lastEmailedAt === now),
    ).toBe(true);
  });

  it("gives a retried batch the same idempotency key", async () => {
    const first = fakePrisma(3);
    await sendWinbackWave(first.prisma, resend(), wave(3));
    const second = fakePrisma(3);
    await sendWinbackWave(second.prisma, resend(), wave(3));
    expect(send.mock.calls[0][1].idempotencyKey).toBe(send.mock.calls[1][1].idempotencyKey);
  });

  it("emails the notification address and skips addresses that cannot receive mail", async () => {
    const { prisma, rows } = fakePrisma(3);
    rows.get("u0")!.notificationEmail = "real@example.com";
    rows.get("u1")!.email = "x123@pages.plusgoogle.com";
    await sendWinbackWave(prisma, resend(), wave(3));
    expect(send.mock.calls[0][0].map((e: { to: string }) => e.to)).toEqual(["real@example.com", "u2@example.com"]);
    expect(rows.get("u1")!.winbackSentAt).toBeNull();
  });

  it("releases the batch and stops when Resend rejects it", async () => {
    const { prisma, rows } = fakePrisma(150);
    send.mockResolvedValueOnce({ data: null, error: { name: "validation_error", message: "domain not verified" } });
    const result = await sendWinbackWave(prisma, resend(), wave(150));
    expect(result).toEqual({ eligible: 150, sent: 0, pending: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect([...rows.values()].every((r) => r.winbackSentAt === null && r.winbackSegment === null)).toBe(true);
  });

  it("keeps the batch pending when the outcome is unknown, and refuses the next run until settled", async () => {
    const { prisma, rows } = fakePrisma(150);
    send.mockRejectedValueOnce(new Error("socket hang up"));
    const result = await sendWinbackWave(prisma, resend(), wave(150));
    expect(result).toEqual({ eligible: 150, sent: 0, pending: 100 });
    const [batch] = await listPendingWinback(prisma);
    expect(batch).toMatchObject({ segment: "recent", users: 100, claimedAt: now });
    expect(batch.batch).toMatch(new RegExp(`-${send.mock.calls[0][0][0].tags.find((t: { name: string }) => t.name === "batch").value}$`));
    await expect(sendWinbackWave(prisma, resend(), wave(10))).rejects.toThrow(/pending/);

    await settlePendingWinback(prisma, batch.batch, true);
    expect([...rows.values()].filter((r) => r.winbackSegment === "recent" && r.lastEmailedAt === now)).toHaveLength(100);
    expect(await listPendingWinback(prisma)).toEqual([]);
  });

  it("settles each pending batch on its own", async () => {
    const { prisma, rows } = fakePrisma(150);
    send.mockRejectedValueOnce(new Error("socket hang up"));
    await sendWinbackWave(prisma, resend(), wave(100));
    send.mockRejectedValueOnce(new Error("socket hang up"));
    // A second run that started before the first one's batch went pending.
    prisma.user.count.mockResolvedValueOnce(0);
    await sendWinbackWave(prisma, resend(), wave(50));
    const pendingBatches = await listPendingWinback(prisma);
    expect(pendingBatches.map((b) => b.users).sort()).toEqual([100, 50]);

    const small = pendingBatches.find((b) => b.users === 50)!;
    await settlePendingWinback(prisma, small.batch, false);
    expect([...rows.values()].filter((r) => r.winbackSentAt === null)).toHaveLength(50);
    expect(await listPendingWinback(prisma)).toHaveLength(1);
  });

  it("pages past users without a usable address to fill the run", async () => {
    const { prisma, rows } = fakePrisma(6);
    for (const id of ["u0", "u1", "u2"]) rows.get(id)!.email = `${id}@pages.plusgoogle.com`;
    await sendWinbackWave(prisma, resend(), wave(3));
    expect(send.mock.calls[0][0].map((e: { to: string }) => e.to)).toEqual([
      "u3@example.com",
      "u4@example.com",
      "u5@example.com",
    ]);
  });

  it("only emails the users its own claim took", async () => {
    const { prisma, rows } = fakePrisma(3);
    rows.get("u1")!.optOut = true; // unsubscribed after the wave was loaded
    await sendWinbackWave(prisma, resend(), wave(3));
    expect(send.mock.calls[0][0].map((e: { to: string }) => e.to)).toEqual(["u0@example.com", "u2@example.com"]);
  });

  it("refuses runs larger than the daily cap", async () => {
    const { prisma } = fakePrisma(1);
    await expect(sendWinbackWave(prisma, null, { segment: "recent", limit: MAX_PER_RUN + 1, now, log })).rejects.toThrow(
      /limit/,
    );
  });
});
