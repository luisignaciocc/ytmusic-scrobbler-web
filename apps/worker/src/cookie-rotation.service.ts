import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";

import { PrismaService } from "./prisma.service";
import { redactCookie, rotateYTMusicCookie } from "./utils/cookie-rotation";
import { COOKIE_ROTATION, isCookieRotationEnabled } from "./utils/feature-flags";

const CONCURRENCY = 3;
const RECENT_SUCCESS_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Hard limit for one user, rotation and save together. The fetches carry
 * their own 20 s timeout, but on a swapping VM a pass still hung for good
 * (2026-12-06 and 12-07): past this the user counts as failed and the worker
 * moves on. Whatever was still running may finish later; its save is kept
 * (it only overwrites the cookie it rotated), its result is not counted.
 */
const USER_DEADLINE_MS = 60_000;
/**
 * How long a user stays reserved for a rotation that was given up on while
 * its requests were pending. Past this the next pass rotates them again: on
 * 2026-12-11 three such rotations never ended, and the reservation kept those
 * users from being rotated at all until the worker restarted. A reservation
 * whose database save is pending never expires: aborting does not cancel the
 * save, and if it committed after a newer rotation read the same cookie, the
 * newer save would be refused and the older cookie kept.
 */
const IN_FLIGHT_MAX_MS = 5 * 60_000;
/** Past this a pass starts no more users, so it ends before the next tick. */
const PASS_BUDGET_MS = 7 * 60_000;
/** A pass older than this is given up on, so the next tick can start. */
const STALE_PASS_MS = 9 * 60_000;

type Counts = { rotated: number; unchanged: number; failed: number; replaced: number };
type Stage = "rotating" | "saving";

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
  /** The pass in progress, if any. Only its own `finally` may clear it. */
  private pass: { startedAt: number } | null = null;
  /**
   * Users whose rotation or save is still running, possibly from a pass that
   * gave up on them. A second rotation of the same session meanwhile could
   * race the first save and leave the older cookie stored.
   */
  /** User id → when that rotation started, and the step it is in. */
  private readonly inFlight = new Map<string, { started: number; progress: { stage: Stage } }>();

  @Cron(CronExpression.EVERY_10_MINUTES, { name: "rotateYTMusicCookies" })
  async rotateCookies() {
    if (!COOKIE_ROTATION.everyone && COOKIE_ROTATION.userIds.length === 0) return;
    if (this.pass) {
      const age = Date.now() - this.pass.startedAt;
      if (age < STALE_PASS_MS) {
        this.logger.warn("Previous cookie rotation still running, skipping this one");
        return;
      }
      // A pass that never ends would otherwise block every later one until
      // the worker restarts. It keeps running in the background; when it
      // ends, its `finally` sees it is no longer the current pass.
      this.logger.warn(
        `Previous cookie rotation started ${Math.round(age / 1000)}s ago and never finished, starting a new one anyway`,
      );
    }
    const pass = { startedAt: Date.now() };
    this.pass = pass;
    try {
      await this.rotateAll(pass);
    } finally {
      if (this.pass === pass) this.pass = null;
    }
  }

  private async rotateAll(pass: { startedAt: number }) {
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

    const counts: Counts = { rotated: 0, unchanged: 0, failed: 0, replaced: 0 };
    // Shuffled, so a pass that runs out of time does not leave the same users
    // out every time.
    const queue = shuffle(users.filter((user) => isCookieRotationEnabled(user.id)));
    // The budget counts from the start of the pass, not from the query: a
    // pass whose query returned late (after the watchdog replaced it) must
    // not start a fresh budget with its stale list.
    const started = pass.startedAt;
    let busy = 0;

    // A few at a time: one rotation takes about a second, and a pass must fit
    // well inside the ten-minute cadence.
    // One user's error (a database write, say) must not end a worker early:
    // the pass, and the `running` guard, last until every worker is done.
    const worker = async () => {
      for (let user = queue.shift(); user; user = queue.shift()) {
        // Replaced by the watchdog: the current pass rotates everyone.
        if (this.pass !== pass || Date.now() - started > PASS_BUDGET_MS) {
          queue.unshift(user);
          return;
        }
        const reserved = this.inFlight.get(user.id);
        if (reserved) {
          const age = Date.now() - reserved.started;
          if (age < IN_FLIGHT_MAX_MS || reserved.progress.stage === "saving") {
            if (age >= IN_FLIGHT_MAX_MS) {
              this.logger.warn(
                `Cookie rotation for user ${user.id} has been saving for ${Math.round(age / 1000)}s, not rotating again until the save ends`,
              );
            }
            busy++;
            continue;
          }
          this.logger.warn(
            `Cookie rotation for user ${user.id} started ${Math.round(age / 1000)}s ago and never ended, rotating again`,
          );
        }
        try {
          await this.rotateWithDeadline(user, counts);
        } catch (error) {
          counts.failed++;
          this.logger.warn(
            `Cookie rotation for user ${user.id} threw: ${redactCookie(error instanceof Error ? error.message : String(error), user.ytmusicCookie)}`,
          );
        }
      }
    };
    await Promise.allSettled(Array.from({ length: CONCURRENCY }, worker));

    const skipped =
      (queue.length
        ? `, ${queue.length} skipped (${this.pass === pass ? "out of time" : "pass replaced"})`
        : "") + (busy ? `, ${busy} still rotating from an earlier pass` : "");
    this.logger.log(
      `Cookie rotation: ${users.length} users in ${Math.round((Date.now() - started) / 1000)}s, ${counts.rotated} rotated, ${counts.unchanged} unchanged, ${counts.failed} failed, ${counts.replaced} replaced by the user meanwhile${skipped}`,
    );
  }

  /**
   * Runs rotateOne with a hard deadline. Its counts land in the pass only if
   * it finishes in time; past the deadline the user counts as failed, and the
   * warning names the await it was stuck in (the fetches or the database).
   */
  private async rotateWithDeadline(user: { id: string; ytmusicCookie: string }, counts: Counts) {
    const own: Counts = { rotated: 0, unchanged: 0, failed: 0, replaced: 0 };
    const progress: { stage: Stage } = { stage: "rotating" };
    const started = Date.now();
    const reservation = { started, progress };
    this.inFlight.set(user.id, reservation);
    // Aborted at the deadline, so the fetches stop instead of lingering.
    const stop = new AbortController();
    const work = this.rotateOne(user, own, progress, stop.signal);
    // Released when the work itself ends, not at the deadline; and only if a
    // later rotation of the same user has not taken the reservation over.
    const release = () => {
      if (this.inFlight.get(user.id) === reservation) this.inFlight.delete(user.id);
    };
    work.then(release, release);

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), USER_DEADLINE_MS);
    });
    try {
      const outcome = await Promise.race([work.then(() => "done" as const), deadline]);
      if (outcome === "done") {
        for (const key of Object.keys(own) as (keyof Counts)[]) counts[key] += own[key];
        return;
      }
    } finally {
      clearTimeout(timer);
    }

    counts.failed++;
    stop.abort(new Error(`gave up after ${USER_DEADLINE_MS / 1000}s`));
    this.logger.warn(
      `Cookie rotation for user ${user.id} gave up after ${USER_DEADLINE_MS / 1000}s while ${progress.stage}`,
    );
    work.then(
      () =>
        this.logger.warn(
          `Cookie rotation for user ${user.id} finished ${Math.round((Date.now() - started) / 1000)}s after it started, past the deadline`,
        ),
      (error) =>
        this.logger.warn(
          `Cookie rotation for user ${user.id} threw ${Math.round((Date.now() - started) / 1000)}s after it started, past the deadline: ${redactCookie(error instanceof Error ? error.message : String(error), user.ytmusicCookie)}`,
        ),
    );
  }

  private async rotateOne(
    user: { id: string; ytmusicCookie: string },
    counts: Counts,
    progress: { stage: Stage } = { stage: "rotating" },
    signal?: AbortSignal,
  ) {
    const result = await rotateYTMusicCookie(user.ytmusicCookie, fetch, { signal });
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
    progress.stage = "saving";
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

/** Fisher–Yates, in place. */
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
