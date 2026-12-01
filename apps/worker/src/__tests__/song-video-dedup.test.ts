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

const track = (title: string, album: string, extra: object = {}) => ({
  title,
  artist: "Artist",
  album,
  playedAt: "Today",
  ...extra,
});
/** A video entry has no album link, so the parser uses the title as album. */
const video = (title: string) => track(title, title, { isVideo: true });
const other = track("Older", "Older Album");

const seeded = [
  {
    title: "Older",
    artist: "Artist",
    album: "Older Album",
    arrayPosition: 1,
    maxArrayPosition: 1,
  },
];

describe("switching between the song and video version", () => {
  beforeEach(() => {
    process.env.LAST_FM_API_KEY = "x";
    process.env.LAST_FM_API_SECRET = "y";
  });

  it("single: identical song and video entries are not rescrobbled on every run", async () => {
    const run = setup(seeded);
    const listing = [video("Hit"), track("Hit", "Hit"), other];
    expect(await run(listing)).toEqual(["Hit [Hit]"]);
    expect(await run(listing)).toEqual([]);
    expect(await run(listing)).toEqual([]);
  });

  it("album track: switching to the video does not scrobble a second time", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Record"), other])).toEqual([
      "Hit [Record]",
    ]);
    expect(await run([video("Hit"), track("Hit", "Record"), other])).toEqual(
      [],
    );
    expect(await run([video("Hit"), track("Hit", "Record"), other])).toEqual(
      [],
    );
  });

  it("both versions appearing at once scrobble once, with the real album", async () => {
    const run = setup(seeded);
    const listing = [video("Hit"), track("Hit", "Record"), other];
    expect(await run(listing)).toEqual(["Hit [Record]"]);
    expect(await run(listing)).toEqual([]);
  });

  it("video first, song later, still counts as one listen", async () => {
    const run = setup(seeded);
    expect(await run([video("Hit"), other])).toEqual(["Hit [Hit]"]);
    expect(await run([track("Hit", "Record"), video("Hit"), other])).toEqual(
      [],
    );
    expect(await run([track("Hit", "Record"), video("Hit"), other])).toEqual(
      [],
    );
  });

  it("a real replay after other songs is still scrobbled once", async () => {
    const run = setup(seeded);
    await run([video("Hit"), track("Hit", "Record"), other]);
    await run([
      track("Next", "N"),
      video("Hit"),
      track("Hit", "Record"),
      other,
    ]);
    expect(
      await run([
        video("Hit"),
        track("Next", "N"),
        track("Hit", "Record"),
        other,
      ]),
    ).toEqual(["Hit [Record]"]);
    expect(
      await run([
        video("Hit"),
        track("Next", "N"),
        track("Hit", "Record"),
        other,
      ]),
    ).toEqual([]);
  });

  it("rows saved before the change do not cause another scrobble", async () => {
    const legacy = { artist: "Artist", isVideo: null };
    const run = setup([
      {
        ...legacy,
        title: "Hit",
        album: "Hit",
        arrayPosition: 1,
        maxArrayPosition: 1,
      },
      {
        ...legacy,
        title: "Hit",
        album: "Record",
        arrayPosition: 2,
        maxArrayPosition: 2,
      },
      {
        ...legacy,
        title: "Solo",
        album: "Solo",
        arrayPosition: 3,
        maxArrayPosition: 3,
      },
    ] as never);
    const listing = [video("Hit"), track("Hit", "Record"), video("Solo")];
    expect(await run(listing)).toEqual([]);
    expect(await run(listing)).toEqual([]);
    expect(await run(listing)).toEqual([]);
  });

  it("same title on two real albums stays two different tracks", async () => {
    const run = setup(seeded);
    expect(
      await run([track("Hit", "Studio"), track("Hit", "Live"), other]),
    ).toEqual(["Hit [Studio]", "Hit [Live]"]);
    expect(
      await run([track("Hit", "Studio"), track("Hit", "Live"), other]),
    ).toEqual([]);
  });

  it("song, then another track, then the video: two listens in one run", async () => {
    const run = setup(seeded);
    // Played Hit (song), then A, then Hit (video); one sync sees all three.
    expect(
      await run([video("Hit"), track("A", "A"), track("Hit", "Record"), other]),
    ).toEqual(["Hit [Record]", "A [A]", "Hit [Record]"]);
  });

  it("video, then later the song after another track: two listens", async () => {
    const run = setup(seeded);
    expect(await run([video("Hit"), other])).toEqual(["Hit [Hit]"]);
    expect(
      await run([track("Hit", "Record"), track("A", "A"), video("Hit"), other]),
    ).toEqual(["Hit [Record]", "A [A]"]);
  });

  it("song, then later the video after another track: two listens", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Record"), other])).toEqual([
      "Hit [Record]",
    ]);
    expect(
      await run([video("Hit"), track("A", "A"), track("Hit", "Record"), other]),
    ).toHaveLength(2);
  });

  it("a video listened on its own is scrobbled with the song's album", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Record"), other])).toEqual([
      "Hit [Record]",
    ]);
    expect(
      await run([video("Hit"), track("A", "A"), track("Hit", "Record"), other]),
    ).toEqual(["Hit [Record]", "A [A]"]);
  });

  it("repeated switching between versions never rescrobbles", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Hit"), other])).toEqual(["Hit [Hit]"]);
    expect(await run([video("Hit"), track("Hit", "Hit"), other])).toEqual([]);
    expect(await run([track("Hit", "Hit"), video("Hit"), other])).toEqual([]);
    expect(await run([video("Hit"), track("Hit", "Hit"), other])).toEqual([]);
  });

  it("a single and its video replayed apart from each other count as two listens", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Hit"), other])).toEqual(["Hit [Hit]"]);
    expect(
      await run([video("Hit"), track("A", "A"), track("Hit", "Hit"), other]),
    ).toEqual(["Hit [Hit]", "A [A]"]);
    expect(
      await run([video("Hit"), track("A", "A"), track("Hit", "Hit"), other]),
    ).toEqual([]);
  });

  it("users without saved songs only get their most recent listens scrobbled", async () => {
    const run = setup([]);
    const many = Array.from({ length: 25 }, (_, i) => track(`T${i}`, `A${i}`));
    expect(await run([video("T0"), ...many])).toHaveLength(20);
    expect(await run([video("T0"), ...many])).toEqual([]);
  });

  it("the other version of the track played last, after another song, is a new listen", async () => {
    const run = setup(seeded);
    expect(await run([track("Hit", "Record"), other])).toEqual([
      "Hit [Record]",
    ]);
    // Then A, then Hit as video, switched back to the song.
    expect(
      await run([track("Hit", "Record"), video("Hit"), track("A", "A"), other]),
    ).toEqual(["Hit [Record]", "A [A]"]);
  });

  it("the other version played after another song, next to the unmoved one, is a new listen", async () => {
    const run = setup(seeded);
    expect(await run([track("B", "B"), track("Hit", "Studio"), other])).toEqual(
      ["B [B]", "Hit [Studio]"],
    );
    // Hit video, then B again: B's replay is invisible, Hit's video is not.
    expect(
      await run([track("B", "B"), video("Hit"), track("Hit", "Studio"), other]),
    ).toEqual(["Hit [Studio]"]);
  });

  it("a single's shared row from before the change is used by both versions", async () => {
    const run = setup([
      {
        title: "Older",
        artist: "Artist",
        album: "Older Album",
        arrayPosition: 2,
        maxArrayPosition: 2,
      },
      {
        title: "Solo",
        artist: "Artist",
        album: "Solo",
        isVideo: null,
        arrayPosition: 3,
        maxArrayPosition: 3,
      },
    ] as never);
    // Solo (song), then A, then Solo (video): one new listen of Solo.
    expect(
      await run([video("Solo"), track("A", "A"), track("Solo", "Solo"), other]),
    ).toEqual(["Solo [Solo]", "A [A]"]);
    expect(
      await run([video("Solo"), track("A", "A"), track("Solo", "Solo"), other]),
    ).toEqual([]);
  });
});
