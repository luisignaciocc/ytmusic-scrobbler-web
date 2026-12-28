import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CookieRotationService } from "../cookie-rotation.service";

const rotation = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  delayMs: 5,
  /** Cookies whose rotation waits for `release` instead of the delay. */
  hang: new Set<string>(),
  release: [] as (() => void)[],
  /** Cookies in the order their rotation started. */
  started: [] as string[],
  /** The signal each rotation was given. */
  signals: [] as (AbortSignal | undefined)[],
  /** What the rotation of a cookie returns instead of a successful one. */
  outcome: new Map<string, Record<string, unknown>>(),
}));

vi.mock("../utils/cookie-rotation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/cookie-rotation")>()),
  rotateYTMusicCookie: async (cookie: string, _fetch: unknown, options?: { signal?: AbortSignal }) => {
    rotation.started.push(cookie);
    rotation.signals.push(options?.signal);
    rotation.active++;
    rotation.maxActive = Math.max(rotation.maxActive, rotation.active);
    await new Promise<void>((resolve) => {
      if (rotation.hang.has(cookie)) rotation.release.push(resolve);
      else setTimeout(resolve, rotation.delayMs);
    });
    rotation.active--;
    const outcome = rotation.outcome.get(cookie);
    if (outcome) return outcome;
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
    rotation.delayMs = 5;
    rotation.hang.clear();
    rotation.release = [];
    rotation.started = [];
    rotation.signals = [];
    rotation.outcome.clear();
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

  describe("when a pass hangs", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function spyLogs(service: CookieRotationService) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const logger = (service as any).logger;
      return {
        warn: vi.spyOn(logger, "warn").mockImplementation(() => undefined),
        log: vi.spyOn(logger, "log").mockImplementation(() => undefined),
      };
    }

    it("gives up on a rotation that never returns, counts it as failed and goes on", async () => {
      const users = Array.from({ length: 4 }, (_, i) => ({ id: `u${i}`, ytmusicCookie: `c${i}` }));
      const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
      rotation.hang.add("c0");
      const { service } = serviceWith(users, stored);
      const { warn, log } = spyLogs(service);

      const pass = service.rotateCookies();
      // u0 may be shuffled last and start a few ms in.
      await vi.advanceTimersByTimeAsync(61_000);
      await pass;

      expect(warn).toHaveBeenCalledWith("Cookie rotation for user u0 gave up after 60s while rotating");
      expect(String(log.mock.calls[0][0])).toMatch(/4 users in 60s, 3 rotated, 0 unchanged, 1 failed/);
      expect(stored.get("u0")).toBe("c0");
      expect(stored.get("u3")).toBe("c3+r");
    });

    it("says when it was the database save that never returned", async () => {
      const stored = new Map([["u1", "c1"]]);
      const { service, prisma } = serviceWith([{ id: "u1", ytmusicCookie: "c1" }], stored);
      prisma.user.updateMany.mockImplementation(() => new Promise(() => undefined));
      const { warn, log } = spyLogs(service);

      const pass = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await pass;

      expect(warn).toHaveBeenCalledWith("Cookie rotation for user u1 gave up after 60s while saving");
      expect(String(log.mock.calls[0][0])).toMatch(/0 rotated, 0 unchanged, 1 failed/);
    });

    it("keeps a rotation that finishes after the deadline, without counting it", async () => {
      const stored = new Map([["u1", "c1"]]);
      rotation.hang.add("c1");
      const { service } = serviceWith([{ id: "u1", ytmusicCookie: "c1" }], stored);
      const { warn, log } = spyLogs(service);

      const pass = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await pass;
      expect(String(log.mock.calls[0][0])).toMatch(/0 rotated, 0 unchanged, 1 failed/);

      await vi.advanceTimersByTimeAsync(15_000);
      rotation.release.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);

      // Google already rotated the session: losing the new cookie would kill it.
      expect(stored.get("u1")).toBe("c1+r");
      expect(warn).toHaveBeenLastCalledWith(
        "Cookie rotation for user u1 finished 75s after it started, past the deadline",
      );
    });

    it("starts no more users once the pass runs out of time", async () => {
      const users = Array.from({ length: 30 }, (_, i) => ({ id: `u${i}`, ytmusicCookie: `c${i}` }));
      const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
      rotation.delayMs = 50_000;
      const { service } = serviceWith(users, stored);
      const { log } = spyLogs(service);

      const pass = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await pass;

      // 3 workers, 50 s each: users start at 0, 50, …, 400 s; at 450 s the 7-minute budget is spent.
      expect(String(log.mock.calls[0][0])).toMatch(/30 users in 450s, 27 rotated, .* 3 skipped \(out of time\)$/);
      expect([...stored.values()].filter((c) => c.endsWith("+r"))).toHaveLength(27);
    });

    it("releases the guard of a pass older than nine minutes, with a warning", async () => {
      const { service, prisma } = serviceWith([], new Map());
      const finishFirst: (() => void)[] = [];
      prisma.user.findMany.mockImplementationOnce(
        () => new Promise((resolve) => finishFirst.push(() => resolve([]))),
      );
      const { warn } = spyLogs(service);

      void service.rotateCookies();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await service.rotateCookies();
      expect(warn).toHaveBeenLastCalledWith("Previous cookie rotation still running, skipping this one");
      expect(prisma.user.findMany).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await service.rotateCookies();
      expect(warn).toHaveBeenLastCalledWith(
        "Previous cookie rotation started 540s ago and never finished, starting a new one anyway",
      );
      expect(prisma.user.findMany).toHaveBeenCalledTimes(2);
    });

    it("does not let the abandoned pass release the guard of the one that replaced it", async () => {
      const { service, prisma } = serviceWith([], new Map());
      const finish: (() => void)[] = [];
      prisma.user.findMany.mockImplementation(
        () => new Promise((resolve) => finish.push(() => resolve([]))),
      );
      const { warn } = spyLogs(service);

      void service.rotateCookies();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      void service.rotateCookies();
      expect(prisma.user.findMany).toHaveBeenCalledTimes(2);

      finish[0]();
      await vi.advanceTimersByTimeAsync(60_000);
      await service.rotateCookies();

      expect(warn).toHaveBeenLastCalledWith("Previous cookie rotation still running, skipping this one");
      expect(prisma.user.findMany).toHaveBeenCalledTimes(2);
    });
  
    it("does not rotate a user again while an abandoned rotation of theirs is still running", async () => {
      const users = [
        { id: "u1", ytmusicCookie: "c1" },
        { id: "u2", ytmusicCookie: "c2" },
      ];
      const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
      rotation.hang.add("c1");
      const { service } = serviceWith(users, stored);
      const { log } = spyLogs(service);

      const first = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await first;
      const second = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await second;

      expect(rotation.started.filter((c) => c === "c1")).toHaveLength(1);
      expect(String(log.mock.calls[1][0])).toMatch(/, 1 still rotating from an earlier pass$/);

      // Once it ends, the next pass rotates that user again.
      rotation.release.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      rotation.hang.clear();
      const third = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await third;
      expect(rotation.started.filter((c) => c.startsWith("c1"))).toHaveLength(2);
    });

    it("rotates nobody from a pass whose user query returned after it was replaced", async () => {
      const users = [{ id: "u1", ytmusicCookie: "c1" }];
      const stored = new Map(users.map((u) => [u.id, u.ytmusicCookie]));
      const { service, prisma } = serviceWith(users, stored);
      let finishFirst: (value: typeof users) => void = () => undefined;
      prisma.user.findMany.mockImplementationOnce(
        () => new Promise((resolve) => (finishFirst = resolve)),
      );
      const { log } = spyLogs(service);

      const first = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const second = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await second;
      finishFirst(users);
      await first;

      expect(rotation.started).toEqual(["c1"]);
      expect(String(log.mock.calls[1][0])).toMatch(/1 skipped \(pass replaced\)$/);
    });

    it("takes users in a different order each pass, so the same ones are not always left out", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      const users = Array.from({ length: 4 }, (_, i) => ({ id: `u${i}`, ytmusicCookie: `c${i}` }));
      const { service } = serviceWith(users, new Map(users.map((u) => [u.id, u.ytmusicCookie])));
      spyLogs(service);

      const pass = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await pass;

      expect(rotation.started).toEqual(["c1", "c2", "c3", "c0"]);
      vi.mocked(Math.random).mockRestore();
    });
  
    it("aborts the rotation it gives up on, so its requests stop", async () => {
      rotation.hang.add("c1");
      const { service } = serviceWith([{ id: "u1", ytmusicCookie: "c1" }], new Map([["u1", "c1"]]));
      spyLogs(service);

      const pass = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await pass;

      expect(rotation.signals[0]?.aborted).toBe(true);
    });

    it("rotates a user again once an abandoned rotation of theirs is five minutes old", async () => {
      const users = [{ id: "u1", ytmusicCookie: "c1" }];
      const stored = new Map([["u1", "c1"]]);
      rotation.hang.add("c1");
      const { service } = serviceWith(users, stored);
      const { warn } = spyLogs(service);

      const first = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await first;
      rotation.hang.clear();
      await vi.advanceTimersByTimeAsync(4 * 60_000);

      const second = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await second;

      expect(rotation.started).toEqual(["c1", "c1"]);
      expect(warn).toHaveBeenCalledWith(
        "Cookie rotation for user u1 started 300s ago and never ended, rotating again",
      );
      expect(stored.get("u1")).toBe("c1+r");

      // The first rotation ending late must not release the second one's
      // reservation (it has already ended here, so nothing is reserved).
      rotation.release.forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((service as any).inFlight.size).toBe(0);
    });
  
    it("never rotates a user again while their save is still pending", async () => {
      const { service, prisma } = serviceWith([{ id: "u1", ytmusicCookie: "c1" }], new Map([["u1", "c1"]]));
      prisma.user.updateMany.mockImplementation(() => new Promise(() => undefined));
      const { warn, log } = spyLogs(service);

      const first = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(60_000);
      await first;
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      const second = service.rotateCookies();
      await vi.advanceTimersByTimeAsync(1_000);
      await second;

      expect(rotation.started).toEqual(["c1"]);
      expect(warn).toHaveBeenCalledWith(
        "Cookie rotation for user u1 has been saving for 600s, not rotating again until the save ends",
      );
      expect(String(log.mock.calls[1][0])).toMatch(/1 still rotating from an earlier pass$/);
    });
  });

  describe("with a dead cookie", () => {
    const dead = { status: "failed", reason: "RotateCookiesPage 401", dead: true };

    afterEach(() => vi.useRealTimers());

    function setup(cookie = "dead") {
      const users = [{ id: "u1", ytmusicCookie: cookie }];
      const stored = new Map([["u1", cookie]]);
      const { service, prisma } = serviceWith(users, stored);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const logger = (service as any).logger;
      const log = vi.spyOn(logger, "log").mockImplementation(() => undefined);
      vi.spyOn(logger, "debug").mockImplementation(() => undefined);
      return { service, prisma, users, stored, log };
    }
    const tries = () => rotation.started.length;

    it("sets it aside after three dead failures in a row and says so in the summary", async () => {
      rotation.outcome.set("dead", dead);
      const { service, log } = setup();

      for (let i = 0; i < 5; i++) await service.rotateCookies();

      expect(tries()).toBe(3);
      const summaries = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("Cookie rotation:"));
      expect(summaries[2]).toContain("1 failed");
      expect(summaries[3]).toContain("0 failed");
      expect(summaries[3]).toContain(", 1 set aside (dead cookie)");
      expect(log.mock.calls.filter(([line]) => String(line).includes("set aside, retried"))).toHaveLength(1);
    });

    it("tries it once a day, and sets it aside again when it still fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      rotation.outcome.set("dead", dead);
      const { service } = setup();
      for (let i = 0; i < 3; i++) await service.rotateCookies();

      vi.setSystemTime(Date.now() + 23 * 60 * 60_000);
      await service.rotateCookies();
      expect(tries()).toBe(3);

      vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
      await service.rotateCookies();
      expect(tries()).toBe(4);
      await service.rotateCookies();
      expect(tries()).toBe(4);
    });

    it("rotates it again as soon as the user pastes a new cookie", async () => {
      rotation.outcome.set("dead", dead);
      const { service, users, stored } = setup();
      for (let i = 0; i < 3; i++) await service.rotateCookies();

      users[0].ytmusicCookie = "fresh";
      stored.set("u1", "fresh");
      await service.rotateCookies();

      expect(rotation.started.at(-1)).toBe("fresh");
      expect(stored.get("u1")).toBe("fresh+r");
    });

    it("starts the count over after a successful rotation", async () => {
      rotation.outcome.set("c", dead);
      const { service, users, stored } = setup("c");
      await service.rotateCookies();
      await service.rotateCookies();
      rotation.outcome.delete("c");
      await service.rotateCookies(); // rotated: stored becomes c+r
      users[0].ytmusicCookie = stored.get("u1")!;
      rotation.outcome.set(users[0].ytmusicCookie, dead);
      await service.rotateCookies();
      await service.rotateCookies();
      await service.rotateCookies();

      expect(tries()).toBe(6);
    });

    it("waits another day when a daily retry fails in a way that may pass", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      rotation.outcome.set("dead", dead);
      const { service } = setup();
      for (let i = 0; i < 3; i++) await service.rotateCookies();

      rotation.outcome.set("dead", { status: "failed", reason: "RotateCookiesPage 403" });
      vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
      await service.rotateCookies();
      expect(tries()).toBe(4);
      await service.rotateCookies();
      expect(tries()).toBe(4);

      rotation.outcome.set("dead", dead);
      vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
      await service.rotateCookies();
      await service.rotateCookies();
      expect(tries()).toBe(5);
    });

    it("keeps the count when a failure that may pass still changed the stored cookie", async () => {
      const { service, users, stored } = setup("c0");
      rotation.outcome.set("c0", dead);
      await service.rotateCookies();
      await service.rotateCookies();
      rotation.outcome.set("c0", { status: "failed", reason: "RotateCookies 500", cookie: "c1" });
      await service.rotateCookies();
      users[0].ytmusicCookie = stored.get("u1")!;
      expect(users[0].ytmusicCookie).toBe("c1");
      rotation.outcome.set("c1", dead);
      await service.rotateCookies();
      await service.rotateCookies();

      expect(tries()).toBe(4);
    });

    it("keeps trying a cookie whose failures may pass", async () => {
      rotation.outcome.set("flaky", { status: "failed", reason: "RotateCookiesPage 403" });
      const { service } = setup("flaky");

      for (let i = 0; i < 5; i++) await service.rotateCookies();

      expect(tries()).toBe(5);
    });

    it("follows the cookie it stored when Google changed some before failing", async () => {
      const { service, users, stored } = setup("c0");
      rotation.outcome.set("c0", { ...dead, cookie: "c1" });
      await service.rotateCookies();
      users[0].ytmusicCookie = stored.get("u1")!;
      expect(users[0].ytmusicCookie).toBe("c1");
      rotation.outcome.set("c1", { ...dead, cookie: "c2" });
      await service.rotateCookies();
      users[0].ytmusicCookie = stored.get("u1")!;
      rotation.outcome.set("c2", dead);
      await service.rotateCookies();
      await service.rotateCookies();

      expect(tries()).toBe(3);
    });
  });
});
