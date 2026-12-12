// Error bodies from the hub's /api/* routes. Most routes answer in the legacy
// shape `{ error: 'code' }`; the hub's newer routes use the nested envelope
// `{ error: { code, message } }`. Read either, so a route answering in the
// nested shape never surfaces as "[object Object]".

type Body = Record<string, unknown>;

function nested(body: Body): Body | null {
    const e = body.error;
    return e && typeof e === 'object' && !Array.isArray(e) ? (e as Body) : null;
}

function str(v: unknown): string | undefined {
    return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * The text a namespace puts in its thrown Error: `error` when it's a string
 * (legacy), else `error.code`, else `error.message`. The code comes first so
 * callers that branch on `err.message === '<code>'` see the same value from
 * either shape. `undefined` when the body carries neither.
 */
export function hubErrorMessage(body: unknown): string | undefined {
    if (!body || typeof body !== 'object') return undefined;
    const b = body as Body;
    const legacy = str(b.error);
    if (legacy) return legacy;
    const e = nested(b);
    return e ? (str(e.code) ?? str(e.message)) : undefined;
}

/**
 * The OAuth error code and description of a token-endpoint failure, from an
 * RFC 6749 body (`{ error, error_description }`) or the nested envelope
 * (`{ error: { code, message } }`).
 */
export function oauthErrorBody(body: unknown): { code?: string; description?: string } {
    if (!body || typeof body !== 'object') return {};
    const b = body as Body;
    const e = nested(b);
    return {
        code: str(b.error) ?? str(e?.code),
        description: str(b.error_description) ?? str(e?.message),
    };
}
