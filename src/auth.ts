import type { DfidClientConfig, DfidSession, TokenResponse } from './types.js';
import { decodeJwt } from './jwt.js';
import { DfidOAuthError } from './errors.js';
import { oauthErrorBody } from './hub-error.js';

// Auth surface — these helpers do not need the HMAC secret. They handle the
// user-facing OAuth flow against devsforfun ID's authorization endpoints.

function requireOauthClientId(config: DfidClientConfig): string {
    if (!config.oauthClientId) {
        throw new Error(
            'Missing DEVSFORFUN_ID_OAUTH_CLIENT_ID — set the env var (or pass `oauthClientId` to createDfidClient) to use auth.signIn / auth.handleCallback.',
        );
    }
    return config.oauthClientId;
}

/**
 * RFC 8707 resource indicator(s) for signIn / handleCallback /
 * refreshSession: one URL, a list, or `false` (or `[]`) to send none.
 * Omitted: the hub URL (`config.url`, trailing slashes removed).
 */
export type DfidResourceOption = string | readonly string[] | false;

// The new hub (Better Auth) mints JWT access tokens only for a registered
// resource, and the one a satellite may ask for is the hub URL itself — any
// other value is `invalid_target`, compared as an exact string (hence the
// trailing-slash trim). The new hub also binds the hub URL when a request
// names none, so sending it is belt and braces. The old hub (GoTrue) ignores
// the parameter. Send the same value on authorize, code exchange and refresh.
function resourcesFor(config: DfidClientConfig, resource: DfidResourceOption | undefined): string[] {
    if (resource === false) return [];
    if (resource === undefined) return [config.url.replace(/\/+$/, '')];
    const list = typeof resource === 'string' ? [resource] : resource;
    return list.map((r) => r.trim()).filter(Boolean);
}

const DEFAULT_TIMEOUT_MS = 10_000;

// Transient-retry schedule for refreshSession. The hub rotates refresh tokens
// with a short server-side reuse-grace window (~10s): re-presenting the SAME
// refresh token quickly after a lost response is safe — if the first attempt
// actually succeeded server-side, the grace window returns the same token
// family instead of revoking it. The total worst-case elapsed time across
// retries must stay well inside that window, hence the hard elapsed budget.
const RETRY_BACKOFF_MS = [250, 750];
const MAX_RETRY_ELAPSED_MS = 6_000;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// One POST to the hub token endpoint with timeout + caller-abort support and
// RFC 6749 error mapping. No retry here — retry policy belongs to the caller
// because it differs per grant (refresh: bounded retry; code exchange: never).
async function postTokenEndpoint(
    config: DfidClientConfig,
    params: URLSearchParams,
    opts: { signal?: AbortSignal; timeoutMs: number },
): Promise<TokenResponse> {
    if (opts.signal?.aborted) {
        throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new DfidOAuthError({
                  code: 'network_error',
                  status: null,
                  description: 'Request aborted before it started.',
              });
    }

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(opts.signal?.reason);
    opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const timer = setTimeout(
        () =>
            controller.abort(
                new DfidOAuthError({
                    code: 'network_error',
                    status: null,
                    description: `Token request timed out after ${opts.timeoutMs}ms.`,
                }),
            ),
        opts.timeoutMs,
    );

    // Rejects when the controller aborts. Raced against the BODY reads too —
    // fetch resolves at headers, so a stalled/never-ending body would
    // otherwise hang past both timeoutMs and the caller's signal.
    const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
            once: true,
        });
    });
    void aborted.catch(() => {}); // always-observed; races below still receive the rejection

    // Body-read helper: null for malformed-but-complete bodies; abort/timeout
    // reasons propagate instead of being swallowed into "malformed".
    const readJson = async (res: Response): Promise<unknown> => {
        try {
            return await Promise.race([res.json(), aborted]);
        } catch (e) {
            if (e instanceof DfidOAuthError) throw e; // our timeout reason
            if (opts.signal?.aborted) throw e; // caller abort propagates as-is
            return null;
        }
    };

    try {
        let res: Response;
        try {
            res = await Promise.race([
                fetch(`${config.url}/api/oauth/token`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: params.toString(),
                    cache: 'no-store',
                    signal: controller.signal,
                }),
                aborted,
            ]);
        } catch (e) {
            // Our timeout abort carries a DfidOAuthError as the abort reason.
            if (e instanceof DfidOAuthError) throw e;
            // Caller-initiated aborts propagate as-is (AbortError semantics).
            if (opts.signal?.aborted) throw e;
            throw new DfidOAuthError({
                code: 'network_error',
                status: null,
                description: e instanceof Error ? e.message : String(e),
            });
        }

        if (!res.ok) {
            // RFC 6749 `{ error, error_description }` (both hubs' token
            // endpoint) or the nested `{ error: { code, message } }` envelope
            // (the new hub's own routes), read the same way.
            const body = oauthErrorBody(await readJson(res));
            const retryAfterHeader = res.headers.get('retry-after');
            const retryAfterSeconds = retryAfterHeader
                ? Number(retryAfterHeader) || undefined
                : undefined;
            // Precedence: transport semantics (429/5xx) over the body's OAuth
            // code — a 5xx is retryable no matter what the body claims.
            const code =
                res.status === 429
                    ? 'rate_limited'
                    : res.status >= 500
                      ? 'server_error'
                      : (body.code ?? 'invalid_request');
            throw new DfidOAuthError({
                code,
                status: res.status,
                description: body.description,
                retryAfterSeconds,
            });
        }

        const tokens = (await readJson(res)) as TokenResponse | null;
        if (
            !tokens ||
            typeof tokens.access_token !== 'string' ||
            tokens.access_token.length === 0
        ) {
            throw new DfidOAuthError({
                code: 'server_error',
                status: res.status,
                description: 'Token endpoint returned a malformed success body.',
            });
        }
        return tokens;
    } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onCallerAbort);
    }
}

// ── OAuth state round-trip ──────────────────────────────────────────────────
// Satellites embed a CSRF nonce + post-auth return path into the opaque
// `state` param that travels to the hub and back unchanged. These helpers
// standardise the encoding so every satellite uses the same wire format.
//
// Shape on the wire: base64url(JSON({ s: csrf, r: returnTo }))
// btoa/atob are standard globals in Node ≥18 and all modern browsers.

interface StatePayload { s: string; r: string }

function encodeStatePayload(payload: StatePayload): string {
    const base64 = btoa(JSON.stringify(payload));
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function decodeStatePayload(state: string): StatePayload | null {
    try {
        const base64 = state.replace(/-/g, '+').replace(/_/g, '/');
        const parsed: unknown = JSON.parse(atob(base64));
        if (
            parsed !== null &&
            typeof parsed === 'object' &&
            typeof (parsed as Record<string, unknown>).s === 'string' &&
            typeof (parsed as Record<string, unknown>).r === 'string'
        ) {
            return parsed as StatePayload;
        }
        return null;
    } catch {
        return null;
    }
}

export function createAuth(config: DfidClientConfig) {
    // Single-flight refresh dedupe, keyed by refresh token. Concurrent
    // refreshSession calls with the same token (parallel middleware
    // invocations, prefetches) share one network request — combined with the
    // hub's reuse-grace window this makes refresh races safe in-process AND
    // across serverless instances.
    const inflightRefreshes = new Map<string, Promise<TokenResponse>>();

    return {
        // Build the redirect URL to start the OAuth code flow at the hub's
        // /oauth/authorize. The hub checks the client and redirect_uri, runs
        // its sign-in and consent screens, then redirects back to
        // redirect_uri with `code` and `state` (the new hub also adds `iss`,
        // RFC 9207 — ignore query parameters you don't know).
        //
        // `resource` (RFC 8707): defaults to the hub URL; see resourcesFor.
        signIn(opts: {
            redirectUri: string;
            scopes?: string[];
            state?: string;
            codeChallenge?: string;
            resource?: DfidResourceOption;
        }): string {
            const clientId = requireOauthClientId(config);
            const url = new URL('/oauth/authorize', config.url);
            url.searchParams.set('response_type', 'code');
            url.searchParams.set('client_id', clientId);
            url.searchParams.set('redirect_uri', opts.redirectUri);
            url.searchParams.set('scope', (opts.scopes ?? ['openid', 'profile', 'email']).join(' '));
            if (opts.state) url.searchParams.set('state', opts.state);
            if (opts.codeChallenge) {
                url.searchParams.set('code_challenge', opts.codeChallenge);
                url.searchParams.set('code_challenge_method', 'S256');
            }
            for (const r of resourcesFor(config, opts.resource)) url.searchParams.append('resource', r);
            return url.toString();
        },

        // Build the redirect URL for sign-out. Satellite handles its own
        // session teardown separately (clearing its cookies, etc).
        signOut(opts: { redirectUri?: string } = {}): string {
            const url = new URL('/logout', config.url);
            if (opts.redirectUri) url.searchParams.set('next', opts.redirectUri);
            return url.toString();
        },

        /**
         * Encode a CSRF nonce and an optional post-auth return path into the
         * `state` parameter for `auth.signIn()`.
         *
         * The nonce (`csrf`) must be a random value you generate and store in
         * a short-lived httpOnly cookie so you can verify it in the callback.
         * `returnTo` defaults to `'/'` when omitted.
         *
         * ```ts
         * const state = dfid.auth.buildState({ csrf: nonce, returnTo: '/dashboard' });
         * const url = dfid.auth.signIn({ redirectUri, state, codeChallenge });
         * ```
         */
        buildState(opts: { csrf: string; returnTo?: string }): string {
            return encodeStatePayload({ s: opts.csrf, r: opts.returnTo ?? '/' });
        },

        /**
         * Decode the `state` parameter received in the OAuth callback.
         *
         * Returns `null` when the string is malformed or tampered. After
         * decoding, compare `csrf` against the cookie value to reject CSRF
         * attacks — only redirect to `returnTo` after the check passes.
         *
         * ```ts
         * const state = dfid.auth.parseState(searchParams.get('state') ?? '');
         * if (!state || state.csrf !== cookieNonce) return error('state mismatch');
         * redirect(state.returnTo);
         * ```
         */
        parseState(state: string): { csrf: string; returnTo: string } | null {
            const payload = decodeStatePayload(state);
            if (!payload) return null;
            return { csrf: payload.s, returnTo: payload.r };
        },

        // Exchange the OAuth code for tokens (server-side; needs PKCE verifier).
        // No retry: authorization codes are single-use — a retried exchange
        // whose first attempt reached the server can never succeed.
        // `resource`: pass what signIn was given (default: the hub URL).
        async handleCallback(opts: {
            code: string;
            codeVerifier: string;
            redirectUri: string;
            resource?: DfidResourceOption;
            signal?: AbortSignal;
            timeoutMs?: number;
        }): Promise<TokenResponse> {
            const clientId = requireOauthClientId(config);
            const params = new URLSearchParams({
                grant_type: 'authorization_code',
                code: opts.code,
                code_verifier: opts.codeVerifier,
                redirect_uri: opts.redirectUri,
                client_id: clientId,
            });
            // Confidential clients must send the client_secret.
            // Public (PKCE-only) clients omit it.
            if (config.oauthClientSecret) {
                params.set('client_secret', config.oauthClientSecret);
            }
            for (const r of resourcesFor(config, opts.resource)) params.append('resource', r);
            return postTokenEndpoint(config, params, {
                signal: opts.signal,
                timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            });
        },

        /**
         * Exchange a refresh token for a fresh token set
         * (`grant_type=refresh_token`).
         *
         * Rotation: the hub returns a NEW refresh_token on every call and
         * invalidates the old one after a short reuse-grace window. ALWAYS
         * persist the returned refresh_token before using the new access
         * token; reusing a stale refresh token beyond the grace window
         * revokes the whole session family.
         *
         * Failure semantics: throws DfidOAuthError. `requiresReauth` means
         * the grant is dead — clear the session and start sign-in again.
         * `isTransient` failures (network, 5xx, rate limit) are retried
         * automatically with short backoff, bounded well inside the
         * rotation-grace window; pass `retries: 0` to disable.
         *
         * Concurrency: calls with the same refresh token share one in-flight
         * request by default (`dedupe: false` opts out — note the first
         * caller's signal/timeout/resource then govern the shared request).
         *
         * `resource` (RFC 8707): the resource the grant was issued for —
         * pass what signIn was given. Default: the hub URL.
         */
        refreshSession(opts: {
            refreshToken: string;
            resource?: DfidResourceOption;
            signal?: AbortSignal;
            timeoutMs?: number;
            retries?: number;
            dedupe?: boolean;
        }): Promise<TokenResponse> {
            if (!opts.refreshToken) {
                return Promise.reject(
                    new DfidOAuthError({
                        code: 'invalid_request',
                        status: null,
                        description: 'refreshToken is required.',
                    }),
                );
            }

            const dedupe = opts.dedupe !== false;
            if (dedupe) {
                const existing = inflightRefreshes.get(opts.refreshToken);
                if (existing) return existing;
            }

            const run = (async (): Promise<TokenResponse> => {
                // Inside the async closure so a missing client id REJECTS
                // (consistent with every other failure) instead of throwing
                // synchronously.
                const clientId = requireOauthClientId(config);
                const params = new URLSearchParams({
                    grant_type: 'refresh_token',
                    refresh_token: opts.refreshToken,
                    client_id: clientId,
                });
                if (config.oauthClientSecret) {
                    params.set('client_secret', config.oauthClientSecret);
                }
                for (const r of resourcesFor(config, opts.resource)) params.append('resource', r);

                const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
                // Clamp: negative/NaN retries must not skip the loop entirely
                // (which would reject with a bare `undefined`).
                const extraRetries = Math.max(
                    0,
                    Math.floor(opts.retries ?? RETRY_BACKOFF_MS.length) || 0,
                );
                const maxAttempts = 1 + extraRetries;
                const startedAt = Date.now();
                let lastError: unknown;

                for (let attempt = 0; attempt < maxAttempts; attempt++) {
                    if (attempt > 0) {
                        const backoff =
                            RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)]!;
                        const prev = lastError instanceof DfidOAuthError ? lastError : null;
                        const waitMs =
                            prev?.code === 'rate_limited' && prev.retryAfterSeconds != null
                                ? Math.max(backoff, prev.retryAfterSeconds * 1000)
                                : backoff;
                        // Never retry past the elapsed budget — a late retry
                        // could land outside the rotation-grace window and
                        // revoke the session family instead of recovering it.
                        if (Date.now() - startedAt + waitMs > MAX_RETRY_ELAPSED_MS) break;
                        await sleep(waitMs);
                    }
                    try {
                        return await postTokenEndpoint(config, params, {
                            signal: opts.signal,
                            timeoutMs,
                        });
                    } catch (e) {
                        lastError = e;
                        const transient = e instanceof DfidOAuthError && e.isTransient;
                        if (!transient || opts.signal?.aborted) throw e;
                    }
                }
                throw lastError;
            })();

            if (dedupe) {
                inflightRefreshes.set(opts.refreshToken, run);
                void run
                    .catch(() => {})
                    .finally(() => inflightRefreshes.delete(opts.refreshToken));
            }
            return run;
        },

        /**
         * True when the access token is missing, undecodable, has no `exp`,
         * or expires within `skewSeconds` (default 60) — i.e. it is time to
         * call refreshSession. Decode-only; no signature verification.
         */
        shouldRefresh(
            accessToken: string | null | undefined,
            opts: { skewSeconds?: number } = {},
        ): boolean {
            if (!accessToken) return true;
            const skew = opts.skewSeconds ?? 60;
            try {
                const session = decodeJwt(accessToken);
                if (typeof session.exp !== 'number') return true;
                return session.exp - Math.floor(Date.now() / 1000) <= skew;
            } catch {
                return true;
            }
        },

        // Decode a JWT into a session object. No signature verification —
        // to verify, check it against the hub JWKS (ES256; found via
        // /.well-known/openid-configuration), `aud` including the hub URL
        // and `client_id` equal to yours. See jwt.ts and the README.
        getSession(accessToken: string): DfidSession {
            return decodeJwt(accessToken);
        },

        // Alias — semantically returns the user portion of the session.
        getUser(accessToken: string): DfidSession {
            return decodeJwt(accessToken);
        },
    };
}
