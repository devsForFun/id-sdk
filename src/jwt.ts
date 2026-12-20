import type { DfidSession } from './types.js';

// Decodes a JWT without verifying the signature: never trust the result for
// access decisions on its own. To verify a hub access token, use a JOSE
// library (e.g. `jose`) against the hub's public keys:
//   - keys: the `jwks_uri` named by `${hubUrl}/.well-known/openid-configuration`
//     (on the new hub, `/.well-known/jwks.json`); re-read discovery when a
//     token's `kid` is unknown, since the cutover moves the key set;
//   - algorithm: ES256 (new hub). Accept RS256 too until the old GoTrue hub
//     is retired;
//   - `aud`: a list that includes the hub URL (new hub), or 'authenticated'
//     (old hub);
//   - `client_id`: must equal your OAuth client UUID, or a token issued to
//     another app passes as a session in yours.
// `iss` is the hub URL on the new hub but `<supabase url>/auth/v1` on the old
// one, so pin it only after the cutover (or list both).

export function decodeJwt(token: string): DfidSession {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('Not a JWT');
    const payloadB64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const padded = payloadB64 + '='.repeat((4 - (payloadB64.length % 4)) % 4);
    const json = Buffer.from(padded, 'base64').toString('utf8');
    return JSON.parse(json) as DfidSession;
}
