import { describe, expect, it, vi } from "vitest";

import {
  applySetCookies,
  parseCookie,
  redactCookie,
  rotateYTMusicCookie,
  serializeCookie,
} from "../utils/cookie-rotation";

const COOKIE =
  "SAPISID=sap; __Secure-3PAPISID=sap; __Secure-1PSID=psid; __Secure-1PSIDTS=old-ts; SIDCC=old-cc";

function response(
  status: number,
  body: string,
  setCookies: string[] = [],
  location?: string,
): Response {
  const headers = new Headers();
  for (const sc of setCookies) headers.append("set-cookie", sc);
  if (location) headers.set("location", location);
  return new Response(status === 302 ? null : body, { status, headers });
}

const ROTATE_PAGE = `<script>init('-3614468034866697709', 1, 0, 2, 600);</script>`;

describe("applySetCookies", () => {
  it("updates, adds and deletes youtube.com cookies", () => {
    const jar = parseCookie("A=1; B=2; C=3");
    const changed = applySetCookies(jar, [
      "A=10; Domain=.youtube.com; Path=/; Secure",
      "D=4; Path=/",
      "C=; Domain=.youtube.com; Max-Age=0",
      "B=2; Domain=.youtube.com",
    ]);
    expect(changed).toEqual(["A", "D", "-C"]);
    expect(serializeCookie(jar)).toBe("A=10; B=2; D=4");
  });

  it("ignores cookies for other domains", () => {
    const jar = parseCookie("A=1");
    applySetCookies(jar, ["A=2; Domain=.google.com", "A=3; Domain=youtube.com.evil.test"]);
    expect(jar.get("A")).toBe("1");
  });

  it("lets Max-Age win over an Expires in the past", () => {
    const jar = parseCookie("A=1");
    applySetCookies(
      jar,
      ["A=2; Max-Age=600; Expires=Thu, 01 Jan 1970 00:00:00 GMT"],
      Date.UTC(2026, 0, 1),
    );
    expect(jar.get("A")).toBe("2");
  });

  it("treats a past Expires as a deletion", () => {
    const jar = parseCookie("A=1");
    applySetCookies(jar, ["A=x; Expires=Thu, 01 Jan 1970 00:00:00 GMT"], Date.UTC(2026, 0, 1));
    expect(jar.has("A")).toBe(false);
  });
});

describe("rotateYTMusicCookie", () => {
  it("posts the page token and keeps the rotated cookies", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("RotateCookiesPage")) return response(200, ROTATE_PAGE);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual([1, "-3614468034866697709", null, 2]);
      expect((init.headers as Record<string, string>).cookie).toContain("__Secure-1PSIDTS=old-ts");
      return response(200, `)]}'\n[["identity.hfcr",600],["di",42]]`, [
        "__Secure-1PSIDTS=new-ts; Domain=.youtube.com; Path=/; Secure; HttpOnly",
        "SIDCC=new-cc; Domain=.youtube.com; Path=/",
      ]);
    });

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(result.status).toBe("rotated");
    if (result.status === "failed") return;
    expect(result.nextIntervalSeconds).toBe(600);
    const jar = parseCookie(result.cookie);
    expect(jar.get("__Secure-1PSIDTS")).toBe("new-ts");
    expect(jar.get("SIDCC")).toBe("new-cc");
    expect(jar.get("SAPISID")).toBe("sap");
  });

  it("keeps cookies set on a redirect hop", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("RotateCookiesPage?")) {
        return response(302, "", ["__Secure-1PSIDTS=hop-ts; Domain=.youtube.com"], "/RotateCookiesPage2");
      }
      if (url.endsWith("/RotateCookiesPage2")) return response(200, ROTATE_PAGE);
      return response(200, `)]}'\n[["identity.hfcr",600]]`);
    });

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(fetchImpl.mock.calls[1][0]).toBe("https://accounts.youtube.com/RotateCookiesPage2");
    expect(result.status).toBe("rotated");
  });

  it.each([
    ["another host", "https://evil.test/steal"],
    ["plain HTTP", "http://accounts.youtube.com/RotateCookiesPage2"],
    ["a look-alike host", "https://youtube.com.evil.test/x"],
  ])("does not follow a redirect to %s", async (_, location) => {
    const fetchImpl = vi.fn(async () => response(302, "", [], location));

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "failed", reason: "RotateCookiesPage 302" });
  });

  it("returns the cookies Google already changed when a later step fails", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("RotateCookiesPage")
        ? response(200, ROTATE_PAGE, ["__Secure-1PSIDTS=page-ts; Domain=.youtube.com"])
        : response(500, ""),
    );

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ status: "failed", reason: "RotateCookies 500" });
    if (result.status !== "failed") return;
    expect(parseCookie(result.cookie).get("__Secure-1PSIDTS")).toBe("page-ts");
  });

  it("gives every request an abort deadline", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return url.includes("RotateCookiesPage")
        ? response(200, ROTATE_PAGE)
        : response(200, `)]}'\n[["identity.hfcr",600]]`, ["__Secure-1PSIDTS=new; Domain=.youtube.com"]);
    });

    await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reports unchanged when Google answers 200 without a new PSIDTS", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("RotateCookiesPage")
        ? response(200, ROTATE_PAGE)
        : response(200, `)]}'\n[["identity.hfcr",600]]`, ["SIDCC=new-cc; Domain=.youtube.com"]),
    );

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(result.status).toBe("unchanged");
  });

  it("fails without a token, on HTTP errors, on network errors and without PSIDTS", async () => {
    const noToken = vi.fn(async () => response(200, "<html></html>"));
    expect(await rotateYTMusicCookie(COOKIE, noToken as unknown as typeof fetch)).toMatchObject({
      status: "failed",
      reason: "no init token in RotateCookiesPage",
    });

    const unauthorized = vi.fn(async () => response(401, ""));
    expect(await rotateYTMusicCookie(COOKIE, unauthorized as unknown as typeof fetch)).toMatchObject({
      status: "failed",
      reason: "RotateCookiesPage 401",
    });

    const offline = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    expect(await rotateYTMusicCookie(COOKIE, offline as unknown as typeof fetch)).toMatchObject({
      status: "failed",
      reason: "fetch failed",
    });

    const untouched = vi.fn();
    expect(
      await rotateYTMusicCookie("SAPISID=sap", untouched as unknown as typeof fetch),
    ).toMatchObject({ status: "failed" });
    expect(untouched).not.toHaveBeenCalled();
  });
});

describe("cookies pasted with characters a header cannot carry", () => {
  const PASTED =
    "SAPISID=sap-secret-value;\n __Secure-1PSID=psid-secret-value; __Secure-1PSIDTS=old-ts-secret\r\n; SIDCC=cc\u2026";

  it("parses them into a jar that serializes to a valid header value", () => {
    const header = serializeCookie(parseCookie(PASTED));
    expect(header).toBe(
      "SAPISID=sap-secret-value; __Secure-1PSID=psid-secret-value; __Secure-1PSIDTS=old-ts-secret; SIDCC=cc",
    );
    expect(() => new Headers({ cookie: header })).not.toThrow();
  });

  it("rotates them through the real Headers implementation", async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      new Headers(init.headers as Record<string, string>); // throws on an invalid value, like fetch
      if (url.includes("RotateCookiesPage")) return response(200, ROTATE_PAGE);
      return response(200, `)]}'\n[["identity.hfcr",600]]`, [
        "__Secure-1PSIDTS=new-ts; Domain=.youtube.com; Path=/; Secure",
      ]);
    });

    const result = await rotateYTMusicCookie(PASTED, fetchImpl as unknown as typeof fetch);

    expect(result.status).toBe("rotated");
  });
});

describe("redactCookie", () => {
  it("removes cookie values from an error message and caps its length", () => {
    const cookie = "SOCS=CAI; SAPISID=sap-secret-value; __Secure-1PSIDTS=old-ts-secret";
    const message = `Headers.append: "${cookie}" is an invalid header value.`;

    const redacted = redactCookie(message, cookie);

    expect(redacted).toBe('Headers.append: "[redacted]" is an invalid header value.');
    // A value quoted on its own (or from a cookie Google already changed) goes too.
    expect(redactCookie("bad value sap-secret-value; SOCS=CAI", cookie)).toBe(
      "bad value [redacted]; SOCS=CAI",
    );
    expect(redactCookie("x".repeat(1000))).toHaveLength(301);
  });

  it("keeps fetch error messages that quote the cookie out of the failure reason", async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      throw new TypeError(`Headers.append: "${(init.headers as Record<string, string>).cookie}" is invalid`);
    });

    const result = await rotateYTMusicCookie(COOKIE, fetchImpl as unknown as typeof fetch);

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.reason).toContain("Headers.append");
    expect(result.reason).not.toContain("old-ts");
    expect(result.reason).not.toContain("psid");
  });
});
