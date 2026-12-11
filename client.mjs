// bilibili-music/client.mjs
// Client entry of the Bilibili source mod for Folia (Folium 2).
//
// Registers the `bilibili` source: search, songs, host audio playback, lyrics
// from video subtitles, sign-in, favorite folders, recommendations and explore.
// It also registers the "Bilibili MV" background: a muted <video> behind the
// lyrics, kept in step with what the host player is doing. The audio itself is
// always the host's audio stream, so turning MV mode on never changes the sound.

const MOD_ID = 'bilibili-music';
const MV_BACKGROUND_ID = `mod:${MOD_ID}:mv`;
const VIDEO_ITEM_KIND = 'bilibili-video';

const bvidOf = (song) => {
    const data = song && typeof song === 'object' && song.data && typeof song.data === 'object' ? song.data : {};
    const raw = String((data && data.bvid) || (song && song.id) || '');
    const direct = /(BV[0-9A-Za-z]{8,})/.exec(raw);
    return direct ? direct[1] : '';
};

const clampNumber = (value, min, max, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

const coverStem = (href) => String(href || '').replace(/@[^/?#]*$/, '');

/** @param {import('./types').FoliumClientApi} folium */
export default function activate(folium) {
    const { sources, i18n } = folium;

    // ---- settings ------------------------------------------------------

    // Settings fields take a locale map, not the FoliumText key used by
    // sources and commands. Resolve the current UI language once per label.
    const labelOf = (key) => ({ 'zh-CN': i18n.text(key), en: i18n.text(key) });

    const settingsSection = folium.registries.settingsSections.register({
        id: 'bilibili-settings',
        label: labelOf('settings.title'),
        description: labelOf('settings.description'),
        settings: [
            {
                key: 'mvMode',
                type: 'boolean',
                group: labelOf('settings.groupPlayback'),
                label: labelOf('settings.mvMode'),
                description: labelOf('settings.mvModeDescription'),
                defaultValue: false,
            },
            {
                key: 'mvQuality',
                type: 'select',
                group: labelOf('settings.groupPlayback'),
                label: labelOf('settings.mvQuality'),
                description: labelOf('settings.mvQualityDescription'),
                defaultValue: '720p',
                options: [
                    { value: '480p', label: labelOf('settings.mvQuality480') },
                    { value: '720p', label: labelOf('settings.mvQuality720') },
                    { value: '1080p', label: labelOf('settings.mvQuality1080') },
                ],
            },
            {
                key: 'mvDim',
                type: 'number',
                group: labelOf('settings.groupPlayback'),
                label: labelOf('settings.mvDim'),
                description: labelOf('settings.mvDimDescription'),
                defaultValue: 40,
                min: 0,
                max: 80,
                step: 5,
            },
            {
                key: 'searchOrder',
                type: 'select',
                group: labelOf('settings.groupSearch'),
                label: labelOf('settings.searchOrder'),
                description: labelOf('settings.searchOrderDescription'),
                defaultValue: 'totalrank',
                options: [
                    { value: 'totalrank', label: labelOf('settings.searchOrderTotalrank') },
                    { value: 'click', label: labelOf('settings.searchOrderClick') },
                    { value: 'pubdate', label: labelOf('settings.searchOrderPubdate') },
                    { value: 'dm', label: labelOf('settings.searchOrderDm') },
                    { value: 'stow', label: labelOf('settings.searchOrderStow') },
                ],
            },
            {
                key: 'recTaste',
                type: 'select',
                group: labelOf('settings.groupRecommend'),
                label: labelOf('settings.recTaste'),
                description: labelOf('settings.recTasteDescription'),
                defaultValue: 'balanced',
                options: [
                    { value: 'balanced', label: labelOf('settings.recTasteBalanced') },
                    { value: 'familiar', label: labelOf('settings.recTasteFamiliar') },
                    { value: 'explore', label: labelOf('settings.recTasteExplore') },
                ],
            },
            {
                key: 'recTags',
                type: 'text',
                group: labelOf('settings.groupRecommend'),
                label: labelOf('settings.recTags'),
                description: labelOf('settings.recTagsDescription'),
                placeholder: '华语流行, 纯音乐, 古风, 电子',
                defaultValue: '',
            },
            {
                key: 'useBiliFeed',
                type: 'boolean',
                group: labelOf('settings.groupRecommend'),
                label: labelOf('settings.useBiliFeed'),
                description: labelOf('settings.useBiliFeedDescription'),
                defaultValue: true,
            },
            {
                key: 'recognizeSongTitle',
                type: 'boolean',
                group: labelOf('settings.groupRecognition'),
                label: labelOf('settings.recognizeSongTitle'),
                description: labelOf('settings.recognizeSongTitleDescription'),
                defaultValue: false,
            },
        ],
    });

    const readConfig = () => {
        const values = settingsSection.settings.get() || {};
        return {
            mvMode: values.mvMode === true,
            mvQuality: values.mvQuality === '480p' || values.mvQuality === '1080p' ? values.mvQuality : '720p',
            mvDim: clampNumber(values.mvDim, 0, 80, 40),
            searchOrder: ['totalrank', 'click', 'pubdate', 'dm', 'stow'].includes(values.searchOrder)
                ? values.searchOrder
                : 'totalrank',
            recTaste: ['balanced', 'familiar', 'explore'].includes(values.recTaste) ? values.recTaste : 'balanced',
            recTags: typeof values.recTags === 'string' ? values.recTags : '',
            useBiliFeed: values.useBiliFeed !== false,
            recognizeSongTitle: values.recognizeSongTitle === true,
        };
    };

    let currentConfig = readConfig();

    const syncConfig = () => {
        currentConfig = readConfig();
        folium.rpc.call('configure', currentConfig).catch((error) => {
            folium.log.warn('[Bilibili] failed to send settings to main', error);
        });
    };

    const call = async (method, ...args) => {
        const result = await folium.rpc.call(method, ...args);
        if (!result || typeof result !== 'object') {
            throw sources.error('invalid-response', 'Bilibili 没有返回结果');
        }
        if (result.ok !== true) {
            throw sources.error(
                typeof result.code === 'string' ? result.code : 'unavailable',
                typeof result.message === 'string' ? result.message : 'Bilibili 请求失败',
                result.httpStatus ? { httpStatus: result.httpStatus } : undefined,
            );
        }
        return result.data;
    };

    // ---- source --------------------------------------------------------

    const sourceHandle = sources.register({
        id: 'bilibili',
        displayName: i18n.key('source.name'),
        shortName: i18n.key('source.short'),
        mark: { letter: 'B', color: '#fb7299' },
        getAvailability: () => AVAILABLE,
        // Bilibili videos carry their own subtitles; never let the host
        // auto-match a different provider's lyrics over them.
        itemKinds: {
            [VIDEO_ITEM_KIND]: { lyrics: 'own' },
        },
        describeFailure: (_operation, error) => {
            if (!error || typeof error !== 'object') return null;
            if (error.code === 'auth-required') return { case: 'sign-in-needed', message: i18n.text('failure.signIn') };
            if (error.code === 'not-playable') return { case: 'no-audio', message: i18n.text('failure.noAudio') };
            if (error.code === 'network') return { case: 'unreachable', message: i18n.text('failure.unreachable') };
            if (error.code === 'region-restricted') return { case: 'region-restricted', message: i18n.text('failure.region') };
            if (error.code === 'not-public') return { case: 'not-public', message: i18n.text('failure.notPublic') };
            return null;
        },
        capabilities: {
            'search@1': {
                searchSongs: async (query, limit, offset) => {
                    const page = await call('searchSongs', {
                        query,
                        limit,
                        offset,
                        order: readConfig().searchOrder,
                    });
                    return page;
                },
            },
            'songs@1': {
                songsPerRequest: 50,
                getSong: async (id) => call('getSong', id),
                getSongs: async (ids) => call('getSongs', ids),
                getPageUrl: (song) => {
                    const bvid = bvidOf(song);
                    return bvid ? `https://www.bilibili.com/video/${bvid}` : null;
                },
            },
            'playback.audio@1': {
                audioQualityLevels: ['standard', 'high', 'lossless'],
                getAudioSource: async (song, quality) => call('getAudioSource', song, quality),
            },
            'lyrics@1': {
                getLyrics: async (song) => call('getLyrics', song),
            },
            'auth@1': {
                getLoginStatus: async () => call('getLoginStatus'),
                logout: async () => {
                    await call('logout');
                    sourceHandle.changed();
                },
                getLoginTexts: () => ({
                    title: i18n.key('login.title'),
                    note: i18n.key('login.note'),
                }),
                getLoginMethods: () => [
                    {
                        id: 'phone-sms',
                        label: i18n.key('login.methodSms'),
                        note: i18n.key('login.methodSmsNote'),
                        preferred: true,
                    },
                    {
                        id: 'phone-password',
                        label: i18n.key('login.methodPassword'),
                        note: i18n.key('login.methodPasswordNote'),
                    },
                    {
                        id: 'qr',
                        label: i18n.key('login.methodQr'),
                        note: i18n.key('login.methodQrNote'),
                    },
                    {
                        id: 'web',
                        label: i18n.key('login.methodWeb'),
                        note: i18n.key('login.methodWebNote'),
                    },
                ],
                startLogin: async (methodId) => call('startLogin', methodId || 'phone-sms'),
                openLoginPage: async (key) => {
                    await call('openLoginPage', key);
                },
                checkLogin: async (key) => call('checkLogin', key),
                cancelLogin: async (key) => {
                    await call('cancelLogin', key);
                },
                getLoginTtlMs: () => 5 * 60 * 1000,
            },
            'library@1': {
                getUserPlaylists: async (userId, limit, offset) => call('getUserPlaylists', userId, limit, offset),
                getUserAlbums: async (userId, limit, offset) => call('getUserAlbums', userId, limit, offset),
            },
            'catalog@1': {
                getPlaylistDetail: async (id, collection) => {
                    const detail = await call('getPlaylistDetail', id, collection);
                    return detail ? localizeCollection(detail) : null;
                },
                getPlaylistTracks: async (id, limit, offset) => call('getPlaylistTracks', id, limit, offset),
                getAlbumDetail: async (id, collection) => {
                    const detail = await call('getAlbumDetail', id, collection);
                    return detail ? localizeCollection(detail) : null;
                },
                getAlbumTracks: async (id, limit, offset) => call('getAlbumTracks', id, limit, offset),
            },
            'recommendations@1': {
                personalFmModes: false,
                preferenceEntries: ['explore', 'personal-fm', 'daily'],
                getDailySongs: async (refresh) => call('getDailySongs', refresh === true),
                getPersonalFm: async () => call('getPersonalFm'),
                getRecommendedCollections: async (limit) => {
                    const collections = await call('getRecommendedCollections', limit);
                    return Array.isArray(collections) ? collections.map(localizeCollection) : [];
                },
                dislikeSong: async (id) => call('dislikeSong', id),
                getRecommendationPreferences: async () => ({
                    items: [{
                        kind: 'choice',
                        key: 'taste',
                        label: i18n.key('pref.taste'),
                        options: [
                            { value: 'balanced', label: i18n.key('pref.balanced') },
                            { value: 'familiar', label: i18n.key('pref.familiar') },
                            { value: 'explore', label: i18n.key('pref.explore') },
                        ],
                        value: readConfig().recTaste,
                        defaultValue: 'balanced',
                    }],
                    note: i18n.key('pref.tasteNote'),
                }),
                saveRecommendationPreferences: async (changes) => {
                    if (changes && typeof changes.taste === 'string') {
                        settingsSection.settings.set({ recTaste: changes.taste });
                        syncConfig();
                        await folium.rpc.call('rebuildRecommendations').catch(() => undefined);
                    }
                    return { confirmed: true };
                },
            },
            'explore@1': {
                getFeed: async (cursor, listened) => {
                    const feed = await call('getExploreFeed', cursor, listened);
                    return localizeFeed(feed);
                },
            },
            'covers@1': {
                hosts: ['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com', '*.hdslb.com'],
                sized: (url, size) => `${coverStem(url.href)}@${size}w_${size}h_1c.webp`,
                identity: (url) => coverStem(url.href),
                original: (url) => coverStem(url.href),
                requestedSize: (url) => {
                    const match = String(url.href).match(/@(\d{2,4})w_/);
                    return match ? Number(match[1]) : null;
                },
            },
        },
    });

    // ---- localization of generated collections -------------------------

    const localizeCollection = (collection) => {
        if (!collection || typeof collection !== 'object' || typeof collection.id !== 'string') return collection;
        if (collection.id === 'mix:daily') {
            return { ...collection, name: i18n.text('collection.daily'), description: i18n.text('collection.dailyDescription') };
        }
        if (collection.id === 'mix:familiar') {
            return { ...collection, name: i18n.text('collection.familiar'), description: i18n.text('collection.familiarDescription') };
        }
        if (collection.id === 'mix:explore') {
            return { ...collection, name: i18n.text('collection.explore'), description: i18n.text('collection.exploreDescription') };
        }
        if (collection.id === 'rank:music') {
            return { ...collection, name: i18n.text('collection.ranking'), description: i18n.text('collection.rankingDescription') };
        }
        if (collection.id === 'history:recent') {
            return { ...collection, name: i18n.text('collection.history'), description: i18n.text('collection.historyDescription') };
        }
        if (collection.id.startsWith('tag:')) {
            const tag = decodeURIComponent(collection.id.slice(4));
            return {
                ...collection,
                name: i18n.text('collection.tag', { tag }),
                description: i18n.text('collection.tagDescription', { tag }),
            };
        }
        return collection;
    };

    const sectionTitle = (id, fallback) => {
        const keys = {
            continue: 'explore.continue',
            daily: 'explore.daily',
            ranking: 'explore.ranking',
            new: 'explore.new',
            collections: 'explore.collections',
            explore: 'explore.explore',
        };
        return keys[id] ? i18n.key(keys[id]) : fallback;
    };

    const localizeFeed = (feed) => {
        if (!feed || typeof feed !== 'object') return feed;
        const sections = Array.isArray(feed.sections) ? feed.sections : [];
        return {
            ...feed,
            sections: sections.map((section) => ({
                ...section,
                title: sectionTitle(section.id, section.title),
                items: Array.isArray(section.items)
                    ? section.items.map((item) => (
                        item && item.kind === 'collection' && item.collection
                            ? { ...item, collection: localizeCollection(item.collection) }
                            : item
                    ))
                    : [],
            })),
        };
    };

    // ---- MV mode: a muted video behind the lyrics ----------------------

    const store = sources.pageStore('bilibili');
    const readStore = (key, fallback) => {
        try {
            const value = store.get(key);
            if (value === null || value === undefined) return fallback;
            return typeof value === 'string' ? JSON.parse(value) : value;
        } catch {
            return fallback;
        }
    };
    const writeStore = (key, value) => {
        try {
            store.set(key, JSON.stringify(value));
        } catch {
            // ignore
        }
    };

    const canSwitchBackground = () => {
        try {
            return Boolean(folium.visualizer && folium.visualizer.setBackground && folium.visualizer.getBackground);
        } catch {
            return false;
        }
    };

    const currentBackground = () => {
        try {
            return folium.visualizer.getBackground();
        } catch {
            return '';
        }
    };

    const availableBackgroundIds = () => {
        try {
            return (folium.visualizer.listBackgrounds() || []).map((background) => background.id);
        } catch {
            return [];
        }
    };

    const setBackground = (id) => {
        try {
            const result = folium.visualizer.setBackground(id);
            return result && result.ok === true;
        } catch (error) {
            folium.log.warn(`[Bilibili] could not switch background to ${id}`, error);
            return false;
        }
    };

    // Fullscreen is a stage layer, independent of the background picker. The
    // state lives here so the progress buttons, the background and the layer
    // all agree on whether the MV picture is covering the player.
    let mvFullscreenActive = false;
    const mvFullscreenListeners = new Set();
    const onMvFullscreen = (listener) => {
        mvFullscreenListeners.add(listener);
        return () => mvFullscreenListeners.delete(listener);
    };
    const setMvFullscreen = (value) => {
        const next = value === true;
        if (mvFullscreenActive === next) return;
        mvFullscreenActive = next;
        for (const listener of [...mvFullscreenListeners]) {
            try {
                listener(next);
            } catch (error) {
                folium.log.warn('[Bilibili] fullscreen listener failed', error);
            }
        }
    };

    let mvApplied = false;
    let applyingMv = false;
    let previousBackground = readStore('mvPrevious', '');

    const applyMvMode = (enabled) => {
        if (!canSwitchBackground()) return false;
        applyingMv = true;
        try {
            const current = currentBackground();
            if (enabled) {
                if (current && current !== MV_BACKGROUND_ID) {
                    previousBackground = current;
                    writeStore('mvPrevious', current);
                }
                if (current !== MV_BACKGROUND_ID) {
                    if (!setBackground(MV_BACKGROUND_ID)) return false;
                }
                mvApplied = true;
                return true;
            }
            if (mvFullscreenActive) setMvFullscreen(false);
            if (current === MV_BACKGROUND_ID) {
                let restore = typeof previousBackground === 'string' ? previousBackground : '';
                const available = availableBackgroundIds();
                if (!restore || restore === MV_BACKGROUND_ID || (available.length > 0 && !available.includes(restore))) {
                    restore = available.includes('latent') ? 'latent' : available[0] || 'latent';
                }
                if (!setBackground(restore)) return false;
            }
            previousBackground = '';
            writeStore('mvPrevious', '');
            mvApplied = false;
            return true;
        } finally {
            setTimeout(() => {
                applyingMv = false;
            }, 0);
        }
    };

    const createMvBackground = (container, context) => {
        const doc = container.ownerDocument || document;
        const root = doc.createElement('div');
        root.style.cssText = 'position:absolute;inset:0;overflow:hidden;background:#08080d;';
        const cover = doc.createElement('img');
        cover.alt = '';
        cover.decoding = 'async';
        cover.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:blur(34px) brightness(.55) saturate(1.1);transform:scale(1.12);opacity:.9;';
        const video = doc.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:transparent;opacity:0;transition:opacity .35s ease;';
        video.addEventListener('error', () => {
            if (!loadedSongId) return;
            video.style.opacity = '0';
            cover.style.opacity = '.9';
            loadedSongId = '';
            loadingSongId = '';
            failedAt = Date.now();
        });
        const shade = doc.createElement('div');
        shade.style.cssText = 'position:absolute;inset:0;background:rgba(0,0,0,.4);pointer-events:none;';
        root.append(cover, video, shade);
        container.append(root);

        let disposed = false;
        let loadedSongId = '';
        let loadingSongId = '';
        let lastCover = '';
        let failedAt = 0;
        let errorReported = false;

        const updateDim = () => {
            const dim = clampNumber(settingsSection.settings.get().mvDim, 0, 80, 40);
            shade.style.background = `rgba(0,0,0,${(dim / 100).toFixed(2)})`;
        };

        const updateCover = () => {
            let url = '';
            try {
                url = context.getCoverUrl() || '';
            } catch {
                url = '';
            }
            if (url === lastCover) return;
            lastCover = url;
            if (url) {
                cover.src = url;
                cover.style.display = 'block';
            } else {
                cover.removeAttribute('src');
                cover.style.display = 'none';
            }
        };

        const resetVideo = () => {
            try {
                video.pause();
                video.removeAttribute('src');
                video.load();
            } catch {
                // ignore
            }
            video.style.opacity = '0';
            loadedSongId = '';
            loadingSongId = '';
            failedAt = 0;
            errorReported = false;
        };

        const loadVideo = async (song) => {
            if (!song || !song.id || loadingSongId === song.id || disposed) return;
            loadingSongId = song.id;
            loadedSongId = '';
            video.style.opacity = '0';
            try {
                const source = await call('getVideoSource', song);
                if (disposed || loadingSongId !== song.id) return;
                if (!source || !source.url) return;
                const backups = Array.isArray(source.backupUrls) ? source.backupUrls.slice() : [];
                const tryPlay = (url) => new Promise((resolve) => {
                    if (disposed || loadingSongId !== song.id) {
                        resolve(false);
                        return;
                    }
                    const onReady = () => {
                        video.removeEventListener('loadeddata', onReady);
                        video.removeEventListener('error', onError);
                        resolve(true);
                    };
                    const onError = () => {
                        video.removeEventListener('loadeddata', onReady);
                        video.removeEventListener('error', onError);
                        if (backups.length > 0) {
                            tryPlay(backups.shift()).then(resolve);
                        } else {
                            resolve(false);
                        }
                    };
                    video.addEventListener('loadeddata', onReady, { once: true });
                    video.addEventListener('error', onError, { once: true });
                    video.src = url;
                    video.load();
                    const started = video.play();
                    if (started && typeof started.catch === 'function') started.catch(() => undefined);
                });
                const ok = await tryPlay(source.url);
                if (disposed || loadingSongId !== song.id) return;
                loadedSongId = song.id;
                if (ok) {
                    video.style.opacity = '1';
                    cover.style.opacity = '.35';
                } else {
                    video.style.opacity = '0';
                    cover.style.opacity = '.9';
                    failedAt = Date.now();
                    if (!errorReported) {
                        errorReported = true;
                        folium.log.warn(`[Bilibili] no MV picture for ${song.id}`);
                    }
                }
            } catch (error) {
                failedAt = Date.now();
                if (!errorReported) {
                    errorReported = true;
                    folium.log.warn(`[Bilibili] MV lookup failed: ${error && error.message ? error.message : error}`);
                }
            } finally {
                if (loadingSongId === song.id) loadingSongId = '';
            }
        };

        const tick = () => {
            if (disposed) return;
            updateDim();
            updateCover();
            if (context.staticMode) {
                if (video.src) resetVideo();
                return;
            }
            // The fullscreen layer draws its own copy of the video; keep the
            // background from decoding the same stream a second time.
            if (mvFullscreenActive) {
                if (!video.paused) video.pause();
                return;
            }
            let state = null;
            try {
                state = folium.playback.getState();
            } catch {
                state = null;
            }
            const song = state && state.song ? state.song : null;
            if (!song || !song.id || song.source !== sourceHandle.id) {
                if (loadedSongId || loadingSongId) resetVideo();
                return;
            }
            if (loadingSongId !== song.id && loadedSongId !== song.id) {
                if (!failedAt || Date.now() - failedAt > 30_000) loadVideo(song);
            }
            if (loadedSongId !== song.id) return;

            const playing = state.state === 'playing';
            const position = Math.max(0, Number(state.position) || 0);
            const duration = Number(video.duration);
            let target = position;
            if (Number.isFinite(duration) && duration > 1 && position > duration + 0.5) {
                target = position % duration;
            }
            if (!video.error && Math.abs(video.currentTime - target) > 0.7) {
                try {
                    video.currentTime = target;
                } catch {
                    // ignore
                }
            }
            if (playing) {
                if (video.paused) {
                    const started = video.play();
                    if (started && typeof started.catch === 'function') started.catch(() => undefined);
                }
            } else if (!video.paused) {
                video.pause();
            }
        };

        const stopTimer = context.every(500, tick);
        const offSettings = settingsSection.settings.onChange(updateDim);
        const offFullscreen = onMvFullscreen((active) => {
            if (active && !video.paused) {
                try {
                    video.pause();
                } catch {
                    // ignore
                }
            }
        });
        const offDispose = context.onDispose(() => {
            disposed = true;
            try {
                stopTimer();
                offSettings();
                offFullscreen();
                offDispose();
            } catch {
                // ignore
            }
            resetVideo();
            try {
                root.remove();
            } catch {
                // ignore
            }
        });
        updateDim();
        updateCover();
        tick();

        return () => {
            disposed = true;
            try {
                stopTimer();
                offSettings();
                offFullscreen();
                offDispose();
            } catch {
                // ignore
            }
            resetVideo();
            try {
                root.remove();
            } catch {
                // ignore
            }
        };
    };

    folium.registries.backgrounds.register({
        id: 'mv',
        label: { 'zh-CN': '哔哩哔哩 MV', en: 'Bilibili MV' },
        order: 420,
        mount: (container, context) => createMvBackground(container, context),
    });

    // ---- fullscreen MV and player-page shortcuts -----------------------
    //
    // The fullscreen picture is a stage layer in `app.overlay`: it covers the
    // player chrome and the lyrics, but it is still only a picture. The host
    // keeps playing the audio, so the equalizer, lyrics cache and every other
    // playback behaviour stay on the host's own path.

    const MVFS = 'bili-mvfs';
    const MV_ICONS = {
        video: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="14" height="14" rx="2"/><path d="m22 7-6 5 6 5V7Z"/></svg>',
        maximize: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
        minimize: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M16 3v3a2 2 0 0 0 2 2h3"/><path d="M8 21v-3a2 2 0 0 0-2-2H3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/></svg>',
        play: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
        pause: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
        close: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    };

    const formatClock = (seconds) => {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    };

    const fullscreenSupported = Boolean(folium.registries.stageLayers && folium.registries.stageLayers.register);
    const progressRegistry = folium.registries.progressButtons;

    const createMvFullscreen = (container, context) => {
        const doc = container.ownerDocument || document;
        const root = doc.createElement('div');
        root.className = `${MVFS}-root`;
        root.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:none;overflow:hidden;background:#000;color:#fff;pointer-events:auto;';
        const style = doc.createElement('style');
        style.textContent = `
            .${MVFS}-root, .${MVFS}-root * { box-sizing: border-box; }
            .${MVFS}-cover { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; filter: blur(36px) brightness(.35); transform: scale(1.12); opacity: .7; transition: opacity .4s ease; }
            .${MVFS}-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; opacity: 0; transition: opacity .35s ease; }
            .${MVFS}-top { position: absolute; top: 0; left: 0; right: 0; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 22px 42px; background: linear-gradient(180deg, rgba(0,0,0,.72), rgba(0,0,0,0)); }
            .${MVFS}-meta { display: flex; align-items: center; gap: 12px; min-width: 0; }
            .${MVFS}-badge { flex: none; font-size: 11px; font-weight: 700; letter-spacing: .08em; padding: 3px 7px; border-radius: 5px; background: #fb7299; color: #fff; }
            .${MVFS}-text { min-width: 0; }
            .${MVFS}-title { font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60vw; }
            .${MVFS}-artist { font-size: 12px; opacity: .68; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 60vw; }
            .${MVFS}-btn { all: unset; box-sizing: border-box; display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; background: rgba(255,255,255,.13); color: #fff; cursor: pointer; transition: background .15s ease, transform .15s ease; }
            .${MVFS}-btn:hover { background: rgba(255,255,255,.24); transform: scale(1.05); }
            .${MVFS}-btn:active { transform: scale(.96); }
            .${MVFS}-btn svg { width: 20px; height: 20px; }
            .${MVFS}-bottom { position: absolute; left: 0; right: 0; bottom: 0; display: flex; flex-direction: column; gap: 8px; padding: 42px 22px 20px; background: linear-gradient(0deg, rgba(0,0,0,.78), rgba(0,0,0,0)); }
            .${MVFS}-row { display: flex; align-items: center; gap: 12px; }
            .${MVFS}-seek { flex: 1; appearance: none; height: 4px; border-radius: 2px; background: rgba(255,255,255,.3); outline: none; cursor: pointer; accent-color: #fb7299; }
            .${MVFS}-seek::-webkit-slider-thumb { appearance: none; width: 12px; height: 12px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 3px rgba(251,114,153,.35); }
            .${MVFS}-time { font-variant-numeric: tabular-nums; font-size: 12px; opacity: .8; min-width: 92px; }
            .${MVFS}-status { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 10px 16px; border-radius: 10px; background: rgba(0,0,0,.55); font-size: 13px; color: rgba(255,255,255,.82); display: none; pointer-events: none; }
            .${MVFS}-center { all: unset; box-sizing: border-box; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); display: grid; place-items: center; width: 64px; height: 64px; border-radius: 50%; background: rgba(0,0,0,.42); color: #fff; cursor: pointer; opacity: 0; transition: opacity .2s ease; pointer-events: none; }
            .${MVFS}-center.is-paused { opacity: 1; pointer-events: auto; }
            .${MVFS}-center svg { width: 28px; height: 28px; }
        `;
        const cover = doc.createElement('img');
        cover.className = `${MVFS}-cover`;
        cover.alt = '';
        const video = doc.createElement('video');
        video.className = `${MVFS}-video`;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        video.setAttribute('playsinline', '');
        const top = doc.createElement('div');
        top.className = `${MVFS}-top`;
        const meta = doc.createElement('div');
        meta.className = `${MVFS}-meta`;
        const badge = doc.createElement('span');
        badge.className = `${MVFS}-badge`;
        badge.textContent = 'MV';
        const textWrap = doc.createElement('div');
        textWrap.className = `${MVFS}-text`;
        const title = doc.createElement('div');
        title.className = `${MVFS}-title`;
        const artist = doc.createElement('div');
        artist.className = `${MVFS}-artist`;
        textWrap.append(title, artist);
        meta.append(badge, textWrap);
        const close = doc.createElement('button');
        close.type = 'button';
        close.className = `${MVFS}-btn`;
        close.innerHTML = MV_ICONS.close;
        close.title = i18n.text('fullscreen.close');
        close.setAttribute('aria-label', close.title);
        top.append(meta, close);
        const bottom = doc.createElement('div');
        bottom.className = `${MVFS}-bottom`;
        const seek = doc.createElement('input');
        seek.type = 'range';
        seek.min = '0';
        seek.max = '1';
        seek.step = '0.1';
        seek.className = `${MVFS}-seek`;
        const row = doc.createElement('div');
        row.className = `${MVFS}-row`;
        const play = doc.createElement('button');
        play.type = 'button';
        play.className = `${MVFS}-btn`;
        play.innerHTML = MV_ICONS.play;
        play.title = i18n.text('fullscreen.play');
        play.setAttribute('aria-label', play.title);
        const time = doc.createElement('span');
        time.className = `${MVFS}-time`;
        time.textContent = '0:00 / 0:00';
        row.append(play, time);
        bottom.append(seek, row);
        const status = doc.createElement('div');
        status.className = `${MVFS}-status`;
        const center = doc.createElement('button');
        center.type = 'button';
        center.className = `${MVFS}-center is-paused`;
        center.innerHTML = MV_ICONS.play;
        center.title = i18n.text('fullscreen.play');
        center.setAttribute('aria-label', center.title);
        root.append(cover, video, center, top, bottom, status);
        container.append(style, root);

        let disposed = false;
        let visible = false;
        let loadedId = '';
        let loadingId = '';
        let loadToken = 0;
        let seekValue = null;
        let lastMetaKey = '';
        let syncTimer = null;

        const getState = () => {
            try {
                return folium.playback.getState();
            } catch {
                return null;
            }
        };
        const ourSong = (song) => Boolean(song && song.source === sourceHandle.id);
        const setStatus = (key) => {
            if (!key) {
                status.style.display = 'none';
                return;
            }
            status.textContent = i18n.text(key);
            status.style.display = 'block';
        };
        const setPlayIcon = (playing) => {
            play.innerHTML = playing ? MV_ICONS.pause : MV_ICONS.play;
            center.innerHTML = playing ? MV_ICONS.pause : MV_ICONS.play;
            center.classList.toggle('is-paused', !playing);
            const label = i18n.text(playing ? 'fullscreen.pause' : 'fullscreen.play');
            play.title = label;
            play.setAttribute('aria-label', label);
            center.title = label;
            center.setAttribute('aria-label', label);
        };
        const updateMeta = (song) => {
            const artists = Array.isArray(song.artists)
                ? song.artists.map((entry) => entry && entry.name).filter(Boolean).join(' · ')
                : '';
            const coverUrl = song.coverUrl
                || (context && typeof context.getCoverUrl === 'function' ? context.getCoverUrl() : '')
                || '';
            const key = `${song.id || ''}|${song.title || ''}|${artists}|${coverUrl}`;
            if (key === lastMetaKey) return;
            lastMetaKey = key;
            title.textContent = song.title || '';
            artist.textContent = artists || (song.data && song.data.author) || '';
            if (coverUrl) {
                cover.src = coverUrl;
                cover.style.display = 'block';
            } else {
                cover.removeAttribute('src');
                cover.style.display = 'none';
            }
        };
        const unloadVideo = () => {
            loadedId = '';
            loadingId = '';
            loadToken += 1;
            try {
                video.pause();
                video.removeAttribute('src');
                video.load();
            } catch {
                // ignore
            }
            video.style.opacity = '0';
        };
        const tryPlay = (url, backups, songId, token) => new Promise((resolve) => {
            if (disposed || !visible || token !== loadToken) {
                resolve(false);
                return;
            }
            let settled = false;
            const cleanup = () => {
                video.removeEventListener('loadeddata', onReady);
                video.removeEventListener('error', onError);
            };
            const onReady = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(true);
            };
            const onError = () => {
                if (settled) return;
                settled = true;
                cleanup();
                if (backups.length > 0) {
                    tryPlay(backups.shift(), backups, songId, token).then(resolve);
                } else {
                    resolve(false);
                }
            };
            video.addEventListener('loadeddata', onReady, { once: true });
            video.addEventListener('error', onError, { once: true });
            video.src = url;
            video.load();
            const started = video.play();
            if (started && typeof started.catch === 'function') started.catch(() => undefined);
        });
        const loadVideo = async (song) => {
            if (disposed || !visible || !song || !ourSong(song)) return;
            if (loadedId === song.id || loadingId === song.id) return;
            loadingId = song.id;
            const token = ++loadToken;
            setStatus('fullscreen.loading');
            video.style.opacity = '0';
            cover.style.opacity = '.7';
            try {
                const source = await call('getVideoSource', song);
                if (disposed || !visible || token !== loadToken) return;
                if (!source || !source.url) {
                    setStatus('fullscreen.noVideo');
                    return;
                }
                const backups = Array.isArray(source.backupUrls) ? source.backupUrls.slice() : [];
                const ok = await tryPlay(source.url, backups, song.id, token);
                if (disposed || !visible || token !== loadToken) return;
                if (ok) {
                    loadedId = song.id;
                    video.style.opacity = '1';
                    cover.style.opacity = '.2';
                    setStatus('');
                } else {
                    setStatus('fullscreen.noVideo');
                    video.style.opacity = '0';
                    cover.style.opacity = '.7';
                    folium.log.warn(`[Bilibili] no fullscreen MV picture for ${song.id}`);
                }
            } catch (error) {
                if (token === loadToken) {
                    setStatus('fullscreen.noVideo');
                    folium.log.warn(`[Bilibili] fullscreen MV lookup failed: ${error && error.message ? error.message : error}`);
                }
            } finally {
                if (loadingId === song.id) loadingId = '';
            }
        };
        const sync = () => {
            if (disposed || !visible) return;
            const state = getState();
            const song = state && state.song;
            if (!ourSong(song)) {
                setMvFullscreen(false);
                return;
            }
            updateMeta(song);
            if (song.id !== loadedId && song.id !== loadingId) void loadVideo(song);
            const playing = state.state === 'playing';
            setPlayIcon(playing);
            const duration = Number(state.duration) || Number(video.duration) || 0;
            if (seekValue === null && duration > 0) {
                const max = String(duration);
                if (seek.max !== max) seek.max = max;
                const value = String(Math.min(duration, Math.max(0, Number(state.position) || 0)));
                if (seek.value !== value) seek.value = value;
                time.textContent = `${formatClock(state.position)} / ${formatClock(duration)}`;
            }
            if (loadedId === song.id) {
                const videoDuration = Number(video.duration);
                let target = Math.max(0, Number(state.position) || 0);
                if (Number.isFinite(videoDuration) && videoDuration > 1 && target > videoDuration + 0.5) {
                    target %= videoDuration;
                }
                if (seekValue === null && Math.abs(video.currentTime - target) > 0.8) {
                    try {
                        video.currentTime = target;
                    } catch {
                        // ignore
                    }
                }
                if (playing) {
                    if (video.paused) {
                        const started = video.play();
                        if (started && typeof started.catch === 'function') started.catch(() => undefined);
                    }
                } else if (!video.paused) {
                    video.pause();
                }
            }
        };
        const show = () => {
            if (disposed) return;
            const state = getState();
            const song = state && state.song;
            if (!ourSong(song)) {
                setMvFullscreen(false);
                return;
            }
            visible = true;
            root.style.display = 'block';
            updateMeta(song);
            sync();
        };
        const hide = () => {
            visible = false;
            root.style.display = 'none';
            unloadVideo();
            setStatus('');
        };

        play.addEventListener('click', () => {
            try {
                folium.playback.toggle();
            } catch {
                // ignore
            }
            sync();
        });
        center.addEventListener('click', () => {
            try {
                folium.playback.toggle();
            } catch {
                // ignore
            }
            sync();
        });
        video.addEventListener('click', () => {
            try {
                folium.playback.toggle();
            } catch {
                // ignore
            }
            sync();
        });
        close.addEventListener('click', () => setMvFullscreen(false));
        seek.addEventListener('pointerdown', () => {
            seekValue = Number(seek.value) || 0;
        });
        seek.addEventListener('input', () => {
            seekValue = Number(seek.value) || 0;
            time.textContent = `${formatClock(seekValue)} / ${formatClock(Number(seek.max) || 0)}`;
        });
        const commitSeek = () => {
            if (seekValue === null) return;
            const value = seekValue;
            seekValue = null;
            try {
                folium.playback.seek(value);
            } catch {
                // ignore
            }
            sync();
        };
        seek.addEventListener('change', commitSeek);
        seek.addEventListener('pointerup', commitSeek);
        const onKeyDown = (event) => {
            if (!visible || event.key !== 'Escape') return;
            event.preventDefault();
            event.stopImmediatePropagation();
            setMvFullscreen(false);
        };
        doc.addEventListener('keydown', onKeyDown, true);

        const eventOffs = ['playback.songChanged', 'playback.stateChanged', 'playback.seeked'].map((type) => folium.events.on(type, sync));
        const offFullscreen = onMvFullscreen((active) => {
            if (active) show();
            else hide();
        });
        syncTimer = setInterval(sync, 250);
        if (mvFullscreenActive) show();

        return () => {
            disposed = true;
            offFullscreen();
            eventOffs.forEach((off) => off());
            clearInterval(syncTimer);
            doc.removeEventListener('keydown', onKeyDown, true);
            hide();
            try {
                root.remove();
                style.remove();
            } catch {
                // ignore
            }
        };
    };

    const createMvProgressButton = (kind) => (container, ctx) => {
        const doc = container.ownerDocument || document;
        const button = doc.createElement('button');
        button.type = 'button';
        button.style.cssText = 'all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;transition:opacity 120ms,transform 120ms;';
        const icon = doc.createElement('span');
        icon.style.cssText = 'display:flex;align-items:center;justify-content:center;width:15px;height:15px;transition:transform 120ms;';
        button.append(icon);
        container.style.cssText = 'display:flex;align-items:center;justify-content:center;width:22px;height:22px;';
        container.append(button);
        let hovered = false;
        let disposed = false;

        const relevantSong = () => {
            const state = getStateSafe();
            return Boolean(state && state.song && state.song.source === sourceHandle.id);
        };
        const getStateSafe = () => {
            try {
                return folium.playback.getState();
            } catch {
                return null;
            }
        };
        const label = () => {
            if (kind === 'toggle') {
                const mode = settingsSection.settings.get().mvMode === true;
                return i18n.text(mode ? 'progress.mvOff' : 'progress.mvOn');
            }
            return i18n.text(mvFullscreenActive ? 'progress.fullscreenExit' : 'progress.fullscreen');
        };
        const paint = () => {
            if (disposed) return;
            const relevant = relevantSong();
            const mode = settingsSection.settings.get().mvMode === true;
            const active = kind === 'toggle' ? mode && relevant : mvFullscreenActive;
            const colors = ctx && typeof ctx.getColors === 'function' ? ctx.getColors() : null;
            const color = colors && colors.text ? colors.text : 'currentColor';
            button.disabled = !relevant;
            button.style.cursor = relevant ? 'pointer' : 'not-allowed';
            button.style.opacity = relevant ? (hovered || active ? '1' : '.72') : '.28';
            icon.style.transform = active ? 'scale(1.06)' : 'scale(1)';
            icon.style.color = active ? '#fb7299' : color;
            if (kind === 'fullscreen') icon.innerHTML = mvFullscreenActive ? MV_ICONS.minimize : MV_ICONS.maximize;
            else icon.innerHTML = MV_ICONS.video;
            const title = label();
            button.title = title;
            button.setAttribute('aria-label', title);
        };
        const toggleMv = () => {
            if (!relevantSong()) {
                folium.ui.toast(i18n.text('progress.notBilibili'), { type: 'info', durationMs: 1600 });
                return;
            }
            if (!canSwitchBackground()) {
                folium.ui.toast(i18n.text('progress.mvUnsupported'), { type: 'info', durationMs: 2000 });
                return;
            }
            const next = settingsSection.settings.get().mvMode !== true;
            settingsSection.settings.set({ mvMode: next });
            applyMvMode(next);
            if (!next) setMvFullscreen(false);
        };
        const toggleFullscreen = () => {
            if (!fullscreenSupported) {
                folium.ui.toast(i18n.text('progress.fullscreenUnsupported'), { type: 'info', durationMs: 2000 });
                return;
            }
            if (mvFullscreenActive) {
                setMvFullscreen(false);
                return;
            }
            if (!relevantSong()) {
                folium.ui.toast(i18n.text('progress.notBilibili'), { type: 'info', durationMs: 1600 });
                return;
            }
            if (settingsSection.settings.get().mvMode !== true) {
                settingsSection.settings.set({ mvMode: true });
                applyMvMode(true);
            }
            try {
                if (folium.ui && typeof folium.ui.navigate === 'function') folium.ui.navigate('player');
            } catch {
                // ignore
            }
            setMvFullscreen(true);
        };
        button.addEventListener('mouseenter', () => {
            hovered = true;
            paint();
        });
        button.addEventListener('mouseleave', () => {
            hovered = false;
            paint();
        });
        button.addEventListener('click', () => {
            if (kind === 'toggle') toggleMv();
            else toggleFullscreen();
        });

        const offColors = ctx && typeof ctx.onChange === 'function' ? ctx.onChange(paint) : () => {};
        const eventOffs = ['playback.songChanged', 'playback.stateChanged'].map((type) => folium.events.on(type, paint));
        const offSettings = settingsSection.settings.onChange(paint);
        const offFullscreen = onMvFullscreen(paint);
        paint();

        return () => {
            disposed = true;
            offColors();
            eventOffs.forEach((off) => off());
            offSettings();
            offFullscreen();
            button.remove();
        };
    };

    const progressHandles = [];
    if (progressRegistry && typeof progressRegistry.register === 'function') {
        progressHandles.push(progressRegistry.register({
            id: 'mv-toggle',
            slot: 'progress.trailing',
            order: 530,
            hideWhenCollapsed: false,
            mount: createMvProgressButton('toggle'),
        }));
        if (fullscreenSupported) {
            progressHandles.push(progressRegistry.register({
                id: 'mv-fullscreen',
                slot: 'progress.trailing',
                order: 540,
                hideWhenCollapsed: false,
                mount: createMvProgressButton('fullscreen'),
            }));
        }
    }

    let fullscreenLayer = null;
    if (fullscreenSupported) {
        fullscreenLayer = folium.registries.stageLayers.register({
            id: 'mv-fullscreen',
            slot: 'app.overlay',
            order: 900,
            interactive: false,
            mount: (container, context) => {
                if (!container || (context && (context.staticMode || context.isPreview))) return () => {};
                return createMvFullscreen(container, context);
            },
        });
    }

    // ---- settings side effects ----------------------------------------

    let lastRecommendationKey = `${currentConfig.recTaste}|${currentConfig.recTags}`;
    let recognitionApplied = currentConfig.recognizeSongTitle;
    const stopWatchingSettings = settingsSection.settings.onChange(() => {
        const next = readConfig();
        currentConfig = next;
        syncConfig();
        if (next.mvMode !== mvApplied) applyMvMode(next.mvMode);
        if (next.recognizeSongTitle !== recognitionApplied) {
            recognitionApplied = next.recognizeSongTitle;
            // Lists already handed to the host keep the old display titles;
            // let it refresh the views that came from this source.
            sourceHandle.changed();
        }
        const key = `${next.recTaste}|${next.recTags}`;
        if (key !== lastRecommendationKey) {
            lastRecommendationKey = key;
            folium.rpc.call('rebuildRecommendations').catch((error) => {
                folium.log.warn('[Bilibili] could not rebuild recommendations', error);
            });
        }
    });

    // Keep the setting in step when the user picks the MV background (or
    // another one) by hand in the background picker.
    let offBackground = null;
    try {
        offBackground = folium.events.on('visualizer.backgroundChanged', (payload) => {
            if (applyingMv) return;
            const background = payload && typeof payload.background === 'string' ? payload.background : '';
            const mvMode = settingsSection.settings.get().mvMode === true;
            if (background === MV_BACKGROUND_ID && !mvMode) {
                settingsSection.settings.set({ mvMode: true });
            } else if (background !== MV_BACKGROUND_ID && mvMode) {
                settingsSection.settings.set({ mvMode: false });
                if (mvFullscreenActive) setMvFullscreen(false);
            }
        });
    } catch {
        offBackground = null;
    }

    // ---- commands ------------------------------------------------------

    const commands = [];
    commands.push(folium.registries.commands.register({
        id: 'toggle-mv',
        label: labelOf('commands.toggleMv'),
        description: labelOf('commands.toggleMvDescription'),
        keywords: ['bilibili', 'b站', 'mv', '视频', '背景'],
        async run() {
            if (!canSwitchBackground()) {
                return { message: i18n.text('commands.toggleMvUnsupported') };
            }
            const next = settingsSection.settings.get().mvMode !== true;
            settingsSection.settings.set({ mvMode: next });
            applyMvMode(next);
            if (!next) setMvFullscreen(false);
            return { message: i18n.text(next ? 'commands.toggleMvOn' : 'commands.toggleMvOff') };
        },
    }));
    commands.push(folium.registries.commands.register({
        id: 'toggle-mv-fullscreen',
        label: labelOf('commands.toggleMvFullscreen'),
        description: labelOf('commands.toggleMvFullscreenDescription'),
        keywords: ['bilibili', 'b站', 'mv', '全屏', 'fullscreen', '视频'],
        async run() {
            if (!fullscreenSupported) {
                return { message: i18n.text('commands.fullscreenUnsupported') };
            }
            if (mvFullscreenActive) {
                setMvFullscreen(false);
                return { message: i18n.text('commands.fullscreenOff') };
            }
            let state = null;
            try {
                state = folium.playback.getState();
            } catch {
                state = null;
            }
            if (!state || !state.song || state.song.source !== sourceHandle.id) {
                return { message: i18n.text('commands.fullscreenNotBilibili') };
            }
            if (settingsSection.settings.get().mvMode !== true) {
                settingsSection.settings.set({ mvMode: true });
                applyMvMode(true);
            }
            try {
                if (folium.ui && typeof folium.ui.navigate === 'function') folium.ui.navigate('player');
            } catch {
                // ignore
            }
            setMvFullscreen(true);
            return { message: i18n.text('commands.fullscreenOn') };
        },
    }));
    commands.push(folium.registries.commands.register({
        id: 'login-cookie',
        label: labelOf('commands.loginCookie'),
        description: labelOf('commands.loginCookieDescription'),
        keywords: ['bilibili', 'b站', 'login', 'cookie', 'sessdata', '登录', '收藏夹'],
        params: [{
            key: 'cookie',
            type: 'text',
            label: labelOf('commands.loginCookieParam'),
            placeholder: i18n.text('commands.loginCookiePlaceholder'),
            defaultValue: '',
        }],
        async run({ values }) {
            const raw = String((values && values.cookie) || '').trim();
            if (!raw) return { message: i18n.text('commands.loginCookieFailed', { message: 'Cookie 为空' }) };
            try {
                const user = await call('loginWithCookie', raw);
                sourceHandle.changed();
                return { message: i18n.text('commands.loginCookieDone', { name: user && user.nickname ? user.nickname : 'B站用户' }) };
            } catch (error) {
                return { message: i18n.text('commands.loginCookieFailed', { message: error && error.message ? error.message : '未知错误' }) };
            }
        },
    }));
    commands.push(folium.registries.commands.register({
        id: 'refresh-favorites',
        label: labelOf('commands.refreshFavorites'),
        description: labelOf('commands.refreshFavoritesDescription'),
        keywords: ['bilibili', 'b站', '收藏夹', '刷新'],
        async run() {
            await call('refreshFavorites');
            sourceHandle.changed();
            return { message: i18n.text('commands.refreshFavoritesDone') };
        },
    }));
    commands.push(folium.registries.commands.register({
        id: 'rebuild-recommendations',
        label: labelOf('commands.rebuildRecommendations'),
        description: labelOf('commands.rebuildRecommendationsDescription'),
        keywords: ['bilibili', 'b站', '推荐', '刷新'],
        async run() {
            await call('rebuildRecommendations');
            return { message: i18n.text('commands.rebuildRecommendationsDone') };
        },
    }));
    commands.push(folium.registries.commands.register({
        id: 'clear-history',
        label: labelOf('commands.clearHistory'),
        description: labelOf('commands.clearHistoryDescription'),
        keywords: ['bilibili', 'b站', '历史', '清空'],
        async run() {
            await call('clearHistory');
            return { message: i18n.text('commands.clearHistoryDone') };
        },
    }));

    // ---- start ---------------------------------------------------------

    syncConfig();
    if (currentConfig.mvMode) {
        const applied = applyMvMode(true);
        if (!applied) folium.log.warn('[Bilibili] MV mode is on, but the background could not be switched');
    }

    return () => {
        try {
            if (mvFullscreenActive) setMvFullscreen(false);
            stopWatchingSettings();
            if (offBackground) offBackground();
            progressHandles.forEach((handle) => handle.unregister());
            if (fullscreenLayer) fullscreenLayer.unregister();
            commands.forEach((command) => command.unregister());
            settingsSection.unregister();
            sourceHandle.unregister();
        } catch (error) {
            folium.log.warn('[Bilibili] cleanup failed', error);
        }
    };
}

const AVAILABLE = Object.freeze({ configured: true });
