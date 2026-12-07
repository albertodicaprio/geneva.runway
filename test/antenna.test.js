const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
    resolveAntennaConfig,
    parseDfStats,
    normalizeMonitor,
    normalizeFlights,
    summarizeLiveFlights
} = require('../lib/antenna');
const { createAntennaService } = require('../lib/antenna-service');
const { createAntennaHistory } = require('../lib/antenna-history');
const { summarizeAntennaPeriod } = require('../lib/antenna-stats');
const { createAntennaHandler } = require('../api/antenna');
const GenevaAntenna = require('../public/antenna');

const SAMPLE_MONITOR = {
    ac_map_size: '3',
    build_arch: 'static_arm64',
    build_flavour: 'generic',
    build_os: 'Linux',
    build_revision: 'T202606020616',
    build_timetamp: 'Jun  2 2026 06:32:36',
    build_version: '1.0.57-1',
    cfg_bs: 'yes',
    cfg_raw: 'no',
    cfg_receiver: 'dvbt',
    d11_map_size: '4',
    'df-stats': '21,0,0,0,d8,22,0,0,0,0,0,3e,0,0,0,0,1,9b,6,0,d0,44,0,0,0,0,0,0,0,0,0,0',
    'df-stats-since': '1795900553',
    dns_queries: '16',
    feed_alias: 'T-LSGG189',
    feed_configured_mode: 'UDP',
    feed_current_mode: 'UDP',
    feed_current_server: 't-feeder.flightradar24.com',
    feed_last_ac_sent_num: '1',
    feed_last_ac_sent_time: '1795900608',
    feed_last_attempt_time: '1795745734',
    feed_last_connected_time: '1795745734',
    feed_last_disconnected_time: '1795745682',
    feed_legacy_id: '92809',
    feed_num_ac_adsb_tracked: '1',
    feed_num_ac_non_adsb_tracked: '2',
    feed_num_ac_tracked: '3',
    feed_status: 'connected',
    feed_status_code: '-1',
    feed_status_message: '',
    feed_type: 'adsb',
    fr24key: 'super-secret-fr24-key',
    gps_tods: '0',
    last_json_utc: '1795900536',
    last_rx_connect_status: 'OK',
    last_rx_connect_time: '1795836275',
    last_rx_global_timeout: '1795836269',
    local_tods: '76604',
    'mlat-ok': 'NOT-PERMITTED',
    'mlat-started': 'FINISHED',
    mlat_problem: 'mlat-disabled',
    msg_ring_full: 'false',
    msg_ring_length: '0',
    ntp_queries: '37',
    num_global_timeouts: '10',
    num_messages: '3171301',
    num_resyncs: '0',
    open_fds: '8',
    rx_connected: '1',
    time_update_utc: '1795900553',
    timestamp_source: 'SYSTEM-VALIDATED',
    timing_is_valid: '1',
    timing_last_drift: '+0.004',
    timing_last_offset: '+0.000',
    timing_last_result: 'success',
    timing_source: 'timesyncd',
    timing_time_last_success: '1795900115',
    timing_time_since_last_success: '1200'
};

const SAMPLE_FLIGHTS = {
    '3c55c9': ['3c55c9', 0, 0, 0, 0, 0, '0000', 0, '', '', 1795900560, '', '', '', false, 0, ''],
    '4b18f2': ['4b18f2', 46.59, 7.184, 49.566013, 25900, 402, '1000', 0, '', '', 1795900575, '', '', '', false, -1120, 'EDW115'],
    '4b5de1': ['4b5de1', 0, 0, 0, 0, 0, '0000', 0, '', '', 1795900588, '', '', '', false, 0, '']
};

test('resolveAntennaConfig derives URLs, validates coordinates, and rejects non-HTTP schemes', () => {
    const empty = resolveAntennaConfig({});
    assert.equal(empty.configured, false);
    assert.equal(empty.location, null);

    const valid = resolveAntennaConfig({
        FR24_FEEDER_URL: 'http://antenna.local:8754',
        ANTENNA_LAT: '46.2381',
        ANTENNA_LON: '6.1093'
    });
    assert.equal(valid.configured, true);
    assert.equal(valid.monitorUrl, 'http://antenna.local:8754/monitor.json');
    assert.equal(valid.flightsUrl, 'http://antenna.local:8754/flights.json');
    assert.deepEqual(valid.location, { lat: 46.2381, lon: 6.1093 });

    const invalid = resolveAntennaConfig({ FR24_FEEDER_URL: 'file:///etc/passwd' });
    assert.equal(invalid.configured, false);
    assert.equal(invalid.invalidConfig, true);
});

test('parseDfStats and normalizeMonitor decode hex DF counters and strip fr24key', () => {
    const df = parseDfStats(SAMPLE_MONITOR['df-stats']);
    assert.equal(df.byDf[0], 0x21);
    assert.equal(df.byDf[4], 0xd8);
    assert.equal(df.byDf[17], 0x9b);
    assert.equal(df.byDf[20], 0xd0);
    assert.equal(df.total, 0x21 + 0xd8 + 0x22 + 0x3e + 0x1 + 0x9b + 0x6 + 0xd0 + 0x44);

    const monitor = normalizeMonitor(SAMPLE_MONITOR);
    assert.equal(JSON.stringify(monitor).includes('super-secret-fr24-key'), false);
    assert.equal(monitor.feeder.alias, 'T-LSGG189');
    assert.equal(monitor.receiver.numMessages, 3171301);
    assert.equal(monitor.timing.lastDriftSec, 0.004);
    assert.equal(monitor.mlat.ok, 'NOT-PERMITTED');
});

test('normalizeFlights handles ADS-B and Mode-S entries and computes distance and sector', () => {
    const flights = normalizeFlights(SAMPLE_FLIGHTS, { location: { lat: 46.2381, lon: 6.1093 } });
    assert.equal(flights.length, 3);
    const adsb = flights[0];
    assert.equal(adsb.icao24, '4b18f2');
    assert.equal(adsb.mode, 'adsb');
    assert.equal(adsb.callsign, 'EDW115');
    assert.equal(adsb.altitudeFt, 25900);
    assert.equal(adsb.speedKt, 402);
    assert.equal(adsb.squawk, '1000');
    assert.ok(adsb.distanceKm > 80 && adsb.distanceKm < 100);
    assert.equal(adsb.sector, 'ENE');

    const modes = flights.slice(1);
    assert.ok(modes.every(f => f.mode === 'modes' && f.latitude === null && f.distanceKm === null));
    const summary = summarizeLiveFlights(flights);
    assert.equal(summary.adsbCount, 1);
    assert.equal(summary.modesCount, 2);
    assert.equal(summary.withCallsignCount, 1);
});

test('antenna service enriches ADS-B and Mode-S aircraft with ADSBdb, redacts secrets, and tolerates feeder outages', async t => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'geneva-antenna-svc-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const historyDir = path.join(tmpDir, 'history');
    const cacheFile = path.join(tmpDir, 'cache.json');
    let now = Date.parse('2026-11-28T21:15:53Z');
    let feederOnline = true;
    const seenUrls = [];

    const jsonResponse = (data, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => data
    });

    const mockFetch = async url => {
        const href = String(url);
        seenUrls.push(href);
        if (href.endsWith('/monitor.json')) {
            if (!feederOnline) throw new Error('ECONNREFUSED http://antenna.local:8754/monitor.json');
            return jsonResponse(SAMPLE_MONITOR);
        }
        if (href.endsWith('/flights.json')) {
            if (!feederOnline) throw new Error('ECONNREFUSED http://antenna.local:8754/flights.json');
            return jsonResponse(SAMPLE_FLIGHTS);
        }
        if (href.includes('/v0/aircraft/4b18f2')) {
            return jsonResponse({ response: { aircraft: { registration: 'HB-JLT', icao_type: 'A320', type: 'Airbus A320-214', registered_owner: 'Edelweiss Air' } } });
        }
        if (href.includes('/v0/aircraft/3c55c9')) {
            return jsonResponse({ response: { aircraft: { registration: 'D-ABYT', icao_type: 'B748', type: 'Boeing 747-8', registered_owner: 'Lufthansa' } } });
        }
        if (href.includes('/v0/callsign/EDW115')) {
            return jsonResponse({
                response: {
                    flightroute: {
                        callsign: 'EDW115',
                        airline: { name: 'Edelweiss Air' },
                        origin: { iata_code: 'LPA', icao_code: 'GCLP', name: 'Gran Canaria Airport', country_name: 'Spain' },
                        destination: { iata_code: 'ZRH', icao_code: 'LSZH', name: 'Zurich Airport', country_name: 'Switzerland' }
                    }
                }
            });
        }
        return jsonResponse({ response: 'unknown' }, 404);
    };

    const historyStore = createAntennaHistory({ directory: historyDir });
    const service = createAntennaService({
        env: {
            FR24_FEEDER_URL: 'http://antenna.local:8754',
            ANTENNA_LAT: '46.2381',
            ANTENNA_LON: '6.1093',
            ANTENNA_CACHE_FILE: cacheFile,
            ANTENNA_HISTORY_DIR: historyDir
        },
        fetch: mockFetch,
        clock: () => now,
        retryDelayMs: 0,
        historyStore,
        cacheStore: {
            async read() { return JSON.parse(await fs.readFile(cacheFile, 'utf8')); },
            async write(data) { await fs.writeFile(cacheFile, JSON.stringify(data)); }
        }
    });

    const first = await service.getStatus();
    assert.equal(first.configured, true);
    assert.equal(first.stale, false);
    assert.equal(first.snapshot.flights.find(f => f.icao24 === '4b18f2').route.destination.iata_code, 'ZRH');
    assert.equal(first.snapshot.flights.find(f => f.icao24 === '3c55c9').aircraftDetails.registration, 'D-ABYT');
    assert.equal(JSON.stringify(first).includes('antenna.local'), false);
    assert.equal(JSON.stringify(first).includes('super-secret-fr24-key'), false);

    // Feeder goes offline after cache window expires: stale snapshot preserved, URL never leaked.
    feederOnline = false;
    now += 20_000;
    const stale = await service.getStatus();
    assert.equal(stale.stale, true);
    assert.ok(stale.snapshot);
    assert.equal(stale.error.includes('antenna.local'), false);
});

test('antenna history handles counter and DF resets and aggregates multi-day stats', async t => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'geneva-antenna-hist-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
    const history = createAntennaHistory({ directory: tmpDir });

    const makeSnapshot = (iso, numMessages, dfSince, df17Count, flights) => {
        const ts = Math.floor(Date.parse(iso) / 1000);
        return {
            capturedAt: ts,
            monitor: {
                updatedAt: ts,
                feeder: { status: 'connected' },
                receiver: { connected: true, numMessages, numGlobalTimeouts: 2, numResyncs: 0 },
                tracking: { acTracked: flights.length, acAdsbTracked: flights.filter(f => f.mode === 'adsb').length, acNonAdsbTracked: flights.filter(f => f.mode === 'modes').length },
                timing: { lastOffsetSec: 0.001, lastDriftSec: 0.004 },
                dfStats: { since: dfSince, total: df17Count, byDf: { 17: df17Count } }
            },
            flights,
            liveSummary: summarizeLiveFlights(flights)
        };
    };

    const edw = {
        icao24: '4b18f2', callsign: 'EDW115', mode: 'adsb', altitudeFt: 25900, speedKt: 402, squawk: '1000',
        lastSeenAt: Math.floor(Date.parse('2026-11-27T14:00:00Z') / 1000), distanceKm: 91.4, bearingDeg: 64, sector: 'ENE',
        aircraftDetails: { registration: 'HB-JLT', icao_type: 'A320', type: 'Airbus A320', registered_owner: 'Edelweiss Air' },
        route: { airline: { name: 'Edelweiss Air' }, origin: { iata_code: 'LPA', icao_code: 'GCLP', name: 'Gran Canaria' }, destination: { iata_code: 'ZRH', icao_code: 'LSZH', name: 'Zurich' } }
    };
    const modesOnly = {
        icao24: '3c55c9', callsign: null, mode: 'modes', altitudeFt: null, speedKt: null, squawk: null,
        lastSeenAt: Math.floor(Date.parse('2026-11-27T14:00:15Z') / 1000), distanceKm: null, bearingDeg: null, sector: null,
        aircraftDetails: { registration: 'D-ABYT', icao_type: 'B748', type: 'Boeing 747-8', registered_owner: 'Lufthansa' },
        route: null
    };

    // Day 1: 1000 -> 1250 messages (+250), DF window 10 -> 30 (+20)
    await history.recordSnapshot(makeSnapshot('2026-11-27T14:00:00Z', 1000, 100, 10, [edw]));
    await history.recordSnapshot(makeSnapshot('2026-11-27T14:00:15Z', 1250, 100, 30, [edw, modesOnly]));
    // Day 2: feeder restarted (numMessages reset to 40, new dfSince 200 with 15 DF17 frames)
    const edwDay2 = { ...edw, lastSeenAt: Math.floor(Date.parse('2026-11-28T10:00:00Z') / 1000), distanceKm: 135.2, sector: 'SW', bearingDeg: 225 };
    await history.recordSnapshot(makeSnapshot('2026-11-28T10:00:00Z', 40, 200, 15, [edwDay2]));

    const nowMs = Date.parse('2026-11-28T12:00:00Z');
    const dates = await history.availableDates(nowMs);
    assert.deepEqual(dates, ['2026-11-27', '2026-11-28']);

    const docs = await history.readDays(2, nowMs, 0);
    const summary = summarizeAntennaPeriod(docs, 2);
    assert.equal(summary.overview.samples, 3);
    assert.equal(summary.overview.totalMessages, 250 + 40);
    assert.equal(summary.dfBreakdown[0].df, 17);
    assert.equal(summary.dfBreakdown[0].count, 20 + 15);
    assert.equal(summary.overview.distinctAircraft, 2);
    assert.equal(summary.overview.totalSessions, 3);
    assert.equal(summary.overview.adsbSessions, 2);
    assert.equal(summary.overview.modesOnlySessions, 1);
    assert.equal(summary.overview.maxRangeKm, 135.2);
    assert.equal(summary.breakdowns.airlines.items[0].name, 'Edelweiss Air');
});

test('antenna HTTP handler enforces authentication and validates history query parameters', async () => {
    let user = null;
    const handler = createAntennaHandler({
        getUser: () => user,
        clock: () => Date.parse('2026-11-28T12:00:00Z'),
        service: {
            getStatus: async () => ({ configured: true, snapshot: null }),
            getHistoryDates: async () => ['2026-11-28'],
            getHistoryDays: async () => [],
            getHistoryRange: async () => []
        }
    });

    const invoke = async (url, method = 'GET') => {
        const res = {
            headers: {}, statusCode: 200,
            setHeader(k, v) { this.headers[k] = v; },
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; }
        };
        await handler({ method, url }, res);
        return res;
    };

    assert.equal((await invoke('/api/antenna')).statusCode, 401);
    user = { id: 'alice' };
    assert.equal((await invoke('/api/antenna', 'POST')).statusCode, 405);
    assert.equal((await invoke('/api/antenna')).statusCode, 200);
    assert.equal((await invoke('/api/antenna?available=1')).body.dates[0], '2026-11-28');
    assert.equal((await invoke('/api/antenna?history=1&days=99')).statusCode, 400);
    assert.equal((await invoke('/api/antenna?history=1&days=7&offset=1')).statusCode, 400);
    assert.equal((await invoke('/api/antenna?history=1&from=2026-11-29&to=2026-11-28')).statusCode, 400);
    assert.equal((await invoke('/api/antenna?history=1&days=7')).statusCode, 200);
});

test('antenna service fetches feeder endpoints sequentially with Connection: close and retries transient socket drops', async t => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'geneva-antenna-retry-'));
    t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
    let inFlightFeederCalls = 0;
    let maxConcurrentFeederCalls = 0;
    let monitorAttempts = 0;
    const connectionHeaders = [];

    const mockFetch = async (url, options = {}) => {
        const href = String(url);
        if (href.startsWith('http://antenna.local:8754/')) {
            inFlightFeederCalls += 1;
            maxConcurrentFeederCalls = Math.max(maxConcurrentFeederCalls, inFlightFeederCalls);
            connectionHeaders.push(options.headers?.Connection);
            try {
                await new Promise(resolve => setImmediate(resolve));
                if (href.endsWith('/monitor.json')) {
                    monitorAttempts += 1;
                    if (monitorAttempts === 1) throw new TypeError('fetch failed');
                    return { ok: true, status: 200, json: async () => SAMPLE_MONITOR };
                }
                return { ok: true, status: 200, json: async () => ({}) };
            } finally {
                inFlightFeederCalls -= 1;
            }
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };

    const service = createAntennaService({
        env: {
            FR24_FEEDER_URL: 'http://antenna.local:8754',
            ANTENNA_CACHE_FILE: path.join(tmpDir, 'cache.json'),
            ANTENNA_HISTORY_DIR: path.join(tmpDir, 'history')
        },
        fetch: mockFetch,
        retryDelayMs: 0
    });

    const status = await service.getStatus();
    assert.equal(status.stale, false);
    assert.equal(status.error, null);
    assert.equal(monitorAttempts, 2);
    assert.equal(maxConcurrentFeederCalls, 1);
    assert.ok(connectionHeaders.every(header => header === 'close'));
});

test('renderSectorCompass plots 16 compass tips, polar wedges, clean range rings, and accessible fallback table without inline styles', () => {
    const sectors = [
        { sector: 'ENE', samples: 1, maxRangeKm: 73.3 },
        { sector: 'ESE', samples: 4, maxRangeKm: 76.3 },
        { sector: 'N', samples: 0, maxRangeKm: null },
        { sector: 'SW', samples: 2, maxRangeKm: 0 }
    ];

    const html = GenevaAntenna.renderSectorCompass(sectors);
    assert.match(html, /<svg class="antenna-compass" viewBox="0 0 560 500" role="img"/);
    assert.equal((html.match(/class="antenna-compass-sector/g) || []).length, 16);
    for (const dir of ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW']) {
        assert.match(html, new RegExp(`data-sector="${dir}"`));
    }
    assert.equal((html.match(/class="antenna-compass-wedge"/g) || []).length, 3);
    assert.equal((html.match(/class="antenna-compass-dot"/g) || []).length, 3);
    assert.match(html, /73\.3 km/);
    assert.match(html, /1 obs/);
    assert.match(html, /76\.3 km/);
    assert.match(html, /4 obs/);
    assert.match(html, /Rings at 30 · 60 · 90 km/);
    assert.match(html, /<details class="hourly-table">\s*<summary>View sector table<\/summary>/);
    assert.equal(/\bstyle\s*=/i.test(html), false);
});

test('renderHistory renders graphic compass only when sector observations exist and omits legacy grid', () => {
    const makeDoc = () => {
        const ids = ['antennaHistoryRange', 'antennaHistoryContent'];
        const elements = Object.fromEntries(ids.map(id => [id, { textContent: '', innerHTML: '' }]));
        return { elements, doc: { getElementById: id => elements[id] } };
    };

    const baseData = {
        days: 7,
        from: '2026-11-22',
        to: '2026-11-28',
        overview: { samples: 5, totalMessages: 100, distinctAircraft: 2, totalSessions: 2, adsbSessions: 2, modesOnlySessions: 0, peakTracked: 2, avgTracked: 1.5, maxRangeKm: 76.3, maxAltitudeFt: 30000 },
        daily: [],
        hourly: [],
        dfBreakdown: [],
        breakdowns: { total: 2 },
        farthestFlights: [],
        recentSessions: []
    };

    const withSectors = makeDoc();
    GenevaAntenna.renderHistory({
        ...baseData,
        sectors: [
            { sector: 'ENE', samples: 1, maxRangeKm: 73.3 },
            { sector: 'ESE', samples: 4, maxRangeKm: 76.3 }
        ]
    }, withSectors.doc);
    assert.match(withSectors.elements.antennaHistoryContent.innerHTML, /Compass Sector Reception/);
    assert.match(withSectors.elements.antennaHistoryContent.innerHTML, /class="antenna-compass"/);
    assert.doesNotMatch(withSectors.elements.antennaHistoryContent.innerHTML, /antenna-sector-grid/);

    const withoutSectors = makeDoc();
    GenevaAntenna.renderHistory({
        ...baseData,
        sectors: [{ sector: 'N', samples: 0, maxRangeKm: null }]
    }, withoutSectors.doc);
    assert.doesNotMatch(withoutSectors.elements.antennaHistoryContent.innerHTML, /Compass Sector Reception/);
    assert.doesNotMatch(withoutSectors.elements.antennaHistoryContent.innerHTML, /class="antenna-compass"/);
});

test('summarizeAntennaPeriod compresses airport names and merges unnamed entries with the same code', () => {
    const summary = summarizeAntennaPeriod([
        {
            date: '2026-11-28',
            telemetry: {},
            flights: [
                {
                    icao24: '4b18f2',
                    lastSeenAt: 1795900500,
                    origin: { iata: 'CDG', name: 'Charles de Gaulle International Airport' },
                    destination: { iata: 'FCO', name: 'Rome–Fiumicino Leonardo da Vinci International Airport' }
                },
                {
                    icao24: '4b18f3',
                    lastSeenAt: 1795900510,
                    origin: { iata: 'CDG' },
                    destination: { iata: 'ZRH', name: 'Zürich Airport' }
                },
                {
                    icao24: '4b18f4',
                    lastSeenAt: 1795900520,
                    origin: { iata: 'ZRH', name: 'Zürich Airport' },
                    destination: { iata: 'FCO' }
                }
            ]
        }
    ], 1);

    assert.deepEqual(summary.breakdowns.origins, {
        known: 3,
        items: [
            { name: 'CDG (Charles de Gaulle)', count: 2 },
            { name: 'ZRH (Zürich)', count: 1 }
        ]
    });
    assert.deepEqual(summary.breakdowns.destinations, {
        known: 3,
        items: [
            { name: 'FCO (Rome–Fiumicino Leonardo da Vinci)', count: 2 },
            { name: 'ZRH (Zürich)', count: 1 }
        ]
    });
});

test('renderHistory displays only counts in breakdown bar labels without repeating airport names', () => {
    const ids = ['antennaHistoryRange', 'antennaHistoryContent'];
    const elements = Object.fromEntries(ids.map(id => [id, { textContent: '', innerHTML: '' }]));
    const doc = { getElementById: id => elements[id] };

    GenevaAntenna.renderHistory({
        days: 7,
        from: '2026-11-22',
        to: '2026-11-28',
        overview: { samples: 10, totalMessages: 1000, distinctAircraft: 5, totalSessions: 300, adsbSessions: 250, modesOnlySessions: 50, peakTracked: 10, avgTracked: 5, maxRangeKm: 120, maxAltitudeFt: 38000 },
        daily: [],
        hourly: [],
        sectors: [],
        dfBreakdown: [{ df: 17, label: 'Extended Squitter', count: 500, sharePct: 100 }],
        breakdowns: {
            total: 300,
            airlines: { known: 250, items: [{ name: 'easyJet', count: 120 }] },
            origins: { known: 200, items: [{ name: 'CDG (Charles de Gaulle)', count: 150 }] },
            destinations: { known: 200, items: [{ name: 'FCO (Rome–Fiumicino Leonardo da Vinci)', count: 239 }] }
        },
        farthestFlights: [],
        recentSessions: []
    }, doc);

    const html = elements.antennaHistoryContent.innerHTML;
    assert.match(html, /<div class="stats-bar-label"><span>CDG \(Charles de Gaulle\)<\/span><strong>150<\/strong><\/div>/);
    assert.match(html, /<div class="stats-bar-label"><span>FCO \(Rome–Fiumicino Leonardo da Vinci\)<\/span><strong>239<\/strong><\/div>/);
    assert.match(html, /<div class="stats-bar-label"><span>easyJet<\/span><strong>120<\/strong><\/div>/);
    assert.match(html, /<div class="stats-bar-label"><span>DF17 · Extended Squitter<\/span><strong>500 \(100%\)<\/strong><\/div>/);
    assert.doesNotMatch(html, /<strong>[^<]*FCO/);
    assert.doesNotMatch(html, /<strong>[^<]*CDG/);
});
