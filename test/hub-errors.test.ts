import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDfidClient } from '../src/index.js';
import { hubErrorMessage, oauthErrorBody } from '../src/hub-error.js';

// The namespaces (entitlements, dataShare, sessions, profile, webhooks) throw
// an Error whose message is the hub's error code. The hub answers in the
// legacy `{ error: 'code' }` shape or the nested `{ error: { code, message } }`
// envelope; both must surface the code, never "[object Object]".

function jsonResponse(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function makeClient() {
    return createDfidClient({
        url: 'https://hub.test',
        projectId: 'proj',
        hmacSecret: 'secret',
        oauthClientId: 'client-uuid',
    });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('hubErrorMessage', () => {
    it('reads the legacy string, then error.code, then error.message', () => {
        expect(hubErrorMessage({ error: 'consent_required' })).toBe('consent_required');
        expect(hubErrorMessage({ error: { code: 'not_found', message: 'No such user.' } })).toBe('not_found');
        expect(hubErrorMessage({ error: { message: 'Something broke.' } })).toBe('Something broke.');
    });

    it('is undefined for bodies without a usable error', () => {
        expect(hubErrorMessage(null)).toBeUndefined();
        expect(hubErrorMessage('oops')).toBeUndefined();
        expect(hubErrorMessage({})).toBeUndefined();
        expect(hubErrorMessage({ error: '' })).toBeUndefined();
        expect(hubErrorMessage({ error: ['a'] })).toBeUndefined();
        expect(hubErrorMessage({ error: { retryable: true } })).toBeUndefined();
    });
});

describe('oauthErrorBody', () => {
    it('reads RFC 6749 and nested bodies', () => {
        expect(oauthErrorBody({ error: 'invalid_grant', error_description: 'gone' })).toEqual({
            code: 'invalid_grant',
            description: 'gone',
        });
        expect(oauthErrorBody({ error: { code: 'invalid_grant', message: 'gone' } })).toEqual({
            code: 'invalid_grant',
            description: 'gone',
        });
        expect(oauthErrorBody(null)).toEqual({});
    });
});

const LEGACY = { error: 'consent_required' };
const NESTED = { error: { code: 'consent_required', message: 'The user has not authorized this app.' } };

const calls: Array<[string, (dfid: ReturnType<typeof makeClient>) => Promise<unknown>]> = [
    ['entitlements.pull', (d) => d.entitlements.pull('user-1', 'app-1')],
    ['dataShare.exchangeToken', (d) =>
        d.dataShare.exchangeToken({ grantType: 'authorization_code', code: 'c', targetClientId: 't' })],
    ['dataShare.profile.getPublic', (d) => d.dataShare.profile.getPublic('ada')],
    ['sessions.list', (d) => d.sessions.list({ userId: 'user-1' })],
    ['sessions.revoke', (d) => d.sessions.revoke({ sessionId: 's-1' })],
    ['profile.updateMe', (d) => d.profile.updateMe('at', { display_name: 'Ada' })],
    ['profile.uploadAvatar', (d) => d.profile.uploadAvatar('at', new Blob(['x']))],
    ['profile.getUser', (d) => d.profile.getUser('user-1')],
    ['webhooks.subscribe', (d) => d.webhooks.subscribe('user-1', 'user.erasure_requested', 'https://app.test/wh')],
    ['webhooks.unsubscribe', (d) => d.webhooks.unsubscribe('sub-1')],
    ['webhooks.publishEvent', (d) => d.webhooks.publishEvent('app.thing', 'user-1', {})],
];

describe.each(calls)('%s error bodies', (_name, call) => {
    it.each([
        ['legacy { error: string }', LEGACY],
        ['nested { error: { code, message } }', NESTED],
    ])('throws the code from a %s body', async (_label, body) => {
        fetchMock.mockResolvedValue(jsonResponse(body, 403));
        await expect(call(makeClient())).rejects.toThrow(/^consent_required$/);
    });

    it('falls back to the status when the body has no error', async () => {
        fetchMock.mockResolvedValue(new Response('not json', { status: 500 }));
        await expect(call(makeClient())).rejects.toThrow(/failed: 500$/);
    });
});
