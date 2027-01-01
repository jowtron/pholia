// One-time localStorage migration from the legacy cadence_ prefix to pholia_.
// Runs before anything reads keys. Safe to leave indefinitely — cheap on
// every load, no-op once migrated.
(function migratePholiaKeys() {
    try {
        // Earliest Pholia-account drafts stored the account session bearer
        // under cadence_pholia_token, then briefly under pholia_token. The
        // big rename below makes pholia_token mean "the ABS JWT" — so we
        // need to move any pre-existing account session bearer out of the
        // way to pholia_session BEFORE the cadence_token → pholia_token
        // rename overwrites it.
        const veryOld = localStorage.getItem('cadence_pholia_token');
        if (veryOld && !localStorage.getItem('pholia_session')) {
            localStorage.setItem('pholia_session', veryOld);
        }
        if (veryOld !== null) localStorage.removeItem('cadence_pholia_token');

        // Was pholia_token actually a Pholia account session (yesterday's
        // build) or already an ABS JWT? Distinguish by length: account
        // sessions are exactly 64 hex chars; ABS JWTs are ~200+ chars.
        const ambiguous = localStorage.getItem('pholia_token');
        if (ambiguous && /^[0-9a-f]{64}$/.test(ambiguous) && !localStorage.getItem('pholia_session')) {
            localStorage.setItem('pholia_session', ambiguous);
            localStorage.removeItem('pholia_token');
        }

        const renames = {
            'cadence_server': 'pholia_server',
            'cadence_username': 'pholia_username',
            'cadence_token': 'pholia_token',
            'cadence_device_id': 'pholia_device_id',
            'cadence_theme': 'pholia_theme',
            'cadence_speed': 'pholia_speed',
            'cadence_skip': 'pholia_skip',
            'cadence_auto_cache': 'pholia_auto_cache',
            'cadence_library': 'pholia_library',
        };
        for (const [oldK, newK] of Object.entries(renames)) {
            const v = localStorage.getItem(oldK);
            if (v !== null && localStorage.getItem(newK) === null) {
                localStorage.setItem(newK, v);
            }
            localStorage.removeItem(oldK);
        }

        const oldPasskeyFlag = localStorage.getItem('cadence_passkey_registered');
        if (oldPasskeyFlag && !localStorage.getItem('pholia_passkey_registered')) {
            localStorage.setItem('pholia_passkey_registered', oldPasskeyFlag);
        }
        if (oldPasskeyFlag !== null) localStorage.removeItem('cadence_passkey_registered');
    } catch {}
})();

// Audiobookshelf API client
const ABS = {
    serverUrl: '',
    token: '',

    // Desktop mode (Wails): route API calls through local Go proxy
    _isDesktop: !location.protocol.startsWith('http'),

    // Convert a full URL to a proxy path: /proxy/{scheme}/{host}/{path}?query
    _proxyUrl(fullUrl) {
        if (!this._isDesktop) return fullUrl;
        try {
            const u = new URL(fullUrl);
            const p = `/proxy/${u.protocol.replace(':', '')}/${u.host}${u.pathname}`;
            return u.search ? p + u.search : p;
        } catch {
            return fullUrl;
        }
    },

    init(serverUrl, token) {
        this.serverUrl = serverUrl.replace(/\/+$/, '');
        this.token = token;
    },

    // Build URL with token as query param (avoids CORS preflight issues)
    apiUrl(path) {
        const sep = path.includes('?') ? '&' : '?';
        return this._proxyUrl(`${this.serverUrl}${path}${sep}token=${this.token}`);
    },

    // ── Servers whose sign-in must be renewed ──
    // ABS_shim's token lasts 30 days and is traded in at launch
    // (App._maybeRotateToken); stock ABS still hands out a `user.token` that
    // never expires. Some servers have only the newer pair (Silo: `user.token`
    // is ""): an access token of about an hour, and a refresh token that buys
    // the next pair and can be spent ONCE. `_pair` holds it, null for every
    // other server, and nothing below runs while it is null.
    //
    // {s: server, u: username, t: access token, r: refresh token or null,
    //  at: when it was received, life: ms it lasts, 0 if it doesn't say}
    //
    // Kept in localStorage beside the access token (pholia_pair, with
    // pholia_token always the same `t`), and nowhere else: a copy in the
    // Pholia account vault would be spent by whichever device came first and
    // sign the other one out. A vault entry for such a server holds the
    // password, which can always sign in.
    _pair: null,
    get renews() { return !!this._pair; },

    // Counted from when the token arrived, not against the clock in it: a
    // phone set an hour wrong would otherwise renew on every request.
    _pairOf(user, old) {
        let life = 0;
        try {
            const p = JSON.parse(atob(user.accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
            if (p.exp > p.iat) life = (p.exp - p.iat) * 1000;
        } catch {}
        return { s: old?.s, u: old?.u, t: user.accessToken, r: user.refreshToken || old?.r || null, at: Date.now(), life };
    },
    _msLeft(pair) {
        return pair.life ? pair.at + pair.life - Date.now() : Infinity;
    },
    _storedPair() {
        try { return JSON.parse(localStorage.getItem('pholia_pair') || 'null'); } catch { return null; }
    },
    _storePair() {
        const write = () => {
            localStorage.setItem('pholia_pair', JSON.stringify(this._pair));
            localStorage.setItem('pholia_token', this._pair.t);
        };
        try { write(); } catch {
            // Storage full: a refresh token that isn't written down is a
            // sign-in lost at the next launch. The saved copies of tabs can go.
            try {
                for (const k of Object.keys(localStorage)) if (k.startsWith('pholia_tab:')) localStorage.removeItem(k);
                write();
            } catch {}
        }
    },
    // Another tab may be signed in to something else by now; what is stored
    // is then its business, and this tab goes on with what it holds.
    _storageIsOurs() {
        return (localStorage.getItem('pholia_server') || '').replace(/\/+$/, '') === this._pair?.s
            && (localStorage.getItem('pholia_username') || '') === this._pair?.u;
    },

    // A fresh access token, one renewal at a time: this page's callers share
    // one promise, tabs take turns on a lock, and whoever waited finds the
    // new pair in storage instead of spending the old one again. True when
    // there is a new token, false for "not now" (no network, a 429, a server
    // error): never a sign-out. Refused is the end of the sign-in
    // (_endSignIn), and also false.
    _renewing: null,
    _renewAfter: 0,      // a server that said "too many" is left alone for a while
    renew() {
        if (Date.now() < this._renewAfter) return Promise.resolve(false);
        return this._renewing ||= this._renew().catch(() => false).finally(() => { this._renewing = null; });
    },
    async _renew() {
        const pair = this._pair;
        if (!pair) return false;
        const once = async (waited) => {
            if (this._pair !== pair) return !!this._pair;     // signed out, or in anew, while waiting
            const adopt = () => {
                const p = this._storedPair();
                if (!p || p.s !== pair.s || p.u !== pair.u || p.t === pair.t || this._msLeft(p) <= 0) return false;
                this._pair = p;
                this.token = p.t;
                return true;
            };
            // What one tab writes reaches the others a moment later, in WebKit
            // even after the lock has: 3 of 50 pairs of tabs spent one token
            // twice. So a tab that had to wait, and one that is refused, look
            // for a while before believing that nothing new is there.
            const adoptSoon = async (ms) => {
                for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 50))) {
                    if (this._pair !== pair) return !!this._pair;
                    if (adopt()) return true;
                    if (Date.now() >= end) return false;
                }
            };
            if (await adoptSoon(waited ? 1000 : 0)) return true;
            if (this._pair !== pair) return false;
            if (!pair.r) return this._endSignIn();
            // A cap, so that an answer that never comes can't hold every
            // request; long, because giving up on one that does come loses
            // the new pair and with it the sign-in.
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 60000);
            let res, user = null;
            try {
                res = await fetch(this._proxyUrl(`${pair.s}/auth/refresh`), {
                    method: 'POST', credentials: 'omit', signal: ctrl.signal,
                    headers: { 'x-refresh-token': pair.r },
                });
                if (res.ok) user = (await res.json())?.user;
            } finally { clearTimeout(timer); }
            if (this._pair !== pair) return !!this._pair;
            if (user?.accessToken) {
                this._pair = this._pairOf(user, pair);
                if (this._storageIsOurs()) this._storePair();   // before anything uses it
                this.token = this._pair.t;
                return true;
            }
            // 404 and the like: a server that has no such route will never
            // renew. Everything else (429, 5xx, a page that isn't JSON) is
            // for later.
            if (![401, 403, 404, 405, 501].includes(res.status)) { this._renewAfter = Date.now() + 20000; return false; }
            return await adoptSoon(700) || (this._pair === pair && this._endSignIn());
        };
        if (!navigator.locks) return once(false);
        let isFree = false;
        const done = await navigator.locks.request('pholia-renew', { ifAvailable: true }, (lock) => (isFree = !!lock) && once(false));
        if (isFree) return done;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 75000);     // a frozen tab may hold it
        return navigator.locks.request('pholia-renew', { signal: ctrl.signal }, () => { clearTimeout(timer); return once(true); });
    },
    // The server won't have this sign-in any more. App shows the form.
    onSignInEnded: null,
    _endSignIn() {
        const { s, u } = this._pair;
        this.dropToken(this._storageIsOurs());
        this.onSignInEnded?.(s, u);
        return false;
    },
    dropToken(stored = true) {
        this.token = '';
        this._pair = null;
        if (!stored) return;
        localStorage.removeItem('pholia_token');
        localStorage.removeItem('pholia_pair');
    },

    // The token in an address of this server, replaced by today's.
    retoken(url) {
        if (!url.startsWith(this._proxyUrl(this.serverUrl))) return url;
        return url.replace(/([?&]token=)[^&]*/, (m, k) => k + this.token);
    },

    // fetch() for anything addressed with ?token= that may be sent long after
    // the address was made (a download's tenth piece). Plain fetch for a
    // server whose token doesn't run out.
    async fetch(url, init) {
        if (!this._pair) return fetch(url, init);
        const server = this.serverUrl;
        const left = this._msLeft(this._pair);
        // A renewal that is due but not overdue runs beside the request.
        // keepalive is the page's last act: it can't wait for anything.
        if (left <= 0 && !init?.keepalive) await this.renew();
        else if (left < Math.min(5 * 60000, this._pair?.life / 5)) this.renew();
        const used = this.token;
        const res = await this._fetchFor(server, url, init);
        if (res.status !== 401 || init?.keepalive || !this._pair) return res;
        // Refused before it did anything, so it can go again, once.
        if (this.token === used && !await this.renew()) {
            // Not renewed for now: the server is in trouble, the sign-in isn't.
            if (this._pair) throw new TypeError('the sign-in could not be renewed yet');
            return res;
        }
        return this._fetchFor(server, url, init);
    },
    _fetchFor(server, url, init) {
        if (this.serverUrl !== server) throw new TypeError('signed out');
        return fetch(this.retoken(url), init);
    },

    async request(path, options = {}) {
        const url = this.apiUrl(path);
        const renews = this.renews;
        const headers = {};
        if (options.body) headers['Content-Type'] = 'application/json';
        let res;
        try {
            res = await this.fetch(url, {
                credentials: 'omit',
                ...options,
                headers: { ...headers, ...options.headers },
            });
        } catch (e) {
            // Network error (offline, DNS not ready, CORS block, etc.)
            const err = new Error(`Network error: ${e.message}`);
            err.isNetwork = true;
            throw err;
        }
        if (!res.ok) {
            const err = new Error(`API error ${res.status}: ${res.statusText}`);
            err.status = res.status;
            err.isNetwork = false;
            // onSignInEnded has been told, and shows the form.
            err.renewalRefused = renews && !this.renews;
            throw err;
        }
        // ABS returns 200/204 with no body for progress-sync endpoints —
        // res.json() on an empty body throws SyntaxError. Treat empty
        // responses as null rather than letting them surface as errors.
        if (res.status === 204) return null;
        const text = await res.text();
        if (!text) return null;
        try { return JSON.parse(text); } catch (e) {
            // Stock ABS answers a write (progress, session sync and close)
            // with the plain text "OK": it took it, and there is nothing to
            // read. Judged by the status alone, or every mark and every sync
            // looks failed. Not a web page, though: a Wi-Fi sign-in page
            // answers 200 to anything and has saved nothing. And a read that
            // brings no JSON is still an error to whoever asked for data.
            const read = (options.method || 'GET') === 'GET';
            if (read || text.trimStart().startsWith('<')) throw e;
            return null;
        }
    },

    // Auth
    async login(serverUrl, username, password) {
        const url = this._proxyUrl(`${serverUrl.replace(/\/+$/, '')}/login`);
        const post = (headers) => fetch(url, {
            method: 'POST',
            credentials: 'omit',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ username, password }),
        });
        let res;
        try {
            res = await post();
        } catch (e) {
            const cleanUrl = serverUrl.replace(/\/+$/, '');
            throw new Error(
                `Could not connect to server. <a href="${cleanUrl}" target="_blank" style="color:var(--accent)">Tap here to open your server</a> first, then try again.`
            );
        }
        if (!res.ok) {
            const err = new Error('Login failed. Check your credentials and server URL.');
            err.status = res.status;
            throw err;
        }
        const data = await res.json();
        let user = data.user, pair = null;
        if (!user.token && user.accessToken) {
            // A server with nothing but the short-lived pair. It hands over
            // the refresh token only when asked by this header, and the
            // header can't go on every sign-in: ABS_shim's CORS list doesn't
            // name it, so the browser would refuse the whole request. Hence
            // a second sign-in, here only. Refused as well (a proxy's own
            // CORS list): the first one's token is good for its hour.
            if (!user.refreshToken) {
                try {
                    const again = await post({ 'x-return-tokens': 'true' });
                    const u = again.ok ? (await again.json()).user : null;
                    if (u?.accessToken) user = u;
                } catch {}
            }
            pair = this._pairOf(user);
        }
        const token = user.token || pair?.t;
        if (!token) throw new Error('The server accepted the password but sent no sign-in that Pholia can use.');
        this.serverUrl = serverUrl.replace(/\/+$/, '');
        this.token = token;
        this._pair = pair;     // saveCredentials writes it down, with the account's name
        return data;
    },

    // ABS_shim's "Forgot password?" page: its public /status names the path
    // (`passwordReset`, a shim extra); stock ABS has none, so null. Remembered
    // per server for the page's life once the server has answered (an
    // unreachable server is asked again next time).
    _resetPaths: {},
    async passwordResetPath(serverUrl) {
        const clean = serverUrl.replace(/\/+$/, '');
        if (clean in this._resetPaths) return this._resetPaths[clean];
        let path = null;
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 4000);
            const res = await fetch(this._proxyUrl(`${clean}/status`), { credentials: 'omit', signal: ctrl.signal });
            clearTimeout(timer);
            const d = res.ok ? await res.json() : null;
            if (typeof d?.passwordReset === 'string' && d.passwordReset.startsWith('/')) path = d.passwordReset;
            this._resetPaths[clean] = path;
            if (d?.app === 'audiobookshelf') this._kinds({ [clean]: path ? 'Rhapsode' : 'Audiobookshelf' });
        } catch {}
        return path;
    },
    // What a saved server is, from that same answer (no sign-in needed), kept
    // for the next time. '' = not known yet; learnKind asks it.
    _kinds(more) {
        let k = {};
        try { k = JSON.parse(localStorage.getItem('pholia_kinds')) || {}; } catch {}
        if (more) try { localStorage.setItem('pholia_kinds', JSON.stringify({ ...k, ...more })); } catch {}
        return k;
    },
    serverKind(serverUrl) { return this._kinds()[serverUrl.replace(/\/+$/, '')] || ''; },
    async learnKind(serverUrl) {
        if (!this.serverKind(serverUrl)) await this.passwordResetPath(serverUrl);
        return this.serverKind(serverUrl);
    },

    // Sign in with an existing ABS access token instead of a password —
    // the shape a saved token-only server (ABS_shim hand-off) needs. ABS's
    // /api/authorize re-validates the token and hands back a fresh one.
    async authorize(serverUrl, token) {
        const clean = serverUrl.replace(/\/+$/, '');
        const url = this._proxyUrl(`${clean}/api/authorize?token=${encodeURIComponent(token)}`);
        let res;
        try {
            res = await fetch(url, { method: 'POST', credentials: 'omit' });
        } catch (e) {
            throw new Error(
                `Could not connect to server. <a href="${clean}" target="_blank" style="color:var(--accent)">Tap here to open your server</a> first, then try again.`
            );
        }
        if (!res.ok) {
            const err = new Error(res.status === 401 || res.status === 403
                ? 'Your saved sign-in has expired. Enter your password to sign in again.'
                : `Sign-in failed (${res.status}).`);
            err.status = res.status;
            throw err;
        }
        const data = await res.json();
        this.serverUrl = clean;
        this._pair = null;
        this.token = (data.user && (data.user.accessToken || data.user.token)) || token;
        return data;
    },

    // Libraries
    async getLibraries() {
        const data = await this.request('/api/libraries');
        return data.libraries;
    },

    // Library items with pagination
    async getLibraryItems(libraryId, page = 0, limit = 50, sort = 'media.metadata.title', desc = false, filter = null) {
        let path = `/api/libraries/${libraryId}/items?limit=${limit}&page=${page}&sort=${sort}&desc=${desc ? 1 : 0}&minified=1`;
        if (filter) path += `&filter=${filter}`;
        return this.request(path);
    },

    // Search within a library
    async searchLibrary(libraryId, query) {
        return this.request(`/api/libraries/${libraryId}/search?q=${encodeURIComponent(query)}&limit=20`);
    },

    // Single item with full details. Pass includeProgress: true to fold the
    // user's mediaProgress into the same round trip — saves a separate
    // /api/me/progress/:id call for "open book + show resume position".
    async getItem(itemId, { includeProgress = false } = {}) {
        const inc = includeProgress ? '&include=progress' : '';
        return this.request(`/api/items/${itemId}?expanded=1${inc}`);
    },

    // Cover art URL (direct — img tags don't need CORS proxy)
    coverUrl(itemId) {
        return `${this.serverUrl}/api/items/${itemId}/cover?token=${this.token}`;
    },

    // Author photo URL — different endpoint from item covers.
    // size=full is the shim's 1200 px copy (the lightbox); without it the
    // shim serves 500 px. Real ABS ignores the parameter.
    authorImageUrl(authorId, full) {
        return `${this.serverUrl}/api/authors/${authorId}/image?token=${this.token}&size=${full ? 'full' : 'thumb'}`;
    },

    // Audio track URL (direct — audio tags don't need CORS proxy)
    trackUrl(itemId, ino) {
        return `${this.serverUrl}/api/items/${itemId}/file/${ino}?token=${this.token}`;
    },

    // Start playback session
    async startSession(itemId, episodeId = null) {
        const body = {
            deviceInfo: this.deviceInfo(),
            forceDirectPlay: true,
            forceTranscode: false,
            supportedMimeTypes: ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/flac', 'audio/aac', 'audio/webm'],
        };
        const path = episodeId
            ? `/api/items/${itemId}/play/${episodeId}`
            : `/api/items/${itemId}/play`;
        return this.request(path, {
            method: 'POST',
            body: JSON.stringify(body),
        });
    },

    // Sync playback progress
    // opts.keepalive lets the request outlive the page (background / kill).
    async syncSession(sessionId, currentTime, duration, timeListened = 0, opts = {}) {
        return this.request(`/api/session/${sessionId}/sync`, {
            method: 'POST',
            body: JSON.stringify({ currentTime, duration, timeListened }),
            ...(opts.keepalive ? { keepalive: true } : {}),
        });
    },

    // Close playback session
    async closeSession(sessionId, currentTime, duration, timeListened = 0) {
        return this.request(`/api/session/${sessionId}/close`, {
            method: 'POST',
            body: JSON.stringify({ currentTime, duration, timeListened }),
        });
    },

    // Get user's media progress for an item. Uses the single-item endpoint
    // (/api/me/progress/:id) which is much cheaper than fetching the full
    // /api/me payload (all mediaProgress + bookmarks). 404 means no progress
    // recorded yet — return null, not an error.
    async getProgress(itemId) {
        try {
            return await this.request(`/api/me/progress/${itemId}`);
        } catch (e) {
            if (e.status === 404) return null;
            return null;
        }
    },

    // Listening stats and the year in review. The shim stamps sessions with
    // calendar dates in the zone passed here (a Worker has no local time);
    // real ABS ignores the parameter and uses its own server clock.
    _tzQuery() {
        try { return 'tz=' + encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'); } catch { return 'tz=UTC'; }
    },
    async getListeningStats() {
        return this.request(`/api/me/listening-stats?${this._tzQuery()}`);
    },
    async getYearStats(year) {
        return this.request(`/api/me/stats/year/${year}?${this._tzQuery()}`);
    },

    // Update progress directly
    async updateProgress(itemId, progress, opts = {}) {
        return this.request(`/api/me/progress/${itemId}`, {
            method: 'PATCH',
            body: JSON.stringify(progress),
            ...(opts.keepalive ? { keepalive: true } : {}),
        });
    },

    // Get a stable device ID
    getDeviceId() {
        let id = localStorage.getItem('pholia_device_id');
        if (!id) {
            id = 'pholia_' + Math.random().toString(36).substring(2, 15);
            localStorage.setItem('pholia_device_id', id);
        }
        return id;
    },

    // Build the deviceInfo payload sent with playback sessions. Richer info
    // (clientVersion, osName, model) makes ABS's session history readable —
    // ShelfPlayer/Plappa do this; previously Pholia rows just said "Pholia".
    // Coarse-grained on purpose: don't fingerprint beyond client + OS family.
    deviceInfo() {
        const ua = navigator.userAgent || '';
        let osName = 'Unknown', manufacturer = 'Unknown', model = 'Browser';
        if (/iPhone|iPad|iPod/i.test(ua)) { osName = 'iOS'; manufacturer = 'Apple'; model = /iPad/i.test(ua) ? 'iPad' : 'iPhone'; }
        else if (/Mac OS X|Macintosh/i.test(ua)) { osName = 'macOS'; manufacturer = 'Apple'; model = 'Mac'; }
        else if (/Android/i.test(ua)) { osName = 'Android'; manufacturer = 'Android'; model = 'Phone'; }
        else if (/Windows/i.test(ua)) { osName = 'Windows'; manufacturer = 'Microsoft'; model = 'PC'; }
        else if (/Linux/i.test(ua)) { osName = 'Linux'; manufacturer = 'Linux'; model = 'PC'; }
        const clientVersion = document.getElementById('build-version')?.textContent?.trim() || 'dev';
        return {
            clientName: 'Pholia',
            clientVersion,
            deviceId: this.getDeviceId(),
            manufacturer, model, osName,
        };
    },

    // Save/load credentials from localStorage
    saveCredentials(serverUrl, username, token) {
        localStorage.setItem('pholia_server', serverUrl);
        localStorage.setItem('pholia_username', username);
        localStorage.setItem('pholia_token', token);
        if (this._pair?.t === token) {
            Object.assign(this._pair, { s: serverUrl.replace(/\/+$/, ''), u: username || '' });
            this._storePair();
        } else localStorage.removeItem('pholia_pair');
        this.setInstallHint(serverUrl, username);
    },

    // Tell the manifest which server to open on. An iOS home-screen app has
    // its own storage partition — none of the localStorage above reaches
    // it — but the manifest's start_url does, so functions/manifest.json.js
    // bakes `?server=&u=` into it. The hint travels both as the manifest
    // link's query and as a cookie (see that file for why both). The link
    // itself is written by the inline head script in index.html, which is
    // what "Add to Home Screen" actually reads; this keeps it current if
    // the user switches server in the same page load. Never cleared on
    // logout: the login form prefills the last server there too.
    setInstallHint(serverUrl, username) {
        const payload = JSON.stringify({ s: serverUrl, u: username || '' });
        try {
            const link = document.querySelector('link[rel="manifest"]');
            if (link) {
                const qs = new URLSearchParams({ s: serverUrl });
                if (username) qs.set('u', username);
                link.href = 'manifest.json?' + qs.toString();
            }
        } catch (e) { /* no DOM (tests) */ }
        try {
            document.cookie = 'pholia_install=' + encodeURIComponent(payload) +
                '; Path=/; Max-Age=31536000; SameSite=Lax' +
                (location.protocol === 'https:' ? '; Secure' : '');
        } catch (e) { /* cookies blocked */ }
    },

    loadCredentials() {
        const serverUrl = localStorage.getItem('pholia_server');
        const username = localStorage.getItem('pholia_username');
        const token = localStorage.getItem('pholia_token');
        if (serverUrl && token) {
            this.init(serverUrl, token);
            const pair = this._storedPair();
            this._pair = pair && pair.t === token && pair.s === this.serverUrl && pair.u === (username || '') ? pair : null;
            return { serverUrl, username, token };
        }
        return null;
    },

    clearCredentials() {
        localStorage.removeItem('pholia_server');
        localStorage.removeItem('pholia_username');
        this.dropToken();
        this.serverUrl = '';
    },

    // Signing out ends a renewable sign-in on the server too: a refresh
    // token is good for a month and belongs to nobody once it leaves this
    // phone. `after` lets the last position go first.
    async endSession(after) {
        const pair = this._pair;
        if (!pair?.r) return;
        const url = this._proxyUrl(`${pair.s}/logout`);
        try { await after; } catch {}
        fetch(url, { method: 'POST', credentials: 'omit', keepalive: true, headers: { 'x-refresh-token': pair.r } }).catch(() => {});
    },
};
