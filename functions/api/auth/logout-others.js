// "Sign out my other devices": every session of this account ends but the
// caller's, and so do the tokens of Luciola, which keeps its own in the same
// database (luciola_lists) for the same people. For a phone that was lost.
//
// A session from a passkey used just now is needed: one that lies on a lost
// phone must not be able to sign its owner out everywhere else.

import { hashToken } from '../../_shared/crypto.js';
import { getSessionUser, jsonResponse, errorResponse } from '../../_shared/auth.js';

export async function onRequestPost({ request, env }) {
    const userId = await getSessionUser(request, env);
    if (!userId) return errorResponse('Not signed in', 401);
    const mine = await hashToken(request.headers.get('Authorization').slice(7));
    const fresh = await env.DB.prepare(
        "SELECT 1 FROM sessions WHERE token_hash = ? AND created_at > datetime('now', '-5 minutes')"
    ).bind(mine).first();
    if (!fresh) return errorResponse('Use your passkey first', 403);
    await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(userId, mine),
        env.DB.prepare('DELETE FROM luciola_lists WHERE user_id = ?').bind(userId),
    ]);
    return jsonResponse({ ok: true });
}
