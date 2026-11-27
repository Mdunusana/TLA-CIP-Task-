// Error codes used to interpret Graph API responses.
//
// 190 (OAuthException) and the rate-limit family 4 / 17 / 32 / 613, plus
// 80002 for Instagram, are documented Graph API codes. The two "unavailable"
// signals are NOT verified: Business Discovery may report a missing account
// and a personal (non-business) account with the same error. The fixture
// keeps them apart because the brief asks for both. Before launch, record
// real responses for a known-missing and a known-personal test account and
// update these values. Until then, the split between the two is unconfirmed.

export const TOKEN_ERROR_CODES = new Set([190, 102]);
export const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80002]);

/** Used by the fixture. Placeholders until checked against live responses. */
export const FIXTURE_NOT_FOUND = { code: 110, subcode: 2207013 };
export const FIXTURE_PERSONAL_ACCOUNT = { code: 10, subcode: 2207050 };
