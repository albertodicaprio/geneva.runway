const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { fetchWithTimeout } = require('./opensky');
const { createAdsbdb } = require('./adsbdb');
const { createAntennaHistory } = require('./antenna-history');
const { resolveAntennaConfig, normalizeMonitor, normalizeFlights, summarizeLiveFlights } = require('./antenna');

const POLL_INTERVAL_MS = 15_000;
const FEEDER_TIMEOUT_MS = 10_000;
const FEEDER_RETRY_DELAY_MS = 200;
const CACHE_VERSION = 1;
const DEFAULT_CACHE_FILE = process.env.ANTENNA_CACHE_FILE || path.join(
    process.env.AIRCRAFT_CACHE_FILE ? path.dirname(process.env.AIRCRAFT_CACHE_FILE) : os.tmpdir(),
    'geneva-runway-antenna-cache.json'
);
const DEFAULT_HISTORY_DIR = process.env.ANTENNA_HISTORY_DIR || path.join(__dirname, '..', 'data', 'antenna-history');

function createFileCacheStore(filePath) {
    return {
        async read() { return JSON.parse(await fs.readFile(filePath, 'utf8')); },
        async write(data) {
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            const temp = `${filePath}.${process.pid}.tmp`;
            await fs.writeFile(temp, JSON.stringify(data));
            await fs.rename(temp, filePath);
        }
    };
}

function createAntennaService({ env = process.env, fetch: fetchImpl = globalThis.fetch, clock = Date.now,
    cacheStore,
    historyStore = createAntennaHistory({ directory: env.ANTENNA_HISTORY_DIR || DEFAULT_HISTORY_DIR }),
    schedule = setInterval, clearSchedule = clearInterval, retryDelayMs = FEEDER_RETRY_DELAY_MS } = {}) {
    const resolvedCacheStore = cacheStore || createFileCacheStore(env.ANTENNA_CACHE_FILE || DEFAULT_CACHE_FILE);
    const config = resolveAntennaConfig(env);
    const adsbdb = createAdsbdb({ fetch: fetchImpl, clock });
    const state = {
        snapshot: null,
        lastFetchTime: 0,
        lastError: null,
        refreshPromise: null,
        loadPromise: null,
        loaded: false,
        intervalId: null
    };

    async function loadCache() {
        if (state.loaded) return;
        if (!state.loadPromise) {
            state.loadPromise = (async () => {
                try {
                    const cached = await resolvedCacheStore.read();
                    if (cached?.version === CACHE_VERSION) {
                        if (cached.enrichment) adsbdb.restoreCache(cached.enrichment);
                        if (cached.snapshot && Number.isFinite(cached.lastFetchTime)) {
                            state.snapshot = cached.snapshot;
                            state.lastFetchTime = cached.lastFetchTime;
                        }
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') console.warn('Failed to read antenna cache:', error.message);
                } finally {
                    state.loaded = true;
                }
            })();
        }
        await state.loadPromise;
    }

    async function saveCache() {
        try {
            await resolvedCacheStore.write({
                version: CACHE_VERSION,
                lastFetchTime: state.lastFetchTime,
                snapshot: state.snapshot,
                enrichment: adsbdb.snapshotCache()
            });
        } catch (error) {
            console.warn('Failed to write antenna cache:', error.message);
        }
    }

    async function fetchFeederJson(url) {
        const headers = { Accept: 'application/json', Connection: 'close' };
        let lastError;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const result = await fetchWithTimeout(url, { headers }, FEEDER_TIMEOUT_MS, fetchImpl);
                if (!result.ok) throw new Error(`HTTP ${result.status}`);
                return result.data;
            } catch (error) {
                lastError = error;
                if (attempt === 0 && retryDelayMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, retryDelayMs));
                }
            }
        }
        throw lastError;
    }

    async function refresh({ force = false } = {}) {
        await loadCache();
        if (!config.configured) return null;
        if (!force && state.snapshot && clock() - state.lastFetchTime < POLL_INTERVAL_MS) {
            return state.snapshot;
        }
        if (state.refreshPromise) return state.refreshPromise;

        state.refreshPromise = (async () => {
            try {
                // fr24feed's embedded HTTP server drops concurrent/keep-alive sockets;
                // fetch monitor.json and flights.json sequentially with Connection: close.
                const rawMonitor = await fetchFeederJson(config.monitorUrl);
                const rawFlights = await fetchFeederJson(config.flightsUrl);
                const now = clock();
                const monitor = normalizeMonitor(rawMonitor, now);
                const parsedFlights = normalizeFlights(rawFlights, { location: config.location, now });
                const flights = await adsbdb.enrichAircraftList(parsedFlights, monitor.updatedAt);
                const liveSummary = summarizeLiveFlights(flights);
                state.snapshot = {
                    capturedAt: Math.floor(now / 1000),
                    capturedAtMs: now,
                    locationConfigured: Boolean(config.location),
                    monitor,
                    flights,
                    liveSummary
                };
                state.lastFetchTime = now;
                state.lastError = null;
                if (historyStore) {
                    try {
                        await historyStore.recordSnapshot(state.snapshot);
                    } catch (error) {
                        console.warn('Failed to record antenna history:', error.message);
                    }
                }
                await saveCache();
            } catch (error) {
                // Never expose local feeder hostnames/URLs in error messages or logs.
                console.warn('Antenna feeder refresh failed:', error?.cause?.code || error?.code || error?.name || 'unknown');
                state.lastError = 'Local FR24 feeder is currently unreachable.';
            } finally {
                state.refreshPromise = null;
            }
            return state.snapshot;
        })();

        return state.refreshPromise;
    }

    function startScheduler() {
        if (!config.configured || state.intervalId) return;
        void refresh({ force: true });
        state.intervalId = schedule(() => { void refresh(); }, POLL_INTERVAL_MS);
        state.intervalId?.unref?.();
    }

    function stopScheduler() {
        if (!state.intervalId) return;
        clearSchedule(state.intervalId);
        state.intervalId = null;
    }

    async function getStatus() {
        if (!config.configured) {
            return {
                configured: false,
                invalidConfig: config.invalidConfig,
                locationConfigured: Boolean(config.location),
                stale: false,
                error: null,
                snapshot: null
            };
        }
        await refresh();
        const ageMs = state.lastFetchTime ? Math.max(0, clock() - state.lastFetchTime) : null;
        return {
            configured: true,
            invalidConfig: false,
            locationConfigured: Boolean(config.location),
            stale: Boolean(state.lastError) || (ageMs !== null && ageMs >= POLL_INTERVAL_MS * 2),
            error: state.lastError,
            cacheAgeSeconds: ageMs !== null ? Math.floor(ageMs / 1000) : null,
            snapshot: state.snapshot
        };
    }

    return {
        getStatus,
        refresh,
        startScheduler,
        stopScheduler,
        getHistoryDays: (days, offset = 0) => historyStore.readDays(days, clock(), offset),
        getHistoryRange: (from, to) => historyStore.readRange(from, to, clock()),
        getHistoryDates: () => historyStore.availableDates(clock())
    };
}

module.exports = { createAntennaService, POLL_INTERVAL_MS };
