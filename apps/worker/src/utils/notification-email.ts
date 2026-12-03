/**
 * Where to email a user: their own notificationEmail if valid, else the
 * login email unless it is a Google identity address that cannot receive
 * mail (brand and "Pages" accounts). Null when neither works.
 */
const NON_PERSONAL_GOOGLE = [
  /pages\.google\.com$/i,
  /(^|[@.])plusgoogle\.com$/i, // brand accounts: …@pages.plusgoogle.com
  /googleusercontent\.com$/i,
  /noreply.*google/i,
  /donotreply.*google/i,
];

export function isValidEmailAddress(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isGooglePagesEmail(email: string): boolean {
  return NON_PERSONAL_GOOGLE.some((pattern) => pattern.test(email));
}

export function validNotificationEmail(user: { notificationEmail: string | null; email: string }): string | null {
  if (user.notificationEmail && isValidEmailAddress(user.notificationEmail)) return user.notificationEmail;
  if (isValidEmailAddress(user.email) && !isGooglePagesEmail(user.email)) return user.email;
  return null;
}
