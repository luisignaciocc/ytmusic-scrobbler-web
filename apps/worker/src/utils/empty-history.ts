import { checkYTSession, SessionCheck } from "./cookie-rotation";
import {
  fetchYTMusicHistoryPage,
  pageLoginState,
  parseYTMusicPageResponse,
} from "./functions";

export interface EmptyHistoryDiagnosis {
  /**
   * dead: the session is gone; the cookie must be cleared and the user told.
   * alive: the session still exists; keep the cookie and try again next run.
   * unknown: the checks themselves failed; keep the cookie.
   */
  verdict: "dead" | "alive" | "unknown";
  /** "LOGGED_IN" of the page fetched again; null if it did not say or failed. */
  loggedIn: boolean | null;
  /** How many songs the page fetched again had; null if that failed. */
  songsOnRetry: number | null;
  /** Those songs, so a retry that worked is scrobbled, not thrown away. */
  songs: ReturnType<typeof parseYTMusicPageResponse>;
  session: SessionCheck;
}

/**
 * A history that comes back empty used to clear the cookie at once. It is not
 * proof the session is gone: sessions whose rotation succeeded minutes before
 * were cleared this way. Fetch the page once more, read whether it was served
 * to a signed-in user, and ask Google whether the session exists.
 */
export async function diagnoseEmptyHistory(
  cookie: string,
  deps: {
    fetchPage: (cookie: string) => Promise<string>;
    checkSession: (cookie: string) => Promise<SessionCheck>;
  } = { fetchPage: fetchYTMusicHistoryPage, checkSession: checkYTSession },
): Promise<EmptyHistoryDiagnosis> {
  let loggedIn: boolean | null = null;
  let songsOnRetry: number | null = null;
  let songs: EmptyHistoryDiagnosis["songs"] = [];
  try {
    const html = await deps.fetchPage(cookie.trim());
    loggedIn = pageLoginState(html);
    try {
      songs = parseYTMusicPageResponse(html);
      songsOnRetry = songs.length;
    } catch {
      songsOnRetry = null;
    }
  } catch {
    // The retry failed: the session check alone decides.
  }
  const session = await deps.checkSession(cookie);

  let verdict: EmptyHistoryDiagnosis["verdict"];
  if (loggedIn === true || (songsOnRetry ?? 0) > 0) verdict = "alive";
  else if (session === "dead") verdict = "dead";
  else if (session === "alive") verdict = "alive";
  else verdict = loggedIn === false ? "dead" : "unknown";

  return { verdict, loggedIn, songsOnRetry, songs, session };
}

export function describeDiagnosis(d: EmptyHistoryDiagnosis): string {
  return `page logged in: ${d.loggedIn ?? "?"}, songs on retry: ${d.songsOnRetry ?? "?"}, RotateCookiesPage: ${d.session}`;
}
