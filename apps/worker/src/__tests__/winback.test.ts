import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_PER_RUN, sendWinbackWave, winbackEmail, winbackWhere } from "../winback";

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
        OR: [{ lastNotificationSent: null }, { lastNotificationSent: { lt: daysAgo(30) } }],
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

function fakePrisma(count: number) {
  const users = Array.from({ length: count }, (_, i) => ({
    id: `u${i}`,
    email: `u${i}@example.com`,
    name: `User ${i}`,
    lastFmSessionKey: i % 2 ? "k" : null,
  }));
  const sentAt = new Map<string, Date | null>(users.map((u) => [u.id, null]));
  const prisma = {
    user: {
      count: vi.fn(async () => users.length),
      findMany: vi.fn(async (args: { take?: number; where: { id?: { in: string[] }; winbackSentAt?: Date } }) => {
        if (args.where.id) {
          return args.where.id.in.filter((id) => sentAt.get(id) === args.where.winbackSentAt).map((id) => ({ id }));
        }
        return users.slice(0, args.take);
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: { id: { in: string[] }; winbackSentAt: Date | null }; data: { winbackSentAt: Date | null } }) => {
          for (const id of where.id.in) {
            if (sentAt.get(id) === where.winbackSentAt) sentAt.set(id, data.winbackSentAt);
          }
          return { count: 0 };
        },
      ),
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { prisma: prisma as any, sentAt };
}

describe("sendWinbackWave", () => {
  const log = () => {};
  let send: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    send = vi.fn(async () => ({ data: { data: [] }, error: null }));
  });

  it("is a dry run unless told to send", async () => {
    const { prisma, sentAt } = fakePrisma(3);
    const result = await sendWinbackWave(prisma, { batch: { send } } as never, { segment: "recent", limit: 3, now, log });
    expect(result).toEqual({ eligible: 3, sent: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect([...sentAt.values()].every((v) => v === null)).toBe(true);
  });

  it("sends in batches of 100 and marks everyone it sent to", async () => {
    const { prisma, sentAt } = fakePrisma(150);
    const result = await sendWinbackWave(prisma, { batch: { send } } as never, {
      segment: "recent",
      limit: 150,
      send: true,
      now,
      log,
    });
    expect(result.sent).toBe(150);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toHaveLength(100);
    expect(send.mock.calls[0][0][0]).toMatchObject({
      to: "u0@example.com",
      headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
    expect([...sentAt.values()].every((v) => v === now)).toBe(true);
  });

  it("releases the batch and stops when a send fails", async () => {
    const { prisma, sentAt } = fakePrisma(150);
    send.mockResolvedValueOnce({ data: null, error: { message: "domain not verified" } });
    const result = await sendWinbackWave(prisma, { batch: { send } } as never, {
      segment: "recent",
      limit: 150,
      send: true,
      now,
      log,
    });
    expect(result.sent).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect([...sentAt.values()].every((v) => v === null)).toBe(true);
  });

  it("never emails someone another run already claimed", async () => {
    const { prisma, sentAt } = fakePrisma(3);
    sentAt.set("u1", daysAgo(1));
    await sendWinbackWave(prisma, { batch: { send } } as never, { segment: "recent", limit: 3, send: true, now, log });
    expect(send.mock.calls[0][0].map((e: { to: string }) => e.to)).toEqual(["u0@example.com", "u2@example.com"]);
  });

  it("refuses runs larger than the daily cap", async () => {
    const { prisma } = fakePrisma(1);
    await expect(
      sendWinbackWave(prisma, null, { segment: "recent", limit: MAX_PER_RUN + 1, now, log }),
    ).rejects.toThrow(/limit/);
  });
});
