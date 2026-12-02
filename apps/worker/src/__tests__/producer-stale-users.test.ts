import { describe, expect, it, vi } from "vitest";

import { AppProducer } from "../app.producer";

type Row = {
  id: string;
  subscriptionPlan: string;
  isActive: boolean;
  ytmusicCookie: string | null;
  lastFmSessionKey: string | null;
  lastSuccessfulScrobble: Date | null;
  isFirstTimeReady: boolean;
};

// Evaluates the subset of Prisma's where syntax the producer's cleanup uses.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function matches(row: Row, where: any): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as object[]).some((c) => matches(row, c));
    const value = row[key as keyof Row];
    if (condition && typeof condition === "object" && "lt" in condition) {
      return value instanceof Date && value < (condition as { lt: Date }).lt;
    }
    return value === condition;
  });
}

function producerWith(rows: Row[]) {
  const prisma = {
    user: {
      findMany: vi.fn(async () =>
        rows
          .filter((r) => r.isActive)
          .map((r) => ({ ...r, consecutiveFailures: 0, lastFailureType: null, lastFailedAt: null })),
      ),
      updateMany: vi.fn(async ({ where, data }) => {
        for (const row of rows) if (matches(row, where)) Object.assign(row, data);
        return { count: 0 };
      }),
    },
  };
  const queue = { addBulk: vi.fn() };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new AppProducer(queue as any, prisma as any);
}

const longAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

describe("producer stale-user cleanup", () => {
  it("does not pause a user who just reconnected after a long failure", async () => {
    const reconnected: Row = {
      id: "u1",
      subscriptionPlan: "pro",
      isActive: true,
      ytmusicCookie: "cookie",
      lastFmSessionKey: "key",
      lastSuccessfulScrobble: longAgo,
      isFirstTimeReady: true,
    };
    await producerWith([reconnected]).scrobbleProUsers();
    expect(reconnected.isActive).toBe(true);
  });

  it("still pauses a user whose checks have not succeeded for days", async () => {
    const stale: Row = {
      id: "u2",
      subscriptionPlan: "pro",
      isActive: true,
      ytmusicCookie: "cookie",
      lastFmSessionKey: "key",
      lastSuccessfulScrobble: longAgo,
      isFirstTimeReady: false,
    };
    await producerWith([stale]).scrobbleProUsers();
    expect(stale.isActive).toBe(false);
  });
});
