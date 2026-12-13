import { describe, expect, it, vi } from "vitest";

import {
  cancelSubscriptionAtPeriodEnd,
  findNamedAccount,
  inspectCredentials,
  isVerifiedSender,
  reactivateAccount,
  summarizeNamedAccount,
  updateNotificationSettings,
} from "../apps/web/lib/support/tools";

const goodCookie = "SID=a; HSID=b; __Secure-3PAPISID=c; " + "x=".padEnd(600, "y");
const baseUser = {
  id: "u1",
  ytmusicCookie: goodCookie,
  lastFmSessionKey: "k",
  subscriptionPlan: "free",
  updatedAt: new Date("2026-01-01"),
} as never;

const fakePrisma = () => ({ user: { update: vi.fn(async () => ({})) } }) as never;

describe("isVerifiedSender", () => {
  it("requires aligned authentication and no Reply-To mismatch", () => {
    expect(isVerifiedSender({ dmarc: "pass" }, "a@x.com", "a@x.com")).toBe(true);
    expect(isVerifiedSender({ dkim: "pass", spf: "pass" }, "a@x.com", "a@x.com")).toBe(true);
    expect(isVerifiedSender({ dkim: "pass", spf: "fail" }, "a@x.com", "a@x.com")).toBe(false);
    expect(isVerifiedSender({ dmarc: "pass" }, "a@x.com", "evil@y.com")).toBe(false);
    expect(isVerifiedSender(null, "a@x.com", "a@x.com")).toBe(false);
  });
});

describe("inspectCredentials", () => {
  it("never returns cookie values", () => {
    const d = inspectCredentials(baseUser);
    expect(JSON.stringify(d)).not.toContain("y".repeat(20));
    expect(d.hasRequiredKey).toBe(true);
    expect(d.looksTruncated).toBe(false);
  });
  it("flags a cookie without __Secure-3PAPISID", () => {
    expect(inspectCredentials({ ...(baseUser as object), ytmusicCookie: "SID=a" } as never).hasRequiredKey).toBe(false);
  });
});

describe("reactivateAccount", () => {
  it("reactivates, resets counters and queues a sync for free users", async () => {
    const prisma = fakePrisma();
    const r = await reactivateAccount(prisma, baseUser);
    expect(r.ok).toBe(true);
    expect((prisma as never as { user: { update: ReturnType<typeof vi.fn> } }).user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: expect.objectContaining({ isActive: true, consecutiveFailures: 0, authNotificationCount: 0, isFirstTimeReady: true }),
    });
  });
  it("refuses when the cookie was cleared or is unusable", async () => {
    const prisma = fakePrisma();
    expect((await reactivateAccount(prisma, { ...(baseUser as object), ytmusicCookie: null } as never)).ok).toBe(false);
    expect((await reactivateAccount(prisma, { ...(baseUser as object), ytmusicCookie: "SID=a" } as never)).ok).toBe(false);
    expect((await reactivateAccount(prisma, { ...(baseUser as object), lastFmSessionKey: null } as never)).ok).toBe(false);
  });
});

describe("updateNotificationSettings", () => {
  it("only ever uses the sender's own address", async () => {
    const prisma = fakePrisma();
    await updateNotificationSettings(prisma, baseUser, { senderAddress: "me@x.com", useSenderAddress: true, enabled: true });
    expect((prisma as never as { user: { update: ReturnType<typeof vi.fn> } }).user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { notificationsEnabled: true, notificationEmail: "me@x.com" },
    });
  });
});

describe("cancelSubscriptionAtPeriodEnd", () => {
  it("cancels at period end for live subscriptions only", async () => {
    const cancel = vi.fn(async () => ({}));
    const live = () => true;
    const r = await cancelSubscriptionAtPeriodEnd(cancel, { subscriptionId: "s1", subscriptionStatus: "active" } as never, live);
    expect(r.ok).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    const none = await cancelSubscriptionAtPeriodEnd(cancel, { subscriptionId: null, subscriptionStatus: null } as never, () => false);
    expect(none.ok).toBe(false);
  });
});

describe("findNamedAccount", () => {
  const prismaWith = (rows: object[]) => {
    const findMany = vi.fn(async () => rows);
    return { prisma: { user: { findMany } } as never, findMany };
  };

  it("matches email, notification email or Last.fm username exactly", async () => {
    const { prisma, findMany } = prismaWith([baseUser]);
    expect(await findNamedAccount(prisma, " @Someone ")).toBe(baseUser);
    const where = (findMany.mock.calls[0] as never as [{ where: { OR: object[] } }])[0].where;
    expect(where.OR).toEqual([
      { email: { equals: "Someone", mode: "insensitive" } },
      { notificationEmail: { equals: "Someone", mode: "insensitive" } },
      { lastFmUsername: { equals: "Someone", mode: "insensitive" } },
    ]);
  });

  it("returns nothing when none or several accounts match, or the input is empty", async () => {
    expect(await findNamedAccount(prismaWith([]).prisma, "x@y.com")).toBeNull();
    expect(await findNamedAccount(prismaWith([baseUser, baseUser]).prisma, "x@y.com")).toBeNull();
    const { prisma, findMany } = prismaWith([baseUser]);
    expect(await findNamedAccount(prisma, " ")).toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("summarizeNamedAccount", () => {
  const user = (over: object) =>
    ({ ...(baseUser as object), isActive: true, lastFailureType: null, consecutiveFailures: 0, lastSuccessfulScrobble: new Date("2026-12-01T10:00:00Z"), email: "owner@x.com", name: "Owner", ...over }) as never;

  it("says what the owner has to do", () => {
    expect(summarizeNamedAccount(null)).toEqual({ found: false });
    expect(summarizeNamedAccount(user({})).needs).toBe("nothing");
    expect(summarizeNamedAccount(user({})).scrobbling).toBe(true);
    expect(summarizeNamedAccount(user({ ytmusicCookie: null, isActive: false })).needs).toBe("new_youtube_cookie");
    expect(summarizeNamedAccount(user({ lastFailureType: "AUTH" })).needs).toBe("new_youtube_cookie");
    expect(summarizeNamedAccount(user({ ytmusicCookie: "SID=a" })).needs).toBe("full_cookie_header");
    expect(summarizeNamedAccount(user({ lastFmSessionKey: null })).needs).toBe("connect_lastfm");
    expect(summarizeNamedAccount(user({ isActive: false, lastFailureType: "NETWORK" })).needs).toBe("reactivation");
    const failing = summarizeNamedAccount(user({ consecutiveFailures: 3, lastFailureType: "LASTFM" }));
    expect(failing.needs).toBe("retrying");
    expect(failing.scrobbling).toBe(false);
    expect(summarizeNamedAccount(user({})).lastSuccessfulSync).toBe("2026-12-01T10:00:00.000Z");
  });

  it("never exposes the owner's email, name, plan or cookie", () => {
    const text = JSON.stringify(summarizeNamedAccount(user({})));
    expect(text).not.toContain("owner@x.com");
    expect(text).not.toContain("Owner");
    expect(text).not.toContain("free");
    expect(text).not.toContain("yyyy");
  });
});
