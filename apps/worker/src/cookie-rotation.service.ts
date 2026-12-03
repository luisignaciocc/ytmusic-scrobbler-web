import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";

import { PrismaService } from "./prisma.service";
import { redactCookie, rotateYTMusicCookie } from "./utils/cookie-rotation";
import { COOKIE_ROTATION, isCookieRotationEnabled } from "./utils/feature-flags";

const CONCURRENCY = 3;
const RECENT_SUCCESS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Rotates the YouTube session of every user behind the COOKIE_ROTATION flag
 * every ten minutes, the cadence Google asks a browser for, and stores the
 * rotated cookie. It runs apart from scrobbling because free users are only
 * polled once an hour, which is too seldom to keep a session alive.
 */
@Injectable()
export class CookieRotationService {
  constructor(private readonly prisma: PrismaService) {}
  private readonly logger = new Logger(CookieRotationService.name);
  private running = false;

  @Cron(CronExpression.EVERY_10_MINUTES, { name: "rotateYTMusicCookies" })
  async rotateCookies() {
    if (!COOKIE_ROTATION.everyone && COOKIE_ROTATION.userIds.length === 0) return;
    if (this.running) {
      this.logger.warn("Previous cookie rotation still running, skipping this one");
      return;
    }
    this.running = true;
    try {
      await this.rotateAll();
    } finally {
      this.running = false;
    }
  }

  private async rotateAll() {
    const users = await this.prisma.user.findMany({
      where: {
        ytmusicCookie: { not: null },
        // Only sessions that can still be alive: active users, and paused ones
        // that had a successful check recently (so their session is there
        // when they resume). Most stored cookies belong to users gone for
        // months; rotating those would only add load from the VM's IP.
        OR: [
          { isActive: true },
          { lastSuccessfulScrobble: { gte: new Date(Date.now() - RECENT_SUCCESS_MS) } },
        ],
        ...(COOKIE_ROTATION.everyone ? {} : { id: { in: [...COOKIE_ROTATION.userIds] } }),
      },
      select: { id: true, ytmusicCookie: true },
    });

    const counts = { rotated: 0, unchanged: 0, failed: 0, replaced: 0 };
    const queue = users.filter((user) => isCookieRotationEnabled(user.id));
    const started = Date.now();

    // A few at a time: one rotation takes about a second, and a pass must fit
    // well inside the ten-minute cadence.
    // One user's error (a database write, say) must not end a worker early:
    // the pass, and the `running` guard, last until every worker is done.
    const worker = async () => {
      for (let user = queue.shift(); user; user = queue.shift()) {
        try {
          await this.rotateOne(user, counts);
        } catch (error) {
          counts.failed++;
          this.logger.warn(
            `Cookie rotation for user ${user.id} threw: ${redactCookie(error instanceof Error ? error.message : String(error), user.ytmusicCookie)}`,
          );
        }
      }
    };
    await Promise.allSettled(Array.from({ length: CONCURRENCY }, worker));

    this.logger.log(
      `Cookie rotation: ${users.length} users in ${Math.round((Date.now() - started) / 1000)}s, ${counts.rotated} rotated, ${counts.unchanged} unchanged, ${counts.failed} failed, ${counts.replaced} replaced by the user meanwhile`,
    );
  }

  private async rotateOne(
    user: { id: string; ytmusicCookie: string },
    counts: { rotated: number; unchanged: number; failed: number; replaced: number },
  ) {
    const result = await rotateYTMusicCookie(user.ytmusicCookie);
    if (result.status === "failed") {
      counts.failed++;
      this.logger.debug(`Cookie rotation failed for user ${user.id}: ${result.reason}`);
      if (!result.cookie) return;
    } else if (result.status === "unchanged") {
      counts.unchanged++;
      this.logger.debug(
        `Cookie rotation for user ${user.id} returned no new PSIDTS: the session is probably expiring`,
      );
    } else {
      counts.rotated++;
    }

    // Only overwrite the cookie we rotated: if the user pasted a new one
    // meanwhile, theirs wins.
    let count: number;
    try {
      ({ count } = await this.prisma.user.updateMany({
        where: { id: user.id, ytmusicCookie: user.ytmusicCookie },
        data: { ytmusicCookie: result.cookie },
      }));
    } catch (error) {
      // Prisma errors can quote the arguments: both the stored cookie and the
      // freshly rotated one must stay out of the warning the caller logs.
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(redactCookie(message, user.ytmusicCookie, result.cookie));
    }
    if (count === 0) {
      counts.replaced++;
      this.logger.debug(`User ${user.id} changed their cookie during rotation, kept theirs`);
    }
  }
}
