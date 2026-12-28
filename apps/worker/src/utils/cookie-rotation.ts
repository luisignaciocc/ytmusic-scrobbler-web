/**
 * Keeps a YouTube session alive from the server.
 *
 * A Google session pairs long-lived cookies (SAPISID, __Secure-*PSID) with
 * short-lived ones (__Secure-*PSIDTS, *SIDCC) that an open YouTube tab renews
 * about every ten minutes through accounts.youtube.com/RotateCookies. When the
 * browser rotates them, the copy we store goes stale; that is why pasted
 * cookies die within hours. Only one client can rotate a session, so here the
 * worker becomes that client and stores every rotated value.
 *
 * Google does not document this. The flow mirrors what YouTube's own page does
 * and what cv-cat/catbus (PR #59) reproduced: GET RotateCookiesPage, read the
 * `init('<token>', m, o, l, ...)` call in it, then POST `[m, token, o, l]` to
 * RotateCookies (zero values written as null) and keep the Set-Cookie headers.
 *
 * It does not help a session the user is still using in a browser (the two
 * rotators knock each other out), one bound to the device by Chrome's DBSC
 * (it carries __Secure-1PSIDRTS), or one whose PSIDTS has already lapsed.
 */

import { sanitizeCookieForHTTP } from "./functions";

const ACCOUNTS_ORIGIN = "https://accounts.youtube.com";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const DEFAULT_INTERVAL_SECONDS = 600;
const MIN_INTERVAL_SECONDS = 60;
const MAX_REDIRECTS = 5;
/** Covers every request of one rotation, response bodies included. */
const ROTATION_TIMEOUT_MS = 20_000;

export type CookieRotation =
  | { status: "rotated"; cookie: string; nextIntervalSeconds: number }
  /** Google answered 200 but PSIDTS did not change: the session is dying. */
  | { status: "unchanged"; cookie: string; nextIntervalSeconds: number }
  /**
   * `cookie` is set when Google already changed some cookies before the
   * failure: they are newer than the stored ones and must be kept.
   * `dead` marks a failure that retrying the same cookie will not fix: it has
   * no __Secure-1PSIDTS, or Google answered 401 (no session behind it).
   */
  | { status: "failed"; reason: string; cookie?: string; dead?: true };

/**
 * Parses a stored cookie into a jar. Stored cookies can hold characters a
 * header may not carry (users paste them with line breaks, or copy a whole
 * request with other headers in it): they are cleaned the same way the
 * history request cleans them, or fetch refuses the header.
 */
export function parseCookie(cookie: string): Map<string, string> {
  const jar = new Map<string, string>();
  const clean = sanitizeCookieForHTTP(cookie).replace(/[\u0000-\u001f\u007f]/g, "");
  for (const pair of clean.split(";")) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    if (name) jar.set(name, pair.slice(i + 1).trim());
  }
  return jar;
}

export function serializeCookie(jar: Map<string, string>): string {
  return Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * Applies Set-Cookie headers scoped to youtube.com to the jar, honouring
 * deletions. Returns the names that changed (deleted ones prefixed with "-").
 */
export function applySetCookies(
  jar: Map<string, string>,
  setCookies: string[],
  now = Date.now(),
): string[] {
  const changed: string[] = [];
  for (const setCookie of setCookies) {
    const [first, ...attributes] = setCookie.split(";");
    const i = first.indexOf("=");
    if (i <= 0) continue;
    const name = first.slice(0, i).trim();
    const value = first.slice(i + 1).trim();

    const attrs = new Map<string, string>();
    for (const attribute of attributes) {
      const j = attribute.indexOf("=");
      const key = (j < 0 ? attribute : attribute.slice(0, j)).trim().toLowerCase();
      attrs.set(key, j < 0 ? "" : attribute.slice(j + 1).trim());
    }

    const domain = (attrs.get("domain") ?? "").replace(/^\./, "").toLowerCase();
    if (domain && domain !== "youtube.com" && !domain.endsWith(".youtube.com")) {
      continue;
    }

    // Max-Age wins over Expires (RFC 6265 §5.3); Expires counts only without it.
    const maxAge = attrs.has("max-age") ? Number(attrs.get("max-age")) : NaN;
    const expires = attrs.has("expires") ? Date.parse(attrs.get("expires")) : NaN;
    const deleted = Number.isFinite(maxAge) ? maxAge <= 0 : expires < now;

    if (deleted) {
      if (jar.delete(name)) changed.push(`-${name}`);
    } else if (jar.get(name) !== value) {
      jar.set(name, value);
      changed.push(name);
    }
  }
  return changed;
}

/** Session cookies may only travel to YouTube over HTTPS. */
function isYouTubeHttpsUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && (host === "youtube.com" || host.endsWith(".youtube.com"));
}

/**
 * fetch that follows redirects itself so every hop's Set-Cookie reaches the
 * jar. A redirect leaving HTTPS YouTube is not followed: the 3xx is returned.
 */
async function requestWithJar(
  url: string,
  init: RequestInit,
  jar: Map<string, string>,
  fetchImpl: typeof fetch,
): Promise<Response> {
  let current = url;
  let options = init;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(current, {
      ...options,
      redirect: "manual",
      headers: { ...(options.headers as Record<string, string>), cookie: serializeCookie(jar) },
    });
    applySetCookies(jar, response.headers.getSetCookie?.() ?? []);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      const next = new URL(location, current);
      if (!isYouTubeHttpsUrl(next)) return response;
      current = next.toString();
      options = { ...options, method: "GET", body: undefined };
      continue;
    }
    return response;
  }
  throw new Error("too many redirects");
}

function protobufNumber(value: string | undefined): number | null {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n !== 0 ? n : null;
}

/**
 * A signal that aborts after `ms` or when `parent` aborts, with a timer this
 * function holds itself. `AbortSignal.timeout` was not enough: on 2026-12-11
 * three rotations stayed pending for over an hour behind a 20 s
 * `AbortSignal.timeout`. Call `done` to clear the timer.
 */
export function deadlineSignal(ms: number, parent?: AbortSignal) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${ms / 1000}s`)),
    ms,
  );
  const onParentAbort = () => controller.abort(new Error("stopped by the caller"));
  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener("abort", onParentAbort, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Settles with `promise`, or rejects as soon as `signal` aborts, even if
 * whatever `promise` waits on ignores the signal (a body read, say).
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // Its rejection still has to be handled, or it is reported as unhandled.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Rotates the session's short-lived cookies. Never throws, and settles within
 * ROTATION_TIMEOUT_MS (or when `options.signal` aborts) whatever the network
 * does: a failure past the deadline names the step it was stuck in.
 */
export async function rotateYTMusicCookie(
  cookie: string,
  fetchImpl: typeof fetch = fetch,
  options: { signal?: AbortSignal } = {},
): Promise<CookieRotation> {
  const jar = parseCookie(cookie);
  const before = jar.get("__Secure-1PSIDTS");
  if (!before) return { status: "failed", reason: "cookie has no __Secure-1PSIDTS", dead: true };

  const original = serializeCookie(jar);
  const failed = (reason: string, dead?: true): CookieRotation => {
    const current = serializeCookie(jar);
    return {
      status: "failed",
      reason,
      ...(current === original ? {} : { cookie: current }),
      ...(dead ? { dead } : {}),
    };
  };
  const deadline = deadlineSignal(ROTATION_TIMEOUT_MS, options.signal);
  const { signal } = deadline;
  let step = "RotateCookiesPage request";

  const attempt = async (): Promise<CookieRotation> => {
    const page = await requestWithJar(
      `${ACCOUNTS_ORIGIN}/RotateCookiesPage?origin=${encodeURIComponent("https://www.youtube.com")}&yt_pid=1`,
      {
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,*/*",
          "accept-language": "en-US,en;q=0.9",
        },
        signal,
      },
      jar,
      fetchImpl,
    );
    // 401 is Google's answer for a session that does not exist (see
    // checkYTSession); a 403 or a 5xx may pass, so only 401 is final.
    if (!page.ok) return failed(`RotateCookiesPage ${page.status}`, page.status === 401 ? true : undefined);

    step = "RotateCookiesPage body";
    const html = await page.text();
    // An attempt abandoned at the deadline must not go on to rotate: Google
    // would change the session and nobody would store the result. (A POST
    // already sent whose answer comes late is lost; it was before as well.)
    signal.throwIfAborted();
    // The token is an int64 and can be negative.
    const token = /init\('(-?\d+)'/.exec(html)?.[1];
    if (!token) return failed("no init token in RotateCookiesPage");
    const [, m, o, l] =
      /init\('-?\d+'\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(html) ?? [];

    step = "RotateCookies request";
    const rotate = await requestWithJar(
      `${ACCOUNTS_ORIGIN}/RotateCookies`,
      {
        method: "POST",
        headers: {
          "user-agent": USER_AGENT,
          accept: "*/*",
          "accept-language": "en-US,en;q=0.9",
          "content-type": "application/json",
          origin: ACCOUNTS_ORIGIN,
          referer: `${ACCOUNTS_ORIGIN}/RotateCookiesPage`,
        },
        body: JSON.stringify([protobufNumber(m), token, protobufNumber(o), protobufNumber(l)]),
        signal,
      },
      jar,
      fetchImpl,
    );
    if (!rotate.ok) return failed(`RotateCookies ${rotate.status}`);

    // `)]}'`-prefixed JSON: [["identity.hfcr", <seconds until next rotation>], ...]
    let nextIntervalSeconds = DEFAULT_INTERVAL_SECONDS;
    step = "RotateCookies body";
    try {
      const body = JSON.parse(
        (await untilAborted(rotate.text(), signal)).replace(/^\)\]\}'\s*/, ""),
      );
      const hinted = Number(body?.[0]?.[1]);
      if (hinted > 0) nextIntervalSeconds = Math.max(MIN_INTERVAL_SECONDS, hinted);
    } catch {
      // Keep the default interval.
    }

    const after = jar.get("__Secure-1PSIDTS");
    return {
      status: after && after !== before ? "rotated" : "unchanged",
      cookie: serializeCookie(jar),
      nextIntervalSeconds,
    };
  };

  try {
    return await untilAborted(attempt(), signal);
  } catch (error) {
    // fetch's errors can quote the request headers, cookie included, and the
    // reason ends up in the logs.
    const message = error instanceof Error ? error.message : String(error);
    const reason = signal.aborted ? `${message} during ${step}` : message;
    return failed(redactCookie(reason, cookie, serializeCookie(jar)));
  } finally {
    deadline.done();
  }
}

const MIN_REDACTED_LENGTH = 8;
const MAX_REASON_LENGTH = 300;

/**
 * Removes the given cookies, and each of their values, from a message meant
 * for the logs, and caps its length. Short values (flags like `SOCS=CAI`) are left:
 * they are not secrets and would mangle ordinary words.
 */
export function redactCookie(message: string, ...cookies: string[]): string {
  // Whole cookies first (a quoted header value), then each value on its own.
  const values = new Set<string>(cookies.map((cookie) => cookie.trim()).filter(Boolean));
  for (const cookie of cookies) {
    for (const pair of cookie.split(/[;\r\n]/)) {
      const value = pair.slice(pair.indexOf("=") + 1).trim();
      if (pair.includes("=") && value.length >= MIN_REDACTED_LENGTH) values.add(value);
    }
  }
  let redacted = message;
  // Longest first, so a value that contains another is removed whole.
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(value).join("[redacted]");
  }
  return redacted.length > MAX_REASON_LENGTH ? `${redacted.slice(0, MAX_REASON_LENGTH)}…` : redacted;
}

export type SessionCheck = "alive" | "dead" | "unknown";

/**
 * Asks Google whether the session behind a cookie still exists, without
 * rotating it: RotateCookiesPage answers 200 with its init token for a live
 * session and 401 for a revoked or anonymous one. The GET sets no cookies
 * (checked in production), so discarding its response loses nothing.
 */
export async function checkYTSession(
  cookie: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionCheck> {
  const jar = parseCookie(cookie);
  const deadline = deadlineSignal(ROTATION_TIMEOUT_MS);
  try {
    const response = await untilAborted(fetchImpl(
      `${ACCOUNTS_ORIGIN}/RotateCookiesPage?origin=${encodeURIComponent("https://www.youtube.com")}&yt_pid=1`,
      {
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,*/*",
          "accept-language": "en-US,en;q=0.9",
          cookie: serializeCookie(jar),
        },
        redirect: "manual",
        signal: deadline.signal,
      },
    ), deadline.signal);
    // Only 401 is the answer for a session that does not exist (an anonymous
    // cookie gets it too). A 403 may be a block on our IP, not the session.
    if (response.status === 401) return "dead";
    if (!response.ok) return "unknown";
    return /init\('-?\d+'/.test(await untilAborted(response.text(), deadline.signal))
      ? "alive"
      : "unknown";
  } catch {
    return "unknown";
  } finally {
    deadline.done();
  }
}
