/**
 * Feature flags kept in code: changing one is a commit and a deploy, with no
 * external service involved. While a flag is being validated it is on only for
 * the listed users; to roll it out, set `everyone` to true.
 */

/**
 * The worker keeps each user's YouTube session alive by rotating its
 * short-lived cookies itself (see utils/cookie-rotation.ts).
 *
 * The list holds user IDs, not emails, because this repository is public.
 */
export const COOKIE_ROTATION = {
  everyone: true, // since 2026-12-03, after a day on the maintainer's account
  userIds: [
    "cmfjsy1bi000110hh5jsr0ajo", // maintainer
  ] as readonly string[],
};

export function isCookieRotationEnabled(userId: string): boolean {
  return COOKIE_ROTATION.everyone || COOKIE_ROTATION.userIds.includes(userId);
}
