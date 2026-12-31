import { sign } from 'node:crypto';

/** How far back the signed issue time is set, so a clock slightly ahead of GitHub's still works. */
export const APP_JWT_BACKDATE_SECONDS = 30;

/** GitHub refuses an App JWT that lives longer than ten minutes. */
const APP_JWT_LIFETIME_SECONDS = 10 * 60;

/**
 * The signed assertion GitHub takes as the App itself, for its installation and token endpoints
 * (RS256 over the App's RSA key, PKCS#1 or PKCS#8 PEM). It is a credential: never log it.
 *
 * `clockSkewSeconds` is how far this machine's clock is behind GitHub's (negative when ahead).
 */
export function signAppJwt(
  { appId, privateKey }: { appId: string; privateKey: string },
  clockSkewSeconds = 0
): string {
  const issuedAt = Math.floor(Date.now() / 1000) + clockSkewSeconds - APP_JWT_BACKDATE_SECONDS;
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iat: issuedAt, exp: issuedAt + APP_JWT_LIFETIME_SECONDS, iss: appId };
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`;
  return `${unsigned}.${sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
}
