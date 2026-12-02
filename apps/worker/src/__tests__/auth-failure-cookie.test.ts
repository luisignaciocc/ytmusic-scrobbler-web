import { describe, expect, it, vi } from "vitest";

import { AppConsumer } from "../app.consumer";

function consumerWith(storedCookie: string | null) {
  const db = { cookie: storedCookie };
  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({ consecutiveFailures: 0, lastFailureType: null })),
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
  return { consumer, db };
}

describe("auth failure and the stored cookie", () => {
  it("clears the cookie that failed", async () => {
    const { consumer, db } = consumerWith("old");
    await consumer.handleUserFailure("u1", "AUTH", "expired", "old");
    expect(db.cookie).toBeNull();
  });

  it("keeps a cookie rotated while the failing request ran", async () => {
    const { consumer, db } = consumerWith("rotated");
    await consumer.handleUserFailure("u1", "AUTH", "expired", "old");
    expect(db.cookie).toBe("rotated");
  });

  it("leaves the cookie alone on other failures", async () => {
    const { consumer, db } = consumerWith("old");
    await consumer.handleUserFailure("u1", "NETWORK", "timeout", "old");
    expect(db.cookie).toBe("old");
  });
});
