import { describe, expect, it } from 'vitest';
import { createDfidClient, decodeJwt, type DfidSession } from '../src/index.js';

// auth.getSession / decodeJwt on access tokens from both hubs. Decode only —
// no signature check. The new hub's `aud` is a list; the old hub's a string.

const HUB = 'https://www.devsforfun.app';

function makeJwt(header: Record<string, unknown>, claims: Record<string, unknown>): string {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b64(header)}.${b64(claims)}.sig`;
}

const now = Math.floor(Date.now() / 1000);

const NEW_HUB = makeJwt(
    { alg: 'ES256', kid: 'k1', typ: 'JWT' },
    {
        iss: HUB,
        sub: 'user-1',
        aud: [HUB, `${HUB}/api/oauth/userinfo`],
        client_id: '6f1c2b1e-0000-4000-8000-000000000001',
        azp: '6f1c2b1e-0000-4000-8000-000000000001',
        scope: 'openid profile email offline_access',
        email: 'ada@example.com',
        role: 'authenticated',
        session_id: 'sess-1',
        iat: now,
        exp: now + 3600,
        jti: 'j1',
    },
);

const OLD_HUB = makeJwt(
    { alg: 'RS256', kid: 'old', typ: 'JWT' },
    {
        iss: 'https://ref.supabase.co/auth/v1',
        sub: 'user-1',
        aud: 'authenticated',
        client_id: '6f1c2b1e-0000-4000-8000-000000000001',
        role: 'authenticated',
        iat: now,
        exp: now + 3600,
    },
);

const dfid = createDfidClient({ url: HUB, projectId: 'p', hmacSecret: 's', oauthClientId: 'c' });

function audIncludes(session: DfidSession, value: string): boolean {
    return Array.isArray(session.aud) ? session.aud.includes(value) : session.aud === value;
}

describe('DfidSession claims', () => {
    it('decodes a new-hub token: aud list, iss, client_id, scope', () => {
        const s = dfid.auth.getSession(NEW_HUB);
        expect(s.sub).toBe('user-1');
        expect(s.aud).toEqual([HUB, `${HUB}/api/oauth/userinfo`]);
        expect(audIncludes(s, HUB)).toBe(true);
        expect(s.iss).toBe(HUB);
        expect(s.client_id).toBe('6f1c2b1e-0000-4000-8000-000000000001');
        expect(s.scope).toBe('openid profile email offline_access');
        expect(s.email).toBe('ada@example.com');
        expect(dfid.auth.getUser(NEW_HUB)).toEqual(s);
    });

    it('decodes an old-hub token: aud string', () => {
        const s = decodeJwt(OLD_HUB);
        expect(s.aud).toBe('authenticated');
        expect(audIncludes(s, 'authenticated')).toBe(true);
        expect(audIncludes(s, HUB)).toBe(false);
        expect(s.iss).toBe('https://ref.supabase.co/auth/v1');
    });

    it('shouldRefresh reads exp from either hub', () => {
        expect(dfid.auth.shouldRefresh(NEW_HUB)).toBe(false);
        expect(dfid.auth.shouldRefresh(OLD_HUB)).toBe(false);
    });

    it('the deprecated entitlements claim reads as empty on a new-hub token', () => {
        expect(dfid.entitlements.get(NEW_HUB)).toEqual([]);
    });
});
