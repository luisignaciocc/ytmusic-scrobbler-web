import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppConsumer } from "../app.consumer";
import { checkYTSession } from "../utils/cookie-rotation";
import { diagnoseEmptyHistory } from "../utils/empty-history";
import { pageLoginState } from "../utils/functions";

const diagnosis = vi.hoisted(() => ({
  verdict: "alive" as "alive" | "dead" | "unknown",
  /** The page's LOGGED_IN; by default true only for a live session. */
  loggedIn: undefined as boolean | undefined,
  songs: [] as object[],
  /** Makes the first history fetch throw instead of coming back empty. */
  fetchError: undefined as Error | undefined,
  /** What the first history fetch returns. */
  history: [] as object[],
  /** Makes every Last.fm scrobble throw. */
  scrobbleError: undefined as Error | undefined,
  // Simulates cookie rotation storing a new cookie while the diagnosis runs.
  onDiagnose: undefined as undefined | (() => void),
}));

// The consumer tests below replace the diagnosis; the util tests call the
// real one through vi.importActual.
vi.mock("../utils/empty-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/empty-history")>();
  return {
    ...actual,
    diagnoseEmptyHistory: vi.fn(async () => {
      diagnosis.onDiagnose?.();
      return {
        verdict: diagnosis.verdict,
        loggedIn: diagnosis.loggedIn ?? diagnosis.verdict === "alive",
        songsOnRetry: diagnosis.songs.length,
        songs: diagnosis.songs,
        session: diagnosis.verdict,
      };
    }),
  };
});

vi.mock("../utils/functions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/functions")>()),
  getYTMusicHistoryFromPage: async () => {
    if (diagnosis.fetchError) throw diagnosis.fetchError;
    return diagnosis.history;
  },
  scrobbleSong: async () => {
    if (diagnosis.scrobbleError) throw diagnosis.scrobbleError;
  },
}));

const realDiagnose: typeof diagnoseEmptyHistory = async (...args) => {
  const actual = await vi.importActual<typeof import("../utils/empty-history")>(
    "../utils/empty-history",
  );
  return actual.diagnoseEmptyHistory(...args);
};

const page = (loggedIn: boolean) =>
  `<script>ytcfg.set({"LOGGED_IN":${loggedIn},"PAGE_CL":1})</script>`;

describe("pageLoginState", () => {
  it("reads LOGGED_IN from the page config", () => {
    expect(pageLoginState(page(true))).toBe(true);
    expect(pageLoginState(page(false))).toBe(false);
    expect(pageLoginState("<html></html>")).toBeNull();
  });
});

describe("checkYTSession", () => {
  const respond = (status: number, body = "") =>
    vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

  it("is alive when RotateCookiesPage serves its init token", async () => {
    expect(await checkYTSession("SID=a", respond(200, "init('-123', 1, 0, 2)"))).toBe("alive");
  });

  it("is dead only on 401", async () => {
    expect(await checkYTSession("SID=a", respond(401))).toBe("dead");
  });

  it("does not take a 403 (it may be a block on our IP) as a dead session", async () => {
    expect(await checkYTSession("SID=a", respond(403))).toBe("unknown");
  });

  it("is unknown on other answers and on network errors", async () => {
    expect(await checkYTSession("SID=a", respond(500))).toBe("unknown");
    expect(await checkYTSession("SID=a", respond(200, "no token"))).toBe("unknown");
    const failing = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await checkYTSession("SID=a", failing)).toBe("unknown");
  });

  it("never follows a redirect or sends anything but a GET", async () => {
    const fetchImpl = respond(401);
    await checkYTSession("SID=a", fetchImpl);
    const init = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0][1];
    expect(init.method).toBeUndefined();
    expect(init.redirect).toBe("manual");
  });
});

describe("diagnoseEmptyHistory", () => {
  const run = (html: string | Error, session: "alive" | "dead" | "unknown") =>
    realDiagnose("SID=a", {
      fetchPage: async () => {
        if (html instanceof Error) throw html;
        return html;
      },
      checkSession: async () => session,
    });

  it("keeps a session the page still shows as signed in", async () => {
    expect((await run(page(true), "unknown")).verdict).toBe("alive");
  });

  it("lets Google decide when the page shows signed out", async () => {
    expect((await run(page(false), "dead")).verdict).toBe("dead");
    expect((await run(page(false), "alive")).verdict).toBe("alive");
    expect((await run(page(false), "unknown")).verdict).toBe("dead");
  });

  it("does not clear anything when neither check can tell", async () => {
    const result = await run(new Error("timeout"), "unknown");
    expect(result).toMatchObject({ verdict: "unknown", loggedIn: null, songsOnRetry: null });
  });

  it("trusts a 401 when the page could not be fetched again", async () => {
    expect((await run(new Error("timeout"), "dead")).verdict).toBe("dead");
  });
});

describe("the consumer on an empty history", () => {
  function setup(priorFailures = 0, priorFailureType: string | null = null) {
    const db = {
      cookie: "stored" as string | null,
      failureType: priorFailureType,
      failures: priorFailures,
      isActive: true,
      succeeded: false,
      // Simulates another job for the user succeeding just before the pause.
      beforePause: undefined as undefined | (() => void),
    };
    const prisma = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "u1",
          name: "Test",
          email: "t@example.com",
          lastFmSessionKey: "k",
          lastFmUsername: "t",
          ytmusicCookie: db.cookie,
          subscriptionPlan: "free",
          consecutiveFailures: db.failures,
          lastFailureType: db.failureType,
          notificationsEnabled: true,
          authNotificationCount: 0,
          lastNotificationSent: null,
        })),
        update: vi.fn(async ({ data }) => {
          if (data.lastFailureType) db.failureType = data.lastFailureType;
          if (data.consecutiveFailures === 0) db.succeeded = true;
          else if (typeof data.consecutiveFailures === "number") db.failures = data.consecutiveFailures;
          if (data.isActive === false) db.isActive = false;
          return {};
        }),
        updateMany: vi.fn(async ({ where, data }) => {
          if (data.isActive === false) db.beforePause?.();
          if (where.ytmusicCookie !== db.cookie) return { count: 0 };
          if ("consecutiveFailures" in where && where.consecutiveFailures !== db.failures)
            return { count: 0 };
          if ("lastFailureType" in where && where.lastFailureType !== db.failureType)
            return { count: 0 };
          if ("ytmusicCookie" in data) db.cookie = data.ytmusicCookie;
          if (data.lastFailureType) db.failureType = data.lastFailureType;
          if (data.consecutiveFailures?.increment) db.failures += 1;
          if (data.isActive === false) db.isActive = false;
          return { count: 1 };
        }),
      },
      song: { findMany: vi.fn(async () => []) },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const consumer = new AppConsumer(prisma as any) as any;
    const notify = vi
      .spyOn(consumer, "sendAuthFailureNotification")
      .mockResolvedValue(undefined);
    const job = {
      data: { userId: "u1" },
      log: () => undefined,
      progress: async () => undefined,
      moveToFailed: async (e: unknown) => {
        throw new Error(`job failed: ${JSON.stringify(e)}`);
      },
    };
    return { run: () => consumer.scrobble(job), db, notify };
  }

  beforeEach(() => {
    process.env.LAST_FM_API_KEY = "x";
    process.env.LAST_FM_API_SECRET = "y";
    diagnosis.songs = [];
    diagnosis.loggedIn = undefined;
    diagnosis.fetchError = undefined;
    diagnosis.history = [];
    diagnosis.scrobbleError = undefined;
    diagnosis.onDiagnose = undefined;
  });

  it("keeps the cookie and tells nobody while the session is alive", async () => {
    diagnosis.verdict = "alive";
    const { run, db, notify } = setup();

    const result = await run();

    expect(result).toMatchObject({ status: "success", emptyHistory: true });
    expect(db.cookie).toBe("stored");
    expect(db.failureType).toBe("TEMPORARY");
    expect(db.failures).toBe(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    ["alive", "TEMPORARY", 14],
    ["unknown", "NETWORK", 7],
  ] as const)(
    "deactivates at the %s threshold (%s, failure %i + 1), keeps the cookie and says so by email",
    async (verdict, type, prior) => {
      diagnosis.verdict = verdict;
      const below = setup(prior - 1);
      await below.run();
      expect(below.db).toMatchObject({ failures: prior, isActive: true, failureType: type });

      const at = setup(prior);
      await at.run();
      expect(at.db).toMatchObject({
        failures: prior + 1,
        isActive: false,
        failureType: type,
        cookie: "stored",
      });
      expect(below.notify).not.toHaveBeenCalled();
      expect(at.notify).toHaveBeenCalledTimes(1);
      expect(at.notify.mock.calls[0][2]).toBe("paused");
    },
  );

  describe("a page served signed out while RotateCookiesPage says alive", () => {
    beforeEach(() => {
      diagnosis.verdict = "alive";
      diagnosis.loggedIn = false;
    });

    it("keeps the cookie the first times, as a LOGGED_OUT failure", async () => {
      const first = setup();
      await first.run();
      expect(first.db).toMatchObject({ cookie: "stored", failureType: "LOGGED_OUT", failures: 1 });

      const second = setup(1, "LOGGED_OUT");
      await second.run();
      expect(second.db).toMatchObject({ cookie: "stored", failureType: "LOGGED_OUT", failures: 2 });
      expect(first.notify).not.toHaveBeenCalled();
      expect(second.notify).not.toHaveBeenCalled();
    });

    it("treats the third in a row as a dead session: cookie cleared, user emailed", async () => {
      const { run, db, notify } = setup(2, "LOGGED_OUT");

      const result = await run();

      expect(result).toMatchObject({ authError: true });
      expect(db.cookie).toBeNull();
      expect(db.failureType).toBe("AUTH");
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][2]).toBe("silent");
    });

    it("keeps the cookie when another job changed the failure count meanwhile", async () => {
      const { run, db, notify } = setup(2, "LOGGED_OUT");
      // Another job succeeded while this one fetched the history.
      diagnosis.onDiagnose = () => {
        db.failures = 0;
        db.failureType = null;
      };

      await run();

      expect(db).toMatchObject({ cookie: "stored", failureType: "LOGGED_OUT", failures: 1 });
      expect(notify).not.toHaveBeenCalled();
    });

    it("starts counting again when the failures before were of another kind", async () => {
      const { run, db, notify } = setup(5, "NETWORK");

      await run();

      expect(db).toMatchObject({ cookie: "stored", failureType: "LOGGED_OUT", failures: 6 });
      expect(notify).not.toHaveBeenCalled();
    });

    it("still keeps a session whose page says signed in", async () => {
      diagnosis.loggedIn = true;
      const { run, db } = setup(2, "LOGGED_OUT");

      await run();

      expect(db).toMatchObject({ cookie: "stored", failureType: "TEMPORARY" });
    });
  });

  it("blames Last.fm, not the cookie, when a scrobble keeps failing with a network error", async () => {
    diagnosis.history = [{ title: "Song", artist: "A", album: "B", playedAt: "Today" }];
    diagnosis.scrobbleError = new Error("ECONNRESET talking to ws.audioscrobbler");
    const { run, db, notify } = setup(7, "NETWORK");

    await expect(run()).rejects.toThrow(/job failed/);

    expect(db).toMatchObject({ failures: 8, isActive: false, cookie: "stored" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][2]).toBe("lastfm");
  });

  it("counts a fetch error once, and emails once when it pauses the account", async () => {
    diagnosis.fetchError = new Error("ECONNRESET while fetching history");
    const { run, db, notify } = setup(7);

    await expect(run()).rejects.toThrow(/job failed/);

    expect(db.failures).toBe(8);
    expect(db.isActive).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][2]).toBe("paused");
  });

  it("does not pause an account another job reset meanwhile", async () => {
    diagnosis.verdict = "alive";
    const { run, db } = setup(14);
    db.beforePause = () => {
      db.failures = 0;
      db.failureType = null;
    };

    await run();

    expect(db.isActive).toBe(true);
  });

  it("does not count the failure against a cookie rotated during the diagnosis", async () => {
    diagnosis.verdict = "alive";
    const { run, db, notify } = setup();
    diagnosis.onDiagnose = () => {
      db.cookie = "rotated";
    };

    const result = await run();

    expect(result).toMatchObject({ staleCookie: true });
    expect(db.cookie).toBe("rotated");
    expect(db.failureType).toBeNull();
    expect(db.failures).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("carries on with the songs when the retry finds them", async () => {
    diagnosis.verdict = "alive";
    diagnosis.songs = [{ title: "Old", artist: "A", album: "B", playedAt: "Last week" }];
    const { run, db, notify } = setup();

    const result = await run();

    expect(result).not.toMatchObject({ emptyHistory: true });
    expect(db.failureType).toBeNull();
    expect(db.succeeded).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps the cookie when the checks could not tell", async () => {
    diagnosis.verdict = "unknown";
    const { run, db, notify } = setup();

    await run();

    expect(db.cookie).toBe("stored");
    expect(db.failureType).toBe("NETWORK");
    expect(notify).not.toHaveBeenCalled();
  });

  it("clears the cookie and notifies when the session is gone", async () => {
    diagnosis.verdict = "dead";
    const { run, db, notify } = setup();

    const result = await run();

    expect(result).toMatchObject({ authError: true });
    expect(db.cookie).toBeNull();
    expect(db.failureType).toBe("AUTH");
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
