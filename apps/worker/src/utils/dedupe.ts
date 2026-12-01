/**
 * YouTube Music lists the song and the video version of a track as separate
 * history entries (switching between them while listening creates both). The
 * video has no album link, so the parser falls back to the title as album.
 *
 * Treating those entries as unrelated songs scrobbled a listen twice. Worse,
 * for singles (album === title) both had the same title/artist/album and so
 * shared one database row: each run stored the position of the lower entry,
 * and on the next run the upper one looked like it had moved up, so it was
 * scrobbled again, forever.
 */

interface TrackKey {
  title: string;
  artist: string;
  album: string;
}

export interface HistoryEntry extends TrackKey {
  /** The entry had no album link (videos); `album` is just the title. */
  missingAlbum?: boolean;
}

export interface Track<S extends HistoryEntry> {
  song: S;
  /** 1-based position of the most recent entry of this track in today's list. */
  position: number;
}

const sameName = (a: TrackKey, b: TrackKey) =>
  a.title === b.title && a.artist === b.artist;

/**
 * One item per track, at the position of its most recent entry, preferring the
 * entry that carries a real album. Positions are those of the original list,
 * so the ones already stored for other songs stay comparable.
 */
export function collapseVersions<S extends HistoryEntry>(
  entries: S[],
): Track<S>[] {
  const tracks: Track<S>[] = [];
  entries.forEach((entry, index) => {
    const existing = tracks.find(
      ({ song }) =>
        sameName(song, entry) &&
        (song.album === entry.album ||
          song.missingAlbum ||
          entry.missingAlbum),
    );
    if (!existing) {
      tracks.push({ song: entry, position: index + 1 });
    } else if (existing.song.missingAlbum && !entry.missingAlbum) {
      existing.song = entry;
    }
  });
  return tracks;
}

export interface SavedMatch<R> {
  /** The row to keep, with the best position any matching row had. */
  row: R;
  previousPosition: number;
}

/**
 * Pairs each of today's tracks with its saved row. Exact album matches are
 * claimed first; then rows that may belong to the other version of the track
 * (either side without a real album). Rows left out of `matches` are stale or
 * redundant and should be deleted.
 */
export function matchSavedSongs<
  S extends HistoryEntry,
  R extends TrackKey & { arrayPosition: number },
>(tracks: Track<S>[], rows: R[]): Map<Track<S>, SavedMatch<R>> {
  const unclaimed = new Set(rows);
  const claimed = new Map<Track<S>, R[]>();

  const claim = (isMatch: (song: S, row: R) => boolean) => {
    for (const track of tracks) {
      for (const row of Array.from(unclaimed)) {
        if (sameName(track.song, row) && isMatch(track.song, row)) {
          unclaimed.delete(row);
          claimed.set(track, [...(claimed.get(track) ?? []), row]);
        }
      }
    }
  };
  claim((song, row) => song.album === row.album);
  claim((song, row) => Boolean(song.missingAlbum) || row.album === row.title);

  const matches = new Map<Track<S>, SavedMatch<R>>();
  claimed.forEach((found, track) => {
    matches.set(track, {
      row: found[0],
      previousPosition: Math.min(...found.map((r) => r.arrayPosition)),
    });
  });
  return matches;
}
