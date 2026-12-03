import { describe, expect, it } from "vitest";

import { createUnsubscribeToken as signInWorker } from "../apps/worker/src/winback";
import { createUnsubscribeToken, verifyUnsubscribeToken } from "../apps/web/lib/unsubscribe";

process.env.UNSUBSCRIBE_SECRET = "test-secret";

describe("unsubscribe tokens", () => {
  it("accepts a token signed by the worker's copy of the scheme", () => {
    expect(signInWorker("cuser1")).toBe(createUnsubscribeToken("cuser1"));
    expect(verifyUnsubscribeToken(signInWorker("cuser1"))).toBe("cuser1");
  });

  it("rejects tampered or malformed tokens", () => {
    const token = createUnsubscribeToken("cuser1");
    expect(verifyUnsubscribeToken(token.replace("cuser1", "cuser2"))).toBeNull();
    expect(verifyUnsubscribeToken(`${token}x`)).toBeNull();
    expect(verifyUnsubscribeToken("cuser1")).toBeNull();
    expect(verifyUnsubscribeToken("")).toBeNull();
  });
});
