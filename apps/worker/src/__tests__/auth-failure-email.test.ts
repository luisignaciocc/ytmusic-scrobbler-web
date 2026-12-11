import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppConsumer } from "../app.consumer";

const sent = vi.hoisted(
  () => [] as { subject: string; html: string; replyTo?: string }[],
);

vi.mock("resend", () => ({
  Resend: class {
    emails = {
      send: async (email: { subject: string; html: string; replyTo?: string }) => {
        sent.push(email);
        return { id: "e1" };
      },
    };
  },
}));

const user = {
  id: "u1",
  name: "Ana <script>",
  email: "ana@example.com",
  notificationEmail: null,
  notificationsEnabled: true,
  lastNotificationSent: null,
  authNotificationCount: 0,
};

function consumer() {
  const prisma = { user: { update: vi.fn(async () => ({})) } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { consumer: new AppConsumer(prisma as any) as any, prisma };
}

const job = { log: vi.fn() };

describe("auth failure email", () => {
  beforeEach(() => {
    sent.length = 0;
    vi.stubEnv("RESEND_API_KEY", "test");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("tells the user scrobbling is paused and how to reconnect, without promising reminders", async () => {
    const { consumer: c, prisma } = consumer();
    await c.sendAuthFailureNotification(user, job, "expired");

    expect(sent).toHaveLength(1);
    const { subject, html } = sent[0];
    expect(subject).toBe("Reconnect YouTube Music to keep scrobbling");
    expect(html).toContain("https://scrobbler.bocono-labs.com/setup");
    expect(html).toContain("paused scrobbling");
    expect(html).toContain("private or incognito window");
    expect(html).toContain("won't send reminders");
    expect(html).not.toMatch(/Reminder \d of 3|headers|me@luisignacio/i);
    expect(html).toContain("Ana &lt;script&gt;");
    // Without a cookie the dashboard is not reachable, so no opt-out there.
    expect(html).not.toContain("dashboard");
    expect(sent[0].replyTo).toBe("scrobbler@support.bocono-labs.com");
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ isActive: false }) }),
    );
  });

  it("reports an empty history without claiming Google rejected the cookie", async () => {
    const { consumer: c } = consumer();
    await c.sendAuthFailureNotification(user, job, "silent");

    expect(sent[0].html).toContain("returned your listening history empty");
    expect(sent[0].html).not.toContain("stopped accepting");
  });

  it("explains a malformed cookie", async () => {
    const { consumer: c } = consumer();
    await c.sendAuthFailureNotification(user, job, "invalid");

    expect(sent[0].subject).toBe("We couldn't read your YouTube Music cookie");
    expect(sent[0].html).toContain("incomplete or malformed");
  });

  it("tells a user paused after repeated failures that the cookie is kept and how to resume", async () => {
    const { consumer: c, prisma } = consumer();
    await c.sendAuthFailureNotification(user, job, "paused");

    const { subject, html } = sent[0];
    expect(subject).toBe("Scrobbling paused: we couldn't read your YouTube Music history");
    expect(html).toContain("paused scrobbling");
    expect(html).toContain("Your cookie, your Last.fm connection and your scrobbles are kept");
    expect(html).not.toContain("removed that cookie");
    expect(html).toContain("https://scrobbler.bocono-labs.com/setup");
    expect(html).toContain("private or incognito window");
    expect(html).toContain("won't send reminders");
    expect(html).toContain("Ana &lt;script&gt;");
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ isActive: false, authNotificationCount: 1 }),
      }),
    );
  });

  it("blames Last.fm, not the cookie, when Last.fm failures paused the account", async () => {
    const { consumer: c } = consumer();
    await c.sendAuthFailureNotification(user, job, "lastfm");

    expect(sent[0].subject).toBe("Scrobbling paused: Last.fm isn't accepting your scrobbles");
    expect(sent[0].html).toContain("turn scrobbling back on");
    expect(sent[0].html).not.toMatch(/cookie you|removed that cookie|setup/);
  });

  it("sends nothing to a user who turned notifications off", async () => {
    const { consumer: c } = consumer();
    await c.sendAuthFailureNotification({ ...user, notificationsEnabled: false }, job, "paused");

    expect(sent).toHaveLength(0);
  });
});
