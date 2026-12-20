/**
 * Decides what to scrobble from today's YouTube Music history.
 *
 * YouTube Music lists the song and the video version of a track as separate
 * history items. Switching from one to the other while listening leaves both
 * at the top of the list, next to each other. Before this module:
 *
 * - a video has no album link, so its album fell back to the title. For a
 *   single (album === title) both versions had the same key and shared one
 *   database row; each run stored the position of the lower one, and on the
 *   next run the upper one looked like it had moved up, so it was scrobbled
 *   again, indefinitely;
 * - for album tracks the two versions were unrelated songs, so one listen was
 *   scrobbled twice.
 *
 * Now every version has its own row (`isVideo` is part of the key), and the
 * versions of a track that sit NEXT TO EACH OTHER count as one listen. Versions
 * apart, with other tracks between them, are separate listens.
 */

export interface HistoryEntry {
  title: string;
  artist: string;
  album: string;
  isVideo?: boolean;
}

export interface SavedSong {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  /** null: saved before versions were told apart (see planScrobbles). */
  isVideo?: boolean | null;
  arrayPosition: number;
  maxArrayPosition: number;
}

export interface SongWrite {
  /** Row to update; absent when the row must be created. */
  id?: string;
  data: {
    title: string;
    artist: string;
    album: string;
    isVideo: boolean;
    arrayPosition: number;
    maxArrayPosition: number;
  };
}

export interface PlannedListen<S extends HistoryEntry> {
  /** The version to send to Last.fm: the song (it has the real album) if listed. */
  song: S;
  /** 1-based position of the topmost version in today's list. */
  position: number;
  scrobble: boolean;
  writes: SongWrite[];
}

/** A saved song missing from this run's list but kept, at a new position. */
export interface KeptRow {
  id: string;
  arrayPosition: number;
  maxArrayPosition: number;
}

export interface ScrobblePlan<S extends HistoryEntry> {
  listens: PlannedListen<S>[];
  /** Rows of songs YouTube left out of this run's list: see planScrobbles. */
  keep: KeptRow[];
  deleteIds: string[];
}

const keyOf = (s: {
  title: string;
  artist: string;
  album: string | null;
  isVideo?: boolean | null;
}) => JSON.stringify([s.title, s.artist, s.album ?? "", Boolean(s.isVideo)]);

interface Member<S> {
  entry: S;
  position: number;
}

/**
 * Groups consecutive entries that are the song and the video of one track
 * (same title and artist, one of each). Identical entries further down the
 * list are ignored: the topmost one is the latest play.
 */
export function groupVersions<S extends HistoryEntry>(
  entries: S[],
): Member<S>[][] {
  const seen = new Set<string>();
  const groups: Member<S>[][] = [];
  entries.forEach((entry, index) => {
    const key = keyOf(entry);
    if (seen.has(key)) return;
    seen.add(key);

    const member = { entry, position: index + 1 };
    const last = groups[groups.length - 1];
    const previous = last?.[last.length - 1];
    const isOtherVersion =
      previous &&
      previous.position === index && // directly above
      previous.entry.title === entry.title &&
      previous.entry.artist === entry.artist &&
      !last.some((m) => Boolean(m.entry.isVideo) === Boolean(entry.isVideo));
    if (isOtherVersion) last.push(member);
    else groups.push([member]);
  });
  return groups;
}

/**
 * What to send to Last.fm for a listen: the song version if it is in the
 * group. A video on its own has no album (the parser uses the title), so take
 * the album of the song version from today's list or from a saved row.
 */
function preferSongVersion<S extends HistoryEntry>(
  members: Member<S>[],
  entries: S[],
  saved: SavedSong[],
): S {
  const songVersion = members.find((m) => !m.entry.isVideo);
  if (songVersion) return songVersion.entry;
  const video = members[0].entry;
  const sameTrack = (s: { title: string; artist: string; isVideo?: boolean }) =>
    !s.isVideo && s.title === video.title && s.artist === video.artist;
  const album =
    entries.find(sameTrack)?.album ?? saved.find(sameTrack)?.album ?? null;
  return album ? { ...video, album } : video;
}

/**
 * Rows saved before 2026-12-17 hold texts with their JSON escapes left in
 * (`\"Live\"`, `Me & You`). Read as they are, those songs would look new
 * and be scrobbled again. A row is cleaned only if that makes it match a song
 * in today's list that it does not match as it is: a backslash can be real.
 */
function withoutLeftoverEscapes(
  saved: SavedSong[],
  entries: HistoryEntry[],
): SavedSong[] {
  const identity = (s: {
    title: string;
    artist: string;
    album: string | null;
  }) => JSON.stringify([s.title, s.artist, s.album ?? ""]);
  const listed = new Set(entries.map(identity));
  const unescape = (text: string) => {
    try {
      return JSON.parse(`"${text}"`) as string;
    } catch {
      return text;
    }
  };
  return saved.map((row) => {
    if (listed.has(identity(row))) return row;
    const clean = {
      ...row,
      title: unescape(row.title),
      artist: unescape(row.artist),
      album: row.album === null ? null : unescape(row.album),
    };
    return listed.has(identity(clean)) ? clean : row;
  });
}

/**
 * @param firstTimeLimit when the user has no saved songs yet: how many of the
 *   most recent listens to scrobble (the rest are only remembered). null otherwise.
 * @param earlier the songs listed on the page under older days (Yesterday, …).
 */
export function planScrobbles<S extends HistoryEntry>(
  entries: S[],
  savedRows: SavedSong[],
  {
    firstTimeLimit,
    earlier = [],
  }: { firstTimeLimit: number | null; earlier?: HistoryEntry[] },
): ScrobblePlan<S> {
  const saved = withoutLeftoverEscapes(savedRows, entries);
  const rowsByKey = new Map<string, SavedSong>();
  const legacyRows: SavedSong[] = [];
  for (const row of saved) {
    if (row.isVideo === null) {
      legacyRows.push(row);
      continue;
    }
    const key = keyOf(row);
    const existing = rowsByKey.get(key);
    // Duplicate rows for one key: keep the best (lowest) position.
    if (!existing || row.arrayPosition < existing.arrayPosition) {
      rowsByKey.set(key, row);
    }
  }

  const groups = groupVersions(entries);
  const keptIds = new Set<string>();
  const rowFor = new Map<S, SavedSong>();
  for (const members of groups) {
    for (const { entry } of members) {
      const row = rowsByKey.get(keyOf(entry));
      if (row) rowFor.set(entry, row);
    }
  }
  // Rows saved before `isVideo` existed: a video's row looks like a song with
  // album === title, and a single's song and video shared one row. An entry
  // without a row of its own takes a legacy row with the same title, artist
  // and album. A single's legacy row is also used by its other version, which
  // gets a row of its own (id ""). They disappear within a day, as rows of
  // songs no longer in Today are deleted.
  for (const members of groups) {
    for (const { entry } of members) {
      if (rowFor.has(entry)) continue;
      const legacy = legacyRows.find(
        (r) =>
          r.title === entry.title &&
          r.artist === entry.artist &&
          (r.album ?? "") === entry.album,
      );
      if (!legacy) continue;
      if (!keptIds.has(legacy.id)) {
        keptIds.add(legacy.id);
        rowFor.set(entry, legacy);
      } else if (legacy.album === legacy.title) {
        rowFor.set(entry, { ...legacy, id: "" });
      }
    }
  }

  // isNew[i]: no entry from position i down has a saved row. An entry above
  // one that was not there at the last run was played after that run.
  const newFrom: boolean[] = new Array(entries.length + 1).fill(false);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const known =
      rowsByKey.has(keyOf(e)) ||
      legacyRows.some(
        (r) =>
          r.title === e.title &&
          r.artist === e.artist &&
          (r.album ?? "") === e.album,
      );
    newFrom[i] = newFrom[i + 1] || !known;
  }

  // Where each listed track sat at the last run (its best saved position);
  // undefined for a new track or one known only through a borrowed row.
  const savedAt = groups.map((members) => {
    const own = members
      .map((m) => rowFor.get(m.entry))
      .filter((r): r is SavedSong => Boolean(r) && r!.id !== "");
    return own.length
      ? Math.min(...own.map((r) => r.arrayPosition))
      : undefined;
  });
  // lowestBelow[i]: the best saved position among the tracks listed from
  // group i down.
  const lowestBelow: number[] = new Array(groups.length + 1).fill(Infinity);
  for (let i = groups.length - 1; i >= 0; i--) {
    lowestBelow[i] = Math.min(lowestBelow[i + 1], savedAt[i] ?? Infinity);
  }

  // Saved songs missing from today's list. One that was above a track still
  // listed in the same order did not leave Today (songs leave it from the
  // bottom, at midnight): YouTube left it out of this one response. Its row
  // is kept in its place, so the song is not taken for a new listen when it
  // comes back; the positions saved this run count it, so that the songs
  // below the gap do not look moved when it does.
  const matchedIds = new Set(
    [...rowFor.values()].map((r) => r.id).filter(Boolean),
  );
  const missingRows = saved
    .filter(
      (r) =>
        r.isVideo !== null &&
        !matchedIds.has(r.id) &&
        rowsByKey.get(keyOf(r))?.id === r.id,
    )
    .sort((a, b) => a.arrayPosition - b.arrayPosition);
  // A new day: a saved song missing from Today is listed under an older day,
  // so the saved rows are yesterday's. Their order says nothing about today's
  // listens; compare positions, as before, and keep no row. (A song left out
  // of a response that was also played on an earlier day looks the same: it
  // is then handled as before this change.)
  const earlierKeys = new Set(earlier.map(keyOf));
  const newDay = missingRows.some((r) => earlierKeys.has(keyOf(r)));
  const missing = newDay ? [] : missingRows;

  const decisions = groups.map((members, index) => {
    const rows = members.map((m) => rowFor.get(m.entry));
    const known = rows.filter((r): r is SavedSong => Boolean(r));
    const position = members[0].position;
    const below = members[members.length - 1].position; // 0-based index of the next entry

    // Only a legacy row borrowed from the other version of a single: the
    // position it holds is that version's, so it says nothing about this one.
    const onlyBorrowed = known.length > 0 && known.every((r) => r.id === "");

    const scrobble =
      firstTimeLimit !== null
        ? index < firstTimeLimit
        : onlyBorrowed
          ? false
          : known.length === 0 ||
            // Played again: it now sits above a track that was above it at
            // the last run. Comparing its position with the saved one is not
            // enough: YouTube sometimes leaves a block of songs out of the
            // list for a run, and every song below the gap moves up without
            // being played (2026-12: up to ~500 repeats a day for one user).
            (newDay ? position : lowestBelow[index + 1]) <
              Math.min(...known.map((r) => r.arrayPosition)) ||
            // A version just added next to a known one is a switch during the
            // same listen, unless something played after the last run sits
            // below the pair: then the pair was played again. Only applied to
            // pairs, so tracks without a video behave exactly as before.
            (members.length > 1 &&
              known.length < members.length &&
              // The known version was not the latest play at the last run, so
              // the new one cannot be a switch during that listen.
              (newFrom[below] ||
                Math.min(...known.map((r) => r.arrayPosition)) > 1) &&
              // Another entry with this title and artist (e.g. the same song on
              // another album): it is unclear which track the pair belongs to.
              !entries.some(
                (e, i) =>
                  !members.some((m) => m.position === i + 1) &&
                  e.title === members[0].entry.title &&
                  e.artist === members[0].entry.artist,
              ));
    return { rows, scrobble };
  });

  const keep: KeptRow[] = [];
  let shift = 0; // missing rows placed above the current entry

  const listens = groups.map((members, index) => {
    const { rows, scrobble } = decisions[index];

    const writes: SongWrite[] = members.map(({ entry, position }, i) => {
      const row = rows[i];
      // Missing rows go back in their place before each version that was not
      // played again: the song and the video of a track may have had other
      // songs between them at the last run, now left out.
      if (row?.id && !scrobble) {
        while (missing.length && missing[0].arrayPosition < row.arrayPosition) {
          const gone = missing.shift()!;
          const p = position + shift;
          shift++;
          keptIds.add(gone.id);
          keep.push({
            id: gone.id,
            arrayPosition: p,
            maxArrayPosition: Math.max(gone.maxArrayPosition, p),
          });
        }
      }
      const p = position + shift;
      const data = {
        title: entry.title,
        artist: entry.artist,
        album: entry.album,
        isVideo: Boolean(entry.isVideo),
        arrayPosition: p,
        // As before: a scrobble keeps the previous worst position.
        maxArrayPosition: !row
          ? p
          : scrobble
            ? row.maxArrayPosition
            : Math.max(row.maxArrayPosition, p),
      };
      if (row?.id) keptIds.add(row.id);
      return row?.id ? { id: row.id, data } : { data };
    });

    return {
      song: preferSongVersion(members, entries, saved),
      position: members[0].position,
      scrobble,
      writes,
    };
  });

  const deleteIds = saved.filter((r) => !keptIds.has(r.id)).map((r) => r.id);
  return { listens, keep, deleteIds };
}
