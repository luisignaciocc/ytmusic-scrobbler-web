/** Address answered by the support email agent (see lib/support). */
// Scoped to this project: other Bocono Labs projects receive mail on the same
// support.bocono-labs.com domain, and the inbound webhook only answers
// addresses listed in SUPPORT_INBOUND_ADDRESSES (this one by default).
export const SUPPORT_EMAIL = "scrobbler@support.bocono-labs.com";
export const SUPPORT_MAILTO = `mailto:${SUPPORT_EMAIL}`;
