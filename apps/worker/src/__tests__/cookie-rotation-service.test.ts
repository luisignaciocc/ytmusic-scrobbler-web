import { beforeEach, describe, expect, it, vi } from "vitest";

import { CookieRotationService } from "../cookie-rotation.service";

const rotation = vi.hoisted(() => ({ active: 0, maxActive: 0 }));

vi.mock("../utils/cookie-rotation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/cookie-rotation")>()),
  rotateYTMusicCookie: async (cookie: string) => {
    rotation.active++;
    rotation.maxActive = Math.max(rotation.maxActive, rotation.active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    rotation.active--;
    return { status: "rotated", cookie: `${cookie}+r`, nextIntervalSeconds: 600 };
  },
}));

function serviceWith(users: { id: string; ytmusicCookie: string }[], stored: Map<string, string>) {
  const prisma = {
    user: {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-explicit-any
      findMany: vi.fn(async (_args: { where: any }) => users),
      updateMany: vi.fn(async ({ where, data }) => {
        if (stored.get(where.id) !== where.ytmusicCookie) return { count: 0 };
        stored.set(where.id, data.ytmusicCookie);
        return { count: 1 };
      }),
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { service: new CookieRotationService(prisma as any), prisma };
}

describe("CookieRotationService", () => {
  beforeEach(() => {
    rotation.active = 0;
    rotation.maxActive = 0;
  });

  it("only selects users whose session can still be alive", async () => {
    const { service, prisma } = serviceWith([], new Map());
    await service.rotateCookies();

    const { where } = prisma.user.findMany.mock.calls[0][0];
    expect(where.ytmusicCookie).toEqual({ not: null });
    expect(where.OR[0]).toEqual({ isActive: true });
    const since = where.OR[1].lastSuccessfulScrobble.gte as Date;
    expect(Date.now() - since.getTime()).toBeCloseTo(7 * 24 * 60 * 60 * 1000, -4);
  });

  it("rotates everyone a few at a time and stores the rotated cookie", async () => {
    const users = Array.from({ length: 10 }, (_, i) => ({ id: `u${i}`, ytmusicCookie: `c${i}` }));
    const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
    const { service } = serviceWith(users, stored);

    await service.rotateCookies();

    expect(rotation.maxActive).toBe(3);
    expect([...stored.values()]).toEqual(users.map((u) => `${u.ytmusicCookie}+r`));
  });

  it("keeps the pass, and its guard, running until every worker is done when a save fails", async () => {
    const users = Array.from({ length: 6 }, (_, i) => ({ id: `u${i}`, ytmusicCookie: `c${i}` }));
    const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
    const { service, prisma } = serviceWith(users, stored);
    const save = prisma.user.updateMany.getMockImplementation();
    prisma.user.updateMany.mockImplementation(async (args) => {
      if (args.where.id === "u0") throw new Error("db down");
      return save(args);
    });

    await expect(service.rotateCookies()).resolves.toBeUndefined();

    expect(rotation.active).toBe(0);
    expect([...stored.entries()].filter(([, c]) => c.endsWith("+r"))).toHaveLength(5);
  });

  it("keeps a cookie the user pasted while the rotation ran", async () => {
    const stored = new Map([["u1", "pasted-meanwhile"]]);
    const { service } = serviceWith([{ id: "u1", ytmusicCookie: "old" }], stored);

    await service.rotateCookies();

    expect(stored.get("u1")).toBe("pasted-meanwhile");
  });

  it("keeps both the stored and the rotated cookie out of a failed save's warning", async () => {
    const users = [{ id: "u1", ytmusicCookie: "SAPISID=stored-secret-value" }];
    const { service, prisma } = serviceWith(users, new Map());
    prisma.user.updateMany.mockImplementation(async ({ data }) => {
      throw new Error(`Invalid invocation: { data: { ytmusicCookie: "${data.ytmusicCookie}" } }`);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const warn = vi.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);

    await service.rotateCookies();

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(logged).toContain("Invalid invocation");
    expect(logged).not.toContain("stored-secret-value");
    // The mocked rotation appends "+r": only redacting the stored cookie would leave it.
    expect(logged).not.toContain("+r");
  });
});
