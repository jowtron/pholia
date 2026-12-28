// Audio player controller
const Player = {
    audio: new Audio(),
    session: null,
    item: null,
    chapters: [],
    currentChapterIndex: 0,
    tracks: [],
    currentTrackIndex: 0,
    isPlaying: false,
    sleepTimerId: null,
    sleepEndTime: null,
    sleepEndOfChapter: false,
    sleepEndOfEpisode: false,
    savedVolume: 1,
    syncInterval: null,
    skipDuration: 30,

    // Wall-clock listening not yet handed to the server: whole stretches of
    // playing already ended (_listenedMs), and since when the present one
    // runs (_playingSince, 0 while stopped). Each sync or close takes what
    // there is and starts again from nothing (_takeListened), so no second is
    // sent twice, time spent paused is never counted, and a stretch that a
    // phone call ended is still there for the next request.
    _listenedMs: 0,
    _playingSince: 0,

    _audioRecoveryAttempts: 0,

    init() {
        this.audio.preload = 'auto';
        // Size the fullscreen cover box to the art (see .fs-cover-wrap in
        // style.css). Reset to square while nothing has loaded.
        const fsCover = document.getElementById('fs-cover');
        const fsWrap = document.getElementById('fs-cover-wrap');
        if (fsCover && fsWrap) {
            fsCover.addEventListener('load', () => {
                const ar = fsCover.naturalWidth && fsCover.naturalHeight ? fsCover.naturalWidth / fsCover.naturalHeight : 1;
                fsWrap.style.setProperty('--cover-ar', ar.toFixed(4));
                App?._layoutFsCover?.();
            });
            fsCover.addEventListener('error', () => { fsWrap.style.setProperty('--cover-ar', '1'); App?._layoutFsCover?.(); });
        }
        this.audio.addEventListener('timeupdate', () => this.onTimeUpdate());
        this.audio.addEventListener('ended', () => this.onTrackEnded());
        // A silent seek (see loadTime) pauses and resumes under the hood;
        // don't let that pair of events flip the play button.
        // ...nor the gesture unlock below, which plays and pauses an element
        // with no source yet.
        this.audio.addEventListener('play', () => { if (!this._silentSeek && this.audio.src) this.setPlaying(true); });
        // The element's own pause event, not Player.pause(): a phone call or
        // another app taking the audio session pauses without going through
        // our button, and the rewind on resume should still apply.
        this.audio.addEventListener('pause', () => { if (!this._silentSeek && this.audio.src) { this.setPlaying(false); this._pausedAt = Date.now(); } });
        // iOS lets a media element play only from inside a tap, and a tap's
        // permission runs out within seconds. A play tap awaits the session
        // and the service worker's pin before it can call play(): on
        // 2026-11-24 the pin took 8-11 s and every first play was refused
        // (NotAllowedError), so the mini player opened paused and needed a
        // second tap. WebKit lifts the restriction for the element's life once
        // play() is called during a tap, source or not, so the first tap of
        // the page load does exactly that and pauses again. Only while the
        // element has no source: one with a source was started by a tap
        // already, and playing it here would be heard.
        // A touchend that ends a scroll is no tap to WebKit and is refused
        // (NotAllowedError), so it tries again on the next one until a play
        // is allowed (the pause then rejects it with AbortError) or a tap has
        // given the element a source.
        const done = () => { for (const ev of ['touchend', 'click']) document.removeEventListener(ev, unlock, true); };
        const unlock = () => {
            if (this.audio.src) return done();
            try {
                const p = this.audio.play();
                this.audio.pause();
                p?.then?.(done, err => { if (err?.name !== 'NotAllowedError') done(); });
            } catch {}
        };
        for (const ev of ['touchend', 'click']) document.addEventListener(ev, unlock, true);
        // Sustained playback clears the recovery budget so transient stalls
        // over a long listening session don't exhaust 3 attempts forever.
        this.audio.addEventListener('playing', () => { this._audioRecoveryAttempts = 0; });
        // The stuck-seek watchdog (_armSeekWatch): a finished seek, or any
        // new load of the element, ends the watch (a load's own watch is let
        // through its own loadstart, _loadWatchStarted). A load's watch
        // starts its clock once the element plays.
        this.audio.addEventListener('seeked', () => this._disarmSeekWatch());
        this.audio.addEventListener('loadstart', () => { if (!this._loadWatchStarted()) this._disarmSeekWatch(); });
        this.audio.addEventListener('playing', () => this._loadWatchTrigger());
        this.audio.addEventListener('canplay', () => this._loadWatchTrigger());
        // ...and a watch whose deadline passed while hidden is judged when
        // the page is next visible.
        document.addEventListener('visibilitychange', () => { if (!document.hidden) this._seekWatchVisible(); });

        // Instrumentation: log every diagnostic-relevant audio-element event to
        // the existing SW debug ring buffer. Only renders when the in-Settings
        // log panel is open (experimentalPartialCache toggle), so zero cost in
        // normal playback. Skip timeupdate / play / pause — too noisy.
        ['loadstart','loadedmetadata','loadeddata','canplay','canplaythrough',
         'progress','playing','waiting','stalled','seeking','seeked','abort',
         'emptied','suspend','durationchange','error'].forEach(ev => {
            this.audio.addEventListener(ev, () => this._logAudioEvent(ev));
        });

        // Registered AFTER the instrumentation listeners (they fire in
        // registration order) so the shipped crash-log tail includes the
        // error event itself — recovery ships the log when it runs.
        this.audio.addEventListener('error', () => this._recoverFromAudioError());

        const speed = localStorage.getItem('pholia_speed');
        if (speed) this.audio.playbackRate = parseFloat(speed);

        const skip = localStorage.getItem('pholia_skip');
        if (skip) this.skipDuration = parseInt(skip);
        this.updateSkipLabels();

        this.setupMediaSession();
        this.setupAirPlay();

        // The server only knows the position as of the last sync. Flush it
        // when the app goes to the background or is about to be killed —
        // keepalive so the request outlives the page — instead of leaving up
        // to 30 s of listening to the timer.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden' && this.item) this.syncProgress(false, { keepalive: true });
            this._hiddenHeartbeat(document.visibilityState === 'hidden');
        });
        window.addEventListener('pagehide', () => { if (this.item) this.syncProgress(false, { keepalive: true }); });
    },

    // Last position this device saw for an item, written every few seconds
    // while playing and on every sync. Consulted on startItem: newer than the
    // server's lastUpdate means a sync never landed (killed mid-chapter,
    // offline), so resume from here instead of the server's stale value.
    _localPos(itemId) {
        try {
            const v = JSON.parse(localStorage.getItem('pholia_pos_' + itemId));
            return v && typeof v.t === 'number' && typeof v.at === 'number' ? v : null;
        } catch { return null; }
    },
    _saveLocalPos(clear = false) {
        if (!this.item) return;
        // A podcast's episodes share the show's item id; each needs its own
        // slot or one episode's position would resume another.
        const key = 'pholia_pos_' + this.item.id + (this.item.episodeId ? ':' + this.item.episodeId : '');
        try {
            if (clear) localStorage.removeItem(key);
            else localStorage.setItem(key, JSON.stringify({ t: this.getGlobalTime(), at: Date.now() }));
        } catch {}
    },

    setupMediaSession() {
        if (!('mediaSession' in navigator)) return;
        navigator.mediaSession.setActionHandler('play', () => this.play());
        navigator.mediaSession.setActionHandler('pause', () => this.pause());
        navigator.mediaSession.setActionHandler('previoustrack', () => this.prevChapter());
        navigator.mediaSession.setActionHandler('nexttrack', () => this.nextChapter());
        // Use seekbackward/seekforward with seekOffset to control displayed duration
        navigator.mediaSession.setActionHandler('seekbackward', (details) => {
            this.skip(-(details?.seekOffset || this.skipDuration), 'ms-seekbackward');
        });
        navigator.mediaSession.setActionHandler('seekforward', (details) => {
            this.skip(details?.seekOffset || this.skipDuration, 'ms-seekforward');
        });
        // seekTime is in the same frame of reference we publish via
        // setPositionState — chapter-relative when chapters exist.
        try {
            navigator.mediaSession.setActionHandler('seekto', (details) => {
                if (details?.seekTime == null) return;
                const ch = this.getCurrentChapter();
                const target = ch ? ch.start + details.seekTime : details.seekTime;
                this.loadTime(target, 'ms-seekto');
            });
        } catch (e) { /* not supported on this browser */ }
    },

    // AirPlay button in the fullscreen player (Safari only; everywhere else
    // it stays hidden). It opens the same speaker picker as Control Center:
    // the phone keeps playing and iOS sends the audio on, so downloads,
    // partial caching, progress sync and the lock screen behave exactly as
    // they do on the phone's own speaker. Sonos appears in the list through
    // the airupnp bridge on the home network, not through anything here.
    //
    // Deliberately NOT the standard Remote Playback API (audio.remote): on
    // Chrome that hands the file's URL to a Chromecast, which then fetches it
    // itself, and none of Pholia's playback or progress handling is built for
    // a speaker playing a book the phone isn't.
    setupAirPlay() {
        const btn = document.getElementById('fs-airplay');
        const a = this.audio;
        if (!btn || typeof a.webkitShowPlaybackTargetPicker !== 'function'
            || !window.WebKitPlaybackTargetAvailabilityEvent) return;
        // The button keeps its place in the bottom row and is dimmed until a
        // speaker is in range, so the row never shifts under a thumb.
        btn.hidden = false;
        btn.disabled = true;
        // Listening for availability is what starts WebKit looking for
        // speakers; it answers straight away and again whenever one comes or
        // goes.
        a.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => {
            btn.disabled = e.availability !== 'available';
            this._logAirPlay({ ev: 'airplay-available', v: e.availability });
        });
        // NO "playing to a speaker" highlight, on purpose. Both signals a page
        // has were tried on Joseph's phone (iOS 26, Sonos via airupnp,
        // 2026-09-29) and neither tells the routes apart:
        //   - webkitCurrentPlaybackTargetIsWireless stayed false on the Sonos;
        //   - audio.remote.state goes to 'connecting' on EVERY play, on the
        //     phone's own speaker too, and never reaches 'connected'.
        // Control Center and the lock screen already show the route. Don't
        // add a highlight back without a new signal and a phone test.
        btn.addEventListener('click', () => {
            this._logAirPlay({ ev: 'airplay-picker' });
            a.webkitShowPlaybackTargetPicker();
        });
    },

    _logAirPlay(data) {
        try {
            console.log('[audio]', data);
            if (typeof App !== 'undefined' && App?._swLog) {
                const ts = new Date().toISOString().substring(11, 23);
                App._swLog.push(`${ts} audio ${JSON.stringify(data)}`);
                if (App._swLog.length > (App._swLogMax || 200)) App._swLog.shift();
                App._renderSwLog?.();
            }
        } catch {}
    },

    _bufferedSummary() {
        try {
            const b = this.audio.buffered;
            if (!b || !b.length) return { n: 0, sec: 0 };
            let sec = 0;
            for (let i = 0; i < b.length; i++) sec += b.end(i) - b.start(i);
            return { n: b.length, sec: Number(sec.toFixed(1)) };
        } catch { return null; }
    },

    // Timing marks (ms since the tap) for the "why did play take so long"
    // question — they land in the same shipped log as the audio events.
    _logMark(name, ms) {
        try {
            if (typeof App !== 'undefined' && App?._swLog) {
                const ts = new Date().toISOString().substring(11, 23);
                App._swLog.push(`${ts} audio ${JSON.stringify({ ev: 'mark', name, ms })}`);
                if (App._swLog.length > (App._swLogMax || 200)) App._swLog.shift();
                App._renderSwLog?.();
            }
        } catch {}
    },

    _logSeekCall(source, target) {
        try {
            const from = Number((this.audio.currentTime || 0).toFixed(2));
            const data = { ev: 'seek-call', source, from, to: Number(target.toFixed(2)), vis: document.visibilityState };
            if (typeof App !== 'undefined' && App?._swLog) {
                const ts = new Date().toISOString().substring(11, 23);
                App._swLog.push(`${ts} audio ${JSON.stringify(data)}`);
                if (App._swLog.length > (App._swLogMax || 200)) App._swLog.shift();
                App._renderSwLog?.();
            }
        } catch {}
    },

    // Diagnostic heartbeat while the page is hidden. The background-boundary
    // logs (2026-09-06) go quiet after `stalled` and can't say whether iOS
    // froze the whole page process or only the media load: a heartbeat that
    // keeps ticking with readyState stuck blames the load, a gap in the
    // timestamps means the process was suspended. Every 5 s, and every
    // second for the minute after a track boundary.
    _hbTimer: null,
    _lastBoundaryAt: 0,
    _hiddenHeartbeat(hidden) {
        if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null; }
        if (this.item) this._logHb(hidden ? 'hidden' : 'visible');
        if (!hidden || !this.item) return;
        let n = 0;
        this._hbTimer = setInterval(() => {
            n++;
            if (Date.now() - this._lastBoundaryAt < 60000 || n % 5 === 0) this._logHb('tick');
        }, 1000);
    },
    _logHb(why) {
        try {
            const a = this.audio;
            App?._pushLog?.('audio', {
                ev: 'hb', why, vis: document.visibilityState, net: a.networkState, rdy: a.readyState,
                t: Number((a.currentTime || 0).toFixed(2)), paused: a.paused, buf: this._bufferedSummary(),
            });
        } catch {}
    },

    _logAudioEvent(name) {
        try {
            const a = this.audio;
            const data = {
                ev: name,
                net: a.networkState,
                rdy: a.readyState,
                t: Number((a.currentTime || 0).toFixed(2)),
                err: a.error?.code ?? null,
                paused: a.paused,
                buf: this._bufferedSummary(),
                src: a.currentSrc ? a.currentSrc.split('/').pop()?.split('?')[0] : null,
            };
            console.log('[audio]', data);
            if (typeof App !== 'undefined' && App?._swLog) {
                const ts = new Date().toISOString().substring(11, 23);
                App._swLog.push(`${ts} audio ${JSON.stringify(data)}`);
                if (App._swLog.length > (App._swLogMax || 200)) App._swLog.shift();
                App._renderSwLog?.();
            }
        } catch {}
    },

    // play() rejections are otherwise invisible: NotAllowedError when iOS
    // decides the tap's user activation expired during startItem's awaits,
    // AbortError on src churn. Log them into the ring buffer so crash logs
    // show WHY nothing played.
    _logPlayRejection(source, err) {
        try {
            const data = { ev: 'play-rejected', source, name: err?.name || String(err) };
            console.warn('[audio]', data);
            if (typeof App !== 'undefined' && App?._swLog) {
                const ts = new Date().toISOString().substring(11, 23);
                App._swLog.push(`${ts} audio ${JSON.stringify(data)}`);
                if (App._swLog.length > (App._swLogMax || 200)) App._swLog.shift();
                App._renderSwLog?.();
            }
        } catch {}
    },

    // Play with logging + one retry when the element reports ready. Every
    // programmatic play goes through here so rejections land in the log.
    // The retry is for a slow first load (a ~40 s first byte has been seen),
    // so it lapses after 90 s, on a pause, and when a newer play supersedes
    // it: a refused play used to leave a `canplay` listener on the element
    // indefinitely, and any later load, even hours on, would start the audio.
    _playGen: 0,
    _tryPlay(source) {
        const gen = ++this._playGen;
        const pauseSeq = this._pauseSeq;
        const at = Date.now();
        this.audio.play().catch(err => {
            this._logPlayRejection(source, err);
            this.audio.addEventListener('canplay', () => {
                if (gen !== this._playGen || pauseSeq !== this._pauseSeq || Date.now() - at > 90000) {
                    this._logPlayRejection(source + '@canplay-lapsed', { name: 'lapsed' });
                    return;
                }
                this.audio.play().catch(e2 => this._logPlayRejection(source + '@canplay', e2));
            }, { once: true });
        });
    },

    // iOS Safari can permanently abandon a stream after its ~1 s Range-stall
    // budget expires (pCloud-backed Ranges via the shim regularly exceed it).
    // Reload the same src and restore playhead; cap at 3 attempts so a
    // genuinely broken stream doesn't infinite-loop.
    _recoverFromAudioError() {
        const err = this.audio.error;
        const code = err?.code;
        console.error('Audio error', { code, message: err?.message });
        // Ship the audio event tail to the server for after-the-fact analysis.
        try { App?.shipCrashLog?.(`audio-error-${code ?? 'x'}`); } catch {}
        // iOS/WebKit reports a network failure or first-byte timeout BEFORE
        // metadata as MEDIA_ERR_SRC_NOT_SUPPORTED (4), not MEDIA_ERR_NETWORK
        // — at readyState 0 it can't tell "server never answered" from "bad
        // codec" (crash-log analysis 2026-08-23: ~40s TTFB on a fresh book
        // -> error 4 -> dead player). Treat that as recoverable too; a
        // genuinely unsupported file just burns the 3 attempts.
        const recoverable = code === 2 /* MEDIA_ERR_NETWORK */ || code === 3 /* MEDIA_ERR_DECODE */
            || (code === 4 /* MEDIA_ERR_SRC_NOT_SUPPORTED */ && this.audio.readyState === 0);
        if (!recoverable || !this.audio.src) return;
        if (this._audioRecoveryAttempts >= 3) {
            console.warn('Audio recovery budget exhausted; tap play to retry');
            return;
        }
        this._audioRecoveryAttempts++;
        const attempt = this._audioRecoveryAttempts;
        const delay = 250 * Math.pow(2, attempt - 1); // 250, 500, 1000 ms
        const savedTime = this.audio.currentTime || 0;
        const wasPlaying = this.isPlaying;
        console.warn(`Recovering audio (attempt ${attempt}/3, resume at ${savedTime.toFixed(1)}s)`);
        setTimeout(async () => {
            try {
                if (this._otherSource(this.currentTrackIndex) && await this._changeSource()) {
                    this.loadTime((this.session.audioTracks[this.currentTrackIndex].startOffset || 0) + savedTime, 'error-recover', { keepPaused: !wasPlaying });
                    return;
                }
                this.audio.addEventListener('loadedmetadata', () => {
                    try { this._logSeekCall('error-recover', savedTime); this.audio.currentTime = savedTime; } catch {}
                    if (wasPlaying) this._tryPlay('error-recover');
                }, { once: true });
                this.audio.load();
            } catch (e) {
                console.error('Audio recovery failed', e);
            }
        }, delay);
    },

    setSkipDuration(seconds) {
        this.skipDuration = seconds;
        localStorage.setItem('pholia_skip', seconds);
        this.updateSkipLabels();
    },

    updateSkipLabels() {
        const label = this.skipDuration >= 60 ? Math.round(this.skipDuration / 60) + 'm' : this.skipDuration + '';
        const rwText = document.getElementById('fs-rewind-text');
        const fwText = document.getElementById('fs-forward-text');
        if (rwText) rwText.textContent = label;
        if (fwText) fwText.textContent = label;
    },

    // sessionP: a /play request the caller already fired (quickPlay starts
    // it at the tap, in parallel with the item fetch) — saves a round trip.
    // opts.fast: the next episode of a queue, started when the last one
    // ended, possibly with the phone locked (_startItemFast).
    async startItem(item, startTime = null, sessionP = null, opts = {}) {
        if (opts.fast) return this._startItemFast(item, startTime || 0);
        if (this.session) await this.closeCurrentSession();
        if (this._autoCacheController) { this._autoCacheController.abort(); this._autoCacheController = null; }
        this._audioRecoveryAttempts = 0;

        this.item = item;
        // "End of episode" means nothing to a book: left set, the moon stayed
        // lit with "Episode" beside it for as long as the book played.
        if (!item.episodeId && this.sleepEndOfEpisode) this.clearSleep();
        this.chapters = item.media?.chapters || [];
        this.tracks = item.media?.audioFiles || [];
        this._prewarmedFromTrackIndex = -1;
        this._setAnalysisFor(item);

        // Fetch progress alongside the session (not after it) so a resume
        // adds no extra await between the tap and play() — iOS lets the user
        // activation lapse if that gap grows.
        // A podcast episode (App._episodeItem) is a one-file item carrying
        // its episodeId: its progress, session and local position are the
        // episode's own, under the show's item id.
        const ep = item.episodeId || null;
        const local = startTime === null ? this._localPos(ep ? `${item.id}:${ep}` : item.id) : null;
        const progressP = (startTime === null) ? ABS.getProgress(ep ? `${item.id}/${ep}` : item.id).catch(() => null) : Promise.resolve(null);
        const tSession = Date.now();
        try {
            this.session = await (sessionP || ABS.startSession(item.id, ep));
        } catch (e) {
            console.warn('Could not start session', e);
            this.session = null;
        }
        this._logMark('session', Date.now() - tSession);
        // A podcast episode's chapters can arrive with the session: the shim
        // looks them up the first time an episode is played. Only when the
        // item carried none, so a book's chapters are never replaced.
        if (!this.chapters.length && this.session?.chapters?.length) this.chapters = this.session.chapters;

        if (startTime === null) {
            let serverTime = null, serverAt = 0;
            if (this.session?.currentTime) serverTime = this.session.currentTime;
            const progress = await progressP;
            if (progress) {
                serverAt = progress.lastUpdate || 0;
                if (serverTime === null && !progress.isFinished) serverTime = progress.currentTime || 0;
            }
            startTime = serverTime;
            // Newer local position than the server's last write: a sync
            // didn't land. 2 s covers clock skew between phone and server.
            if (local && local.at > serverAt + 2000) startTime = local.t;
        }
        startTime = startTime || 0;
        // opts.exact: a start the listener picked on the episode page (a
        // chapter, a transcript line), which the intro skip must not move.
        if (ep && !opts.exact) startTime = this._introTarget(startTime);
        // Awaited only where it matters, so the tap keeps its short way to
        // play() on every other server.
        if (this._otherSource(0)) await this._findSaved();

        this.loadTime(startTime);
        this.startSync();
        this.updateMediaSession();
        this.updateUI();

        document.getElementById('player-bar').classList.remove('hidden');
        document.getElementById('main-screen').classList.add('player-active');

        this._startAutoCache();
    },

    // The next episode of a queue (App.onEpisodeFinished), started the
    // moment the last one ends. The phone is often locked by then, and iOS
    // gives a backgrounded page little time once its audio stops, so the
    // new file goes into the element FIRST, at a start known without the
    // network (the queue's progress, this phone's last position, the intro
    // skip), and the session round trips (close the old, open the new) run
    // after playback has started. The session's contentUrl is the same
    // /api/items/:id/file/:ino the element is already playing, so attaching
    // it later changes nothing about the media load. The book track
    // boundary (onTrackEnded) works the same way.
    async _startItemFast(item, startTime) {
        const old = this.session;
        const oldTime = this.getGlobalTime(), oldDur = this.getTotalDuration();
        const oldListened = this._takeListened();
        this.stopSync();
        this.session = null;
        if (this._autoCacheController) { this._autoCacheController.abort(); this._autoCacheController = null; }
        this._audioRecoveryAttempts = 0;
        this.item = item;
        this.chapters = item.media?.chapters || [];
        this.tracks = item.media?.audioFiles || [];
        this._prewarmedFromTrackIndex = -1;
        this._lastTickGt = null;
        this._setAnalysisFor(item);
        const local = this._localPos(`${item.id}:${item.episodeId}`);
        let t = startTime;
        if (local && local.t > t) t = local.t;
        t = this._introTarget(t);
        const pre = this._prePinned;
        const url = this.tracks[0]?.ino ? ABS.trackUrl(item.id, this.tracks[0].ino) : null;
        await this.loadTime(t, 'auto-next', { pinned: !!url && pre?.url === url && Date.now() - pre.at < 300000 });
        this.updateMediaSession();
        this.updateUI();
        if (old) ABS.closeSession(old.id, oldTime, oldDur, oldListened).catch(() => {});
        try {
            const s = await ABS.startSession(item.id, item.episodeId);
            if (this.item !== item) { if (s?.id) ABS.closeSession(s.id, 0, 0, 0).catch(() => {}); return; }
            this.session = s;
            if (this._otherSource(0)) await this._findSaved();
            if (!this.chapters.length && s?.chapters?.length) this.chapters = s.chapters;
            // The server knew a later position (another device): go there,
            // if this one has barely started.
            const resume = s?.currentTime || 0;
            const now = this.getGlobalTime();
            if (resume > t + 10 && now < t + 20) this.loadTime(this._introTarget(resume), 'auto-next-resume');
        } catch (e) {
            console.warn('Could not start session', e);
        }
        this.startSync();
        this._startAutoCache();
    },

    // ── Intro / outro skipping (a show's media.skip, App._skipFor) ──
    // Chapters: skip whole chapters at the start or the end, as long as at
    // least one is left. Seconds: a fixed stretch, as long as a minute of
    // the episode is left. An episode without the chapters asked for is
    // played as it is.
    _skipPoints() {
        if (!this.item?.episodeId) return null;
        const s = App?._skipFor?.(this.item);
        if (!s) return null;
        const dur = this.getTotalDuration();
        const ch = this.chapters || [];
        let start = 0, end = 0;
        if (s.startChapters && ch.length > s.startChapters) start = ch[s.startChapters].start || 0;
        else if (s.startSeconds && (!dur || dur > s.startSeconds + 60)) start = s.startSeconds;
        if (s.endChapters && ch.length > s.endChapters) end = ch[ch.length - s.endChapters].start || 0;
        else if (s.endSeconds && dur > s.endSeconds + 60) end = dur - s.endSeconds;
        if (end && end <= start) end = 0;
        return { start, end };
    },

    // Where to start: past the intro, when starting before its end (a new
    // episode, a replay, or a resume inside the intro).
    _introTarget(t) {
        const p = this._skipPoints();
        if (p?.start && t < p.start) {
            this._logSeekCall('intro-skip', p.start);
            this._skipLanded = p.start;
            return p.start;
        }
        return t;
    },

    // Called on every timeupdate (also with the phone locked). Fires when
    // playback runs into the outro: not when a seek lands past it (a jump
    // of more than 10 s between ticks), so you can still go back and hear
    // it on purpose.
    _checkOutro() {
        if (!this.item?.episodeId || this.audio.paused) { this._lastTickGt = null; return; }
        const gt = this.getGlobalTime();
        const prev = this._lastTickGt;
        this._lastTickGt = gt;
        if (prev == null || gt - prev > 10 || gt < prev) {
            // A jump that lands inside an ad was chosen (a seek back into
            // it): that ad is left to play, with the button.
            if (prev != null) this._skipLanded = null;
            if (prev != null) this._adChosen = this._adPlan()?.auto.find(a => gt >= a.start && gt < a.end) || null;
            return;
        }
        if (this._checkAds(prev, gt)) return;
        const end = this._skipPoints()?.end;
        if (end && prev < end && gt >= end) this._skipOutro();
    },

    // ── Ad skipping (ABS_shim's episode analysis, media.analysis) ──
    // The shim lists the ad ranges of the file it serves now (an analysis
    // made on wharf from that very file; `analysis` is null for any other
    // stitch). The show's skip.ads picks what goes by itself: 'inserted'
    // (the default) the inserted ads found with confidence >= 0.8, 'all'
    // every range of confidence >= 0.5, 'off' none. Every range not skipped
    // by itself offers a "Skip ad" button while it plays. A downloaded copy
    // of another size is another stitch: nothing is skipped there
    // (App._analysisFor), as before the analysis existed.
    _analysis: null,
    _pillAd: null,
    _adChosen: null,    // an auto ad the listener seeked into on purpose
    _adLate: false,     // the ad list arrived after playback had started
    _skipLanded: null,  // where an automatic skip (intro or ad) last put us
    // A short stretch between two things that are skipped is the lead-in to
    // the second ("before we go any further, we've got news of a big sale",
    // 18 s between the pre-roll and the Club Fish promo in every Fish
    // episode), so it goes too. Generous in a show's opening, where that is
    // what it nearly always is; short later on, where it could be the show.
    AD_GAP_OPENING_S: 30,
    AD_GAP_S: 8,
    AD_OPENING_S: 300,
    _adAfter(auto, t) {
        const gap = t < this.AD_OPENING_S ? this.AD_GAP_OPENING_S : this.AD_GAP_S;
        return auto.find(a => a !== this._adChosen && a.start <= t + gap && t < a.end - 0.5) || null;
    },
    _setAnalysisFor(item) {
        this._analysis = null;
        this._adChosen = null;
        this._adLate = false;
        this._skipLanded = null;
        this._paintAdPill(null);
        const a = item?.episodeId ? item.media?.analysis : null;
        if (!a?.ads?.length) return;
        // The size check behind _analysisFor reads Cache Storage, which can
        // take seconds while an episode streams, and "Play without ads"
        // hands the player its analysis after playback began. Either way
        // the first second, where a pre-roll is "entered", has passed by
        // the time the list is here: _adLate lets the next tick skip the
        // ad it is inside (2026-11-09: the pre-roll played with only the
        // button showing).
        Promise.resolve(App?._analysisFor ? App._analysisFor(item, a) : a)
            .then(ok => { if (this.item === item) { this._analysis = ok || null; this._adLate = !!ok; this.updateUI(); } })
            .catch(() => {});
    },
    _adPlan() {
        const a = this._analysis;
        if (!a?.ads?.length || !this.item?.episodeId) return null;
        const mode = App?._skipFor?.(this.item)?.ads || 'inserted';
        const auto = [], offer = [];
        for (const ad of a.ads) {
            if (!(ad.end > ad.start)) continue;
            const c = ad.confidence ?? 0;
            const byItself = mode === 'all' ? c >= 0.5 : mode === 'inserted' ? ad.kind === 'inserted' && c >= 0.8 : false;
            (byItself ? auto : offer).push(ad);
        }
        return { auto, offer };
    },
    // Called from _checkOutro on a normal tick (playing, no jump). Entering
    // an ad means crossing its start, like the outro; a pre-roll at 0 is
    // "entered" by the first second of playback. Seeking into one on purpose
    // (a jump) is left alone, and gets the button instead.
    _checkAds(prev, gt) {
        const plan = this._adPlan();
        const late = this._adLate;
        this._adLate = false;
        if (!plan?.auto.length) return false;
        for (const ad of plan.auto) {
            if (ad === this._adChosen) continue;
            // A pre-roll counts as entered anywhere inside it (a resume
            // part-way through one, a list that arrived late); so does any
            // ad on the first tick after a late list.
            const entering = gt >= ad.start && gt < ad.end - 0.5 && (prev < ad.start || ad.start < 1.5 || late);
            // Still in the lead-in after a skip (the intro's, whose landing
            // point was chosen before the ad list was here).
            const leadIn = this._skipLanded != null && gt >= this._skipLanded && gt < ad.start
                && this._adAfter(plan.auto, this._skipLanded) === ad;
            if (!entering && !leadIn) continue;
            // A break of several, back to back or a lead-in apart: land past
            // all of them.
            let to = ad.end;
            for (let n = 0; n < 10; n++) {
                const next = this._adAfter(plan.auto, to);
                if (!next) break;
                to = next.end;
            }
            this._lastTickGt = null;
            this._paintAdPill(null);
            // Ads to the very end: the episode is over. A seek to the last
            // instant can land without an `ended`, which left it unplayed
            // and the queue standing still.
            const dur = this.getTotalDuration();
            if (dur > 60 && to >= dur - 2) { this._skipOutro(); return true; }
            this._skipLanded = to;
            this.loadTime(to, 'ad-skip', { keepPaused: true });
            return true;
        }
        return false;
    },
    _updateAdPill() {
        const plan = this._adPlan();
        if (!plan) { this._paintAdPill(null); return; }
        const gt = this.getGlobalTime();
        this._paintAdPill([...plan.offer, ...plan.auto].find(a => gt >= a.start && gt < a.end - 1) || null);
    },
    _paintAdPill(ad) {
        let el = document.getElementById('ad-skip-pill');
        if (!ad) {
            this._pillAd = null;
            if (el && !el.hidden) el.hidden = true;
            return;
        }
        if (!el) {
            el = document.createElement('button');
            el.id = 'ad-skip-pill';
            el.className = 'ad-skip-pill';
            el.type = 'button';
            el.hidden = true;
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                const a = this._pillAd;
                if (!a) return;
                this._paintAdPill(null);
                this.loadTime(a.end, 'ad-skip-tap', { keepPaused: true });
            });
            document.body.appendChild(el);
        }
        if (this._pillAd !== ad) {
            this._pillAd = ad;
            el.textContent = ad.label ? `Skip ad · ${ad.label}` : 'Skip ad';
        }
        if (el.hidden) el.hidden = false;
    },

    // The outro counts as the end: marked played, the copy tidied and the
    // next episode of the queue started, exactly as at the real end. With
    // nothing to go on to, playback stops here.
    _skipOutro() {
        const item = this.item;
        this._lastTickGt = null;
        this._logSeekCall('outro-skip', this.getGlobalTime());
        const dur = this.getTotalDuration();
        if (!App?._nextQueued?.(item)) {
            // Nothing to go on to: stop AT THE END, not where the outro
            // starts, so every later sync (a pause, the app going to the
            // background) reports it played too. A sessionless sync sends
            // isFinished:false, and the shim only overrides that within the
            // show's "played" window of the end. Not Player.pause(), whose
            // sync would race the one below.
            this.audio.pause();
            if (dur > 1) this.audio.currentTime = dur - 1;
        }
        this._saveLocalPos(true);
        ABS.updateProgress(`${item.id}/${item.episodeId}`, { isFinished: true, progress: 1, currentTime: dur, duration: dur })
            .catch(() => App?._queueEpisodeFinished?.(item));
        App?.onEpisodeFinished?.(item);
    },

    // True when the audio element is actively playing but doesn't have much
    // buffered ahead. We use this to pause the cache fetch and yield bandwidth.
    _audioBufferShallow() {
        if (!this.audio || this.audio.paused) return false;
        if (this.audio.readyState < 3) return true; // < HAVE_FUTURE_DATA
        try {
            const b = this.audio.buffered;
            if (b.length === 0) return true;
            const ahead = b.end(b.length - 1) - this.audio.currentTime;
            return ahead < 30; // less than 30s buffered ahead
        } catch { return false; }
    },

    // Cache a track in 10 MB chunks (via Offline._streamFetchToCache).
    // Between chunks, yield to the audio element when its buffer is shallow
    // so the cache doesn't compete with playback. Aborts cleanly on item change.
    async _streamToCache(cache, url, key, signal, itemId, trackIndex) {
        // Compute the playback time at which this track starts in the global
        // book timeline. Used below to translate a chunk's byte offset into
        // an approximate playback time so the sliding 1-hour cache window
        // works inside a single (long) track too.
        const tracks = this.item?.media?.audioFiles || [];
        let trackStart = 0;
        for (let j = 0; j < trackIndex; j++) trackStart += tracks[j]?.duration || 0;
        const trackDuration = tracks[trackIndex]?.duration || 0;
        const TARGET_AHEAD = 3600;

        const KEEP_BEHIND = 1800; // 30 min
        await Offline._streamFetchToCache(cache, url, key,
            async (received, total) => {
                document.dispatchEvent(new CustomEvent('cacheprogress', {
                    detail: { itemId, trackIndex, received, total, done: false },
                }));
                // Sliding-window eviction: drop chunks of this track whose
                // playback time is more than KEEP_BEHIND seconds behind the
                // current playhead. Skip if the entry was explicitly downloaded.
                try {
                    const metaK = Offline.chunkMetaKey(key);
                    const metaRes = await cache.match(metaK);
                    if (!metaRes) return;
                    const m = await metaRes.json();
                    if (m.sticky) return;
                    const cutoff = this.getGlobalTime() - KEEP_BEHIND;
                    if (cutoff <= trackStart) return;
                    let evictedAny = false;
                    for (let ci = 0; ci < m.numChunks; ci++) {
                        // Pin head + tail — codec/duration probes depend on them.
                        if (ci === 0 || ci === m.numChunks - 1) continue;
                        const chunkEndByte = Math.min((ci + 1) * m.chunkSize - 1, m.totalSize - 1);
                        const chunkEndTime = trackStart + (chunkEndByte / m.totalSize) * trackDuration;
                        if (chunkEndTime < cutoff) {
                            if (await cache.delete(Offline.chunkKey(key, ci))) evictedAny = true;
                        }
                    }
                    // After eviction the entry is no longer complete — drop
                    // the sentinel so the SW stops intercepting (would force
                    // a fetch fall-through inside the SW for every Range).
                    if (evictedAny) {
                        if (await cache.delete(Offline.completeKey(key))) {
                            Offline.notifySwCacheChanged();
                        }
                    }
                } catch {}
            },
            {
                priority: 'low',
                // Skip chunks more than 30 min behind the current playhead —
                // we only want to cache around where the listener is, not
                // from the start of the book.
                shouldCache: (byteOffset, totalSize) => {
                    // Always cache the head and tail of every track. The head
                    // (chunk 0) carries the codec/container metadata that the
                    // audio element probes on every play start; the tail
                    // (last chunk) often answers the duration probe. Without
                    // these pinned, both probes leak to network even when the
                    // playhead-area chunks are present.
                    if (byteOffset === 0) return true;
                    if (totalSize > 0 && byteOffset + Offline.CHUNK_SIZE >= totalSize) return true;
                    if (totalSize <= 0 || trackDuration <= 0) return true;
                    const chunkTime = trackStart + (byteOffset / totalSize) * trackDuration;
                    return chunkTime >= this.getGlobalTime() - 1800;
                },
                beforeChunk: async (byteOffset, totalSize) => {
                    if (signal.aborted) throw new Error('aborted');
                    if (localStorage.getItem('pholia_auto_cache') !== 'true') {
                        throw new Error('disabled');
                    }
                    // Sliding window: estimate the playback time of this
                    // chunk's start. If it's more than 1 hour past the
                    // current playhead, sleep until playback catches up.
                    if (totalSize > 0 && trackDuration > 0) {
                        const chunkTime = trackStart + (byteOffset / totalSize) * trackDuration;
                        while (chunkTime > this.getGlobalTime() + TARGET_AHEAD) {
                            await new Promise(r => setTimeout(r, 5000));
                            if (signal.aborted) throw new Error('aborted');
                            if (localStorage.getItem('pholia_auto_cache') !== 'true') {
                                throw new Error('disabled');
                            }
                        }
                    }
                    while (this._audioBufferShallow()) {
                        await new Promise(r => setTimeout(r, 400));
                        if (signal.aborted) throw new Error('aborted');
                    }
                },
            });
        document.dispatchEvent(new CustomEvent('cacheprogress', {
            detail: { itemId, trackIndex, received: 1, total: 1, done: true },
        }));
    },

    // Opportunistically cache audio tracks ahead of the current position so a
    // network blip mid-listen doesn't kill playback. Bandwidth target: roughly
    // one hour ahead. Toggled by the 'pholia_auto_cache' setting.
    async _startAutoCache() {
        if (localStorage.getItem('pholia_auto_cache') !== 'true') return;
        const tracks = this.item?.media?.audioFiles || [];
        if (!tracks.length) return;

        // Abort any loop already running — without this, startItem's
        // loadTime() can trigger _restartAutoCache and then startItem's own
        // _startAutoCache overwrites the controller, leaving the first loop
        // running forever with no way to abort it.
        if (this._autoCacheController) {
            this._autoCacheController.abort();
            this._autoCacheController = null;
        }

        const controller = new AbortController();
        this._autoCacheController = controller;
        const signal = controller.signal;

        // Yield 5s so the initial buffer for the playing track wins the bandwidth.
        await new Promise(r => setTimeout(r, 5000));
        if (signal.aborted) return;

        const TARGET_AHEAD_SEC = 3600; // 1 hour
        const cache = await caches.open(Offline.AUDIO_CACHE);
        const itemId = this.item.id;

        // Save metadata + cover up front so partial sliding-window caches
        // persist across PWA restarts and appear in Settings → Cached with
        // their actual size. Was previously only done after the for loop,
        // which never finishes during a typical play session.
        try {
            const coverUrl = ABS.coverUrl(itemId);
            const coverKey = Offline.keyFor(coverUrl);
            if (!(await cache.match(coverKey))) {
                const coverRes = await ABS.fetch(coverUrl, { credentials: 'omit', signal });
                if (coverRes.ok) await cache.put(coverKey, coverRes);
            }
            await Offline.saveMeta(this.item);
        } catch {}

        const KEEP_BEHIND_SEC = 1800; // mirror the per-chunk shouldCache cutoff
        let elapsed = 0;
        for (let i = 0; i < tracks.length; i++) {
            const trackEnd = elapsed + (tracks[i].duration || 0);
            const currentTime = this.getGlobalTime();
            const url = ABS.trackUrl(itemId, tracks[i].ino);
            const key = Offline.keyFor(url);

            if (signal.aborted) return;
            // Skip tracks ending more than 30 min before the playhead — the
            // shouldCache filter would skip every chunk anyway. Tracks that
            // end within the behind-window still get processed so their
            // chunks within [playhead-30min, trackEnd] are cached.
            if (trackEnd <= currentTime - KEEP_BEHIND_SEC) { elapsed = trackEnd; continue; }
            // Stop once we have ~1 hour cached ahead of the listener. For
            // single-file books this still lets the whole file cache (since
            // 1 hour of book is well past the start).
            if (elapsed - currentTime >= TARGET_AHEAD_SEC) break;

            try {
                await this._streamToCache(cache, url, key, signal, itemId, i);
            } catch {
                return; // network/abort — bail out, will retry next play
            }
            elapsed = trackEnd;
        }
    },

    // The address track i of the session plays from. For ABS_shim and stock
    // it is the session's contentUrl, which is the file's own address and so
    // also the key a saved copy is under. Two kinds of server differ
    // (_otherSource), and there a file saved whole plays from its own
    // address, which the worker answers, and anything else from the server's
    // address for the session's track:
    //   - Fliks names that one itself and has nothing at the file's address;
    //   - where the token lasts an hour (ABS.renews), a ten-hour file would
    //     be refused part-way through on contentUrl?token=. The session's
    //     track address needs no token and outlives it (stock and Silo).
    _playUrl(i) {
        const t = this.session.audioTracks[i];
        const own = t.contentUrl.startsWith('http') ? t.contentUrl : `${ABS.serverUrl}${t.contentUrl}?token=${ABS.token}`;
        const file = this._otherSource(i);
        if (!file) return own;
        const key = Offline.keyFor(file), now = this.audio.src;
        // Already on it: only its token may have changed since, which is no
        // reason to load it again at every seek.
        if (this._savedFiles.has(key)) return now && Offline.keyFor(now) === key ? now : file;
        if (!ABS.renews || key !== Offline.keyFor(own)) return own;
        return this._noSessionTracks === this.session.id ? own
            : `${ABS.serverUrl}/public/session/${this.session.id}/track/${t.index ?? i + 1}`;
    },
    // The file's own address, if this server is one of those two; else null.
    _otherSource(i) {
        const t = this.session?.audioTracks?.[i], ino = this.tracks[i]?.ino;
        if (!t || !ino || this.tracks.length !== this.session.audioTracks.length) return null;
        const file = ABS.trackUrl(this.item.id, ino);
        return ABS.renews || t.contentUrl.includes('/public/session/') ? file : null;
    },
    // Which of the loaded item's files are saved whole, asked before the
    // first load and after a failed one; _playUrl has to answer at once.
    _savedFiles: new Set(),
    _noSessionTracks: null,
    async _findSaved() {
        const files = (this.session?.audioTracks || []).map((_, i) => this._otherSource(i)).filter(Boolean);
        this._savedFiles = new Set();
        if (!files.length) return;
        const found = await Promise.all(files.map(f => Offline.isFileSaved(f).catch(() => false)));
        this._savedFiles = new Set(files.filter((_, i) => found[i]).map(f => Offline.keyFor(f)));
    },
    // The element failed on a server where a track has two addresses: true
    // when there is another one to go on with.
    async _changeSource() {
        const i = this.currentTrackIndex;
        if (!this._otherSource(i)) return false;
        const was = this.audio.src, item = this.item;
        const { pathname } = new URL(was);
        await this._findSaved();
        if (this.item !== item || this.audio.src !== was) return false;
        // What just failed isn't tried again: a saved copy the worker didn't
        // answer with, or a session the server has closed since.
        if (pathname.includes('/public/session/')) this._noSessionTracks = this.session.id;
        else this._savedFiles.delete(Offline.keyFor(was));
        if (ABS.renews) await ABS.renew();
        return this.audio.src === was && this._playUrl(i) !== was;
    },

    // opts.keepPaused: this seek must not start playback that is stopped.
    // It is the CALLER's choice and not simply "don't play when paused",
    // because play() delegates its auto-rewind and its errored-element
    // revival to loadTime and the element is paused in both of those — that
    // is the lock-screen resume, and it must keep playing.
    async loadTime(globalTime, source = 'loadTime', opts = {}) {
        this._logSeekCall(source, globalTime);
        // A newer seek supersedes the one being watched (_armSeekWatch).
        const seekSeq = ++this._seekSeq;
        this._disarmSeekWatch();
        this._pausedAt = 0;
        const prevTime = this.getGlobalTime();
        let url, offset = 0;
        if (this.session && this.session.audioTracks?.length) {
            const tracks = this.session.audioTracks;
            let track = tracks[0];
            offset = globalTime;
            let matched = false;
            for (let i = 0; i < tracks.length; i++) {
                if (globalTime >= tracks[i].startOffset && globalTime < tracks[i].startOffset + tracks[i].duration) {
                    track = tracks[i]; offset = globalTime - tracks[i].startOffset;
                    this.currentTrackIndex = i; matched = true; break;
                }
            }
            if (!matched) {
                // Target at/past the book end (skip() clamps to total
                // duration, which the strict < above never matches). Without
                // this, the tracks[0] default loads the FIRST track with a
                // whole-book offset and currentTrackIndex goes stale.
                const last = tracks.length - 1;
                track = tracks[last];
                this.currentTrackIndex = last;
                // A track of unknown length (0: a feed with no duration whose
                // probe hasn't run) is open-ended, or every seek landed at 0.
                offset = track.duration > 0
                    ? Math.max(0, Math.min(globalTime - track.startOffset, track.duration - 0.1))
                    : Math.max(0, globalTime - track.startOffset);
            }
            url = this._playUrl(this.currentTrackIndex);
        } else if (this.tracks.length) {
            let elapsed = 0;
            for (let i = 0; i < this.tracks.length; i++) {
                if (globalTime < elapsed + this.tracks[i].duration) {
                    this.currentTrackIndex = i;
                    url = ABS.trackUrl(this.item.id, this.tracks[i].ino);
                    offset = globalTime - elapsed; break;
                }
                elapsed += this.tracks[i].duration;
            }
            if (!url) {
                // Same past-the-end case as the session branch above.
                const last = this.tracks.length - 1;
                this.currentTrackIndex = last;
                url = ABS.trackUrl(this.item.id, this.tracks[last].ino);
                offset = this.tracks[last].duration > 0 ? Math.max(0, this.tracks[last].duration - 0.1) : Math.max(0, globalTime - elapsed);
            }
        }
        if (!url) return;
        // Sampled before the silent seek below can pause the element.
        const wasPaused = this.audio.paused;
        // ...and whether that pause is only an earlier silent seek's, still
        // waiting to resume (a second skip tapped quickly while playing).
        const silentHeld = this._silentSeek;
        // Re-assign src even when unchanged if the element is in an error
        // state — an errored element ignores play()/currentTime entirely and
        // only re-running the load algorithm clears it (iOS: error 4 after a
        // load timeout left the player dead until the PWA was killed).
        const srcChanged = this.audio.src !== url || !!this.audio.error;
        if (srcChanged) {
            // Let the SW pin how it will answer this file before the media
            // load begins (all from the worker or none — see sw.js modeFor).
            // opts.pinned: the caller pinned it already (a queue's next
            // episode, 30 s before the last one ended).
            if (!opts.pinned) await App?.pinMediaMode?.(url);
            this.audio.src = url;
            // Another file: where the last one stood says nothing about this
            // one. Left in place, an episode started while something else
            // played looked like a jump back into its pre-roll "on purpose",
            // so the ad stayed and only the button showed (Fish, 2026-12-28).
            // Here and not in startItem: the old sound ticks on until now.
            this._lastTickGt = null;
        }
        // iOS completes a seek on a PLAYING element in two stages — a quick
        // approximate one that starts sound, then the precise one that snaps
        // back — so the second after a rewind is heard twice (crash-log tail
        // 2026-09-01: seeked at 3209.05, playing at 3209.13, then playing
        // again at 3209.04 with no second seeking). Seek silently instead:
        // pause, set the time, resume once seeked fires.
        // ...but NOT while the page is hidden. Pausing a media element that iOS
        // has backgrounded puts the decoder to sleep, and the resume is then
        // accepted without producing sound: crash tails 2026-09-18 02:32 and
        // 03:21 both show seeked -> playing -> paused:false with currentTime
        // frozen for 14-23 s, moving only when the app came to the foreground.
        // That is why the lock-screen skip buttons "did nothing" — the seek
        // landed (1761.14 -> 1751.14, exactly the 10 s) and the audio died.
        // Hearing a syllable twice beats going silent until you unlock.
        //
        // Safe against the resume path that was reverted three times in
        // 2026-09-07: this branch requires the element to be ALREADY PLAYING,
        // so a resume-from-pause never reaches it.
        const silent = !srcChanged && !this.audio.paused && !document.hidden;
        if (silent) {
            this._silentSeek = true;
            this.audio.pause();
        }
        this.audio.currentTime = offset;
        if (silent) {
            let resumed = false;
            const gen = this._silentGen;
            const resume = () => {
                if (resumed) return;
                resumed = true;
                this.audio.removeEventListener('seeked', resume);
                // Dropped by a stuck-seek recovery, which has put a new load
                // in the element: this resume belongs to the old one.
                if (gen !== this._silentGen) return;
                this._silentSeek = false;
                this._tryPlay(source);
            };
            this.audio.addEventListener('seeked', resume);
            // Never strand a paused player if seeked doesn't come (src churn).
            setTimeout(resume, 1500);
        } else if (opts.keepPaused && wasPaused && !this.audio.error) {
            // Seek only: the user pressed skip on a stopped player, so move
            // the playhead and leave it stopped (the 30 s buttons used to
            // start playback here). _updatePositionState() below still runs,
            // so the lock screen and UI follow the new position.
        } else {
            // Play immediately; if it fails (slow connection), retry when audio is ready
            this._tryPlay(source);
        }
        // A same-src seek is watched from now. A new load starting part-way
        // in is watched too, from when it plays: WebKit seeks to `offset`
        // once the metadata is in, and that seek can stick the same way
        // (crash log 875e31d0: `seeking` at 430.72, never `seeked`, then
        // `playing` with the clock frozen there while the audio played from
        // somewhere else, most likely the start). A load at 0 has no seek.
        // A stuck-seek recovery's own reload (opts.recovery) is never
        // watched, so a recovery can't recover itself.
        if (!srcChanged) {
            this._armSeekWatch({
                kind: 'seek', seq: seekSeq, globalTime, offset, url, source,
                // What the branch above amounts to: everything plays except
                // a keepPaused seek on a stopped player. An element held
                // paused by a pending silent seek is not stopped: that
                // seek's resume plays it once a `seeked` comes.
                wantPlay: !(opts.keepPaused && wasPaused && !silentHeld),
            });
        } else if (offset > 0 && !opts.recovery) {
            this._armSeekWatch({ kind: 'load', seq: seekSeq, globalTime, offset, url, source, wantPlay: true });
        }
        // Big seek (chapter nav, scrub, jump back/forward) — restart auto-cache
        // so it re-evaluates which chunks fall in the new sliding window. The
        // existing one-shot loop iterates chunks linearly forward and never
        // revisits skipped ones, so without this, scrubbing back to an earlier
        // section never fetches its chunks.
        if (Math.abs(globalTime - prevTime) > 60) this._restartAutoCache();
        this._updatePositionState();
    },

    // ── Stuck-seek watchdog ──
    // iPhone, iOS 18.7, 2026-10-14 (crash log 907827f3): an mp3 episode
    // fully buffered (buf n:1, 1884 s), network idle, readyState 4. Seeks
    // with the same src started and never finished: `seeking` fired,
    // `seeked` never did, and currentTime stayed frozen at the target for
    // minutes while the element said it was playing and sound carried on
    // from somewhere else. The scrubber, ad skipping and progress sync all
    // read currentTime, so all three stopped. After a cold start the same
    // file seeked in 34 ms. The cause is not known; this is a net under it.
    //
    // It acts only on a seek that is demonstrably stuck, and does nothing
    // at all to one that finishes: a `seeked` (or any new load) ends the
    // watch. Watched: every same-src seek, and the seek a new load makes
    // when it starts part-way in (crash log 875e31d0, the second sighting:
    // the UI at the saved position, the audio from the start). SEEK_STUCK_MS
    // after the seek (for a load, after it starts playing) it is stuck when
    // all of these hold: no newer seek, same item and src, no element
    // error, the target lies inside audio.buffered (a slow seek into audio
    // still to be fetched is not stuck), the clock is still at the target,
    // and, if the element is still fetching, enough is buffered after the
    // target that the seek can't be waiting for those bytes (otherwise it
    // is looked at again later). Then, unless a recovery ran in the last
    // SEEK_RECOVER_COOLDOWN_MS, the load is re-run at the target. Only ever
    // while the page is visible: a deadline that passes while hidden is
    // judged once the page is next visible (_seekWatchVisible), never in
    // the background (iOS backgrounds fail differently, see loadTime). One
    // recovery per seek at most, and the recovery's reload is never
    // watched (opts.recovery).
    SEEK_STUCK_MS: 2000,
    SEEK_RECOVER_COOLDOWN_MS: 30000,
    // A seek while the element is still fetching is judged only once at
    // least this much is buffered after the target (or up to the end of
    // the file); short of that it may be waiting for the bytes in flight.
    SEEK_LOADING_MARGIN_S: 30,
    _seekSeq: 0,
    _seekWatch: null,
    _lastSeekRecoveryAt: 0,
    _pauseSeq: 0,
    _silentGen: 0,
    // kind 'seek' (a same-src seek) starts its clock now; kind 'load' (a
    // new load starting part-way in) waits for the element to play
    // (_loadWatchTrigger), which can be much later: in 875e31d0 the tap's
    // play() was refused and the user pressed play 90 s on.
    _armSeekWatch(w) {
        this._disarmSeekWatch();
        w.item = this.item;
        w.at = Date.now();
        w.pauseSeq = this._pauseSeq;
        w.timer = w.kind === 'load' ? null : setTimeout(() => this._checkSeekWatch(w), this.SEEK_STUCK_MS);
        this._seekWatch = w;
    },
    _disarmSeekWatch() {
        if (!this._seekWatch) return;
        clearTimeout(this._seekWatch.timer);
        this._seekWatch = null;
    },
    // A load's watch is armed before its own `loadstart` fires: let that
    // one through (true), and every later one ends it like any new load.
    _loadWatchStarted() {
        const w = this._seekWatch;
        if (w?.kind !== 'load' || w.loadStarted) return false;
        w.loadStarted = true;
        return true;
    },
    // `playing`, or `canplay` on an element that isn't paused: a load's
    // watch starts its clock, and the user's intent from here on is to
    // play (a pause after this counts against it, as for a seek).
    _loadWatchTrigger() {
        const w = this._seekWatch;
        if (w?.kind !== 'load' || w.timer || w.deferred) return;
        if (this.audio.paused || this.audio.readyState < 3) return;
        w.at = Date.now();
        w.pauseSeq = this._pauseSeq;
        w.wantPlay = true;
        w.timer = setTimeout(() => this._checkSeekWatch(w), this.SEEK_STUCK_MS);
    },
    // Seconds buffered after t (element time) in the range holding it,
    // Infinity when that range runs to the end of the file, -1 when t isn't
    // buffered at all.
    _bufferedAfter(t) {
        try {
            const b = this.audio.buffered, d = this.audio.duration;
            for (let i = 0; i < (b?.length || 0); i++) {
                const s = b.start(i), e = b.end(i);
                if (t < s - 0.25 || t > e + 0.25) continue;
                if (Number.isFinite(d) && d > 0 && e >= d - 0.5) return Infinity;
                return e - t;
            }
        } catch {}
        return -1;
    },
    _checkSeekWatch(w) {
        if (this._seekWatch !== w) return;
        const a = this.audio;
        const t = a.currentTime || 0;
        const logStuck = (act, why) => {
            try {
                App?._pushLog?.('audio', {
                    ev: 'seek-stuck', kind: w.kind, source: w.source, to: Number(w.globalTime.toFixed(2)), off: Number(w.offset.toFixed(2)),
                    t: Number(t.toFixed(2)), buf: this._bufferedSummary(), rdy: a.readyState, net: a.networkState,
                    seeking: !!a.seeking, paused: a.paused, ms: Date.now() - w.at, act, why,
                });
            } catch {}
        };
        // Hidden: not judged now (a hidden page is not ours to fix, see
        // loadTime), but not dropped either. The watch stays armed (a
        // `seeked`, a new load or a newer seek still end it) and is judged
        // once the page is next visible (_seekWatchVisible). Why: a
        // lock-screen resume's auto-rewind seek on a fully cached file
        // leaves the decoder asleep until the app is opened, and a seek
        // still stuck then must heal instead of staying frozen.
        if (document.hidden) {
            w.timer = null;
            if (!w.deferred) { w.deferred = true; logStuck('defer', 'hidden'); }
            return;
        }
        // A load's element paused again (the user, or it never got going):
        // back to waiting for it to play. A paused clock proves nothing.
        if (w.kind === 'load' && a.paused) { w.timer = null; w.deferred = false; return; }
        const after = this._bufferedAfter(w.offset);
        const why =
            // Moved on, or a failure of another kind (_recoverFromAudioError's).
            this.item !== w.item || a.src !== w.url ? 'moved-on'
            : a.error ? 'error'
            // A seek into audio not buffered yet waits for the network,
            // which may take longer than this.
            : after < 1 ? 'not-buffered'
            // The clock left the target: the seek finished and only its
            // event went missing. Nothing is frozen. (A stuck clock sits
            // exactly on the target; 0.5 s is what 0.5x speed covers in
            // the 2 s window.)
            : Math.abs(t - w.offset) > 0.5 ? 'clock-moved'
            // NETWORK_LOADING with the target near the end of what's
            // buffered: the seek may be waiting for the bytes in flight.
            // Fetching alone is no excuse: in 875e31d0 a request for later
            // bytes stayed open 26 s while the target sat 1000 s inside
            // the buffered range, and the seek was stuck all along.
            : a.networkState === 2 && after < this.SEEK_LOADING_MARGIN_S ? 'loading'
            : Date.now() - this._lastSeekRecoveryAt < this.SEEK_RECOVER_COOLDOWN_MS ? 'cooldown'
            : null;
        // Not proven stuck yet, nor finished: look again in a while, and
        // judge it once the fetch is done (a `seeked` still ends it).
        if (why === 'loading') {
            if (!w.waited) { w.waited = true; logStuck('wait', why); }
            w.timer = setTimeout(() => this._checkSeekWatch(w), this.SEEK_STUCK_MS);
            return;
        }
        this._seekWatch = null;
        // moved-on, error, not-buffered and clock-moved are no sign of a
        // stuck seek and stay out of the log, unless the watch was deferred
        // or waited, whose earlier line should say how it ended.
        if (!why || w.deferred || w.waited || why === 'cooldown') logStuck(why ? 'none' : 'recover', why);
        if (why) return;
        this._recoverStuckSeek(w);
    },
    // The page is visible again: judge a watch deferred while hidden, once,
    // after a short grace so a seek the foregrounded decoder finishes by
    // itself (its `seeked` ends the watch) is left alone.
    SEEK_VISIBLE_GRACE_MS: 1000,
    _seekWatchVisible() {
        const w = this._seekWatch;
        if (!w?.deferred || w.timer || document.hidden) return;
        w.timer = setTimeout(() => this._checkSeekWatch(w), this.SEEK_VISIBLE_GRACE_MS);
    },
    // Re-run the load at the target: clear src and assign it again, so the
    // element starts over as on a cold start, where the same file seeked
    // in 34 ms.
    async _recoverStuckSeek(w) {
        this._lastSeekRecoveryAt = Date.now();
        // Pin the worker's mode first, while the element still holds the
        // stuck load, then clear and assign in one go. Clearing first and
        // waiting for the worker (up to 8 s) would leave the element at 0
        // meanwhile, and a sync or the local position save could record 0.
        const mode = await App?.pinMediaMode?.(w.url);
        const log = (data) => {
            try { App?._pushLog?.('audio', { ev: 'seek-recover', kind: w.kind, source: w.source, to: Number(w.globalTime.toFixed(2)), ...data }); } catch {}
        };
        if (this._seekSeq !== w.seq || this.item !== w.item || this.audio.src !== w.url || document.hidden) {
            log({ act: 'abandoned', pin: mode ?? null });
            return;
        }
        // Keep the user's intent: playing unless the seek was a keepPaused
        // skip on a stopped player, or playback was paused since, by the
        // user (Player.pause) or by the system (a call, another app: the
        // element's own `pause` event stamps _pausedAt). A deferred watch
        // can be judged long after its seek, so both matter.
        const pausedAt = this._pausedAt;
        const play = w.wantPlay && this._pauseSeq === w.pauseSeq && !(pausedAt > w.at);
        log({ act: 'reload', play, pin: mode ?? null });
        // A silent seek (loadTime) still waiting for this seek's `seeked`,
        // or its 1500 ms fallback, must not act on the load that replaces
        // it. Dropped here, with nothing awaited between this and the new
        // src, and not before the checks above: an abandoned recovery
        // leaves the silent seek to finish as it would have.
        this._silentGen++;
        this._silentSeek = false;
        if (!play && !this.audio.paused) this.audio.pause();
        try { this.audio.removeAttribute('src'); this.audio.load(); } catch {}
        this.loadTime(w.globalTime, 'seek-recover', { pinned: true, keepPaused: !play, recovery: true });
        if (!play) {
            // A pause pressed while a silent seek held the element paused
            // fired no `pause` event, so the button may still say playing.
            if (this.isPlaying) this.setPlaying(false);
            // And that pause is still one to rewind after, from when it
            // happened if the element said (loadTime cleared it).
            if (w.wantPlay) this._pausedAt = pausedAt > w.at ? pausedAt : Date.now();
        }
        // Ship the tail once the reload has had time to play or not, so the
        // next look at crash_logs says whether this worked on the phone.
        setTimeout(() => { try { App?.shipCrashLog?.('seek-stuck'); } catch {} }, 5000);
    },

    _restartAutoCache() {
        if (localStorage.getItem('pholia_auto_cache') !== 'true') return;
        if (this._autoCacheController) {
            this._autoCacheController.abort();
            this._autoCacheController = null;
        }
        this._startAutoCache();
    },

    getGlobalTime() {
        if (this.session?.audioTracks?.length) {
            const track = this.session.audioTracks[this.currentTrackIndex];
            return (track?.startOffset || 0) + this.audio.currentTime;
        }
        let elapsed = 0;
        for (let i = 0; i < this.currentTrackIndex; i++) elapsed += this.tracks[i].duration;
        return elapsed + this.audio.currentTime;
    },

    getTotalDuration() {
        const known = this.session?.duration || this.item?.media?.duration || this.tracks.reduce((s, t) => s + t.duration, 0);
        const own = Number.isFinite(this.audio?.duration) && this.audio.duration > 0 ? this.audio.duration : 0;
        // An episode is one file, and the file knows its length better
        // than the feed: LINUX Unplugged's feed says 1:20:33 for 1:14:00 of
        // audio, and hosts that stitch ads in serve every listener a
        // different length. The progress bar, "left", the outro skip and
        // the "played with N left" rule (synced as `duration`) all follow
        // the file once it has loaded. Books keep their track sum: their
        // element only ever holds one part.
        if (this.item?.episodeId && own && Math.abs(own - known) > 2) return own;
        // Last resort: the element's own duration. A podcast feed that gives
        // no itunes:duration leaves the session's at 0 until the file loads.
        return known || own;
    },

    getCurrentChapter() {
        const time = this.getGlobalTime();
        for (let i = this.chapters.length - 1; i >= 0; i--) {
            if (time >= this.chapters[i].start) { this.currentChapterIndex = i; return this.chapters[i]; }
        }
        return this.chapters[0] || null;
    },

    // Get current chapter progress (0-100) and time within chapter.
    // Books without chapter metadata (e.g. some ABS items) fall back to
    // whole-book progress so the scrubber still works.
    getChapterProgress() {
        const gt = this.getGlobalTime();
        const ch = this.getCurrentChapter();
        if (!ch) {
            const dur = this.getTotalDuration();
            return {
                progress: dur > 0 ? (gt / dur) * 100 : 0,
                elapsed: gt,
                remaining: Math.max(0, dur - gt),
                duration: dur,
            };
        }
        const chDur = ch.end - ch.start;
        const chElapsed = gt - ch.start;
        return {
            progress: chDur > 0 ? (chElapsed / chDur) * 100 : 0,
            elapsed: chElapsed,
            remaining: chDur - chElapsed,
            duration: chDur,
        };
    },

    // What the scrubbers (mini, fullscreen, lock screen) span: the chapter
    // playing, or the whole book/episode. A setting per device, separate for
    // books and episodes (2026-11-23: Amy found per-chapter bars on podcasts
    // confusing, where chapters are often a few minutes long).
    barScope() {
        return this.barSetting(this.item?.episodeId ? 'episode' : 'book');
    },
    // Unset, an episode's bar spans all of it (Lamplight, 2026-12-24): that is
    // where its ads can be seen coming, and an ad is usually a chapter of its
    // own, so a per-chapter bar hardly ever shows one. A book's is the chapter.
    barSetting(kind) {
        const v = localStorage.getItem('pholia_bar_' + kind);
        return v === 'whole' || v === 'chapter' ? v : kind === 'episode' ? 'whole' : 'chapter';
    },
    getBarProgress() {
        if (this.barScope() === 'chapter') return this.getChapterProgress();
        const gt = this.getGlobalTime(), dur = this.getTotalDuration();
        return {
            progress: dur > 0 ? (gt / dur) * 100 : 0,
            elapsed: gt,
            remaining: Math.max(0, dur - gt),
            duration: dur,
        };
    },
    seekToBarPercent(pct) {
        if (this.barScope() === 'chapter') this.seekToChapterPercent(pct);
        else this.seekToGlobalPercent(pct);
    },
    // A tap on the bar's name: the same setting as in Settings, so it stays for
    // the next book or episode. Moves no place. Nothing to switch to without
    // chapters.
    toggleBar() {
        if (!this.chapters?.length) return;
        localStorage.setItem('pholia_bar_' + (this.item?.episodeId ? 'episode' : 'book'), this.barScope() === 'whole' ? 'chapter' : 'whole');
        this.refreshBar();
    },
    // A changed setting shows at once, not at the next differing tick.
    refreshBar() {
        this._lastUI = {};
        this.updateUI();
        this._updatePositionState();
    },

    play() {
        // An errored media element is inert — play() is a silent no-op. A
        // user tap must ALWAYS revive playback: reload the same src via
        // loadTime (which re-assigns src on error) and reset the recovery
        // budget, since a tap is fresh user intent.
        if (this.audio.error && this.item) {
            this._audioRecoveryAttempts = 0;
            this.loadTime(this.getGlobalTime(), 'revive-play');
            return;
        }
        // Back up a little after a pause, scaled by how long it lasted, so
        // the thread of the story is picked up rather than the next word.
        const rewind = this._autoRewindSeconds();
        if (rewind > 0 && this.item) {
            this.loadTime(Math.max(0, this.getGlobalTime() - rewind), 'auto-rewind');
            return;
        }
        this._tryPlay('play-btn');
        this._updatePositionState();
    },

    // Seconds to rewind on resume for the time spent paused. Off via the
    // Settings toggle; nothing for a pause under 5 s (a fumbled tap).
    _pausedAt: 0,
    _autoRewindSeconds() {
        if (localStorage.getItem('pholia_auto_rewind') === 'false') return 0;
        if (!this._pausedAt || !this.audio.paused) return 0;
        const away = (Date.now() - this._pausedAt) / 1000;
        if (away < 5) return 0;
        if (away < 60) return 3;
        if (away < 600) return 10;
        if (away < 3600) return 20;
        return 30;
    },
    pause() {
        // Counted for the stuck-seek recovery: a pause after the seek wins
        // over the intent the seek started with.
        this._pauseSeq++;
        this.audio.pause();
        this._updatePositionState();
        // A pause is the position the user will want back; don't wait for the timer.
        if (this.item) this.syncProgress();
    },
    toggle() {
        // paused is unreliable on an errored element (error can fire with
        // paused=false) — route through play()'s revive path first.
        if (this.audio.error) { this.play(); return; }
        this.audio.paused ? this.play() : this.pause();
    },

    skip(seconds, source = 'skip-btn') {
        const t = Math.max(0, Math.min(this.getGlobalTime() + seconds, this.getTotalDuration()));
        this.loadTime(t, source, { keepPaused: true });
    },

    seekToChapterPercent(pct) {
        const ch = this.getCurrentChapter();
        if (!ch) { this.seekToGlobalPercent(pct); return; }
        const chDur = ch.end - ch.start;
        this.loadTime(ch.start + (pct / 100) * chDur);
    },

    seekToGlobalPercent(pct) {
        this.loadTime((pct / 100) * this.getTotalDuration());
    },

    nextChapter() {
        if (this.currentChapterIndex < this.chapters.length - 1)
            this.loadTime(this.chapters[this.currentChapterIndex + 1].start);
    },

    prevChapter() {
        const time = this.getGlobalTime();
        const ch = this.getCurrentChapter();
        if (ch && time - ch.start > 3) this.loadTime(ch.start);
        else if (this.currentChapterIndex > 0) this.loadTime(this.chapters[this.currentChapterIndex - 1].start);
    },

    goToChapter(index) {
        if (index >= 0 && index < this.chapters.length) this.loadTime(this.chapters[index].start);
    },

    seekChapterByTap(index, fraction) {
        if (index < 0 || index >= this.chapters.length) return;
        const ch = this.chapters[index];
        // Dead zone: first 8% of the row snaps to chapter start
        const pct = fraction < 0.08 ? 0 : fraction;
        this.loadTime(ch.start + pct * (ch.end - ch.start));
    },

    setSpeed(rate) { this.audio.playbackRate = rate; localStorage.setItem('pholia_speed', rate); this._updatePositionState(); this.updateUI(); },

    // ── Sleep timer ──
    // What is running, for the tray's highlight: minutes, 'chapter',
    // 'chapter2' or 'episode'; null when off.
    sleepChoice: null,
    // "Chapter after": the first chapter whose end counts (onTimeUpdate).
    _sleepFromChapter: null,
    SLEEP_REWIND_S: 5,

    startSleep(minutes) {
        this.clearSleep();
        this.sleepChoice = minutes;
        if (minutes === 'chapter' || minutes === 'chapter2') {
            this.sleepEndOfChapter = true;
            if (minutes === 'chapter2') { this.getCurrentChapter(); this._sleepFromChapter = this.currentChapterIndex + 1; }
            this.paintSleep();
            return;
        }
        // Stops at the end of the episode instead of going on to the next
        // one: App._nextQueued answers null while it is set.
        if (minutes === 'episode') { this.sleepEndOfEpisode = true; this.paintSleep(); return; }
        this.sleepEndTime = Date.now() + minutes * 60000;
        this.sleepTimerId = setInterval(() => {
            if (this.sleepEndTime - Date.now() <= 0) {
                clearInterval(this.sleepTimerId); this.sleepTimerId = null;
                this._finishSleep();
                return;
            }
            this.paintSleep();
        }, 1000);
        this.paintSleep();
    },

    // Five more minutes than there were. A chapter or episode timer turns
    // into a timed one: its end plus five minutes is past that end.
    extendSleep(minutes = 5) {
        if (!this.sleepActive()) return;
        if (this.sleepEndTime) { this.sleepEndTime += minutes * 60000; this.sleepChoice = 'more'; this.paintSleep(); return; }
        this.startSleep(this.sleepRemaining() / 60 + minutes);
        this.sleepChoice = 'more';
    },

    _finishSleep() {
        // Run out while already paused: nobody was sent to sleep by it.
        if (!this.audio.paused) this._recordSleepStop();
        this.pause();
        const target = Math.max(0, this.audio.currentTime - this.SLEEP_REWIND_S);
        this._logSeekCall('sleep-rewind', target);
        this.audio.currentTime = target;
        this.clearSleep();
    },

    clearSleep() {
        if (this.sleepTimerId) { clearInterval(this.sleepTimerId); this.sleepTimerId = null; }
        this.sleepEndTime = null; this.sleepEndOfChapter = false; this.sleepEndOfEpisode = false;
        this.sleepChoice = null; this._sleepFromChapter = null;
        this.paintSleep();
    },

    sleepActive() { return !!(this.sleepEndTime || this.sleepEndOfChapter || this.sleepEndOfEpisode); },

    // Seconds on the clock (not in the audio) until the timer stops it.
    sleepRemaining() {
        if (this.sleepEndTime) return Math.max(0, (this.sleepEndTime - Date.now()) / 1000);
        if (this.sleepEndOfEpisode) return this.secondsUntil(this.sleepPoint('episode'));
        if (this.sleepEndOfChapter) return this.secondsUntil(this.sleepPoint('chapter', this._sleepFromChapter));
        return 0;
    },
    // Where in the audio a choice stops; null when there is no such place
    // (no chapters, no chapter after this one).
    sleepPoint(choice, from = null) {
        if (choice === 'episode') return this._skipPoints()?.end || this.getTotalDuration();
        if (!this.chapters.length) return null;
        this.getCurrentChapter();
        const i = Math.max(this.currentChapterIndex + (choice === 'chapter2' ? 1 : 0), from ?? 0);
        if (i >= this.chapters.length) return null;
        return this.chapters[i + 1]?.start ?? this.getTotalDuration();
    },
    // How long until the playhead gets there: at the speed it plays at, and
    // without the ads it will skip by itself.
    secondsUntil(t) {
        const gt = this.getGlobalTime();
        let s = Math.max(0, (t || 0) - gt);
        for (const ad of this._adPlan()?.auto || []) s -= Math.max(0, Math.min(ad.end, t) - Math.max(ad.start, gt));
        return Math.max(0, s) / (this.audio.playbackRate || 1);
    },
    paintSleep() {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        App?.paintSleep?.();
        this.updateUI();   // the mini player's line
    },

    // Where the timer stopped it, for "Dozed off?" (App._paintDoze). Kept in
    // localStorage, because iOS has often thrown the page away by morning;
    // the next play drops it (setPlaying).
    _sleepStopKey() { return `pholia_sleep_stop:${ABS.serverUrl}`; },
    _recordSleepStop() {
        const item = this.item;
        if (!item) return;
        const t = this.getGlobalTime();
        const ch = this.getCurrentChapter();
        // Stopped at a chapter's very end: the chapter meant is that one.
        try {
            localStorage.setItem(this._sleepStopKey(), JSON.stringify({
                itemId: item.id, episodeId: item.episodeId || null, title: item.media?.metadata?.title || '',
                t, chapterStart: ch ? ch.start : null, at: Date.now(),
            }));
        } catch {}
        App?._paintDoze?.();
    },
    sleepStop() {
        try { return JSON.parse(localStorage.getItem(this._sleepStopKey()) || 'null'); } catch { return null; }
    },
    clearSleepStop() {
        if (localStorage.getItem(this._sleepStopKey()) === null) return;
        localStorage.removeItem(this._sleepStopKey());
        App?._paintDoze?.();
    },

    _takeListened() {
        const now = Date.now();
        const ms = this._listenedMs + (this._playingSince ? now - this._playingSince : 0);
        this._listenedMs = 0;
        if (this._playingSince) this._playingSince = now;
        return ms / 1000;
    },

    setPlaying(playing) {
        this.isPlaying = playing;
        if (playing) this._playingSince ||= Date.now();
        else if (this._playingSince) {
            this._listenedMs += Date.now() - this._playingSince;
            this._playingSince = 0;
        }
        if (playing) this.clearSleepStop();
        const icon = playing
            ? '<rect class="f" x="6.5" y="5" width="4" height="14" rx="1.2"/><rect class="f" x="13.5" y="5" width="4" height="14" rx="1.2"/>'
            : '<path class="f" d="M8 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8A1 1 0 0 0 8 5.2z"/>';
        document.getElementById('fs-player').classList.toggle('is-paused', !playing);
        for (const id of ['pp-play', 'fs-play']) {
            const btn = document.getElementById(id);
            btn.innerHTML = `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
            btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        }
        App?.paintPlayingEpisode?.();
    },

    _lastChapterIndex: -1,
    _prewarmedFromTrackIndex: -1,
    _lastPositionPublish: 0,
    _lastLocalSave: 0,
    _silentSeek: false,
    onTimeUpdate() {
        this.updateUI();
        this._checkOutro();
        this._updateAdPill();
        // Update media session on chapter change
        if (this.currentChapterIndex !== this._lastChapterIndex) {
            this._lastChapterIndex = this.currentChapterIndex;
            this.updateMediaSession();
        }
        // iOS Safari ignores one-shot setPositionState calls and falls back
        // to the audio element's intrinsic duration on the lock screen.
        // Republishing once a second keeps the chapter-scoped scrubber sticky.
        const now = Date.now();
        if (now - this._lastLocalSave > 5000) {
            this._lastLocalSave = now;
            this._saveLocalPos();
        }
        if (now - this._lastPositionPublish > 1000) {
            this._lastPositionPublish = now;
            this._updatePositionState();
        }
        if (this.sleepEndOfChapter) {
            const next = this.chapters[this.currentChapterIndex + 1];
            // "Chapter after": not this one's end yet.
            const wait = this._sleepFromChapter != null && this.currentChapterIndex < this._sleepFromChapter;
            if (!wait && next && next.start - this.getGlobalTime() <= 0.5) {
                this.sleepEndOfChapter = false;
                this._finishSleep();
            }
        }
        this.maybePrewarmNextTrack();
    },

    // Fetch the head of the next track when within 30s of current track end.
    // Primes DNS/TLS/HTTP cache so onTrackEnded swap is near-instant.
    maybePrewarmNextTrack() {
        if (this.item?.episodeId) return this._maybePrewarmNextEpisode();
        const tracks = this.session?.audioTracks || this.tracks;
        if (!tracks || tracks.length < 2) return;
        if (this.currentTrackIndex >= tracks.length - 1) return;
        if (this._prewarmedFromTrackIndex === this.currentTrackIndex) return;
        const cur = tracks[this.currentTrackIndex];
        if (!cur?.duration) return;
        if (this.audio.currentTime < cur.duration - 30) return;

        const next = tracks[this.currentTrackIndex + 1];
        let url;
        if (this.session?.audioTracks) {
            url = this._playUrl(this.currentTrackIndex + 1);
        } else {
            url = ABS.trackUrl(this.item.id, next.ino);
        }
        this._prewarmedFromTrackIndex = this.currentTrackIndex;
        // Pin the worker's mode for the next file now, while the app is
        // certainly awake, so onTrackEnded can assign src the instant the
        // current one ends instead of waiting a worker round trip first.
        this._prePinned = { url, at: Date.now() };
        Promise.resolve(App?.pinMediaMode?.(url)).then(() =>
            fetch(url, { credentials: 'omit', headers: { Range: 'bytes=0-262143' } }).catch(() => {}));
    },

    // The same for a queue's next episode: pin and warm its file 30 s
    // before this one ends (or before its outro, when that's skipped), so
    // _startItemFast can set src the moment this one finishes.
    _maybePrewarmNextEpisode() {
        const key = `${this.item.id}~${this.item.episodeId}`;
        if (this._prewarmedEpisode === key) return;
        const end = this._skipPoints()?.end || this.getTotalDuration();
        if (!end || this.getGlobalTime() < end - 30) return;
        const next = App?._nextQueued?.(this.item);
        const ino = next?.episode?.audioFile?.ino;
        if (!ino) return;
        this._prewarmedEpisode = key;
        const url = ABS.trackUrl(next.libraryItemId, ino);
        this._prePinned = { url, at: Date.now() };
        Promise.resolve(App?.pinMediaMode?.(url)).then(() =>
            fetch(url, { credentials: 'omit', headers: { Range: 'bytes=0-262143' } }).catch(() => {}));
    },

    async onTrackEnded() {
        const tracks = this.session?.audioTracks || this.tracks;
        if (this.currentTrackIndex < tracks.length - 1) {
            this.currentTrackIndex++;
            let next;
            if (this.session?.audioTracks) {
                next = this._playUrl(this.currentTrackIndex);
            } else {
                next = ABS.trackUrl(this.item.id, this.tracks[this.currentTrackIndex].ino);
            }
            this._lastBoundaryAt = Date.now();
            // Normally pinned by maybePrewarmNextTrack 30 s ago; only pin
            // here if that didn't happen (a track shorter than 30 s, or a
            // seek straight to its end).
            const pre = this._prePinned;
            if (!pre || pre.url !== next || Date.now() - pre.at > 300000) await App?.pinMediaMode?.(next);
            this.audio.src = next;
            this._logSeekCall('next-track', 0);
            this.audio.currentTime = 0;
            this._tryPlay('next-track');
        } else {
            // Not awaited: the next episode of a queue must start now. A
            // failed write (offline, a bad network iOS still calls online)
            // is queued for later, or the episode comes back unplayed.
            const item = this.item;
            this.syncProgress(true).then((ok) => { if (ok === false && item?.episodeId) App?._queueEpisodeFinished?.(item); });
            // A finished episode: tidy its offline copy, fetch the next for
            // shows kept downloaded (App.onEpisodeFinished).
            if (item?.episodeId) App?.onEpisodeFinished?.(item);
            else if (this.sleepEndOfChapter) this.clearSleep();   // a book's last chapter
        }
    },

    _lastUI: {},
    updateUI() {
        if (!this.item) return;
        // Skip DOM writes while the page is hidden (PWA backgrounded or screen
        // locked). The lock-screen scrubber is driven by _updatePositionState,
        // which runs independently. timeupdate fires ~4 Hz even with screen
        // off, so skipping here is the main "phone in pocket" battery win.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

        const gt = this.getGlobalTime();
        const dur = this.getTotalDuration();
        const ch = this.getCurrentChapter();
        const chp = this.getBarProgress();
        const last = this._lastUI;

        // Skip the write if the value hasn't changed — avoids style invalidation
        // churn on the steady fields (title, cover, author) every tick.
        const setText = (id, val) => {
            if (last[id] === val) return;
            last[id] = val;
            const el = document.getElementById(id);
            if (el) el.textContent = val;
        };
        const setSrc = (id, val) => {
            const k = id + '|src';
            if (last[k] === val) return;
            last[k] = val;
            const el = document.getElementById(id);
            if (el) el.src = val;
        };

        const title = this.item.media?.metadata?.title || 'Unknown';
        const md = this.item.media?.metadata || {};
        const author = md.authorName || (Array.isArray(md.authors) ? md.authors.map(a => a?.name).filter(Boolean).join(', ') : '');
        const cover = ABS.coverUrl(this.item.id);
        const elapsedTxt = formatTime(chp.elapsed);
        const remTxt = '-' + formatTime(chp.remaining);
        const isEp = !!this.item.episodeId;
        const chNo = this.currentChapterIndex + 1;
        const chLabel = ch ? `${isEp ? 'Part' : 'Ch.'} ${chNo} of ${this.chapters.length} · ${ch.title}` : '';

        // Mini player
        setText('pp-track', title);
        // Which chapter; with the sleep timer running, how long is left first.
        const where = ch ? `Ch. ${chNo}` : author;
        setText('pp-narrator', this.sleepActive() ? `Sleep in ${formatTime(this.sleepRemaining())}${where ? ' · ' + where : ''}` : ch?.title || author);
        setSrc('pp-cover', cover);
        setText('pp-time', elapsedTxt + ' / ' + formatTime(chp.duration));
        // The rails: moved, never resized.
        const setFill = (id) => {
            const input = document.getElementById(id === 'pp' ? 'pp-seek' : 'fs-seek');
            if (input.dataset.dragging) return;
            input.value = chp.progress;
            this.paintRail(id, chp.progress);
        };
        setFill('pp');
        const line = `translateX(${(Math.min(100, Math.max(0, chp.progress)) - 100).toFixed(2)}%)`;
        if (last['pp-line'] !== line) { last['pp-line'] = line; document.getElementById('pp-line-fill').style.transform = line; }
        this._paintRailAds();
        this._paintRailNotches();

        // Fullscreen player
        setSrc('fs-cover', cover);
        setText('fs-title', title);
        // An episode's title opens its page, and Transcript shows when the
        // feed has one (App.openEpisodeById).
        const epLinks = (this.item.episodeId ? 'ep' : '') + (App?._fsHasTranscript?.() ? '+tr' : '');
        if (last['fs-ep-links'] !== epLinks) {
            last['fs-ep-links'] = epLinks;
            document.getElementById('fs-title')?.classList.toggle('is-link', !!this.item.episodeId);
            document.getElementById('fs-view-transcript').hidden = !epLinks.includes('+tr');
        }
        // The fullscreen player showed the AUTHOR in the narrator's slot and
        // had no author line of its own. Now: authors on their own line,
        // tappable when the item carries author ids (the item detail does),
        // and the narrator underneath where it belongs. Built from DOM nodes
        // rather than innerHTML so nothing here has to escape a name, and
        // rebuilt only when the names change — this runs on every tick.
        const authors = this.item.media?.metadata?.authors;
        const authorList = Array.isArray(authors) ? authors.filter((a) => a && a.name) : [];
        // A podcast episode's "author" line is its show, tappable to the
        // show's page.
        const showLink = this.item.episodeId && author ? { id: this.item.id, name: author } : null;
        const authorKey = showLink ? `show|${showLink.id}|${showLink.name}`
            : authorList.length
            ? authorList.map((a) => `${a.id || ''}|${a.name}`).join(',')
            : author;
        if (last['fs-author|key'] !== authorKey) {
            last['fs-author|key'] = authorKey;
            const el = document.getElementById('fs-author');
            if (el) {
                el.textContent = '';
                if (showLink) {
                    const link = document.createElement('a');
                    link.className = 'author-link';
                    link.href = '#';
                    link.dataset.showId = showLink.id;
                    link.textContent = showLink.name;
                    el.append(link);
                } else if (authorList.length) {
                    authorList.forEach((a, i) => {
                        if (i) el.append(', ');
                        if (!a.id) { el.append(a.name); return; }
                        const link = document.createElement('a');
                        link.className = 'author-link';
                        link.href = '#';
                        link.dataset.authorId = a.id;
                        link.dataset.authorName = a.name;
                        link.textContent = a.name;
                        el.append(link);
                    });
                } else if (author) {
                    el.textContent = author;
                }
            }
        }
        setText('fs-chapter', chLabel);
        setText('fs-head-title', title);
        setText('fs-head-sub', author);
        setText('fs-ctx', App?._playingLibraryName?.() || '');
        setText('fs-scope', this.barScope() === 'chapter' && ch ? `${isEp ? 'Part' : 'Chapter'} ${chNo}` : isEp ? 'Whole episode' : 'Whole book');
        const scopeBtn = document.getElementById('fs-scope-btn');
        if (scopeBtn) {
            scopeBtn.disabled = !ch;
            const other = this.barScope() === 'whole' ? 'this chapter' : isEp ? 'the whole episode' : 'the whole book';
            const say = ch ? `${document.getElementById('fs-scope').textContent}. Show ${other} on the bar` : '';
            if (last['fs-scope|say'] !== say) { last['fs-scope|say'] = say; say ? scopeBtn.setAttribute('aria-label', say) : scopeBtn.removeAttribute('aria-label'); }
        }
        setText('fs-speed-val', (this.audio.playbackRate || 1) + '×');
        // The episode's chapter and ad marks, as on its row in a list.
        const ma = this.item.episodeId ? this.item.media?.analysis || null : null;
        const mh = this.item.episodeId ? this.item.media?.audioHost || null : null;
        const marksKey = this.item.episodeId ? `${this.item.episodeId}|${this.chapters?.length || 0}|${ma ? (ma.size + ':' + (ma.ads?.length || 0) + ':' + (ma.chaptersSource || '')) : ''}|${mh?.name || ''}` : '';
        if (last['fs-marks|key'] !== marksKey) {
            last['fs-marks|key'] = marksKey;
            const el = document.getElementById('fs-marks');
            if (el) {
                const html = marksKey && App?._episodeMarks ? App._episodeMarks({ chapters: this.chapters, analysis: ma, audioHost: mh }, { labels: true }) : '';
                el.innerHTML = html;
                el.hidden = !html;
            }
        }
        setText('fs-elapsed', elapsedTxt);
        setText('fs-remaining', remTxt);

        const bookPct = dur > 0 ? Math.round((gt / dur) * 100) : 0;
        setText('fs-about-progress', `${bookPct}% · ${formatTime(gt)} of ${formatTime(dur)}`);
        setFill('fs');

        // Update any visible chapter list progress fills (FS player + detail view)
        const updateChapterItems = (items, attrName) => {
            items.forEach(el => {
                const idx = parseInt(el.dataset[attrName]);
                if (isNaN(idx)) return;
                const c = this.chapters[idx];
                if (!c) return;
                const cDur = c.end - c.start;
                const isActive = idx === this.currentChapterIndex;
                let prog = 0;
                if (isActive && cDur > 0) prog = ((gt - c.start) / cDur) * 100;
                else if (gt >= c.end) prog = 100;
                el.classList.toggle('is-active', isActive);
                const bar = el.querySelector('.tracklist-progress');
                if (bar) bar.style.width = prog + '%';
            });
        };
        const fsCh = document.getElementById('fs-chapter-list');
        const hasCh = !!this.chapters?.length;
        document.getElementById('fs-player').classList.toggle('no-chapters', !hasCh);
        // The list can be up while a queue moves to the next episode.
        if (fsCh && !fsCh.classList.contains('hidden') && fsCh.dataset.key !== App?._fsChaptersKey?.()) {
            if (hasCh) App?.renderFsChapters?.(); else App?.showFsStage?.('cover');
        }
        if (fsCh && !fsCh.classList.contains('hidden')) {
            updateChapterItems(fsCh.querySelectorAll('.tracklist-item[data-index]'), 'index');
            App?._paintFsChapters?.(gt);
        }
        App?._paintFsStage?.();
        if (this.sleepActive()) App?.paintSleep?.();
        // Detail view chapter list (data-index items inside #content)
        const detailItems = document.querySelectorAll('#content .tracklist-item[data-index]');
        if (detailItems.length) updateChapterItems(detailItems, 'index');
        // An episode's row in whatever list is showing.
        App?.paintPlayingEpisode?.();
    },

    // The fill of one rail ('pp' or 'fs') at a percentage.
    paintRail(which, pct) {
        const off = (100 - Math.min(100, Math.max(0, pct))).toFixed(3);
        const v = `translateX(-${off}%)`;
        if (this._lastUI[which + '|fill'] === v) return;
        this._lastUI[which + '|fill'] = v;
        document.getElementById(which + '-rail-fill').style.transform = v;
        // Not there when an older index.html is still open under this file.
        const gaps = document.getElementById(which + '-rail-gaps');
        if (gaps) gaps.style.transform = `translateX(${off}%)`;
    },

    // The ads, drawn on the rails where they are in what the rail spans
    // (barScope: this chapter, or all of it). From _analysis, the one checked
    // against the file playing, never the item's own copy. Redrawn only when
    // the span or the list changes.
    _paintRailAds() {
        const plan = this._adPlan();
        const ch = this.barScope() === 'chapter' ? this.getCurrentChapter() : null;
        const from = ch ? ch.start : 0;
        const span = (ch ? ch.end : this.getTotalDuration()) - from;
        const ads = plan ? [...plan.auto, ...plan.offer] : [];
        const key = ads.length && span > 0 ? `${this.item.episodeId}|${this._analysis.size}|${plan.auto.length}/${ads.length}|${from}|${Math.round(span)}` : '';
        if (this._lastUI.railAds === key) return;
        this._lastUI.railAds = key;
        let html = '';
        if (key) for (const ad of ads) {
            const a = Math.max(0, (ad.start - from) / span), b = Math.min(1, (ad.end - from) / span);
            if (b > a) html += `<s style="left:${(a * 100).toFixed(3)}%;width:${((b - a) * 100).toFixed(3)}%"></s>`;
        }
        for (const id of ['pp-rail-ads', 'fs-rail-ads', 'pp-rail-gaps', 'fs-rail-gaps']) {
            const layer = document.getElementById(id);
            if (layer) layer.innerHTML = html;
        }
        App?._paintAdCount?.(plan);
    },

    // Where chapters begin, on a bar that spans the whole item. None when they
    // would stand closer than 6 px on average, as in the iPhone app: a book of
    // a hundred chapters would be all notches. The rail's width is worked out
    // from the window's, not measured: this runs with every tick.
    _paintRailNotches() {
        const total = this.getTotalDuration();
        const whole = total > 0 && this.barScope() === 'whole';
        const starts = whole ? [...new Set((this.chapters || []).map((c) => c.start).filter((t) => t > 0 && t < total))] : [];
        const width = Math.min(window.innerWidth, 480) - 40;
        const key = starts.length && (starts.length + 1) * 6 <= width ? `${this.item.id}|${this.item.episodeId || ''}|${Math.round(total)}|${starts.join()}` : '';
        if (this._lastUI.railNotches === key) return;
        this._lastUI.railNotches = key;
        const html = key ? starts.map((t) => `<s style="left:${(t / total * 100).toFixed(3)}%"></s>`).join('') : '';
        for (const id of ['pp-rail-notches', 'fs-rail-notches']) {
            const layer = document.getElementById(id);
            if (layer) layer.innerHTML = html;
        }
    },

    updateMediaSession() {
        if (!('mediaSession' in navigator) || !this.item) return;
        const ch = this.getCurrentChapter();
        navigator.mediaSession.metadata = new MediaMetadata({
            title: ch?.title || this.item.media?.metadata?.title || 'Unknown',
            artist: this.item.media?.metadata?.authorName || '',
            album: this.item.media?.metadata?.title || '',
            artwork: [{ src: ABS.coverUrl(this.item.id), sizes: '512x512', type: 'image/jpeg' }],
        });
        this._updatePositionState();
    },

    // Publish the position the in-app scrubber shows (barScope): by default
    // chapter-relative, so the iOS/macOS now-playing scrubber reflects the
    // current chapter. Whole-book values when the item has no chapters.
    _updatePositionState() {
        if (!('mediaSession' in navigator) || !this.item) return;
        if (typeof navigator.mediaSession.setPositionState !== 'function') return;
        const chp = this.getBarProgress();
        const duration = chp.duration;
        if (!isFinite(duration) || duration <= 0) return;
        const position = Math.max(0, Math.min(chp.elapsed, duration));
        try {
            navigator.mediaSession.setPositionState({
                duration,
                position,
                playbackRate: this.audio.playbackRate || 1,
            });
        } catch (e) { /* invalid state — ignore */ }
    },

    startSync() {
        this.stopSync();
        // What played before this session began is not this session's.
        this._takeListened();
        // 30s matches what real ABS clients do; cuts the radio-wake count
        // in half compared to the previous 15s during a typical listening
        // session. Local currentTime is always known, so the only thing we
        // lose is server-side position resolution at finer than 30s.
        this.syncInterval = setInterval(() => this.syncProgress(), 30000);
    },

    stopSync() {
        if (this.syncInterval) { clearInterval(this.syncInterval); this.syncInterval = null; }
    },

    async syncProgress(finished = false, opts = {}) {
        if (!this.item) return;
        const item = this.item;
        const gt = this.getGlobalTime(), dur = this.getTotalDuration();
        const listened = this._takeListened();
        this._saveLocalPos(finished);
        try {
            if (this.session) {
                await ABS.syncSession(this.session.id, gt, dur, listened, opts);
                // The end of the audio is the end, whatever the listed length
                // says. A session sync carries only the position, and a host
                // that inserts ads can serve a file minutes shorter than its
                // feed claims: the server saw "175 s left" and kept the
                // episode in Continue Listening for good (2026-12-23).
                if (finished && item.episodeId) await ABS.updateProgress(`${item.id}/${item.episodeId}`,
                    { isFinished: true, progress: 1, currentTime: dur, duration: dur }, opts);
            }
            // An episode's progress is its own: /api/me/progress/:item/:episode.
            // An episode's ordinary sync says nothing about "played": an
            // explicit isFinished:false is "Mark unplayed" to the server, and
            // it undid a "Mark played" on the episode still playing 30 s
            // later. ABS_shim decides from the position instead (played near
            // the end, un-played by a replay). A book keeps sending false.
            else await ABS.updateProgress(this.item.episodeId ? `${this.item.id}/${this.item.episodeId}` : this.item.id, {
                currentTime: gt, duration: dur,
                progress: dur > 0 ? gt / dur : 0,
                ...(finished || !this.item.episodeId ? { isFinished: finished } : {}),
            }, opts);
            return true;
        } catch (e) { console.warn('Sync failed', e); return false; }
    },

    async closeCurrentSession() {
        if (!this.session) return;
        this.stopSync();
        try {
            // With what was listened to since the last sync, or up to 30 s
            // of every session were never counted.
            await ABS.closeSession(this.session.id, this.getGlobalTime(), this.getTotalDuration(), this._takeListened());
        } catch (e) { console.warn('Close session failed', e); }
        this.session = null;
    },
};

function formatTime(seconds) {
    if (!seconds || seconds < 0) return '0:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}:${m.toString().padStart(2,'0')}:${s.toString().padStart(2,'0')}`;
    return `${m}:${s.toString().padStart(2,'0')}`;
}
