const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createOpenSky } = require('./opensky');
const { createAdsbdb } = require('./adsbdb');
const { createFlightHistory } = require('./flight-history');
const { createPathHistory } = require('./path-history');
const { addArrivalTracks, addGeneralTraffic, normalizeOpenSkyData, projectAircraftData } = require('./traffic');

const CACHE_DURATION = 30000;
const NEXT_SNAPSHOT_WAIT = 25000; // Below Caddy's 30-second response timeout.
const MAX_STALE_AGE = 600000;
const CACHE_VERSION = 6;
const AIRCRAFT_CACHE_FILE = process.env.AIRCRAFT_CACHE_FILE || path.join(os.tmpdir(), 'geneva-runway-aircraft-cache.json');
const AIRCRAFT_HISTORY_DIR = process.env.AIRCRAFT_HISTORY_DIR || path.join(path.dirname(AIRCRAFT_CACHE_FILE), 'flight-history');
const fileHistoryStore = createFlightHistory({ directory: AIRCRAFT_HISTORY_DIR });
const AIRCRAFT_REFRESH_PAUSE_START_HOUR = 1;
const AIRCRAFT_REFRESH_PAUSE_END_HOUR = 5;
const AIRCRAFT_REFRESH_TIME_ZONE = 'Europe/Zurich';

const fileCacheStore = {
    async read() { return JSON.parse(await fs.readFile(AIRCRAFT_CACHE_FILE, 'utf8')); },
    async write(data) {
        await fs.mkdir(path.dirname(AIRCRAFT_CACHE_FILE), { recursive: true });
        await fs.writeFile(AIRCRAFT_CACHE_FILE, JSON.stringify(data));
    }
};

function isAircraftRefreshPaused(now = Date.now()) {
    const hour = Number(new Intl.DateTimeFormat('en-GB', {
        timeZone: AIRCRAFT_REFRESH_TIME_ZONE,
        hour: '2-digit',
        hourCycle: 'h23'
    }).format(new Date(now)));
    return hour >= AIRCRAFT_REFRESH_PAUSE_START_HOUR && hour < AIRCRAFT_REFRESH_PAUSE_END_HOUR;
}

function createAircraftService({ fetch: fetchImpl = globalThis.fetch, clock = Date.now,
    cacheStore = fileCacheStore, historyStore = fileHistoryStore,
    pathHistory = createPathHistory({ file: cacheStore === fileCacheStore
        ? path.join(path.dirname(AIRCRAFT_CACHE_FILE), 'path-history.json') : null, clock }),
    credentials, schedule = setInterval, waitTimeoutMs = NEXT_SNAPSHOT_WAIT } = {}) {
    const snapshotListeners = new Set();
    const state = {
        cachedData: null, lastFetchTime: 0, refreshPromise: null,
        nextRefreshAt: 0, refreshInterval: null,
        loadPromise: null, loaded: false, refreshWaiters: new Set()
    };
    const openSky = createOpenSky({ fetch: fetchImpl, clock, credentials });
    const adsbdb = createAdsbdb({ fetch: fetchImpl, clock });

    function response(status, body, cacheStatus) {
        return { status, body, headers: { 'Cache-Control': 'no-store', 'X-Cache': cacheStatus } };
    }

    function cachedResponseBody() {
        return {
            ...projectAircraftData(state.cachedData, clock()),
            cacheUpdatedAt: Math.floor(state.lastFetchTime / 1000),
            cacheUpdatedAtMs: state.lastFetchTime
        };
    }

    function waitForNewerSnapshot(after) {
        if (state.lastFetchTime > after) return Promise.resolve();
        return new Promise(resolve => {
            let timer;
            const finish = () => {
                clearTimeout(timer);
                state.refreshWaiters.delete(finish);
                resolve();
            };
            state.refreshWaiters.add(finish);
            timer = setTimeout(finish, waitTimeoutMs);
        });
    }

    async function loadCachedAircraftData() {
        if (state.loaded) return;
        if (!state.loadPromise) {
            state.loadPromise = (async () => {
                try {
                    const cache = await cacheStore.read();
                    if (cache?.version === CACHE_VERSION && cache.arrivals && Number.isFinite(cache.lastFetchTime)) {
                        state.lastFetchTime = cache.lastFetchTime;
                        state.cachedData = cache.arrivals;
                        adsbdb.restoreCache(cache.enrichment);
                        try {
                            await pathHistory.recordSnapshot(state.cachedData);
                        } catch (error) {
                            console.warn('Failed to restore cached path history:', error.message);
                        }
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') console.warn('Failed to read aircraft cache file:', error.message);
                } finally {
                    state.loaded = true;
                }
            })();
        }
        await state.loadPromise;
    }

    async function saveCachedAircraftData(data) {
        state.cachedData = data;
        state.lastFetchTime = clock();
        try {
            await cacheStore.write({
                version: CACHE_VERSION,
                arrivals: state.cachedData,
                lastFetchTime: state.lastFetchTime,
                enrichment: adsbdb.snapshotCache()
            });
        } catch (error) {
            console.warn('Failed to write aircraft cache file:', error.message);
        }
        for (const notify of state.refreshWaiters) notify();
        for (const notify of snapshotListeners) {
            try { notify(); } catch { /* Notifications cannot fail an aircraft refresh. */ }
        }
    }

    async function refreshAircraftData() {
        await loadCachedAircraftData();
        const statesResponse = await openSky.fetchStates();
        if (!statesResponse.ok) {
            console.warn(`OpenSky refresh failed with ${statesResponse.status}`);
            return false;
        }
        const normalization = {};
        const normalizedData = normalizeOpenSkyData(statesResponse.data, normalization);
        console.log(`OpenSky state filtering: ${normalization.stateCount} received; ${normalization.inBoundsAircraftCount} inside search bounds; ${normalization.outsideBoundsCount} outside bounds; ${normalization.invalidPositionCount} without valid position`);
        const arrivals = await adsbdb.enrichGvaArrivals(normalizedData);
        const withTracks = addArrivalTracks(arrivals, state.cachedData, clock());
        const withTraffic = addGeneralTraffic(withTracks, normalizedData, state.cachedData, clock());
        const data = await adsbdb.enrichGeneralTraffic(withTraffic);
        await saveCachedAircraftData(data);
        try {
            await pathHistory.recordSnapshot(data);
        } catch (error) {
            console.warn('Failed to write path history:', error.message);
        }
        try {
            await historyStore.recordSnapshot(data);
        } catch (error) {
            console.warn('Failed to write flight history:', error.message);
        }
        console.log(`Successfully refreshed cache from OpenSky with ${data.aircraft.length} confirmed Geneva arrivals`);
        return true;
    }

    function refreshAircraftDataOnce() {
        if (state.refreshPromise) return state.refreshPromise;
        if (clock() < state.nextRefreshAt) return Promise.resolve(false);
        // Limit attempts, including failures, across both polling and the scheduler.
        state.nextRefreshAt = clock() + CACHE_DURATION;
        state.refreshPromise = refreshAircraftData()
            .catch(error => {
                console.warn('Aircraft refresh failed:', error.message);
                return false;
            })
            .finally(() => { state.refreshPromise = null; });
        return state.refreshPromise;
    }

    function startAircraftRefreshScheduler() {
        if (state.refreshInterval) return;

        const refresh = () => {
            // Retention still advances during the overnight pause or upstream outages.
            void pathHistory.read().catch(error => console.warn('Failed to prune path history:', error.message));
            if (!isAircraftRefreshPaused(clock())) void refreshAircraftDataOnce();
        };
        refresh();
        state.refreshInterval = schedule(refresh, CACHE_DURATION);
        state.refreshInterval.unref?.();
    }

    async function getAircraftData({ after = null } = {}) {
        try {
            await loadCachedAircraftData();
            if (Number.isFinite(after) && state.cachedData && state.lastFetchTime <= after) {
                if (!isAircraftRefreshPaused(clock()) && clock() - state.lastFetchTime >= CACHE_DURATION)
                    void refreshAircraftDataOnce();
                await waitForNewerSnapshot(after);
            }
            if (isAircraftRefreshPaused(clock())) {
                if (state.cachedData) return response(200, cachedResponseBody(), 'PAUSED');
                return {
                    status: 503,
                    body: { error: 'Aircraft tracking is paused between 01:00 and 05:00 Geneva time.' },
                    headers: { 'Cache-Control': 'no-store', 'X-Cache': 'PAUSED' }
                };
            }
            const age = clock() - state.lastFetchTime;
            if (state.cachedData && age < MAX_STALE_AGE) {
                if (age < CACHE_DURATION) {
                    console.log(`Returning fresh cached data (${Math.round(age / 1000)}s old)`);
                    return response(200, cachedResponseBody(), 'HIT');
                }
                console.log(`Returning stale cached data (${Math.round(age / 1000)}s old) while refreshing in the background`);
                refreshAircraftDataOnce();
                return response(200, cachedResponseBody(), 'STALE-REFRESHING');
            }
            console.log('No cache available, fetching from OpenSky...');
            const refreshed = await refreshAircraftDataOnce();
            if (refreshed) return response(200, cachedResponseBody(), 'MISS');
            return { status: 503, body: { error: 'Service temporarily unavailable - OpenSky API could not refresh.' }, headers: {} };
        } catch (error) {
            console.error('Error fetching from OpenSky API:', error);
            if (state.cachedData) return response(200, cachedResponseBody(), 'STALE-ERROR');
            return { status: 500, body: { error: 'Failed to fetch aircraft data' }, headers: {} };
        }
    }

    function getFlightHistory(days, offset = 0) {
        return historyStore.readDays(days, clock(), offset);
    }

    function getFlightHistoryRange(from, to) {
        return historyStore.readRange(from, to, clock());
    }

    function getFlightHistoryDates() {
        return historyStore.availableDates(clock());
    }

    async function getLastArrival() {
        await loadCachedAircraftData();
        const nowSeconds = clock() / 1000;
        const tracks = (state.cachedData?.recentTracks || [])
            .filter(track => Number.isFinite(track.expiresAt) && track.expiresAt > nowSeconds)
            .map(track => ({ track, time: Number.isFinite(track.disappearedAt)
                ? track.disappearedAt : track.expiresAt - 2 * 60 * 60 }))
            .filter(entry => entry.time <= nowSeconds)
            .sort((first, second) => second.time - first.time);
        if (!tracks.length) return null;
        const { track, time } = tracks[0];
        return {
            direction: ['04', '22'].includes(track.approachDirection) ? track.approachDirection : 'unknown',
            callsign: track.callsign || track.icao24 || 'Unknown aircraft',
            estimatedLandingAt: time * 1000,
            stale: clock() - state.lastFetchTime >= MAX_STALE_AGE,
            source: 'recent-arrival'
        };
    }

    // A read-only view of retained arrivals for notifications. Never refreshes
    // OpenSky; return the full sequence so consumers cannot miss a pair between
    // checks. Reappearing records of the same flight keep the same identity.
    async function getRunwayArrivals() {
        await loadCachedAircraftData();
        const now = clock();
        const arrivals = (state.cachedData?.recentTracks || [])
            .filter(track => typeof track.icao24 === 'string' && Number.isFinite(track.expiresAt) && track.expiresAt * 1000 > now)
            .map(track => ({
                id: `${track.icao24.toLowerCase()}:${String(track.callsign || '').trim().toUpperCase()}`,
                icao24: track.icao24.toLowerCase(), callsign: track.callsign || track.icao24,
                direction: ['04', '22'].includes(track.approachDirection) ? track.approachDirection : 'unknown',
                estimatedLandingAt: (Number.isFinite(track.disappearedAt) ? track.disappearedAt : track.expiresAt - 7200) * 1000
            }))
            .filter(arrival => arrival.estimatedLandingAt <= now)
            .sort((a, b) => a.estimatedLandingAt - b.estimatedLandingAt || a.id.localeCompare(b.id));
        return { arrivals, stale: !state.cachedData || now - state.lastFetchTime >= MAX_STALE_AGE };
    }

    // Notifications only inspect the latest cached live arrivals, never refresh.
    async function getBusyArrivals() {
        await loadCachedAircraftData();
        const now = clock();
        const aircraft = state.cachedData?.aircraft || [];
        const identities = new Set(aircraft.filter(item => typeof item.icao24 === 'string' &&
            item.onGround !== true && Number.isFinite(item.lastPositionUpdate) &&
            item.lastPositionUpdate * 1000 <= now && now - item.lastPositionUpdate * 1000 < 120_000)
            .map(item => item.icao24.toLowerCase()));
        return { count: identities.size, observedAt: state.lastFetchTime,
            stale: !state.cachedData || now < state.lastFetchTime || now - state.lastFetchTime >= 120_000 };
    }

    // Fresh live Geneva arrivals only; no projection, retained history or fetch.
    async function getHoldingArrivals() {
        await loadCachedAircraftData();
        const now = clock();
        const arrivals = [...new Map((state.cachedData?.aircraft || [])
            .filter(item => typeof item.icao24 === 'string' && item.icao24 && item.onGround !== true &&
                Number.isFinite(item.lastPositionUpdate) && item.lastPositionUpdate * 1000 <= now &&
                now - item.lastPositionUpdate * 1000 < 120_000)
            .map(item => {
                const icao = item.icao24.toLowerCase();
                const callsign = String(item.callsign || '').trim().toUpperCase();
                return [icao, { id: `${icao}:${callsign}`, callsign: callsign || icao,
                    observedAt: item.lastPositionUpdate * 1000 }];
            })).values()];
        return { arrivals, observedAt: state.lastFetchTime,
            stale: !state.cachedData || now < state.lastFetchTime || now - state.lastFetchTime >= 120_000 };
    }

    // Read actual cached observations. Never use projected altitude/position.
    async function getGoAroundArrivals() {
        await loadCachedAircraftData();
        const now = clock();
        const arrivals = (state.cachedData?.aircraft || []).filter(item => typeof item.icao24 === 'string' && item.icao24)
            .map(item => {
                const icao = item.icao24.toLowerCase();
                const callsign = String(item.callsign || '').trim().toUpperCase();
                return { id: `${icao}:${callsign}`, callsign: callsign || icao,
                    observedAt: item.lastPositionUpdate * 1000, latitude: item.latitude, longitude: item.longitude,
                    altitude: item.altitude, heading: item.heading, verticalRate: item.verticalRate, onGround: item.onGround };
            });
        return { arrivals, observedAt: state.lastFetchTime,
            stale: !state.cachedData || now < state.lastFetchTime || now - state.lastFetchTime >= 120_000 };
    }
    function subscribeAircraftSnapshots(notify) {
        snapshotListeners.add(notify);
        return () => snapshotListeners.delete(notify);
    }

    async function getPathHistory(at = null) {
        await loadCachedAircraftData();
        return pathHistory.read(at);
    }

    async function getPathHistoryArchive() {
        await loadCachedAircraftData();
        return pathHistory.readArchive();
    }

    return { getAircraftData, getPathHistory, getPathHistoryArchive, getFlightHistory, getFlightHistoryRange, getFlightHistoryDates, getLastArrival, getRunwayArrivals, getBusyArrivals, getHoldingArrivals, getGoAroundArrivals, subscribeAircraftSnapshots,
        refreshAircraftDataOnce, startAircraftRefreshScheduler };
}

const defaultService = createAircraftService();
module.exports = { createAircraftService, isAircraftRefreshPaused,
    getAircraftData: defaultService.getAircraftData,
    getPathHistory: defaultService.getPathHistory,
    getPathHistoryArchive: defaultService.getPathHistoryArchive,
    getFlightHistory: defaultService.getFlightHistory,
    getFlightHistoryRange: defaultService.getFlightHistoryRange,
    getFlightHistoryDates: defaultService.getFlightHistoryDates,
    getLastArrival: defaultService.getLastArrival,
    getRunwayArrivals: defaultService.getRunwayArrivals,
    getBusyArrivals: defaultService.getBusyArrivals,
    getHoldingArrivals: defaultService.getHoldingArrivals,
    getGoAroundArrivals: defaultService.getGoAroundArrivals,
    subscribeAircraftSnapshots: defaultService.subscribeAircraftSnapshots,
    refreshAircraftDataOnce: defaultService.refreshAircraftDataOnce,
    startAircraftRefreshScheduler: defaultService.startAircraftRefreshScheduler };
