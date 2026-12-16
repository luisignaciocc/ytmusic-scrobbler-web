/* eslint-disable no-console */
import * as crypto from "crypto";
import { parseStringPromise } from "xml2js";

import { LastFmScrobbleResponse, YTAPIResponse } from "./types";

export function hashRequest(params: Record<string, string>, secretKey: string) {
  let string = "";
  const keys = Object.keys(params).sort();
  keys.forEach((key) => {
    string += key;
    string += params[key];
  });
  string += secretKey;
  return crypto.createHash("md5").update(string, "utf8").digest("hex");
}

export async function getNewGoogleToken({
  clientId,
  clientSecret,
  refreshToken,
}: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });

  if (!response.ok) {
    const error = await response.json();
    throw new Error(error);
  }

  const data:
    | {
        access_token: string;
        expires_in: number;
      }
    | {
        error: string;
        error_description: string;
      } = await response.json();

  if ("error" in data) {
    throw new Error(data.error_description);
  }

  const expiresAt = new Date().getTime() + data.expires_in * 1000;
  const accessToken = data.access_token;

  return { accessToken, expiresAt };
}

export async function getGoogleVisitorId() {
  const res = await fetch("https://music.youtube.com", {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:88.0) Gecko/20100101 Firefox/88.0",
      accept: "*/*",
      "accept-encoding": "gzip, deflate",
      "content-type": "application/json",
      "content-encoding": "gzip",
      origin: "https://music.youtube.com",
    },
  });

  if (!res.ok) {
    throw new Error("Failed to fetch visitor id");
  }

  const text = await res.text();
  const matches = text.match(/ytcfg\.set\s*\(\s*({.+?})\s*\)\s*;/);

  if (matches && matches.length > 0) {
    const ytcfg = JSON.parse(matches[1]);
    return ytcfg.VISITOR_DATA || "";
  }
}

function sanitizeString(str: string): string {
  return str
    // First decode Unicode escape sequences like \u0026
    .replace(/\\u([0-9A-Fa-f]{4})/g, (match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\u2026]/g, "...") // Replace ellipsis
    .replace(/[\u2013\u2014]/g, "-") // Replace en/em dashes
    .replace(/[\u2018\u2019]/g, "'") // Replace smart single quotes
    .replace(/[\u201C\u201D]/g, '"') // Replace smart double quotes
    // Only remove truly problematic characters (control chars and invalid Unicode)
    // but preserve all valid Unicode characters including Japanese, Russian, Chinese, accented letters, etc.
    .replace(/[\u0000-\u001F\u007F\uFFFE\uFFFF]/g, ""); // Remove only C0 controls, DEL, and invalid Unicode
}

function sapisidFromCookie(rawCookie: string): string {
  const match = rawCookie.match(/__Secure-3PAPISID=([^;]+)/);
  if (!match) {
    throw new Error(
      `Headers.append: '${rawCookie}' is an invalid header value for the 'Cookie' header. Your cookie is missing the required value __Secure-3PAPISID`,
    );
  }
  return match[1];
}

function initializeContext() {
  const date = new Date();
  const formattedDate =
    date.getFullYear() +
    ("0" + (date.getMonth() + 1)).slice(-2) +
    ("0" + date.getDate()).slice(-2);

  return {
    context: {
      client: {
        clientName: "WEB_REMIX",
        clientVersion: "1." + formattedDate + ".01.00",
        hl: "en",
        gl: "US",
      },
      user: {},
    },
  };
}

function getAuthorization(auth: string): string {
  const unixTimestamp = Math.floor(Date.now() / 1000).toString();
  const data = unixTimestamp + " " + auth;
  const hash = crypto.createHash("sha1").update(data).digest("hex");
  return "SAPISIDHASH " + unixTimestamp + "_" + hash;
}

export function sanitizeCookieForHTTP(cookie: string): string {
  // Remove or replace characters that can't be used in HTTP headers
  // Character 8230 is "…" (ellipsis), and other Unicode characters > 255
  return cookie
    .replace(/[\u0100-\uFFFF]/g, '') // Remove all Unicode characters > 255
    .replace(/\s+/g, ' ')            // Normalize whitespace
    .trim();
}

function processCookieForRequest(cookie: string): string {
  // First sanitize the cookie to remove invalid HTTP header characters
  const sanitizedCookie = sanitizeCookieForHTTP(cookie);
  
  const cookies = new Map();
  sanitizedCookie.split(";").forEach((pair) => {
    const [name, ...rest] = pair.trim().split("=");
    if (name) { // Only process valid cookie names
      cookies.set(name, rest.join("="));
    }
  });

  if (!cookies.has("SOCS")) {
    cookies.set("SOCS", "CAI");
  }

  // Reconstruct cookie string from the map
  return Array.from(cookies.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function buildYTMusicRequestHeaders(
  cookie: string,
): Promise<{ [key: string]: string }> {
  const sapisid = sapisidFromCookie(cookie);
  const origin = "https://music.youtube.com";
  const authorization = getAuthorization(sapisid + " " + origin);
  const visitorId = await getGoogleVisitorId();
  const processedCookie = processCookieForRequest(cookie);

  const headers: { [key: string]: string } = {
    accept: "*/*",
    "accept-encoding": "gzip, deflate",
    "accept-language": "en-US,en;q=0.9",
    authorization,
    "content-type": "application/json",
    cookie: processedCookie,
    origin,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:88.0) Gecko/20100101 Firefox/88.0",
    "x-goog-authuser": "0",
    "x-origin": origin,
  };

  if (visitorId) {
    headers["x-goog-visitor-id"] = visitorId;
  }

  return headers;
}

export async function fetchYTMusicHistoryPage(cookie: string): Promise<string> {
  const processedCookie = processCookieForRequest(cookie.trim());

  const response = await fetch("https://music.youtube.com/history", {
    method: "GET",
    headers: {
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
      "accept-language": "en-US,en;q=0.9,es;q=0.8,pt;q=0.7",
      "cache-control": "no-cache",
      cookie: processedCookie,
      pragma: "no-cache",
      priority: "u=0, i",
      "sec-ch-ua":
        '"Not;A=Brand";v="99", "Google Chrome";v="139", "Chromium";v="139"',
      "sec-ch-ua-arch": '"x86"',
      "sec-ch-ua-bitness": '"64"',
      "sec-ch-ua-form-factors": '"Desktop"',
      "sec-ch-ua-full-version": '"139.0.7258.154"',
      "sec-ch-ua-full-version-list":
        '"Not;A=Brand";v="99.0.0.0", "Google Chrome";v="139.0.7258.154", "Chromium";v="139.0.7258.154"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-model": '""',
      "sec-ch-ua-platform": '"Linux"',
      "sec-ch-ua-platform-version": '"6.14.0"',
      "sec-ch-ua-wow64": "?0",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "same-origin",
      "sec-fetch-user": "?1",
      "upgrade-insecure-requests": "1",
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36",
      "x-browser-channel": "stable",
      "x-browser-copyright": "Copyright 2025 Google LLC. All rights reserved.",
      "x-browser-validation": "OhMsc7acNx+0w+NEQM7p961tYAw=",
      "x-browser-year": "2025",
      "x-client-data":
        "CI62yQEIorbJAQipncoBCMPgygEIlqHLAQjGo8sBCIegzQEIqvnOAQiAhM8BCJSEzwEI2YTPAQi1hc8BGM2CzwEY14bPAQ==",
    },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(
      `Failed to fetch YouTube Music history page: ${response.status} ${response.statusText}\n${error}`,
    );
  }

  return await response.text();
}

// The escapes that make up nearly all of a page (half a million of them in a
// 3 MB one). Each is replaced in one native pass, which creates none of the
// garbage a callback per match does. None of them decodes to a backslash, an
// "x" or a hex digit, so no pass can create an escape that was not there.
const COMMON_HEX_ESCAPES: [string, string][] = [
  ["\\x22", '"'],
  ["\\x27", "'"],
  ["\\x7b", "{"],
  ["\\x7d", "}"],
  ["\\x5b", "["],
  ["\\x5d", "]"],
  ["\\x3d", "="],
  ["\\x26", "&"],
];

export function decodeHexString(hexStr: string): string {
  let decoded = hexStr;
  for (const [escape, char] of COMMON_HEX_ESCAPES) {
    decoded = decoded.replaceAll(escape, () => char);
  }
  return decoded.replace(/\\x([0-9A-Fa-f]{2})/g, (match, hex) => {
    return String.fromCharCode(parseInt(hex, 16));
  });
}

/**
 * Escapes the unescaped quotes inside JSON strings (song titles, mostly): a
 * quote that is not followed by JSON syntax does not end its string.
 * Copies the text in slices, only where a backslash goes in: building the
 * result one character at a time was a large part of the worker's CPU time.
 */
export function sanitizeJsonString(jsonStr: string): string {
  const parts: string[] = [];
  let copiedUpTo = 0;
  let stringChar = ""; // The quote that opened the current string, if any

  for (let i = 0; i < jsonStr.length; i++) {
    const char = jsonStr[i];

    if (char === "\\") {
      i++; // The next character is escaped
      continue;
    }
    if (char !== '"' && char !== "'") continue;

    if (!stringChar) {
      stringChar = char;
      continue;
    }
    if (char !== stringChar) continue;

    let next = i + 1;
    while (next < jsonStr.length && /\s/.test(jsonStr[next])) next++;
    if (next >= jsonStr.length || ",}]:".includes(jsonStr[next])) {
      stringChar = "";
    } else {
      parts.push(jsonStr.slice(copiedUpTo, i), "\\");
      copiedUpTo = i;
    }
  }

  if (parts.length === 0) return jsonStr;
  parts.push(jsonStr.slice(copiedUpTo));
  return parts.join("");
}

function hasHistoryData(json: string): boolean {
  return (
    json.includes("singleColumnBrowseResultsRenderer") ||
    json.includes("musicShelfRenderer") ||
    json.includes("FEmusic_history")
  );
}

/**
 * Parses an entry, going through sanitizeJsonString only when it is not valid
 * JSON as it is. The sanitizer leaves valid JSON untouched (it only escapes a
 * quote that is not followed by JSON syntax), so the result is the same, and
 * walking 2 MB character by character on every check is what it saves.
 */
function parseHistoryJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return JSON.parse(sanitizeJsonString(json));
  }
}

function extractInitialDataFromPage(html: string): unknown | null {

  // Search for all initialData.push in a more flexible way
  const allPushRegex = /initialData\.push\(\{[^}]*data:\s*'([^']+)'/g;

  // Lazily: the history is usually in the second entry.
  for (const match of html.matchAll(allPushRegex)) {
    const decodedData = decodeHexString(match[1]);

    if (!decodedData.startsWith("{") && !decodedData.startsWith("[")) {
      continue;
    }

    // Looked up in the text: serializing the parsed entry again to search it
    // costs more than parsing it.
    if (!hasHistoryData(decodedData)) {
      continue;
    }

    try {
      return parseHistoryJson(decodedData);
    } catch {
      // Try to fix malformed JSON by removing characters at the end
      let cleanedData = decodedData.trim();

      // If it ends with a comma, remove it
      if (cleanedData.endsWith(",")) {
        cleanedData = cleanedData.slice(0, -1);
      }

      // If it doesn't have closing bracket/brace, try to close them
      const openBraces = (cleanedData.match(/\{/g) || []).length;
      const closeBraces = (cleanedData.match(/\}/g) || []).length;
      const openBrackets = (cleanedData.match(/\[/g) || []).length;
      const closeBrackets = (cleanedData.match(/\]/g) || []).length;

      if (openBraces > closeBraces) {
        cleanedData += "}".repeat(openBraces - closeBraces);
      }
      if (openBrackets > closeBrackets) {
        cleanedData += "]".repeat(openBrackets - closeBrackets);
      }

      try {
        return JSON.parse(cleanedData);
      } catch {
        continue;
      }
    }
  }

  return null;
}

export function parseYTMusicPageResponse(html: string): {
  title: string;
  artist: string;
  album: string;
  playedAt?: string;
  isVideo?: boolean;
}[] {
  const initialData = extractInitialDataFromPage(html);

  if (!initialData) {
    // Provide more diagnostic information
    const htmlSize = html.length;
    const hasInitialDataPush = html.includes('initialData.push');
    const hasYouTubeMusic = html.includes('music.youtube.com') || html.includes('YouTube Music');

    throw new Error(
      `No initial data found in page (HTML size: ${htmlSize} chars, ` +
      `has initialData.push: ${hasInitialDataPush}, has YT Music content: ${hasYouTubeMusic})`
    );
  }

  // Use the existing parseYTMusicResponse function
  return parseYTMusicResponse(initialData);
}

/**
 * Whether YouTube Music served the page to a signed-in user: its ytcfg carries
 * "LOGGED_IN":true or false. null when the page does not say.
 */
export function pageLoginState(html: string): boolean | null {
  const match = /"LOGGED_IN":(true|false)/.exec(html);
  return match ? match[1] === "true" : null;
}

export async function getYTMusicHistoryFromPage({
  cookie,
}: {
  cookie: string;
}) {
  const html = await fetchYTMusicHistoryPage(cookie.trim());
  return parseYTMusicPageResponse(html);
}

export async function fetchYTMusicHistory(cookie: string): Promise<unknown> {
  const requestHeaders = await buildYTMusicRequestHeaders(cookie);
  const context = initializeContext();

  const requestBody = {
    browseId: "FEmusic_history",
    ...context,
  };

  const musicResponse = await fetch(
    "https://music.youtube.com/youtubei/v1/browse?alt=json&key=AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30",
    {
      method: "POST",
      cache: "no-store",
      headers: requestHeaders,
      body: JSON.stringify(requestBody),
      credentials: "include",
    },
  );

  if (!musicResponse.ok) {
    const error = await musicResponse.text();
    throw new Error(
      error +
        "\n\n" +
        JSON.stringify(requestBody, null, 2) +
        "\n\n" +
        JSON.stringify(requestHeaders, null, 2),
    );
  }

  return await musicResponse.json();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseYTMusicResponse(data: any): {
  title: string;
  artist: string;
  album: string;
  playedAt?: string;
  isVideo?: boolean;
}[] {
  const results: YTAPIResponse =
    data.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer
      ?.content?.sectionListRenderer?.contents;

  if (!results) {
    // Provide diagnostic information about the data structure
    const hasContents = !!data.contents;
    const hasBrowseResults = !!data.contents?.singleColumnBrowseResultsRenderer;
    const hasTabs = !!data.contents?.singleColumnBrowseResultsRenderer?.tabs;

    throw new Error(
      `No results found in YouTube Music response (has contents: ${hasContents}, ` +
      `has browseResults: ${hasBrowseResults}, has tabs: ${hasTabs})`
    );
  }

  const songs: {
    title: string;
    artist: string;
    album: string;
    playedAt?: string;
    isVideo?: boolean;
  }[] = [];

  results.forEach(({ musicShelfRenderer }) => {
    if (!musicShelfRenderer) {
      return;
    }
    const playedAt = musicShelfRenderer?.title?.runs?.[0]?.text;

    musicShelfRenderer?.contents?.forEach(
      ({ musicResponsiveListItemRenderer }) => {
        if (!musicResponsiveListItemRenderer) {
          return;
        }
        const flexColumns = musicResponsiveListItemRenderer?.flexColumns;

        if (!flexColumns) {
          return;
        }

        const watchEndpointFlexColumn = flexColumns.find(
          (flexColumn) =>
            flexColumn.musicResponsiveListItemFlexColumnRenderer?.text
              ?.runs?.[0]?.navigationEndpoint?.watchEndpoint,
        );

        const browseEndpointFlexColumnArtist = flexColumns.find(
          (flexColumn) =>
            flexColumn.musicResponsiveListItemFlexColumnRenderer?.text
              ?.runs?.[0]?.navigationEndpoint?.browseEndpoint
              ?.browseEndpointContextSupportedConfigs
              ?.browseEndpointContextMusicConfig?.pageType ===
            "MUSIC_PAGE_TYPE_ARTIST",
        );

        const browseEndpointFlexColumnAlbum = flexColumns.find(
          (flexColumn) =>
            flexColumn.musicResponsiveListItemFlexColumnRenderer?.text
              ?.runs?.[0]?.navigationEndpoint?.browseEndpoint
              ?.browseEndpointContextSupportedConfigs
              ?.browseEndpointContextMusicConfig?.pageType ===
            "MUSIC_PAGE_TYPE_ALBUM",
        );

        if (!watchEndpointFlexColumn || !browseEndpointFlexColumnArtist) {
          return;
        }

        const title =
          watchEndpointFlexColumn.musicResponsiveListItemFlexColumnRenderer
            ?.text?.runs?.[0]?.text;
        const artist =
          browseEndpointFlexColumnArtist
            .musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
        const albumName =
          browseEndpointFlexColumnAlbum
            ?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text;
        const album = albumName || title;
        // ATV is the song (audio track); OMV/UGC are videos. When YouTube
        // does not say, a missing album link is what videos have.
        const musicVideoType =
          watchEndpointFlexColumn.musicResponsiveListItemFlexColumnRenderer
            ?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint
            ?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
            ?.musicVideoType;
        const isVideo = musicVideoType
          ? musicVideoType !== "MUSIC_VIDEO_TYPE_ATV"
          : !albumName;

        if (title && artist && !title.endsWith(" - Topic")) {
          songs.push({
            title,
            artist,
            album: album!,
            playedAt,
            // Song and video versions are told apart: see utils/dedupe.ts
            ...(isVideo && { isVideo: true }),
          });
        }
      },
    );
  });

  return songs;
}

export async function getYTMusicHistory({ cookie }: { cookie: string }) {
  const data = await fetchYTMusicHistory(cookie.trim());
  return parseYTMusicResponse(data);
}

export async function scrobbleSong({
  song,
  lastFmSessionKey,
  lastFmApiKey,
  lastFmApiSecret,
  timestamp,
}: {
  song: { title: string; artist: string; album: string };
  lastFmSessionKey: string;
  lastFmApiKey: string;
  lastFmApiSecret: string;
  timestamp: string;
}) {
  const url = new URL("http://ws.audioscrobbler.com/2.0/");

  const params = {
    album: sanitizeString(song.album),
    api_key: lastFmApiKey,
    method: "track.scrobble",
    timestamp,
    track: sanitizeString(song.title),
    artist: sanitizeString(song.artist),
    sk: lastFmSessionKey,
  };

  const requestHash = hashRequest(params, lastFmApiSecret);

  const urlParams = new URLSearchParams(params);
  urlParams.append("api_sig", requestHash);

  url.search = urlParams.toString();

  const res = await fetch(url, {
    method: "POST",
  });

  const text = await res.text();

  const result: LastFmScrobbleResponse = await parseStringPromise(text);

  const scrobbles = result.lfm.scrobbles?.[0].$;
  const accepted = scrobbles?.accepted;
  const ignored = scrobbles?.ignored;

  if (accepted === "0" && ignored === "0") {
    return false;
  } else if (accepted === "0") {
    return false;
  } else {
    return true;
  }
}
