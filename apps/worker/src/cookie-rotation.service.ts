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
/**
 * Dead failures in a row (no __Secure-1PSIDTS, or RotateCookiesPage 401) after
 * which a cookie is set aside. Until 2026-12 about 18 such cookies were tried
 * every pass, ~2,600 failing requests a day from the VM's IP, for as long as
 * their owners stayed in the selection.
 */
const DEAD_AFTER_FAILURES = 3;
/** A cookie set aside is tried once a day, in case a failure was misread. */
const DEAD_RETRY_MS = 24 * 60 * 60_000;

type Counts = { rotated: number; unchanged: number; failed: number; replaced: number };
type Stage = "rotating" | "saving";
/**
 * Dead failures in a row of one user's cookie. `cookie` is the cookie stored
 * after the last of them: once the stored one differs (the user pasted a new
 * one), the count starts over. `setAsideAt` is set once the count reaches
 * DEAD_AFTER_FAILURES.
 */
type DeadCookie = { cookie: string; failures: number; setAsideAt: number | null };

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
  /**
   * User id → dead failures in a row of their cookie. Kept in memory: after a
   * restart a dead cookie costs DEAD_AFTER_FAILURES more tries, no migration.
   */
  private readonly dead = new Map<string, DeadCookie>();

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

    // Users who left the selection (or whose cookie was cleared) are
    // forgotten, so the map stays the size of the selection.
    const selected = new Set(users.map((user) => user.id));
    for (const id of this.dead.keys()) if (!selected.has(id)) this.dead.delete(id);

    const counts: Counts = { rotated: 0, unchanged: 0, failed: 0, replaced: 0 };
    // Shuffled, so a pass that runs out of time does not leave the same users
    // out every time.
    const queue = shuffle(users.filter((user) => isCookieRotationEnabled(user.id)));
    // The budget counts from the start of the pass, not from the query: a
    // pass whose query returned late (after the watchdog replaced it) must
    // not start a fresh budget with its stale list.
    const started = pass.startedAt;
    let busy = 0;
    let setAside = 0;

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
        const deadCookie = this.dead.get(user.id);
        if (
          deadCookie?.setAsideAt != null &&
          deadCookie.cookie === user.ytmusicCookie &&
          Date.now() - deadCookie.setAsideAt < DEAD_RETRY_MS
        ) {
          setAside++;
          continue;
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
          this.postponeSetAside(user);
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
        : "") +
      (busy ? `, ${busy} still rotating from an earlier pass` : "") +
      (setAside ? `, ${setAside} set aside (dead cookie)` : "");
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
    this.postponeSetAside(user);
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
      // Other failures (timeouts, a 403, a 5xx) neither count nor reset; on
      // a cookie set aside they wait for the next daily retry.
      if (result.dead) this.recordDead(user, result.cookie ?? user.ytmusicCookie);
      else this.postponeSetAside(user);
      if (!result.cookie) return;
    } else if (result.status === "unchanged") {
      this.dead.delete(user.id);
      counts.unchanged++;
      this.logger.debug(
        `Cookie rotation for user ${user.id} returned no new PSIDTS: the session is probably expiring`,
      );
    } else {
      this.dead.delete(user.id);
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
    // A failure that still changed some cookies: the count follows the
    // cookie the worker stored, so it is not taken for one the user pasted.
    const deadCookie = this.dead.get(user.id);
    if (count === 1 && deadCookie?.cookie === user.ytmusicCookie) deadCookie.cookie = result.cookie;
    if (count === 0) {
      counts.replaced++;
      this.logger.debug(`User ${user.id} changed their cookie during rotation, kept theirs`);
    }
  }

  /**
   * Counts a dead failure of `user`'s cookie; `stored` is the cookie left in
   * the database after it. At DEAD_AFTER_FAILURES in a row the cookie is set
   * aside for DEAD_RETRY_MS; a failed daily retry sets it aside again.
   */
  /**
   * A daily retry of a cookie set aside that failed in a way that may pass (a
   * 403, a timeout): its count stays, and so does the cookie, until the next
   * daily retry; without this it would be retried every pass from then on.
   */
  private postponeSetAside(user: { id: string; ytmusicCookie: string }) {
    const deadCookie = this.dead.get(user.id);
    if (deadCookie?.setAsideAt != null && deadCookie.cookie === user.ytmusicCookie) {
      deadCookie.setAsideAt = Date.now();
    }
  }

  private recordDead(user: { id: string; ytmusicCookie: string }, stored: string) {
    const previous = this.dead.get(user.id);
    const failures = previous && previous.cookie === user.ytmusicCookie ? previous.failures + 1 : 1;
    const setAside = failures >= DEAD_AFTER_FAILURES;
    if (setAside && previous?.setAsideAt == null) {
      this.logger.log(
        `Cookie rotation for user ${user.id} failed ${failures} times in a row with a dead cookie: set aside, retried once a day or when the cookie changes`,
      );
    }
    this.dead.set(user.id, { cookie: stored, failures, setAsideAt: setAside ? Date.now() : null });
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
