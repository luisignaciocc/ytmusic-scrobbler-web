import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppConsumer } from "../app.consumer";

const history = vi.hoisted(() => ({
  songs: [] as object[],
  scrobbled: [] as { title: string; album: string }[],
}));

vi.mock("../utils/functions", () => ({
  getYTMusicHistoryFromPage: async () => history.songs,
  scrobbleSong: async ({
    song,
  }: {
    song: { title: string; album: string };
  }) => {
    history.scrobbled.push({ title: song.title, album: song.album });
  },
}));

type Row = {
  id: string;
  title: string;
  artist: string;
  album: string;
  arrayPosition: number;
  maxArrayPosition: number;
  addedAt: Date;
  userId: string;
};

function setup(initial: Partial<Row>[] = []) {
  let nextId = 0;
  const withDefaults = (r: Partial<Row>) =>
    ({ id: `s${++nextId}`, userId: "u1", addedAt: new Date(), ...r }) as Row;
  let rows = initial.map(withDefaults);
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k as keyof Row] === v);
  const prisma = {
    user: {
      findUnique: async () => ({
        id: "u1",
        name: "Test",
        email: "t@example.com",
        lastFmSessionKey: "k",
        lastFmUsername: "t",
        ytmusicCookie: "cookie",
        subscriptionPlan: "pro",
        consecutiveFailures: 0,
      }),
      update: async () => ({}),
    },
    song: {
      findMany: async () => rows.map((r) => ({ ...r })),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const found = rows.find((r) => matches(r, where));
        return found ? { ...found } : null;
      },
      create: async ({ data }: { data: Partial<Row> }) => {
        rows.push(withDefaults(data));
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<Row>;
      }) => {
        Object.assign(
          rows.find((r) => r.id === where.id)!,
          data,
        );
      },
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        rows = rows.filter((r) => !where.id.in.includes(r.id));
      },
    },
  };
  const consumer = new AppConsumer(prisma as never);
  const job = {
    data: { userId: "u1" },
    log: () => undefined,
    progress: async () => undefined,
    moveToFailed: async (e: unknown) => {
      throw new Error(`job failed: ${JSON.stringify(e)}`);
    },
  };
  return async (songs: object[]) => {
    history.songs = songs;
    history.scrobbled = [];
    await consumer.scrobble(job as never);
    return history.scrobbled.map((s) => `${s.title} [${s.album}]`);
  };
}

const track = (n: number) => ({
  title: `Song ${n}`,
  artist: "Artist",
  album: `Album ${n}`,
  playedAt: "Today",
});
/** Today's list, newest first: songs `from` down to `to`. */
const list = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => track(from - i));
const names = (...ns: number[]) => ns.map((n) => `Song ${n} [Album ${n}]`);

/**
 * Production, 2026-12: some responses leave a block of up to ~10 songs out of
 * the middle of the history. Every song below the gap moved up and was
 * scrobbled again, the left-out rows were deleted, and when the block came
 * back its songs were scrobbled again too.
 */
describe("songs YouTube leaves out of one response", () => {
  beforeEach(() => {
    process.env.LAST_FM_API_KEY = "x";
    process.env.LAST_FM_API_SECRET = "y";
  });

  async function primed(size = 40) {
    const run = setup([
      {
        title: "Seed",
        artist: "Artist",
        album: "Seed",
        isVideo: false,
        arrayPosition: 1,
        maxArrayPosition: 1,
      } as never,
    ]);
    await run(list(size, 1));
    return run;
  }

  it("a block missing from the middle scrobbles nothing, now or when it comes back", async () => {
    const run = await primed();
    const gap = [...list(40, 31), ...list(20, 1)]; // 30..21 left out
    expect(await run(gap)).toEqual([]);
    expect(await run(list(40, 1))).toEqual([]);
    expect(await run(gap)).toEqual([]);
    expect(await run(list(40, 1))).toEqual([]);
  });

  it("new listens during and after the gap are scrobbled once", async () => {
    const run = await primed();
    expect(await run([...list(42, 31), ...list(20, 1)])).toEqual(names(42, 41));
    expect(await run(list(43, 1))).toEqual(names(43));
  });

  it("a block missing from the top is not taken for new listens when it comes back", async () => {
    const run = await primed();
    expect(await run([track(41), ...list(35, 1)])).toEqual(names(41)); // 40..36 left out
    expect(await run(list(41, 1))).toEqual([]);
  });

  it("a song played again during the gap is still scrobbled", async () => {
    const run = await primed();
    const replayed = [track(5), ...list(40, 31), ...list(20, 6), ...list(4, 1)];
    expect(await run(replayed)).toEqual(names(5));
    expect(await run([track(5), ...list(40, 6), ...list(4, 1)])).toEqual([]);
  });

  it("a song played again without a gap is scrobbled, as before", async () => {
    const run = await primed();
    expect(await run([track(12), ...list(40, 13), ...list(11, 1)])).toEqual(
      names(12),
    );
  });

  it("a new day still starts from scratch", async () => {
    const run = await primed();
    expect(await run(list(102, 101))).toEqual(names(102, 101));
    expect(await run(list(103, 101))).toEqual(names(103));
  });

  it("after midnight, songs played again from yesterday's list are scrobbled", async () => {
    // Yesterday's Today, as saved: 3 (top), 2, 1
    const run = await primed(3);
    const yesterday = (n: number) => ({ ...track(n), playedAt: "Yesterday" });
    // New day: 2 and 1 played again; 3 is only under Yesterday
    expect(await run([track(2), track(1), yesterday(3)])).toEqual(names(2, 1));
    expect(await run([track(2), track(1), yesterday(3)])).toEqual([]);
  });

  it("a gap between the song and the video of a track scrobbles nothing when it closes", async () => {
    const run = await primed();
    const song = { ...track(50), isVideo: false };
    const clip = { ...track(50), album: "Song 50", isVideo: true };
    const full = [clip, track(45), song, ...list(40, 1)];
    expect(await run(full)).toEqual(names(50, 45, 50));
    expect(await run([clip, song, ...list(40, 1)])).toEqual([]); // 45 left out
    expect(await run(full)).toEqual([]);
  });
});
