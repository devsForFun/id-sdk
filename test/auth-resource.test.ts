import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDfidClient } from '../src/index.js';

// RFC 8707 `resource` on authorize, code exchange and refresh. The new hub
// (Better Auth) mints JWT access tokens only for a requested resource and
// accepts exactly its own URL; the old hub ignores the parameter. Default:
// the hub URL. All network I/O is stubbed.

const HUB = 'https://hub.test';
const TOKENS = { access_token: 'at', refresh_token: 'rt', token_type: 'Bearer', expires_in: 3600 };

function makeClient(url = HUB) {
    return createDfidClient({
        url,
        projectId: 'proj',
        hmacSecret: 'secret',
        oauthClientId: 'client-uuid',
    });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn(() =>
        Promise.resolve(
            new Response(JSON.stringify(TOKENS), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            }),
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

function sentResources(): string[] {
    const init = fetchMock.mock.calls.at(-1)![1] as RequestInit;
    return new URLSearchParams(init.body as string).getAll('resource');
}

function authorizeResources(url: string): string[] {
    return new URL(url).searchParams.getAll('resource');
}

const cb = { code: 'c', codeVerifier: 'v', redirectUri: 'https://app.test/cb' };

describe('auth.signIn resource', () => {
    it('sends the hub URL by default', () => {
        const url = makeClient().auth.signIn({ redirectUri: 'https://app.test/cb' });
        expect(authorizeResources(url)).toEqual([HUB]);
    });

    it('trims trailing slashes from the hub URL (the hub compares exact strings)', () => {
        const url = makeClient('https://hub.test//').auth.signIn({ redirectUri: 'https://app.test/cb' });
        expect(authorizeResources(url)).toEqual([HUB]);
    });

    it('sends a given resource, or each of a list, instead of the default', () => {
        const dfid = makeClient();
        expect(authorizeResources(dfid.auth.signIn({ redirectUri: 'https://app.test/cb', resource: 'https://api.test' }))).toEqual([
            'https://api.test',
        ]);
        expect(
            authorizeResources(dfid.auth.signIn({ redirectUri: 'https://app.test/cb', resource: [HUB, 'https://api.test'] })),
        ).toEqual([HUB, 'https://api.test']);
    });

    it('sends none for `false` or an empty list', () => {
        const dfid = makeClient();
        expect(new URL(dfid.auth.signIn({ redirectUri: 'https://app.test/cb', resource: false })).searchParams.has('resource')).toBe(
            false,
        );
        expect(new URL(dfid.auth.signIn({ redirectUri: 'https://app.test/cb', resource: [] })).searchParams.has('resource')).toBe(
            false,
        );
    });

    it('keeps the rest of the authorize request unchanged', () => {
        const url = new URL(
            makeClient().auth.signIn({ redirectUri: 'https://app.test/cb', state: 's', codeChallenge: 'ch' }),
        );
        expect(url.origin + url.pathname).toBe(`${HUB}/oauth/authorize`);
        expect(url.searchParams.get('response_type')).toBe('code');
        expect(url.searchParams.get('client_id')).toBe('client-uuid');
        expect(url.searchParams.get('scope')).toBe('openid profile email');
        expect(url.searchParams.get('state')).toBe('s');
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    });
});

describe('auth.handleCallback resource', () => {
    it('sends the hub URL by default', async () => {
        await makeClient().auth.handleCallback(cb);
        expect(sentResources()).toEqual([HUB]);
    });

    it('sends a given resource, or none for `false`', async () => {
        const dfid = makeClient();
        await dfid.auth.handleCallback({ ...cb, resource: ['https://api.test'] });
        expect(sentResources()).toEqual(['https://api.test']);
        await dfid.auth.handleCallback({ ...cb, resource: false });
        expect(sentResources()).toEqual([]);
    });
});

describe('auth.refreshSession resource', () => {
    it('sends the hub URL by default', async () => {
        await makeClient().auth.refreshSession({ refreshToken: 'rt-1' });
        expect(sentResources()).toEqual([HUB]);
    });

    it('sends a given resource, or none for `false`', async () => {
        const dfid = makeClient();
        await dfid.auth.refreshSession({ refreshToken: 'rt-2', resource: 'https://api.test' });
        expect(sentResources()).toEqual(['https://api.test']);
        await dfid.auth.refreshSession({ refreshToken: 'rt-3', resource: false });
        expect(sentResources()).toEqual([]);
    });
});

describe('default hub URL', () => {
    it('is https://www.devsforfun.app when neither config.url nor DEVSFORFUN_ID_URL is set', () => {
        vi.stubEnv('DEVSFORFUN_ID_URL', undefined as unknown as string);
        const dfid = createDfidClient({ projectId: 'p', hmacSecret: 's', oauthClientId: 'client-uuid' });
        expect(dfid.config.url).toBe('https://www.devsforfun.app');
        expect(authorizeResources(dfid.auth.signIn({ redirectUri: 'https://app.test/cb' }))).toEqual([
            'https://www.devsforfun.app',
        ]);
    });
});
