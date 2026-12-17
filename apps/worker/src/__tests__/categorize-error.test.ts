import { describe, expect, it } from "vitest";

import { AppConsumer } from "../app.consumer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const consumer = new AppConsumer({} as any) as any;
const categorize = (message: string): string => consumer.categorizeError(new Error(message));

const parseError = (size: number) =>
  `No initial data found in page (HTML size: ${size} chars, has initialData.push: true, has YT Music content: true)`;
const fetchError = (status: string, body = "") =>
  `Failed to fetch YouTube Music history page: ${status}\n${body}`;

describe("categorizeError", () => {
  // AUTH clears the stored cookie, so a number that only looks like a status
  // code must never lead there.
  it.each([3234017, 3234299, 3250312, 3238079])(
    "does not read a status code in the page size (%i chars)",
    (size) => {
      expect(categorize(parseError(size))).toBe("NETWORK");
    },
  );

  it("does not read a status code in the body of a failed fetch", () => {
    const body = "<html>id=84017 UNAUTHENTICATED 429</html>";
    expect(categorize(fetchError("500 Internal Server Error", body))).toBe("NETWORK");
    expect(categorize(fetchError("503 Service Unavailable", body))).toBe("TEMPORARY");
  });

  it("still recognises real authentication and temporary errors", () => {
    expect(categorize(fetchError("401 Unauthorized", "{}"))).toBe("AUTH");
    expect(categorize(fetchError("429 Too Many Requests"))).toBe("TEMPORARY");
    expect(
      categorize("Headers.append: 'x' is an invalid header value for the 'Cookie' header."),
    ).toBe("AUTH");
  });
});
