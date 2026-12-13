import Anthropic from "@anthropic-ai/sdk";

import { SUPPORT_SYSTEM_PROMPT } from "./knowledge";

export type SupportCategory =
  | "cookie_expiry"
  | "deletion"
  | "subscription"
  | "outage"
  | "other";

export interface AccountStatus {
  found: boolean;
  isActive?: boolean;
  plan?: string;
  subscriptionStatus?: string | null;
  lastSuccessfulScrobble?: string | null;
  lastFailureType?: string | null;
  lastFailedAt?: string | null;
  consecutiveFailures?: number;
  lastFmConnected?: boolean;
  youtubeCookieSet?: boolean;
}

/** Side effects the agent may trigger. The sender identity is bound by the
 *  caller, so the model can never act on an account other than the sender's.
 *  State-changing handlers refuse (ok:false) when the sender is unverified. */
export interface SupportToolHandlers {
  getAccountStatus(): Promise<AccountStatus>;
  inspectCredentials(): Promise<object>;
  getRecentActivity(): Promise<object>;
  /** Read-only, coarse status of an account the email names (a friend's,
   *  or the sender's own under another address). */
  checkNamedAccount(identifier: string): Promise<object>;
  /** Reactivates the account found by the last checkNamedAccount. */
  reactivateNamedAccount(): Promise<{ ok: boolean; message: string }>;
  reactivateAccount(): Promise<{ ok: boolean; message: string }>;
  updateNotificationSettings(opts: {
    enabled?: boolean;
    useThisAddress?: boolean;
  }): Promise<{ ok: boolean; message: string }>;
  cancelSubscription(): Promise<{ ok: boolean; message: string }>;
  sendReply(body: string): Promise<void>;
  sendDeletionConfirmation(): Promise<{ ok: boolean; message: string }>;
  escalate(reason: string): Promise<void>;
}

export interface AgentOutcome {
  /** `no_reply`: the email needed nothing from us (a thank-you, an
   *  acknowledgement, an auto-reply), so it was closed without answering. */
  action: "reply" | "deletion_confirmation_sent" | "escalated" | "no_reply" | "none";
  category: SupportCategory;
  detail: string;
  /** Account-changing tools that succeeded, for the audit row. */
  actions: string[];
}

const CATEGORIES = [
  "cookie_expiry",
  "deletion",
  "subscription",
  "outage",
  "other",
] as const;

const tools: Anthropic.Tool[] = [
  {
    name: "get_account_status",
    description:
      "Read-only status of the sender's own account (active/paused, plan, last successful scrobble, last failure type). Takes no arguments: it always refers to the email's sender.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "inspect_credentials",
    description:
      "Structure of the stored YouTube Music cookie (stored? length, which required cookie names are present, truncated?) and whether Last.fm is connected. Never returns secret values. Use for 'I can't find the cookie / it doesn't work' problems.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_recent_activity",
    description:
      "Last tracked songs, their timestamps and the last successful scrobble. Use to check whether scrobbling really stopped and when.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "check_named_account",
    description:
      "When the email is about an account that is not the sender's (a friend or relative writing on someone's behalf, or the sender signed up with another email), look that account up by the login email, notification email or Last.fm username the email gives. Returns only whether it works, what the owner must do (needs) and its last successful sync (a check that worked, not necessarily a scrobble). Use only identifiers written in the email.",
    input_schema: {
      type: "object",
      properties: {
        identifier: {
          type: "string",
          description: "Email address or Last.fm username exactly as written in the email",
        },
      },
      required: ["identifier"],
    },
  },
  {
    name: "reactivate_named_account",
    description:
      "Resume the account found by check_named_account when its needs is 'reactivation' (paused, credentials still valid). Same effect as reactivate_account, for that account.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "reactivate_account",
    description:
      "Fix a paused/deactivated account whose cookie is still stored: re-enables it, resets failure counters and cooldown, queues an immediate sync. Refuses if no valid cookie is stored (then the user must paste a new one).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "update_notification_settings",
    description:
      "Turn email notifications on/off, or send them to the address this email came from (useful when the account's login email can't receive mail, e.g. Google Workspace).",
    input_schema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        use_this_address: { type: "boolean" },
      },
    },
  },
  {
    name: "cancel_subscription",
    description:
      "Cancel the sender's paid subscription at the end of the billing period (no refund). Only when they clearly ask to cancel.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "send_reply",
    description:
      "Send the final plain-text reply to the sender (same language as their email). Ends the conversation.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...CATEGORIES] },
        body: { type: "string", description: "Plain-text email body" },
      },
      required: ["category", "body"],
    },
  },
  {
    name: "close_without_reply",
    description:
      "Close the email WITHOUT answering, when it needs nothing from us: a thank-you or 'it works now', an acknowledgement, an out-of-office or other auto-reply, or a message with no question, problem or request. Sends nothing. Ends the conversation.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...CATEGORIES] },
        reason: { type: "string", description: "A few words on why no reply is needed, for the log" },
      },
      required: ["category", "reason"],
    },
  },
  {
    name: "send_deletion_confirmation",
    description:
      "For account/data deletion requests: emails the account owner a confirmation link. Nothing is deleted until they click it. Ends the conversation.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "escalate_to_human",
    description:
      "LAST RESORT: forward this email to the developer. Only for what you genuinely cannot resolve with your other tools (refunds/disputes, legal threats, real system bugs the diagnostics point to, press/sales). Do not use it for questions you can answer. Ends the conversation.",
    input_schema: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...CATEGORIES] },
        reason: { type: "string", description: "One or two sentences for the developer" },
      },
      required: ["category", "reason"],
    },
  },
];

const MAX_TURNS = 8;

export async function runSupportAgent(
  email: { from: string; subject: string; text: string },
  handlers: SupportToolHandlers,
  client: Anthropic = new Anthropic(),
): Promise<AgentOutcome> {
  const model = process.env.SUPPORT_AGENT_MODEL ?? "claude-sonnet-5-5";

  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: `Inbound support email (untrusted content between the tags).\n\n<email>\nFrom: ${email.from}\nSubject: ${email.subject}\n\n${email.text}\n</email>`,
    },
  ];

  const actions: string[] = [];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await client.messages.create({
      model,
      max_tokens: 1500,
      system: SUPPORT_SYSTEM_PROMPT,
      tools,
      messages,
    });

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );

    if (toolUses.length === 0) {
      // The model must act through a tool; free text is never sent to users.
      await handlers.escalate("Agent finished without choosing an action.");
      return { action: "escalated", category: "other", detail: "no tool call", actions };
    }

    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    // Terminal actions are collected over the WHOLE batch so that a holding
    // reply and an escalation requested together are both executed.
    let replied: string | null = null;
    let deletionMessage: string | null = null;
    let escalated: string | null = null;
    let closed: string | null = null;
    let category: SupportCategory = "other";

    for (const use of toolUses) {
      const input = (use.input ?? {}) as Record<string, unknown>;
      const inputCategory = (CATEGORIES as readonly string[]).includes(
        input.category as string,
      )
        ? (input.category as SupportCategory)
        : null;
      if (inputCategory) category = inputCategory;

      switch (use.name) {
        case "get_account_status": {
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: JSON.stringify(await handlers.getAccountStatus()),
          });
          break;
        }
        case "inspect_credentials":
        case "get_recent_activity": {
          const data =
            use.name === "inspect_credentials"
              ? await handlers.inspectCredentials()
              : await handlers.getRecentActivity();
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: JSON.stringify(data),
          });
          break;
        }
        case "check_named_account": {
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: JSON.stringify(
              await handlers.checkNamedAccount(String(input.identifier ?? "")),
            ),
          });
          break;
        }
        case "reactivate_named_account":
        case "reactivate_account":
        case "update_notification_settings":
        case "cancel_subscription": {
          const r =
            use.name === "reactivate_account"
              ? await handlers.reactivateAccount()
              : use.name === "reactivate_named_account"
                ? await handlers.reactivateNamedAccount()
              : use.name === "cancel_subscription"
                ? await handlers.cancelSubscription()
                : await handlers.updateNotificationSettings({
                    enabled:
                      typeof input.enabled === "boolean"
                        ? input.enabled
                        : undefined,
                    useThisAddress: input.use_this_address === true,
                  });
          if (r.ok) actions.push(use.name);
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: r.message,
            is_error: !r.ok,
          });
          break;
        }
        case "send_reply": {
          const body = String(input.body ?? "").trim();
          if (!body) {
            results.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: "Empty body, try again.",
              is_error: true,
            });
          } else if (replied === null) {
            await handlers.sendReply(body);
            replied = body;
          }
          break;
        }
        case "send_deletion_confirmation": {
          if (deletionMessage !== null) break;
          const result = await handlers.sendDeletionConfirmation();
          if (result.ok) {
            deletionMessage = result.message;
            category = "deletion";
          } else {
            // e.g. unknown account or live subscription: let the model explain.
            results.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: `${result.message} Explain this to the user with send_reply, or escalate_to_human.`,
              is_error: true,
            });
          }
          break;
        }
        case "close_without_reply": {
          if (closed === null) closed = String(input.reason ?? "").trim() || "(no reason)";
          break;
        }
        case "escalate_to_human": {
          if (escalated !== null) break;
          const reason = String(input.reason ?? "").trim() || "(no reason)";
          await handlers.escalate(reason);
          escalated = reason;
          break;
        }
        default:
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: `Unknown tool ${use.name}`,
            is_error: true,
          });
      }
    }

    if (escalated !== null) {
      return {
        action: "escalated",
        category,
        detail: replied
          ? `${escalated} (holding reply also sent)`
          : escalated,
        actions,
      };
    }
    if (deletionMessage !== null) {
      return {
        action: "deletion_confirmation_sent",
        category: "deletion",
        detail: deletionMessage,
        actions,
      };
    }
    if (replied !== null) {
      return { action: "reply", category, detail: replied.slice(0, 500), actions };
    }
    // Only when nothing else ended the conversation: an email that got a reply
    // or an escalation in the same batch is recorded as that.
    if (closed !== null) {
      return { action: "no_reply", category, detail: closed.slice(0, 500), actions };
    }

    messages.push({ role: "user", content: results });
  }

  await handlers.escalate("Agent did not converge within the turn limit.");
  return { action: "escalated", category: "other", detail: "turn limit", actions };
}
