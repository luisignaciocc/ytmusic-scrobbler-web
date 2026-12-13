import { describe, expect, it, vi } from "vitest";

import { runSupportAgent, SupportToolHandlers } from "../apps/web/lib/support/agent";

function fakeClient(responses: Array<Array<{ name: string; input: object }>>) {
  let i = 0;
  return {
    messages: {
      create: vi.fn(async () => ({
        content: responses[i++].map((u, n) => ({
          type: "tool_use",
          id: `t${i}_${n}`,
          name: u.name,
          input: u.input,
        })),
      })),
    },
  } as never;
}

function handlers(over: Partial<SupportToolHandlers> = {}): SupportToolHandlers {
  return {
    getAccountStatus: vi.fn(async () => ({ found: true })),
    inspectCredentials: vi.fn(async () => ({})),
    getRecentActivity: vi.fn(async () => ({})),
    checkNamedAccount: vi.fn(async () => ({ found: false })),
    reactivateNamedAccount: vi.fn(async () => ({ ok: true, message: "reactivated" })),
    reactivateAccount: vi.fn(async () => ({ ok: true, message: "reactivated" })),
    updateNotificationSettings: vi.fn(async () => ({ ok: true, message: "ok" })),
    cancelSubscription: vi.fn(async () => ({ ok: true, message: "cancelled" })),
    sendReply: vi.fn(async () => undefined),
    sendDeletionConfirmation: vi.fn(async () => ({ ok: true, message: "sent" })),
    escalate: vi.fn(async () => undefined),
    ...over,
  };
}

const email = { from: "a@b.com", subject: "hi", text: "help" };

describe("runSupportAgent", () => {
  it("executes both a holding reply and an escalation from the same batch", async () => {
    const h = handlers();
    const out = await runSupportAgent(
      email,
      h,
      fakeClient([
        [
          { name: "send_reply", input: { category: "other", body: "We got it" } },
          { name: "escalate_to_human", input: { category: "other", reason: "refund" } },
        ],
      ]),
    );
    expect(h.sendReply).toHaveBeenCalledOnce();
    expect(h.escalate).toHaveBeenCalledWith("refund");
    expect(out.action).toBe("escalated");
  });

  it("lets the model explain a failed deletion and then reply", async () => {
    const h = handlers({
      sendDeletionConfirmation: vi.fn(async () => ({ ok: false, message: "no account" })),
    });
    const out = await runSupportAgent(
      email,
      h,
      fakeClient([
        [{ name: "send_deletion_confirmation", input: {} }],
        [{ name: "send_reply", input: { category: "deletion", body: "No account found" } }],
      ]),
    );
    expect(h.sendReply).toHaveBeenCalledOnce();
    expect(out.action).toBe("reply");
  });

  it("escalates instead of sending free text when no tool is called", async () => {
    const h = handlers();
    const out = await runSupportAgent(email, h, fakeClient([[]]));
    expect(h.sendReply).not.toHaveBeenCalled();
    expect(h.escalate).toHaveBeenCalledOnce();
    expect(out.action).toBe("escalated");
  });

  it("diagnoses, fixes the account and replies without escalating", async () => {
    const h = handlers();
    const out = await runSupportAgent(
      email,
      h,
      fakeClient([
        [
          { name: "get_account_status", input: {} },
          { name: "inspect_credentials", input: {} },
        ],
        [{ name: "reactivate_account", input: {} }],
        [{ name: "send_reply", input: { category: "cookie_expiry", body: "Fixed" } }],
      ]),
    );
    expect(h.reactivateAccount).toHaveBeenCalledOnce();
    expect(h.escalate).not.toHaveBeenCalled();
    expect(out).toMatchObject({ action: "reply", actions: ["reactivate_account"] });
  });

  it("does not record failed fixes as actions", async () => {
    const h = handlers({
      reactivateAccount: vi.fn(async () => ({ ok: false, message: "no cookie" })),
    });
    const out = await runSupportAgent(
      email,
      h,
      fakeClient([
        [{ name: "reactivate_account", input: {} }],
        [{ name: "send_reply", input: { category: "cookie_expiry", body: "Paste a new cookie" } }],
      ]),
    );
    expect(out.actions).toEqual([]);
  });

  it("closes a thank-you without sending anything", async () => {
    const h = handlers();
    const client = fakeClient([
      [{ name: "close_without_reply", input: { category: "other", reason: "just thanks" } }],
    ]);

    const outcome = await runSupportAgent(
      { from: "a@b.com", subject: "Re: your scrobbling", text: "Thank you!" },
      h,
      client,
    );

    expect(outcome).toMatchObject({ action: "no_reply", category: "other", detail: "just thanks" });
    expect(h.sendReply).not.toHaveBeenCalled();
    expect(h.escalate).not.toHaveBeenCalled();
  });

  it("records a reply, not a close, when both come in one batch", async () => {
    const h = handlers();
    const client = fakeClient([
      [
        { name: "send_reply", input: { category: "other", body: "Glad it works." } },
        { name: "close_without_reply", input: { category: "other", reason: "thanks" } },
      ],
    ]);

    const outcome = await runSupportAgent(email, h, client);

    expect(outcome.action).toBe("reply");
    expect(h.sendReply).toHaveBeenCalledTimes(1);
  });

  it("offers the close tool and tells the model when not to reply", async () => {
    const client = fakeClient([[{ name: "close_without_reply", input: { category: "other", reason: "ok" } }]]);
    await runSupportAgent(email, handlers(), client);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = (client as any).messages.create.mock.calls[0][0];
    expect(call.tools.map((t: { name: string }) => t.name)).toContain("close_without_reply");
    expect(call.system).toContain("When NOT to reply");
  });

  it("checks and reactivates an account the email names for someone else", async () => {
    const h = handlers({
      getAccountStatus: vi.fn(async () => ({ found: false })),
      checkNamedAccount: vi.fn(async () => ({ found: true, needs: "reactivation" })),
    });
    const out = await runSupportAgent(
      { ...email, text: "my friend's scrobbler (last.fm: someone) stopped" },
      h,
      fakeClient([
        [{ name: "check_named_account", input: { identifier: "someone" } }],
        [{ name: "reactivate_named_account", input: {} }],
        [{ name: "send_reply", input: { category: "cookie_expiry", body: "Fixed: it resumes in a few minutes." } }],
      ]),
    );
    expect(h.checkNamedAccount).toHaveBeenCalledWith("someone");
    expect(h.reactivateNamedAccount).toHaveBeenCalledOnce();
    expect(out.action).toBe("reply");
    expect(out.actions).toEqual(["reactivate_named_account"]);
  });
});
