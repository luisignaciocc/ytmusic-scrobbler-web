import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";

import { PrismaService } from "./prisma.service";
import { rotateYTMusicCookie } from "./utils/cookie-rotation";
import { COOKIE_ROTATION, isCookieRotationEnabled } from "./utils/feature-flags";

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
      // Paused users too: the session must stay alive for when they resume.
      where: {
        ytmusicCookie: { not: null },
        ...(COOKIE_ROTATION.everyone ? {} : { id: { in: [...COOKIE_ROTATION.userIds] } }),
      },
      select: { id: true, ytmusicCookie: true },
    });

    const counts = { rotated: 0, unchanged: 0, failed: 0, replaced: 0 };
    for (const user of users) {
      if (!isCookieRotationEnabled(user.id)) continue;

      const result = await rotateYTMusicCookie(user.ytmusicCookie);
      if (result.status === "failed") {
        counts.failed++;
        this.logger.warn(`Cookie rotation failed for user ${user.id}: ${result.reason}`);
        if (!result.cookie) continue;
      } else if (result.status === "unchanged") {
        counts.unchanged++;
        this.logger.warn(
          `Cookie rotation for user ${user.id} returned no new PSIDTS: the session is probably expiring`,
        );
      } else {
        counts.rotated++;
      }

      // Only overwrite the cookie we rotated: if the user pasted a new one
      // meanwhile, theirs wins.
      const { count } = await this.prisma.user.updateMany({
        where: { id: user.id, ytmusicCookie: user.ytmusicCookie },
        data: { ytmusicCookie: result.cookie },
      });
      if (count === 0) {
        counts.replaced++;
        this.logger.debug(`User ${user.id} changed their cookie during rotation, kept theirs`);
      }
    }

    this.logger.log(
      `Cookie rotation: ${users.length} users, ${counts.rotated} rotated, ${counts.unchanged} unchanged, ${counts.failed} failed, ${counts.replaced} replaced by the user meanwhile`,
    );
  }
}
