import { Process, Processor } from "@nestjs/bull";
import { Logger, OnModuleInit } from "@nestjs/common";
import { Job } from "bull";

import { PrismaService } from "./prisma.service";
import {
  detectDateValue,
  getUnknownDateValues,
  isTodaySong,
} from "./utils/date-detection";
import { planScrobbles } from "./utils/dedupe";
import { describeDiagnosis, diagnoseEmptyHistory } from "./utils/empty-history";
import { getYTMusicHistoryFromPage, scrobbleSong } from "./utils/functions";
import { isGooglePagesEmail, validNotificationEmail } from "./utils/notification-email";
// Keep in step with apps/web/lib/support-contact.ts.
const SUPPORT_EMAIL = "scrobbler@support.bocono-labs.com";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

enum FailureType {
  AUTH = "AUTH",
  NETWORK = "NETWORK",
  TEMPORARY = "TEMPORARY", // For 503, rate limits, and other temporary issues
  LASTFM = "LASTFM",
  UNKNOWN = "UNKNOWN",
  /**
   * An empty history from a page served to a signed-out user while
   * RotateCookiesPage still answers for the session. YouTube Music treats the
   * cookie as signed out, so it will not scrobble again; after a few in a row
   * it is handled as a dead session (see LOGGED_OUT_LIMIT).
   */
  LOGGED_OUT = "LOGGED_OUT",
}

/**
 * Empty histories from a signed-out page in a row (the last failure recorded
 * was one, after this many failures without a success) before the session is
 * treated as gone: cookie cleared and the user emailed. Until 2026-12 they
 * counted as TEMPORARY and the user was paused silently at 15.
 */
const LOGGED_OUT_LIMIT = 3;

type AuthEmailType = "expired" | "invalid" | "silent" | "paused" | "lastfm";

/** Marks an error whose failure was already recorded before it was rethrown. */
const FAILURE_RECORDED = Symbol("failureRecorded");

type NotifiableUser = {
  id: string;
  name: string;
  email: string;
  notificationEmail: string | null;
  notificationsEnabled: boolean;
  lastNotificationSent: Date | null;
  authNotificationCount: number;
};

@Processor("scrobbler")
export class AppConsumer implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}
  private readonly logger = new Logger(AppConsumer.name);

  private calculateScrobbleTimestamp(
    songsScrobbledSoFar: number,
    totalSongsToScrobble: number,
    isProUser: boolean = false,
    isFirstTimeScrobbling: boolean = false
  ): string {
    const now = Math.floor(new Date().getTime() / 1000);
    
    // If only one song, place it 30 seconds ago
    if (totalSongsToScrobble === 1) {
      return (now - 30).toString();
    }
    
    let distributionSeconds: number;
    let useLinearDistribution = false;
    
    // Three-case approach as suggested in the issue:
    if (isFirstTimeScrobbling) {
      // Case 1: First-time scrobbling - use logarithmic with max 1 day (24 hours)
      distributionSeconds = 24 * 60 * 60; // 24 hours = 86400 seconds
    } else if (!isProUser) {
      // Case 2: Free user (not first time) - use logarithmic with max 1 hour
      distributionSeconds = 60 * 60; // 1 hour = 3600 seconds
    } else {
      // Case 3: Pro user (not first time) - use linear with max 5 minutes
      distributionSeconds = 5 * 60; // 5 minutes = 300 seconds
      useLinearDistribution = true;
    }
    
    const minOffset = 30; // Minimum 30 seconds ago
    
    // Calculate position ratio (0 = most recent, 1 = oldest)
    const positionRatio = songsScrobbledSoFar / (totalSongsToScrobble - 1);
    
    let offset: number;
    
    if (useLinearDistribution) {
      // Linear distribution for pro users: evenly space songs across the time window
      // Example: 5 songs over 5 minutes = 1 minute apart each
      // Example: 10 songs over 5 minutes = 30 seconds apart each
      const intervalSeconds = distributionSeconds / totalSongsToScrobble;
      offset = minOffset + (intervalSeconds * songsScrobbledSoFar);
    } else {
      // Logarithmic distribution for first-time and free users
      // This places more recent songs closer together and spreads older ones further back
      const maxOffset = distributionSeconds;
      
      // Use logarithmic scaling to concentrate recent songs
      // Most recent songs get clustered near minOffset
      // Older songs get distributed across the full time window
      const logScale = Math.log(1 + positionRatio * (Math.E - 1));
      offset = minOffset + (maxOffset - minOffset) * logScale;
    }
    
    return Math.floor(now - offset).toString();
  }

  private getValidNotificationEmail(user: { notificationEmail: string | null; email: string }): string | null {
    return validNotificationEmail(user);
  }

  private isGooglePagesEmail(email: string): boolean {
    return isGooglePagesEmail(email);
  }

  private staleCookieResult(userId: string, job: Job) {
    this.logger.debug(
      `Auth failure for user ${userId} came from a cookie replaced meanwhile; ignored`,
    );
    job.log(
      `The YouTube Music cookie changed while the request ran; the next run uses the new one`,
    );
    return {
      status: "success",
      staleCookie: true,
      message: "YouTube Music cookie changed during the request",
    };
  }

  /**
   * Records a failure. `stale` is true for an auth failure whose cookie was
   * replaced while the request ran (by cookie rotation or by the user): it
   * says nothing about the current cookie, so nothing is recorded and the
   * caller must not notify the user.
   */
  private async handleUserFailure(
    userId: string,
    failureType: FailureType,
    errorMessage: string,
    // The cookie the failed request used.
    cookieUsed: string | null,
    // For a failure that keeps the cookie: count it only if that cookie is
    // still the stored one (rotation may have replaced it meanwhile).
    options: {
      onlyIfCookieUnchanged?: boolean;
      // Who to email if this failure pauses the account. Auth failures are
      // emailed by their callers (the cookie is cleared there too).
      // `email` overrides the email picked from the failure type.
      notify?: { user: NotifiableUser; job: Job; email?: AuthEmailType };
    } = {},
  ): Promise<{ deactivated: boolean; stale: boolean }> {
    if (
      options.onlyIfCookieUnchanged &&
      failureType !== FailureType.AUTH &&
      cookieUsed
    ) {
      const { count } = await this.prisma.user.updateMany({
        where: { id: userId, ytmusicCookie: cookieUsed },
        data: {
          consecutiveFailures: { increment: 1 },
          lastFailureType: failureType,
          lastFailedAt: new Date(),
        },
      });
      if (count === 0) {
        this.logger.debug(
          `User ${userId} ${failureType} failure ignored: the cookie was replaced meanwhile (${errorMessage})`,
        );
        return { deactivated: false, stale: true };
      }
      const counted = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { consecutiveFailures: true },
      });
      const failures = counted?.consecutiveFailures ?? 1;
      let deactivate = false;
      if (this.shouldDeactivateUser(failureType, failures)) {
        // Only while nothing changed since that count: another job for the
        // same user may have succeeded (resetting it) or failed differently.
        const { count: paused } = await this.prisma.user.updateMany({
          where: {
            id: userId,
            ytmusicCookie: cookieUsed,
            consecutiveFailures: failures,
            lastFailureType: failureType,
          },
          data: { isActive: false },
        });
        deactivate = paused > 0;
      }
      this.logger.debug(
        `User ${userId} failure #${failures} (${failureType}): ${errorMessage}${
          deactivate ? " - USER DEACTIVATED" : ""
        }`,
      );
      if (deactivate) await this.notifyPause(failureType, options.notify);
      return { deactivated: deactivate, stale: false };
    }

    // Clear the invalid YouTube Music cookie on auth failures, to make the
    // issue visible in the frontend. Only that exact value is cleared, in one
    // atomic step: if it is no longer stored, the failure is stale.
    let cookieCleared = false;
    if (failureType === FailureType.AUTH && cookieUsed) {
      const { count } = await this.prisma.user.updateMany({
        where: { id: userId, ytmusicCookie: cookieUsed },
        data: { ytmusicCookie: null },
      });
      if (count === 0) {
        this.logger.debug(
          `User ${userId} auth failure ignored: the cookie was replaced meanwhile (${errorMessage})`,
        );
        return { deactivated: false, stale: true };
      }
      cookieCleared = true;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { consecutiveFailures: true, lastFailureType: true },
    });

    if (!user) return { deactivated: false, stale: false };

    const newFailureCount = user.consecutiveFailures + 1;
    const shouldDeactivate = this.shouldDeactivateUser(
      failureType,
      newFailureCount,
    );

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        consecutiveFailures: newFailureCount,
        lastFailureType: failureType,
        lastFailedAt: new Date(),
        ...(shouldDeactivate && { isActive: false }),
      },
    });

    this.logger.debug(
      `User ${userId} failure #${newFailureCount} (${failureType}): ${errorMessage}${
        shouldDeactivate ? " - USER DEACTIVATED" : ""
      }${
        cookieCleared ? " - COOKIE CLEARED" : ""
      }`,
    );

    if (shouldDeactivate) await this.notifyPause(failureType, options.notify);
    return { deactivated: shouldDeactivate, stale: false };
  }

  /**
   * No account is paused without telling its owner: the worker used to pause
   * users at a failure threshold (15 TEMPORARY, 8 NETWORK, …) with no email,
   * and they only found out when their scrobbles stopped.
   */
  private async notifyPause(
    failureType: FailureType,
    notify: { user: NotifiableUser; job: Job; email?: AuthEmailType } | undefined,
  ) {
    if (!notify || failureType === FailureType.AUTH) return;
    await this.sendAuthFailureNotification(
      notify.user,
      notify.job,
      notify.email ??
        (failureType === FailureType.LASTFM ? "lastfm" : "paused"),
    );
  }

  private shouldDeactivateUser(
    failureType: FailureType,
    consecutiveFailures: number,
  ): boolean {
    switch (failureType) {
      case FailureType.AUTH:
        return consecutiveFailures >= 3; // Auth issues are persistent
      case FailureType.NETWORK:
        return consecutiveFailures >= 8; // Network issues might be temporary
      case FailureType.TEMPORARY:
        return consecutiveFailures >= 15; // Temporary issues should rarely deactivate users
      case FailureType.LASTFM:
        return consecutiveFailures >= 5; // Last.fm issues might be temporary
      case FailureType.UNKNOWN:
        return consecutiveFailures >= 7; // Give more chances for unknown errors
      case FailureType.LOGGED_OUT:
        // Normally handled as a dead session at LOGGED_OUT_LIMIT first.
        return consecutiveFailures >= 15;
      default:
        return false;
    }
  }

  private async handleUserSuccess(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        consecutiveFailures: 0,
        lastFailureType: null,
        lastFailedAt: null,
        lastSuccessfulScrobble: new Date(),
        // Reset auth notification counter and timestamp on successful scrobble
        authNotificationCount: 0,
        lastNotificationSent: null, // Reset only after proven successful scrobble
        // Reset first-time ready flag after successful first scrobble
        isFirstTimeReady: false,
      },
    });
  }

  private categorizeEmailError(error: unknown): {
    type: "RATE_LIMIT" | "INVALID_EMAIL" | "API_KEY" | "NETWORK" | "UNKNOWN";
    shouldRetry: boolean;
    retryDelay?: number;
  } {
    // Handle Resend-specific error format
    if (typeof error === "object" && error !== null && "error" in error) {
      const resendError = error.error as {
        statusCode?: number;
        name?: string;
        message?: string;
      };

      // Rate limit errors (429 status or daily_quota_exceeded)
      if (
        resendError.statusCode === 429 ||
        resendError.name === "daily_quota_exceeded" ||
        resendError.message?.toLowerCase().includes("quota") ||
        resendError.message?.toLowerCase().includes("rate limit")
      ) {
        return {
          type: "RATE_LIMIT",
          shouldRetry: true,
          retryDelay: 24 * 60 * 60 * 1000, // 24 hours
        };
      }

      // Invalid email errors
      if (
        resendError.statusCode === 400 ||
        resendError.message?.toLowerCase().includes("invalid email") ||
        resendError.message?.toLowerCase().includes("malformed")
      ) {
        return {
          type: "INVALID_EMAIL",
          shouldRetry: false,
        };
      }

      // API key errors
      if (
        resendError.statusCode === 401 ||
        resendError.statusCode === 403 ||
        resendError.message?.toLowerCase().includes("unauthorized") ||
        resendError.message?.toLowerCase().includes("api key")
      ) {
        return {
          type: "API_KEY",
          shouldRetry: false,
        };
      }
    }

    // Handle standard Error objects
    const message = (error as Error).message?.toLowerCase() || "";

    // Network/connectivity errors
    if (
      message.includes("fetch") ||
      message.includes("network") ||
      message.includes("timeout") ||
      message.includes("econnreset") ||
      message.includes("enotfound")
    ) {
      return {
        type: "NETWORK",
        shouldRetry: true,
        retryDelay: 5 * 60 * 1000, // 5 minutes
      };
    }

    // Default to unknown error
    return {
      type: "UNKNOWN",
      shouldRetry: false,
    };
  }

  private categorizeError(error: Error): FailureType {
    const fullMessage = error?.message || String(error);
    // A failed page fetch carries the whole response body after the status
    // line; only the status line says what happened.
    const errorMessage = fullMessage.startsWith("Failed to fetch YouTube Music history page:")
      ? fullMessage.split("\n", 1)[0]
      : fullMessage;

    // YouTube Music parsing errors (likely due to page structure changes or empty responses).
    // Checked before the status codes: the message carries the size of the page,
    // and "3234017 chars" contains a 401, which used to clear a working cookie.
    if (
      errorMessage.includes("No initial data found in page") ||
      errorMessage.includes("No results found") ||
      errorMessage.includes("Failed to parse YouTube Music") ||
      errorMessage.includes("Invalid YouTube Music response")
    ) {
      return FailureType.NETWORK; // Treat as network-like issues since they're often temporary
    }

    // Authentication errors
    if (
      errorMessage.includes("401") ||
      errorMessage.includes("UNAUTHENTICATED") ||
      errorMessage.includes("authentication credential") ||
      errorMessage.includes("Headers.append") ||
      errorMessage.includes("invalid header value") ||
      errorMessage.includes("__Secure-3PAPISID")
    ) {
      return FailureType.AUTH;
    }

    // Temporary service errors (503, 502, 429, rate limits)
    if (
      errorMessage.includes("503") ||
      errorMessage.includes("Service Unavailable") ||
      errorMessage.includes("502") ||
      errorMessage.includes("Bad Gateway") ||
      errorMessage.includes("429") ||
      errorMessage.includes("Too Many Requests") ||
      errorMessage.includes("rate limit") ||
      errorMessage.includes("temporarily unavailable") ||
      errorMessage.includes("try again later")
    ) {
      return FailureType.TEMPORARY;
    }

    // Network/YouTube Music errors
    if (
      errorMessage.includes("Failed to fetch") ||
      errorMessage.includes("network") ||
      errorMessage.includes("timeout") ||
      errorMessage.includes("ECONNRESET") ||
      errorMessage.includes("ENOTFOUND")
    ) {
      return FailureType.NETWORK;
    }

    // Last.fm specific errors
    if (
      errorMessage.includes("audioscrobbler") ||
      errorMessage.includes("last.fm") ||
      errorMessage.includes("scrobble")
    ) {
      return FailureType.LASTFM;
    }

    return FailureType.UNKNOWN;
  }

  private authFailureEmailSubject(notificationType: AuthEmailType): string {
    switch (notificationType) {
      case "invalid":
        return "We couldn't read your YouTube Music cookie";
      case "paused":
        return "Scrobbling paused: we couldn't read your YouTube Music history";
      case "lastfm":
        return "Scrobbling paused: Last.fm isn't accepting your scrobbles";
      default:
        return "Reconnect YouTube Music to keep scrobbling";
    }
  }

  /**
   * The email sent when YouTube Music stops accepting a user's cookie. It
   * must match what the worker does: the cookie is cleared and the user is
   * paused, so they are not polled again (and get no further emails) until
   * they paste a new cookie on /setup.
   */
  private authFailureEmailHtml(name: string, notificationType: AuthEmailType): string {
    if (notificationType === "paused" || notificationType === "lastfm") {
      return this.pauseEmailHtml(name, notificationType);
    }
    const what = {
      invalid:
        "The YouTube Music cookie you pasted is incomplete or malformed, so we can't use it to read your listening history.",
      expired:
        "YouTube Music stopped accepting the cookie you connected, so we can no longer read your listening history. This happens when Google ends that browser session, for example after you sign out, or when the cookie was copied from a window you kept using.",
      silent:
        "With the cookie you connected, YouTube Music returned your listening history empty, so we couldn't read it. This almost always means Google ended that browser session, for example after you sign out, or when the cookie was copied from a window you kept using.",
    }[notificationType];
    const p = 'style="margin: 0 0 16px;"';

    return `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #111; line-height: 1.5;">
        <h2 style="margin: 0 0 16px;">${this.authFailureEmailSubject(notificationType)}</h2>
        <p ${p}>Hello ${escapeHtml(name)},</p>
        <p ${p}>${what}</p>
        <p ${p}>We have <strong>paused scrobbling</strong> and removed that cookie. Your Last.fm connection and your scrobbles are kept, and scrobbling resumes as soon as you paste a new cookie.</p>
        <p ${p}><strong>To make the new one last:</strong> copy it from a private or incognito window, then close that window without signing out. A cookie copied from the window you browse with stops working within hours. The setup page walks you through it.</p>
        <p style="margin: 24px 0; text-align: center;">
          <a href="https://scrobbler.bocono-labs.com/setup" style="display: inline-block; background-color: #0070f3; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold;">Reconnect YouTube Music</a>
        </p>
        <p ${p}>We won't send reminders about this. If you no longer use the scrobbler, there is nothing to do.</p>
        <p ${p}>Questions? Reply to this email or write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
        <p style="margin: 0;">YTMusic Scrobbler</p>
      </div>
    `;
  }

  /**
   * The email for an account paused after repeated failures that did not
   * clear the cookie. The account keeps its cookie, so the user can sign in
   * and turn scrobbling back on, or paste a new cookie.
   */
  private pauseEmailHtml(name: string, notificationType: "paused" | "lastfm"): string {
    const p = 'style="margin: 0 0 16px;"';
    const button = (href: string, label: string) => `
        <p style="margin: 24px 0; text-align: center;">
          <a href="${href}" style="display: inline-block; background-color: #0070f3; color: #fff; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold;">${label}</a>
        </p>`;
    const body =
      notificationType === "lastfm"
        ? `
        <p ${p}>Last.fm turned down your scrobbles several times in a row, so we have <strong>paused scrobbling</strong>. Your YouTube Music connection and your scrobbles so far are kept.</p>
        <p ${p}>This is often a passing problem on Last.fm's side. If it keeps happening, sign in to the scrobbler and connect Last.fm again.</p>
        <p ${p}>To resume, open the scrobbler and turn scrobbling back on.</p>
        ${button("https://scrobbler.bocono-labs.com", "Open the scrobbler")}`
        : `
        <p ${p}>We tried to read your YouTube Music listening history several times in a row and couldn't, so we have <strong>paused scrobbling</strong>. Your cookie, your Last.fm connection and your scrobbles are kept.</p>
        <p ${p}>This usually means Google ended the browser session the cookie came from, for example after you signed out, or because the cookie was copied from a window you kept using.</p>
        <p ${p}>To resume, paste a new cookie on the setup page. <strong>To make it last:</strong> copy it from a private or incognito window, then close that window without signing out. If you think it was a passing problem, you can also turn scrobbling back on from your dashboard.</p>
        ${button("https://scrobbler.bocono-labs.com/setup", "Reconnect YouTube Music")}`;

    return `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #111; line-height: 1.5;">
        <h2 style="margin: 0 0 16px;">${this.authFailureEmailSubject(notificationType)}</h2>
        <p ${p}>Hello ${escapeHtml(name)},</p>${body}
        <p ${p}>We won't send reminders about this. If you no longer use the scrobbler, there is nothing to do.</p>
        <p ${p}>Questions? Reply to this email or write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
        <p style="margin: 0;">YTMusic Scrobbler</p>
      </div>
    `;
  }

  private async sendAuthFailureNotification(
    user: NotifiableUser,
    job: Job,
    notificationType: AuthEmailType,
  ) {
    const currentDate = new Date();

    // Notification business logic:
    // - Sending the email pauses the user and the cookie is already cleared, so
    //   the producer stops polling them: in practice one email per failure.
    //   The limits below (max 3, at 0 h / 2 days / 5 days) are only a guard,
    //   and the email promises no reminders.
    // - Respects user's notificationsEnabled setting
    // - Uses either notificationEmail or regular email as recipient

    // Check if we've hit the notification limit
    if (user.authNotificationCount >= 3) {
      job.log(
        `Email notification skipped: User ${user.id} has already received maximum 3 auth failure notifications`,
      );
      return;
    }

    // Check if notifications are disabled
    if (user.notificationsEnabled === false) {
      job.log(
        `Email notification skipped: User ${user.id} has disabled notifications`,
      );
      return;
    }

    // Calculate required interval based on notification count
    const getIntervalHours = (count: number): number => {
      switch (count) {
        case 0:
          return 0; // First notification: immediate
        case 1:
          return 48; // Second notification: 2 days
        case 2:
          return 120; // Third notification: 5 days
        default:
          return Infinity; // No more notifications
      }
    };

    const requiredIntervalMs =
      getIntervalHours(user.authNotificationCount) * 60 * 60 * 1000;
    const canSendNotification =
      !user.lastNotificationSent ||
      currentDate.getTime() - user.lastNotificationSent.getTime() >=
        requiredIntervalMs;

    if (!canSendNotification) {
      const nextIntervalHours = getIntervalHours(user.authNotificationCount);
      const hoursRemaining =
        nextIntervalHours -
        Math.floor(
          (currentDate.getTime() -
            (user.lastNotificationSent?.getTime() || 0)) /
            (60 * 60 * 1000),
        );
      job.log(
        `Email notification skipped: User ${user.id} needs to wait ${hoursRemaining} more hours before next notification (attempt ${user.authNotificationCount + 1}/3)`,
      );
      return;
    }

    const { RESEND_API_KEY } = process.env;
    const recipientEmail = this.getValidNotificationEmail(user);

    if (!RESEND_API_KEY || !recipientEmail) {
      if (!recipientEmail) {
        const isGooglePages = this.isGooglePagesEmail(user.email);
        if (isGooglePages) {
          job.log(`Skipping email notification: User has Google Pages/App account (${user.email}) and no valid notificationEmail set`);
        } else {
          job.log(`Cannot send email notification: No valid email address (checked notificationEmail: ${user.notificationEmail}, email: ${user.email})`);
        }
      }
      if (!RESEND_API_KEY) {
        job.log(`Cannot send email notification: Missing RESEND_API_KEY`);
      }
      return;
    }

    try {
      const { Resend } = await import("resend");
      const resend = new Resend(RESEND_API_KEY);

      const subject = this.authFailureEmailSubject(notificationType);
      const { error: sendError } = await resend.emails.send({
        from: "YTMusic Scrobbler <noreply@bocono-labs.com>",
        to: recipientEmail,
        // Replies go to the support agent inbox when configured
        // The email invites replies, so they must reach support even when
        // SUPPORT_REPLY_TO is not set.
        replyTo: process.env.SUPPORT_REPLY_TO || SUPPORT_EMAIL,
        subject,
        html: this.authFailureEmailHtml(user.name, notificationType),
      });

      // Update notification tracking fields and deactivate user
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          lastNotificationSent: currentDate,
          // Only for an email Resend accepted. Unlike lastNotificationSent it
          // is never reset: the win-back email uses it to leave alone anyone
          // emailed recently.
          ...(sendError ? {} : { lastEmailedAt: currentDate }),
          authNotificationCount: user.authNotificationCount + 1,
          isActive: false, // Deactivate user when notification email is sent (may already be false from handleUserFailure)
        },
      });

      this.logger.debug(
        `${notificationType} auth failure notification sent to ${recipientEmail} for user ${user.id} - USER DEACTIVATED`,
      );
      job.log(
        `Notification email sent to user ${recipientEmail} - User paused until they paste a new cookie`,
      );
    } catch (emailError) {
      // Categorize the email error to handle different types appropriately
      const errorInfo = this.categorizeEmailError(emailError);

      this.logger.debug(
        `Email error for user ${user.id}: ${errorInfo.type} - ${emailError.message || "Unknown error"}`,
      );

      switch (errorInfo.type) {
        case "RATE_LIMIT":
          // Rate limit reached - skip email notification for now
          // It will be attempted again on the next authentication failure
          job.log(
            `Email notification skipped due to daily rate limit reached. Will retry on next auth failure for user ${recipientEmail}`,
          );

          this.logger.debug(
            `Email notification skipped for user ${user.id} due to rate limit - will retry on next failure`,
          );

          // DO NOT update lastNotificationSent or authNotificationCount
          // This ensures the notification will be attempted again on the next auth failure
          return; // Exit early without updating database
          break;

        case "INVALID_EMAIL":
          job.log(
            `Email notification failed - invalid email address: ${recipientEmail}`,
          );
          // Continue with normal flow - update counters since this is a permanent error
          break;

        case "API_KEY":
          job.log(
            `Email notification failed - Resend API key issue. Contact administrator.`,
          );
          // Continue with normal flow - this is a system configuration issue
          break;

        case "NETWORK":
          job.log(
            `Email notification failed due to network issue: ${emailError.message}. Will retry later.`,
          );
          // Don't update counters for network errors - they might be temporary
          return; // Exit early without updating database

        default:
          job.log(
            `Email notification failed with unknown error: ${emailError.message}`,
          );
          // Continue with normal flow for unknown errors
          break;
      }

      // For rate limit and network errors, we already returned early above
      // No need to check again here since those cases are handled in the switch
    }
  }


  async onModuleInit() {
    this.logger.debug(`connecting to prisma...`);
    await this.prisma.$connect();
    this.logger.debug(`connected`);
  }


  @Process({ name: "scrobble", concurrency: 2 })
  async scrobble(
    job: Job<{
      userId: string;
    }>,
  ) {
    const { userId } = job.data;
    this.logger.debug(
      `Starting scrobble job for user ${userId} at ${new Date()}`,
    );
    job.log(`Starting scrobble process for user ${userId}`);

    this.logger.debug(`Fetching user data for ${userId}`);
    const user = await this.prisma.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
        name: true,
        email: true,
        notificationEmail: true,
        notificationsEnabled: true,
        lastNotificationSent: true,
        authNotificationCount: true,
        lastFmSessionKey: true,
        lastFmUsername: true,
        ytmusicCookie: true,
        subscriptionPlan: true,
        consecutiveFailures: true,
        lastFailureType: true,
      },
    });
    if (!user) {
      this.logger.debug(`User ${userId} not found in database`);
      job.log(`User ${userId} not found`);
      return job.moveToFailed({
        message: `User ${userId} not found`,
      });
    }

    this.logger.debug(`User found: ${user.name} (${user.lastFmUsername})`);
    job.log(`Processing user: ${user.name} (Last.fm: ${user.lastFmUsername})`);

    this.logger.debug(`Checking environment variables`);
    const { LAST_FM_API_KEY, LAST_FM_API_SECRET } = process.env;

    if (!LAST_FM_API_KEY || !LAST_FM_API_SECRET) {
      this.logger.debug(`Missing Last.fm API credentials in environment`);
      job.log(`Missing environment variables`);
      return job.moveToFailed({
        message: `Missing environment variables`,
      });
    }

    this.logger.debug(`Environment variables validated successfully`);

    try {
      if (!user.lastFmSessionKey) {
        this.logger.debug(`User ${userId} missing Last.fm session key`);
        job.log(`User ${userId} has no Last.fm session key`);
        return job.moveToFailed({
          message: `User ${userId} has no Last.fm session key`,
        });
      }

      this.logger.debug(`Last.fm session key validated for user ${userId}`);

      if (!user.ytmusicCookie) {
        this.logger.debug(`User ${userId} missing YouTube Music cookie`);
        job.log(`User ${userId} has no YouTube Music headers`);
        return job.moveToFailed({
          message: `User ${userId} has no YouTube Music headers`,
        });
      }

      this.logger.debug(
        `YouTube Music cookie validated for user ${userId} (length: ${user.ytmusicCookie.length} chars)`,
      );
      job.log(`Credentials validated - fetching music history`);

      let songs: {
        title: string;
        artist: string;
        album: string;
        playedAt?: string;
        isVideo?: boolean;
      }[] = [];
      let songsOnDB: {
        id: string;
        title: string;
        artist: string;
        album: string;
        arrayPosition: number;
        maxArrayPosition: number;
        isVideo: boolean | null;
        addedAt: Date;
        userId: string;
      }[] = [];

      try {
        this.logger.debug(
          `Fetching YouTube Music history and database songs for user ${userId}`,
        );
        job.log(`Fetching music history from YouTube Music and database`);

        [songs, songsOnDB] = await Promise.all([
          getYTMusicHistoryFromPage({
            cookie: user.ytmusicCookie,
          }),
          this.prisma.song.findMany({
            where: {
              userId: user.id,
            },
            select: {
              id: true,
              title: true,
              artist: true,
              album: true,
              arrayPosition: true,
              maxArrayPosition: true,
              isVideo: true,
              addedAt: true,
              userId: true,
            },
          }),
        ]);

        this.logger.debug(
          `Fetched ${songs.length} songs from YT Music, ${songsOnDB.length} songs from database for user ${userId}`,
        );
        job.log(
          `Retrieved ${songs.length} songs from YouTube Music, ${songsOnDB.length} existing songs from database`,
        );

        // An empty history may mean the session is gone ("silent" auth
        // failure), but it is not proof: confirm before clearing the cookie.
        const diagnosis =
          songs.length === 0
            ? await diagnoseEmptyHistory(user.ytmusicCookie)
            : null;
        if (diagnosis && diagnosis.songs.length > 0) {
          // The second fetch came back full: carry on with those songs, so
          // nothing is lost (around midnight a later run would skip them).
          this.logger.debug(
            `Empty history for user ${userId} on the first fetch; the retry found ${diagnosis.songs.length} songs (${describeDiagnosis(diagnosis)})`,
          );
          songs = diagnosis.songs;
        }
        if (diagnosis && songs.length === 0) {
          // A page served signed out while Google still answers for the
          // session: once is not enough to clear a cookie, but it does not
          // recover on its own (171 of 172 cases in 2026-12 logs).
          const loggedOut =
            diagnosis.verdict === "alive" && diagnosis.loggedIn === false;
          const loggedOutAgain =
            loggedOut &&
            user.lastFailureType === FailureType.LOGGED_OUT &&
            user.consecutiveFailures >= LOGGED_OUT_LIMIT - 1;
          // The count above was read when the job started. Clear the cookie
          // only if nothing changed since: another job for the user may have
          // succeeded or failed differently while this one ran.
          let clearedAsLoggedOut = false;
          if (loggedOutAgain) {
            const { count } = await this.prisma.user.updateMany({
              where: {
                id: userId,
                ytmusicCookie: user.ytmusicCookie,
                consecutiveFailures: user.consecutiveFailures,
                lastFailureType: FailureType.LOGGED_OUT,
              },
              data: { ytmusicCookie: null },
            });
            clearedAsLoggedOut = count > 0;
            if (!clearedAsLoggedOut) {
              this.logger.debug(
                `User ${userId}: signed-out page again, but the cookie or failure count changed meanwhile; counted as one more ${FailureType.LOGGED_OUT} failure`,
              );
            }
          }
          if (diagnosis.verdict !== "dead" && !clearedAsLoggedOut) {
            const failureType = loggedOut
              ? FailureType.LOGGED_OUT
              : diagnosis.verdict === "alive"
                ? FailureType.TEMPORARY
                : FailureType.NETWORK;
            this.logger.debug(
              `Empty history for user ${userId} but the session is not confirmed gone (${describeDiagnosis(diagnosis)}): cookie kept, ${failureType} failure`,
            );
            const { stale } = await this.handleUserFailure(
              userId,
              failureType,
              `Empty YouTube Music history; session ${diagnosis.verdict} (${describeDiagnosis(diagnosis)})`,
              user.ytmusicCookie,
              { onlyIfCookieUnchanged: true, notify: { user, job } },
            );
            if (stale) {
              await job.progress(100);
              return this.staleCookieResult(userId, job);
            }
            job.log(
              `YouTube Music returned an empty history but the session looks ${diagnosis.verdict}; the cookie is kept and the next run tries again`,
            );
            await job.progress(100);
            return {
              status: "success",
              emptyHistory: true,
              message: `Empty history, session ${diagnosis.verdict}`,
            };
          }

          this.logger.debug(
            `Silent auth failure detected for user ${userId}: Empty song response despite successful HTTP request (${describeDiagnosis(diagnosis)})${
              clearedAsLoggedOut
                ? `, signed-out page ${LOGGED_OUT_LIMIT} times in a row`
                : ""
            }`,
          );

          const failureType = FailureType.AUTH;
          const { deactivated: wasDeactivated, stale } =
            await this.handleUserFailure(
              userId,
              failureType,
              "Silent authentication failure: YouTube Music returned empty response",
              // Already cleared above, under the failure-count guard.
              clearedAsLoggedOut ? null : user.ytmusicCookie,
            );
          if (stale) {
            await job.progress(100);
            return this.staleCookieResult(userId, job);
          }

          // Send notification for silent auth failure
          await this.sendAuthFailureNotification(user, job, "silent");

          job.log(
            `Silent authentication failure detected for user ${userId}: Empty response${wasDeactivated ? " (user deactivated)" : ""}`,
          );

          await job.progress(100);
          return {
            status: "success",
            authError: true,
            message:
              "YouTube Music authentication failed silently (empty response)",
          };
        }
      } catch (error) {
        const failureType = this.categorizeError(error);
        const { deactivated: wasDeactivated, stale } =
          await this.handleUserFailure(
            userId,
            failureType,
            error.message,
            user.ytmusicCookie,
            { notify: { user, job } },
          );
        if (stale) {
          await job.progress(100);
          return this.staleCookieResult(userId, job);
        }

        // Check if this is the specific 401 error we want to handle differently
        if (
          error.message?.includes("401") &&
          error.message?.includes("UNAUTHENTICATED") &&
          error.message?.includes(
            "Request is missing required authentication credential",
          )
        ) {
          this.logger.debug(
            `Authentication error (401 UNAUTHENTICATED) for user ${userId}${wasDeactivated ? " - USER DEACTIVATED" : ""}`,
          );
          job.log(
            `Authentication error detected for user ${userId}: YouTube Music credentials expired${wasDeactivated ? " (user deactivated)" : ""}`,
          );

          // Send an email notification to the user about expired credentials
          await this.sendAuthFailureNotification(user, job, "expired");

          // Mark the job as successful but with special status
          await job.progress(100);
          return {
            status: "success",
            authError: true,
            message: "YouTube Music authentication credentials expired",
          };
        }

        // Check for invalid header value error
        if (
          error.message?.includes("Headers.append") &&
          error.message?.includes("is an invalid header value")
        ) {
          this.logger.debug(
            `Invalid header value error for user ${userId}: malformed YouTube Music headers${wasDeactivated ? " - USER DEACTIVATED" : ""}`,
          );
          job.log(
            `Invalid header value error detected for user ${userId}: YouTube Music headers are malformed${wasDeactivated ? " (user deactivated)" : ""}`,
          );

          // Send an email notification to the user about invalid headers
          await this.sendAuthFailureNotification(user, job, "invalid");

          // Mark the job as successful but with special status
          await job.progress(100);
          return {
            status: "success",
            authError: true,
            message: "YouTube Music headers are invalid",
          };
        }

        // Check for YouTube Music parsing errors (e.g., page structure changes)
        if (
          error.message?.includes("No initial data found in page") ||
          error.message?.includes("No results found in YouTube Music response") ||
          error.message?.includes("No results found")
        ) {
          this.logger.debug(
            `YouTube Music parsing error for user ${userId}: ${error.message}${wasDeactivated ? " - USER DEACTIVATED" : ""}`,
          );
          job.log(
            `YouTube Music parsing error: ${error.message}${wasDeactivated ? " (user deactivated)" : ""}`,
          );

          // Mark the job as successful but with special status - this avoids infinite retries for parsing issues
          await job.progress(100);
          return {
            status: "success",
            parsingError: true,
            message: `YouTube Music parsing failed: ${error.message}`,
          };
        }

        // Re-throw other errors to be caught by the outer try-catch. The
        // failure is already recorded above: the outer catch must not count
        // it (and possibly pause and email the user) a second time.
        throw Object.assign(error, { [FAILURE_RECORDED]: true });
      }

      // Filter songs played today using comprehensive multilingual detection
      const todaySongs = songs.filter((song) => isTodaySong(song.playedAt));

      // Log unknown playedAt values for future expansion
      const unknownValues = getUnknownDateValues(songs);
      if (unknownValues.length > 0) {
        this.logger.debug(
          `Unknown playedAt values found for user ${userId}: ${unknownValues.join(", ")}`,
        );
        job.log(
          `Unknown date formats detected: ${unknownValues.join(", ")} - please report to admin`,
        );
      }

      // Log detected languages for monitoring
      const detectedLanguages = new Set<string>();
      songs.forEach((song) => {
        const detection = detectDateValue(song.playedAt);
        if (detection.detectedLanguage && detection.isToday) {
          detectedLanguages.add(detection.detectedLanguage);
        }
      });

      if (detectedLanguages.size > 0) {
        this.logger.debug(
          `Today's songs detected in languages: ${Array.from(detectedLanguages).join(", ")} for user ${userId}`,
        );
      }

      this.logger.debug(
        `Filtered ${todaySongs.length} songs played today for user ${userId}`,
      );
      job.log(`Found ${todaySongs.length} songs played today`);

      // Song and video versions of a track next to each other count as one
      // listen (switching while listening): see utils/dedupe.ts
      const isProUser = user.subscriptionPlan === "pro";
      const isFirstTime = songsOnDB.length === 0;
      const plan = planScrobbles(todaySongs, songsOnDB, {
        // First time: scrobble only the most recent listens
        firstTimeLimit: isFirstTime ? (isProUser ? 20 : 10) : null,
        // Tells a new day from songs YouTube left out of this response
        earlier: songs.filter((song) => !isTodaySong(song.playedAt)),
      });

      if (plan.deleteIds.length > 0) {
        this.logger.debug(
          `Deleting ${plan.deleteIds.length} old songs from database for user ${userId}`,
        );
        job.log(
          `Removing ${plan.deleteIds.length} songs no longer in today's history`,
        );
        await this.prisma.song.deleteMany({
          where: { id: { in: plan.deleteIds } },
        });
      }
      if (plan.keep.length > 0) {
        this.logger.debug(
          `Keeping ${plan.keep.length} songs missing from this list for user ${userId}`,
        );
        await Promise.all(
          plan.keep.map(({ id, arrayPosition, maxArrayPosition }) =>
            this.prisma.song.update({
              where: { id },
              data: { arrayPosition, maxArrayPosition },
            }),
          ),
        );
      }

      const songsReproducedToday = todaySongs.length;
      let songsScrobbled = 0;
      const totalSongsToScrobble = plan.listens.filter(
        (listen) => listen.scrobble,
      ).length;

      this.logger.debug(
        `Starting to process ${todaySongs.length} songs for user ${userId} (${totalSongsToScrobble} will be scrobbled)`,
      );
      job.log(
        `Processing ${todaySongs.length} songs for scrobbling (${totalSongsToScrobble} new/re-reproductions)`,
      );

      for (const listen of plan.listens) {
        const { song } = listen;
        try {
          const writes = listen.writes.map(({ id, data }) =>
            id
              ? this.prisma.song.update({ where: { id }, data })
              : this.prisma.song.create({
                  data: { ...data, addedAt: new Date(), userId: user.id },
                }),
          );

          if (!listen.scrobble) {
            await Promise.all(writes);
            continue;
          }

          this.logger.debug(
            `Scrobbling "${song.title}" by ${song.artist} for user ${userId} (position ${listen.position}${isFirstTime ? ", first time" : ""})`,
          );
          await Promise.all([
            scrobbleSong({
              song,
              lastFmApiKey: LAST_FM_API_KEY,
              lastFmApiSecret: LAST_FM_API_SECRET,
              lastFmSessionKey: user.lastFmSessionKey!,
              timestamp: this.calculateScrobbleTimestamp(
                songsScrobbled,
                totalSongsToScrobble,
                isProUser,
                isFirstTime,
              ),
            }),
            ...writes,
          ]);
          songsScrobbled++;
          job.log(
            `Scrobbled ${song.title} by ${song.artist} (${songsScrobbled}/${totalSongsToScrobble})`,
          );
        } catch (error) {
          this.logger.debug(
            `Error processing song "${song.title}" for user ${userId}: ${error.message}`,
          );

          const failureType = this.categorizeError(error);
          // The history was read already: whatever the category (a Last.fm
          // timeout counts as NETWORK), the email must not blame the cookie.
          const { deactivated: wasDeactivated } = await this.handleUserFailure(
            userId,
            failureType,
            error.message,
            user.ytmusicCookie,
            { notify: { user, job, email: "lastfm" } },
          );

          job.log(
            `Error scrobbling song for user ${userId}${wasDeactivated ? " (user deactivated)" : ""}`,
          );
          job.log(error);
          return job.moveToFailed(error);
        }
      }

      this.logger.debug(
        `Scrobbling completed for user ${userId}: ${songsScrobbled} songs scrobbled out of ${songsReproducedToday} songs played today`,
      );
      job.log(
        `Scrobbling completed: ${songsScrobbled} songs scrobbled out of ${songsReproducedToday} total`,
      );

      await Promise.all([
        job.progress(100),
        this.handleUserSuccess(userId), // Reset failure counter and update last successful scrobble
      ]);

      this.logger.debug(
        `Database updated with successful scrobble data for user ${userId}`,
      );

      return {
        songsReproducedToday,
        songsScrobbled,
      };
    } catch (error) {
      this.logger.debug(
        `Critical error in scrobble process for user ${userId}: ${error.message}`,
      );

      const failureType = this.categorizeError(error);
      const { deactivated: wasDeactivated } = error?.[FAILURE_RECORDED]
        ? { deactivated: false }
        : await this.handleUserFailure(
            userId,
            failureType,
            error.message,
            user.ytmusicCookie,
            { notify: { user, job } },
          );

      job.log(
        `Error scrobbling for user ${userId} (${user.lastFmUsername})${wasDeactivated ? " (user deactivated)" : ""}`,
      );
      job.log(error);
      return job.moveToFailed(error);
    }
  }
}
