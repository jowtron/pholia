// A saved server can be written into the database by hand, by whoever runs it:
// `plain:<password>` in abs_servers.encrypted_password. It is encrypted the
// first time its owner's servers are read, as Transmission does with a
// password typed into its settings. An encrypted value never begins so (it is
// base64url, which has no colon).
import { encryptSecret } from './crypto.js';

export async function sealByHand(env, userId) {
    if (!env.ENCRYPTION_KEY) return;
    const { results } = await env.DB.prepare(
        "SELECT id, encrypted_password FROM abs_servers WHERE user_id = ? AND substr(encrypted_password, 1, 6) = 'plain:'"
    ).bind(userId).all();
    for (const row of results || []) {
        await env.DB.prepare(
            'UPDATE abs_servers SET encrypted_password = ? WHERE id = ? AND encrypted_password = ?'
        ).bind(await encryptSecret(row.encrypted_password.slice(6), env.ENCRYPTION_KEY), row.id, row.encrypted_password).run();
    }
}
