import { describe, expect, it, vi } from "vitest";

import { AppConsumer } from "../app.consumer";

function consumerWith(storedCookie: string | null) {
  const db = { cookie: storedCookie };
  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({
        consecutiveFailures: 0,
        lastFailureType: null,
        ytmusicCookie: db.cookie,
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async ({ where, data }) => {
        if (where.ytmusicCookie !== db.cookie) return { count: 0 };
        db.cookie = data.ytmusicCookie;
        return { count: 1 };
      }),
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const consumer = new AppConsumer(prisma as any) as any;
  return { consumer, db, prisma };
}

describe("auth failure and the stored cookie", () => {
  it("clears the cookie that failed", async () => {
    const { consumer, db } = consumerWith("old");
    await consumer.handleUserFailure("u1", "AUTH", "expired", "old");
    expect(db.cookie).toBeNull();
  });

  it("ignores an auth failure from a cookie rotated while the request ran", async () => {
    const { consumer, db, prisma } = consumerWith("rotated");
    const result = await consumer.handleUserFailure("u1", "AUTH", "expired", "old");
    expect(result).toEqual({ deactivated: false, stale: true });
    expect(db.cookie).toBe("rotated");
    // No failure is counted, so the user is neither paused nor deactivated.
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("counts the failure of the cookie that is still stored", async () => {
    const { consumer, prisma } = consumerWith("old");
    const result = await consumer.handleUserFailure("u1", "AUTH", "expired", "old");
    expect(result).toEqual({ deactivated: false, stale: false });
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
  });

  it("leaves the cookie alone on other failures", async () => {
    const { consumer, db } = consumerWith("old");
    await consumer.handleUserFailure("u1", "NETWORK", "timeout", "old");
    expect(db.cookie).toBe("old");
  });
});
