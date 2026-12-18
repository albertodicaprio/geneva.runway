const test = require('node:test');
const assert = require('node:assert/strict');
const { create, projectSnapshot, projectAntennaSnapshot, FETCH_INTERVAL, ANTENNA_FETCH_INTERVAL, DISPLAY_INTERVAL } = require('../public/app');
const { projectAircraftData } = require('../lib/traffic');

function fixture(now) {
    return {
        updatedAt: now / 1000, cacheUpdatedAt: now / 1000,
        positionEstimate: { isEstimated: true },
        aircraft: [{ icao24: 'arrival', callsign: 'ARRIVAL', altitude: 1200, distanceKm: 10,
            velocity: 100, verticalRate: -2, approachDirection: '22' }],
        recentTracks: [{ callsign: 'RECENT', expiresAt: now / 1000 + 3,
            disappearedAt: now / 1000 - 60 }]
    };
}

function setup({ fetch, now, schedule } = {}) {
    const ids = ['nextPlane', 'arrivalCount', 'aircraftList', 'lastUpdated', 'dataStatus',
        'historyCount', 'flightHistory'];
    const elements = Object.fromEntries(ids.map(id => [id, {}]));
    const mapUpdates = [];
    const map = { initCalls: 0, init() { this.initCalls += 1; }, update(value) { mapUpdates.push(value); } };
    const listeners = [];
    const app = create({
        document: { getElementById: id => elements[id], addEventListener: (...args) => listeners.push(args) },
        fetch, now, schedule, map, logger: { error() {} }
    });
    return { app, elements, map, mapUpdates, listeners };
}

test('client projection advances from the received position once per second and stops at 60 seconds', () => {
    const snapshot = {
        updatedAt: 1_000,
        positionEstimate: { estimatedAt: 1_010, isEstimated: true, maximumSecondsAhead: 60 },
        aircraft: [{ latitude: 46.2381, longitude: 6.1093, heading: 90, velocity: 100,
            altitude: 1_000, verticalRate: -2, distanceKm: 0, projectionSeconds: 10, positionEstimated: true }],
        generalTraffic: [], recentTracks: [{ expiresAt: 2_000 }]
    };
    const oneSecond = projectSnapshot(snapshot, 1_011_000);
    const later = projectSnapshot(snapshot, 1_100_000);
    const muchLater = projectSnapshot(snapshot, 1_200_000);
    assert.ok(oneSecond.aircraft[0].longitude > snapshot.aircraft[0].longitude);
    assert.equal(oneSecond.aircraft[0].altitude, 998);
    assert.equal(oneSecond.aircraft[0].projectionSeconds, 11);
    assert.equal(later.aircraft[0].projectionSeconds, 60);
    assert.deepEqual(muchLater.aircraft, later.aircraft);
    assert.equal(snapshot.aircraft[0].altitude, 1_000);
    assert.equal(snapshot.aircraft[0].projectionSeconds, 10);
    assert.equal(oneSecond.recentTracks, snapshot.recentTracks);
});

test('client projection matches the server calculation from the same source position', () => {
    const source = { updatedAt: 1_000, aircraft: [{ latitude: 46.2381, longitude: 6.1093,
        heading: 220, velocity: 120, altitude: 1_500, verticalRate: -3 }] };
    const received = projectAircraftData(source, 1_010_000);
    const expected = projectAircraftData(source, 1_025_000).aircraft[0];
    const actual = projectSnapshot(received, 1_025_000).aircraft[0];
    for (const key of ['latitude', 'longitude', 'altitude', 'distanceKm'])
        assert.ok(Math.abs(actual[key] - expected[key]) < 0.00001, `${key} differs`);
    assert.equal(actual.projectionSeconds, 25);
});

test('a successful poll renders cards, status, history, and the same map snapshot', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const data = fixture(now);
    const { app, elements, mapUpdates } = setup({ now: () => now,
        fetch: async () => ({ ok: true, json: async () => data }) });
    await app.poll();
    assert.equal(app.snapshot, data);
    assert.match(elements.nextPlane.innerHTML, /ARRIVAL/);
    assert.match(elements.aircraftList.innerHTML, /ARRIVAL/);
    assert.equal(elements.arrivalCount.textContent, '1 arrival');
    assert.equal(elements.historyCount.textContent, '1 flight');
    assert.equal(elements.dataStatus.textContent, 'Estimated positions · 0s since last update');
    assert.equal(mapUpdates.at(-1), data);
    now += 4_000;
    app.updateTimeSensitive();
    assert.equal(elements.historyCount.textContent, '0 flights');
    assert.match(elements.flightHistory.innerHTML, /No recent landings/);
    assert.equal(elements.dataStatus.textContent, 'Estimated positions · 4s since last update');
    assert.equal(mapUpdates.at(-1), data);
});

test('one-second display updates move aircraft without another request', async () => {
    let now = 1_000_000;
    const data = fixture(now);
    data.positionEstimate.estimatedAt = now / 1000;
    Object.assign(data.aircraft[0], { latitude: 46.2381, longitude: 6.1093, heading: 90,
        projectionSeconds: 0, positionEstimated: false });
    let requests = 0;
    const { app, mapUpdates } = setup({ now: () => now,
        fetch: async () => { requests += 1; return { ok: true, json: async () => data }; } });
    await app.poll();
    now += DISPLAY_INTERVAL;
    await app.tick();
    assert.equal(requests, 1);
    assert.ok(mapUpdates.at(-1).aircraft[0].longitude > data.aircraft[0].longitude);
    assert.equal(mapUpdates.at(-1).aircraft[0].projectionSeconds, 1);
});

test('browser waits for a newer snapshot instead of waiting 30 seconds to ask again', async () => {
    let now = 1_000_000;
    const urls = [];
    const data = { ...fixture(now), cacheUpdatedAtMs: now };
    const { app } = setup({ now: () => now,
        fetch: async url => {
            urls.push(url);
            return { ok: true, json: async () => data };
        } });
    await app.poll();
    now += DISPLAY_INTERVAL;
    await app.tick();
    assert.deepEqual(urls, ['/api/aircraft', `/api/aircraft?after=${data.cacheUpdatedAtMs}`]);
});

test('failed and rate-limited polls retain the snapshot, update age and expiry, and honor retry limits', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const data = fixture(now);
    let requests = 0;
    const responses = [
        { ok: true, json: async () => data },
        { ok: false, status: 429, json: async () => ({ retryAfter: 10 }) },
        { ok: true, json: async () => ({ ...data, aircraft: [] }) }
    ];
    const { app, elements, mapUpdates } = setup({ now: () => now, fetch: async () => responses[requests++] });
    await app.poll();
    now += FETCH_INTERVAL;
    await app.tick();
    assert.equal(requests, 2);
    assert.equal(app.snapshot, data);
    assert.match(elements.aircraftList.innerHTML, /rate limited/);
    assert.equal(elements.historyCount.textContent, '0 flights');
    assert.equal(elements.dataStatus.textContent, 'Estimated positions · 30s since last update');
    await app.tick();
    assert.equal(requests, 2);
    assert.equal(mapUpdates.at(-1), data);
    now += 10_000;
    await app.tick();
    assert.equal(requests, 3);
    assert.equal(elements.arrivalCount.textContent, '0 arrivals');
    assert.match(elements.aircraftList.innerHTML, /No confirmed Geneva arrivals/);
});

test('Caddy 429 honors Retry-After and resumes polling when the window clears', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    let requests = 0;
    const responses = [
        { ok: false, status: 429, headers: { get: () => '7' }, json: async () => { throw Error('not JSON'); } },
        { ok: true, json: async () => fixture(now) }
    ];
    const { app, elements } = setup({ now: () => now, fetch: async () => responses[requests++] });
    await app.poll();
    assert.match(elements.nextPlane.innerHTML, /Retrying in 7 seconds/);
    now += 6_000;
    await app.tick();
    assert.equal(requests, 1);
    now += FETCH_INTERVAL - 6_000;
    await app.tick();
    assert.equal(requests, 2);
    assert.match(elements.nextPlane.innerHTML, /ARRIVAL/);
});

test('one timer drives polling and expiry without concurrent requests', async () => {
    let resolveRequest;
    let requests = 0;
    const timers = [];
    let now = 100_000;
    const { app, map, listeners } = setup({ now: () => now,
        fetch: () => { requests += 1; return new Promise(resolve => { resolveRequest = resolve; }); },
        schedule: (callback, interval) => timers.push({ callback, interval }) });
    app.start();
    app.start();
    assert.equal(map.initCalls, 1);
    assert.equal(listeners.length, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].interval, DISPLAY_INTERVAL);
    await timers[0].callback();
    assert.equal(requests, 1);
    now += FETCH_INTERVAL;
    await timers[0].callback();
    assert.equal(requests, 1);
    resolveRequest({ ok: true, json: async () => ({ aircraft: [] }) });
    await new Promise(resolve => setImmediate(resolve));
    now += FETCH_INTERVAL;
    const secondPoll = timers[0].callback();
    assert.equal(requests, 2);
    resolveRequest({ ok: true, json: async () => ({ aircraft: [] }) });
    await secondPoll;
});

test('network errors preserve the last snapshot until a later successful poll', async () => {
    const data = fixture(100_000);
    data.recentTracks[0].expiresAt = 190;
    let requests = 0;
    let now = 100_000;
    const { app, elements, mapUpdates } = setup({ now: () => now,
        fetch: async () => {
            requests += 1;
            if (requests === 2) throw Error('offline');
            return { ok: true, json: async () => data };
        } });
    await app.poll();
    now += FETCH_INTERVAL;
    await app.tick();
    assert.equal(app.snapshot, data);
    assert.match(elements.aircraftList.innerHTML, /Unable to load arrival data/);
    assert.equal(elements.historyCount.textContent, '1 flight');
    assert.equal(mapUpdates.at(-1), data);
    now += FETCH_INTERVAL;
    await app.tick();
    assert.match(elements.aircraftList.innerHTML, /ARRIVAL/);
    assert.equal(requests, 3);
});

test('each page renders its own data without initializing the map elsewhere', async () => {
    const data = fixture(Date.parse('2026-01-01T12:00:00Z'));
    for (const pageIds of [
        ['nextPlane', 'lastUpdated'],
        ['arrivalCount', 'aircraftList', 'historyCount', 'flightHistory']
    ]) {
        const elements = Object.fromEntries(['dataStatus', ...pageIds].map(id => [id, {}]));
        let mapInits = 0;
        let mapUpdates = 0;
        const app = create({
            document: { getElementById: id => elements[id] || null, addEventListener() {} },
            fetch: async () => ({ ok: true, json: async () => data }),
            now: () => Date.parse('2026-01-01T12:00:00Z'),
            schedule() {},
            map: { init() { mapInits += 1; }, update() { mapUpdates += 1; } }
        });
        app.start();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(mapInits, pageIds.includes('nextPlane') ? 1 : 0);
        assert.equal(mapUpdates > 0, pageIds.includes('nextPlane'));
        assert.match(elements.dataStatus.textContent, /since last update/);
        if (elements.nextPlane) assert.match(elements.nextPlane.innerHTML, /ARRIVAL/);
        if (elements.aircraftList) assert.match(elements.aircraftList.innerHTML, /ARRIVAL/);
        if (elements.flightHistory) assert.match(elements.flightHistory.innerHTML, /RECENT/);
    }
});

test('antenna polling stays idle when logged out or disabled, projects smoothly, and handles 401 and races', async () => {
    let now = 1_000_000;
    const urls = [];
    let antennaEnabled = false;
    let toggleHandler = null;
    const antennaUpdates = [];
    const elements = Object.fromEntries(['nextPlane', 'lastUpdated', 'dataStatus'].map(id => [id, {}]));
    const doc = {
        documentElement: { dataset: { userId: '' } },
        getElementById: id => elements[id] || null,
        addEventListener() {}
    };
    const antennaPayload = {
        configured: true,
        snapshot: {
            capturedAt: now / 1000,
            flights: [{
                icao24: 'ant1', mode: 'adsb', onGround: false,
                latitude: 46.2381, longitude: 6.1093, heading: 90,
                speedKmh: 360, altitudeM: 2000, verticalRateFpm: -1000, lastSeenAt: now / 1000
            }]
        }
    };
    let antennaResponder = async () => ({ ok: true, status: 200, json: async () => antennaPayload });
    const app = create({
        document: doc,
        now: () => now,
        schedule() {},
        logger: { error() {} },
        win: { addEventListener() {} },
        map: {
            init() {},
            update() {},
            syncAuth() {},
            isAntennaEnabled: () => antennaEnabled,
            setAntennaToggleHandler(fn) { toggleHandler = fn; },
            setAntennaData(value, options) { antennaUpdates.push({ value, options }); }
        },
        fetch: async url => {
            urls.push(url);
            if (url === '/api/antenna') return antennaResponder();
            return { ok: true, status: 200, json: async () => fixture(now) };
        }
    });

    app.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(urls, ['/api/aircraft']);

    // Logged in but checkbox disabled: still no antenna fetch.
    doc.documentElement.dataset.userId = 'user-1';
    await app.tick();
    assert.equal(urls.filter(url => url === '/api/antenna').length, 0);

    // Enable checkbox: fetches immediately.
    antennaEnabled = true;
    toggleHandler(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(urls.filter(url => url === '/api/antenna').length, 1);
    const initialLon = antennaUpdates.at(-1).value.snapshot.flights[0].longitude;
    assert.equal(initialLon, 6.1093);

    // 1s display tick projects position forward without fetching again.
    now += DISPLAY_INTERVAL;
    await app.tick();
    assert.equal(urls.filter(url => url === '/api/antenna').length, 1);
    const projected = antennaUpdates.at(-1);
    assert.ok(projected.value.snapshot.flights[0].longitude > initialLon);
    assert.ok(projected.value.snapshot.flights[0].altitudeM < 2000);
    assert.equal(projected.options?.render, false);
    assert.equal(antennaPayload.snapshot.flights[0].longitude, 6.1093);

    // After ANTENNA_FETCH_INTERVAL, polls again.
    now += ANTENNA_FETCH_INTERVAL;
    await app.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(urls.filter(url => url === '/api/antenna').length, 2);

    // In-flight race: unchecking while fetching discards the response.
    let resolveInFlight;
    antennaResponder = () => new Promise(resolve => { resolveInFlight = resolve; });
    now += ANTENNA_FETCH_INTERVAL;
    const race = app.pollAntenna();
    antennaEnabled = false;
    toggleHandler(false);
    const updatesAfterClear = antennaUpdates.length;
    assert.equal(antennaUpdates.at(-1).value, null);
    resolveInFlight({ ok: true, status: 200, json: async () => antennaPayload });
    await race;
    assert.equal(antennaUpdates.length, updatesAfterClear);

    // 401 clears antenna data and stops polling until re-enabled.
    antennaEnabled = true;
    toggleHandler(true);
    antennaResponder = async () => ({ ok: false, status: 401, json: async () => ({}) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(antennaUpdates.at(-1).value, null);
    const countAfter401 = urls.filter(url => url === '/api/antenna').length;
    now += ANTENNA_FETCH_INTERVAL * 2;
    await app.tick();
    assert.equal(urls.filter(url => url === '/api/antenna').length, countAfter401);

    // Pure projection sanity check.
    const unchanged = projectAntennaSnapshot({ snapshot: { flights: [{ icao24: 'm', mode: 'modes', onGround: false }] } }, now);
    assert.equal(unchanged.snapshot.flights[0].icao24, 'm');
});
