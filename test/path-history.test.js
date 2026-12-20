const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createPathHistory, operatingDayBounds } = require('../lib/path-history');
const MapHistory = require('../public/map-history');
const { mapPath } = require('../public/aircraft-map');
const { createPathHistoryHandler } = require('../api/path-history');
const { createAircraftService } = require('../lib/aircraft-service');

function plane(timestamp, extra = {}) {
    return { icao24: 'abc123', callsign: 'SWR123', lastPositionUpdate: timestamp,
        latitude: 46.3, longitude: 6.2, altitude: 1000, heading: 220,
        track: { color: 'purple', points: [] }, ...extra };
}

test('history includes cached trails of aircraft that already left before archiving started', async () => {
    const archive = createPathHistory({ clock: () => 100000000 });
    await archive.recordSnapshot({ aircraft: [plane(100000)], recentTracks: [plane(99030, {
        icao24: 'landed', disappearedAt: 99060, expiresAt: 106260,
        track: { color: 'purple', points: [
            { timestamp: 99000, latitude: 46.4, longitude: 6.3 },
            { timestamp: 99030, latitude: 46.3, longitude: 6.2 }
        ] }
    })] });
    const past = await archive.read(99940);
    const landed = past.aircraft.find(item => item.callsign === 'SWR123');
    assert.ok(landed, 'Retained aircraft must remain in the historical two-hour window');
    assert.equal(landed.track.points.length, 2);
    assert.equal(landed.historicalActive, false);
});

test('cached trails fill earlier gaps without replacing archived measurements or duplicating points', async () => {
    let now = 100000;
    const archive = createPathHistory({ clock: () => now * 1000 });
    await archive.recordSnapshot({ aircraft: [plane(now)] });
    now += 30;
    const snapshot = { aircraft: [plane(now, { track: { color: 'purple', points: [
        { timestamp: 99970, latitude: 46.4, longitude: 6.3 },
        { timestamp: 100000, latitude: 0, longitude: 0 },
        { timestamp: now, latitude: 46.3, longitude: 6.2 },
        { timestamp: now + 1, latitude: 46.3, longitude: 6.2 },
        { timestamp: now - 86401, latitude: 46.3, longitude: 6.2 }
    ] } })] };
    await archive.recordSnapshot(snapshot);
    await archive.recordSnapshot(snapshot);
    const past = (await archive.read(100000)).aircraft[0];
    assert.deepEqual(past.track.points.map(point => point.timestamp), [99970, 100000]);
    assert.equal(past.track.points[0].altitude, null);
    assert.equal(past.altitude, 1000);
    assert.equal(past.latitude, 46.3);
    assert.equal((await archive.read(now)).aircraft[0].track.points.length, 3);
    // A later actual observation can supply measurements for an imported point.
    await archive.recordSnapshot({ aircraft: [plane(99970, { track: { color: 'purple', points: [] } })] });
    assert.equal((await archive.read(99970)).aircraft[0].altitude, 1000);
});

test('history restores trails from the disk cache before the first refresh without upstream requests', async () => {
    const service = createAircraftService({ clock: () => 100000000,
        fetch: () => assert.fail('History must not request upstream data'),
        cacheStore: { read: async () => ({ version: 6, lastFetchTime: 100000000,
            arrivals: { aircraft: [], recentTracks: [plane(99030, { track: { color: 'purple', points: [
                { timestamp: 99000, latitude: 46.4, longitude: 6.3 },
                { timestamp: 99030, latitude: 46.3, longitude: 6.2 }
            ] } })] } }) }
    });
    assert.equal((await service.getPathHistory()).availableFrom, 99000);
    const past = await service.getPathHistory(99940);
    assert.equal(past.aircraft.length, 1);
    assert.equal(past.aircraft[0].historicalActive, false);
    assert.equal(past.aircraft[0].track.points.length, 2);
});

test('archive survives restart, deduplicates observations, clips future points and expires after 24 hours', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'geneva-paths-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'paths.json');
    let now = 100000;
    const clock = () => now * 1000;
    const archive = createPathHistory({ file, clock });
    await archive.recordSnapshot({ aircraft: [plane(now)], generalTraffic: [plane(now, { icao24: 'other' })] });
    await archive.recordSnapshot({ aircraft: [plane(now)] });
    now += 30;
    await archive.recordSnapshot({ aircraft: [plane(now, { latitude: 46.25, altitude: 800 })] });
    const restored = createPathHistory({ file, clock });
    const past = await restored.read(now - 30);
    assert.equal(past.aircraft.length, 1);
    assert.equal(past.generalTraffic.length, 1);
    assert.equal(past.aircraft[0].track.points.length, 1);
    assert.equal(past.aircraft[0].latitude, 46.3);
    assert.equal(past.aircraft[0].altitude, 1000);
    assert.equal((await restored.read(now)).aircraft[0].track.points.length, 2);
    assert.equal((await restored.read()).aircraft, undefined);
    now += 86401;
    assert.equal((await restored.read()).availableFrom, null);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).sessions, []);
});

test('archive splits flight changes and tracking gaps and retains only points in the selected two-hour window', async () => {
    const start = Math.floor(Date.parse('2026-12-20T11:00:00Z') / 1000); // 12:00 CET
    let now = start;
    const archive = createPathHistory({ clock: () => now * 1000 });
    await archive.recordSnapshot({ aircraft: [plane(now)] });
    now += 30;
    await archive.recordSnapshot({ aircraft: [plane(now)] });
    now += 300;
    await archive.recordSnapshot({ aircraft: [plane(now)] });
    now += 30;
    await archive.recordSnapshot({ generalTraffic: [plane(now, { callsign: 'NEW123' })] });
    const result = await archive.read(now);
    assert.equal(result.aircraft.length, 2);
    assert.equal(result.aircraft[0].historicalActive, false);
    assert.equal(result.aircraft[1].historicalActive, true);
    assert.notEqual(result.aircraft[0].icao24, result.aircraft[1].icao24);
    assert.equal(result.generalTraffic.length, 1);
    now += 7201;
    assert.equal((await archive.read(now)).aircraft.length, 0);
    assert.equal((await archive.read()).availableFrom, start);
});

test('brief recording gaps preserve a curved historical trail through a turn', async () => {
    let now = 100_000;
    const archive = createPathHistory({ clock: () => now * 1000 });
    for (const [timestamp, latitude, longitude] of [
        [100_000, 46.20, 6.10], [100_130, 46.25, 6.15],
        [100_260, 46.30, 6.16], [100_390, 46.32, 6.12]
    ]) {
        now = timestamp;
        await archive.recordSnapshot({ aircraft: [plane(timestamp, { latitude, longitude })] });
    }
    const past = await archive.read(now);
    assert.equal(past.aircraft.length, 1);
    assert.deepEqual(past.aircraft[0].track.points.map(point => point.timestamp),
        [100_000, 100_130, 100_260, 100_390]);
    const visiblePath = mapPath(past.aircraft[0], false).match(/class="map-flight-path" d="([^"]+)"/)[1];
    assert.equal((visiblePath.match(/ C /g) || []).length, 3);
});

test('previously saved short path fragments join when history is loaded', async () => {
    const timestamps = [100_000, 100_130, 100_260, 100_390];
    const saved = { version: 1, sessions: timestamps.map(timestamp => ({
        identity: 'abc123:SWR123', id: `abc123:SWR123:${timestamp}`,
        details: { icao24: 'abc123', callsign: 'SWR123' },
        points: [{ timestamp, latitude: 46.3, longitude: 6.2,
            heading: 220, category: 'arrival', color: 'purple' }]
    })) };
    const archive = createPathHistory({ file: 'saved-paths.json', clock: () => 100_390_000,
        storage: { readFile: async () => JSON.stringify(saved) } });
    const past = await archive.read(100_390);
    assert.equal(past.aircraft.length, 1);
    assert.deepEqual(past.aircraft[0].track.points.map(point => point.timestamp), timestamps);
});

test('two hours back shows trails from four hours back through aircraft active at the selected time', async () => {
    let now = 85_599;
    const archive = createPathHistory({ clock: () => now * 1000 });
    const record = async (timestamp, icao24) => {
        now = timestamp;
        await archive.recordSnapshot({ aircraft: [plane(timestamp, { icao24, callsign: icao24 })] });
    };
    await record(85_599, 'outside');
    await record(85_600, 'older');
    await record(85_630, 'older');
    await record(92_770, 'active');
    await record(92_800, 'active');
    await record(92_830, 'future');
    now = 100_000;

    const past = await archive.read(now - 7_200);
    assert.equal(past.windowSeconds, 7_200);
    assert.deepEqual(past.aircraft.map(item => item.callsign).sort(), ['active', 'older']);
    assert.deepEqual(past.aircraft.find(item => item.callsign === 'older').track.points
        .map(point => point.timestamp), [85_600, 85_630]);
    assert.equal(past.aircraft.find(item => item.callsign === 'active').historicalActive, true);
    assert.equal(past.aircraft.find(item => item.callsign === 'older').historicalActive, false);
});

test('archive skips stale, future, grounded and invalid positions', async () => {
    const archive = createPathHistory({ clock: () => 100000000 });
    await archive.recordSnapshot({ aircraft: [plane(99880), plane(100001),
        plane(100000, { onGround: true }), plane(100000, { latitude: null })] });
    assert.equal((await archive.read()).availableFrom, null);
});

test('path API validates time and method and reads history without fetching live aircraft', async () => {
    const reads = [];
    const handler = createPathHistoryHandler({ clock: () => 100000000, read: async at => { reads.push(at); return { at }; } });
    async function request(query, method = 'GET') {
        const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
            status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
        await handler({ url: `/api/path-history${query}`, method }, res);
        return res;
    }
    for (const query of ['?at=', '?at=no', '?at=-1', '?at=1', '?at=14399', '?at=100001', '?at=99999.5', '?all=2', '?all=1&at=99999'])
        assert.equal((await request(query)).code, 400);
    assert.equal((await request('', 'POST')).code, 405);
    assert.equal((await request('')).code, 200);
    const past = await request('?at=99999');
    assert.equal(past.code, 200);
    assert.equal(past.headers['Cache-Control'], 'no-store');
    assert.deepEqual(reads, [null, 99999]);
});

test('path API serves full operating-day archive for all=1', async () => {
    const archive = { availableFrom: 90000, availableTo: 100000, dayStart: 14400, paused: false, windowSeconds: 7200, sessions: [] };
    let archiveCalls = 0;
    const handler = createPathHistoryHandler({
        clock: () => 100000000,
        read: async () => { throw new Error('Should not call read'); },
        readArchive: async () => { archiveCalls += 1; return archive; }
    });
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
        status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ url: '/api/path-history?all=1', method: 'GET' }, res);
    assert.equal(res.code, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(archiveCalls, 1);
    assert.deepEqual(res.body, archive);
});

test('operatingDayBounds anchors to 05:00 Geneva time, caps overnight pause at 01:00, and handles DST', () => {
    const unix = iso => Math.floor(Date.parse(iso) / 1000);
    // Winter daytime (CET, UTC+1): 2026-12-20 13:30 CET -> 12:30Z
    const daytime = operatingDayBounds(Date.parse('2026-12-20T12:30:00Z'));
    assert.equal(daytime.paused, false);
    assert.equal(daytime.dayStart, unix('2026-12-20T04:00:00Z')); // 05:00 CET
    assert.equal(daytime.availableTo, unix('2026-12-20T12:30:00Z'));

    // Late night before 01:00 pause: 2026-12-21 00:30 CET -> 2026-12-20T23:30:00Z
    const lateNight = operatingDayBounds(Date.parse('2026-12-20T23:30:00Z'));
    assert.equal(lateNight.paused, false);
    assert.equal(lateNight.dayStart, unix('2026-12-20T04:00:00Z'));
    assert.equal(lateNight.availableTo, unix('2026-12-20T23:30:00Z'));

    // Overnight pause (01:00-05:00 CET): 2026-12-21 03:00 CET -> 2026-12-21T02:00:00Z
    const paused = operatingDayBounds(Date.parse('2026-12-21T02:00:00Z'));
    assert.equal(paused.paused, true);
    assert.equal(paused.dayStart, unix('2026-12-20T04:00:00Z'));
    assert.equal(paused.availableTo, unix('2026-12-21T00:00:00Z')); // 01:00 CET

    // Exactly 05:00 CET starts a new operating day
    const rollover = operatingDayBounds(Date.parse('2026-12-21T04:00:00Z'));
    assert.equal(rollover.paused, false);
    assert.equal(rollover.dayStart, unix('2026-12-21T04:00:00Z'));

    // Spring-forward DST (2026-03-29: 02:00 CET -> 03:00 CEST)
    const springPause = operatingDayBounds(Date.parse('2026-03-29T01:30:00Z')); // 03:30 CEST
    assert.equal(springPause.paused, true);
    assert.equal(springPause.dayStart, unix('2026-03-28T04:00:00Z')); // 2026-03-28 05:00 CET
    assert.equal(springPause.availableTo, unix('2026-03-29T00:00:00Z')); // 2026-03-29 01:00 CET
    const springDay = operatingDayBounds(Date.parse('2026-03-29T03:00:00Z')); // 05:00 CEST
    assert.equal(springDay.paused, false);
    assert.equal(springDay.dayStart, unix('2026-03-29T03:00:00Z')); // 05:00 CEST

    // Fall-back DST (2026-10-25: 03:00 CEST -> 02:00 CET)
    const fallPause = operatingDayBounds(Date.parse('2026-10-25T01:30:00Z')); // 02:30 CET
    assert.equal(fallPause.paused, true);
    assert.equal(fallPause.dayStart, unix('2026-10-24T03:00:00Z')); // 2026-10-24 05:00 CEST
    assert.equal(fallPause.availableTo, unix('2026-10-24T23:00:00Z')); // 2026-10-25 01:00 CEST
    const fallDay = operatingDayBounds(Date.parse('2026-10-25T04:00:00Z')); // 05:00 CET
    assert.equal(fallDay.paused, false);
    assert.equal(fallDay.dayStart, unix('2026-10-25T04:00:00Z')); // 05:00 CET
});

test('archive prunes strictly at 05:00 Geneva rollover while preserving the previous operating day overnight', async () => {
    const unix = iso => Math.floor(Date.parse(iso) / 1000);
    let nowSec = unix('2026-12-20T18:00:00Z'); // 19:00 CET
    const archive = createPathHistory({ clock: () => nowSec * 1000 });
    await archive.recordSnapshot({ aircraft: [plane(nowSec)] });

    // During 03:00 CET pause the recording from 19:00 CET is still available and availableTo stops at 01:00 CET.
    nowSec = unix('2026-12-21T02:00:00Z'); // 03:00 CET
    const pausedMeta = await archive.read();
    assert.equal(pausedMeta.paused, true);
    assert.equal(pausedMeta.availableFrom, unix('2026-12-20T18:00:00Z'));
    assert.equal(pausedMeta.availableTo, unix('2026-12-21T00:00:00Z'));

    // At 05:00 CET rollover the previous operating day is pruned.
    nowSec = unix('2026-12-21T04:00:00Z'); // 05:00 CET
    const rolledMeta = await archive.read();
    assert.equal(rolledMeta.paused, false);
    assert.equal(rolledMeta.availableFrom, null);
});

test('compact archive slices on the client with parity to server read(at)', async () => {
    const base = Math.floor(Date.parse('2026-12-20T10:00:00Z') / 1000);
    let nowSec = base;
    const archive = createPathHistory({ clock: () => nowSec * 1000 });
    const details = {
        route: {
            airline: { name: 'SWISS', extra: 'drop' },
            origin: { iata_code: 'LHR', icao_code: 'EGLL', name: 'Heathrow', country_name: 'UK' },
            destination: { iata_code: 'GVA', icao_code: 'LSGG', name: 'Geneva' }
        },
        aircraftDetails: { type: 'A220-300', icao_type: 'BCS3', registration: 'HB-JCA', url_photo_thumbnail: 'https://example.com/p.jpg' }
    };
    await archive.recordSnapshot({ aircraft: [plane(base, { ...details, latitude: 46.300001, longitude: 6.100001, altitude: 1200.4, heading: 90.24, velocity: 100.36 })] });
    nowSec = base + 30;
    await archive.recordSnapshot({ generalTraffic: [plane(nowSec, { ...details, latitude: 46.3, longitude: 6.2, altitude: 1100, heading: null, velocity: 95,
        track: { color: '#ff8800', points: [] } })] });
    nowSec = base + 60;
    const rawArchive = await archive.readArchive();
    assert.equal(rawArchive.sessions.length, 1);
    const session = rawArchive.sessions[0];
    assert.equal(session.points[0].length, 8, 'Point with differing category/color carries overrides');
    assert.equal(session.points[1].length, 6, 'Point matching session defaults uses compact 6-tuple');
    assert.equal(session.route.origin.country_name, undefined);
    assert.equal(session.aircraftDetails.registration, undefined);

    const prepared = MapHistory.prepareArchive(rawArchive, nowSec * 1000);
    for (const at of [base, base + 30, base + 200]) {
        const serverView = await archive.read(at);
        const clientView = MapHistory.sliceArchive(prepared, at);
        assert.equal(clientView.historical, true);
        assert.equal(clientView.aircraft.length, serverView.aircraft.length);
        assert.equal(clientView.generalTraffic.length, serverView.generalTraffic.length);
        const serverItem = serverView.aircraft[0] || serverView.generalTraffic[0];
        const clientItem = clientView.aircraft[0] || clientView.generalTraffic[0];
        assert.equal(clientItem.icao24, serverItem.icao24);
        assert.equal(clientItem.callsign, serverItem.callsign);
        assert.equal(clientItem.historicalActive, serverItem.historicalActive);
        assert.equal(clientItem.track.color, serverItem.track.color);
        assert.equal(clientItem.track.points.length, serverItem.track.points.length);
        assert.equal(clientItem.altitude, Math.round(serverItem.altitude));
        if (serverItem.heading === null) assert.equal(clientItem.heading, null);
        else assert.ok(Math.abs(clientItem.heading - serverItem.heading) < 0.2);
    }
});

test('imported historical positions use their preceding movement for plane heading without looking ahead', async () => {
    const archive = createPathHistory({ clock: () => 100000000 });
    await archive.recordSnapshot({ aircraft: [plane(100000, { track: { color: 'purple', points: [
        { timestamp: 99000, latitude: 46.3, longitude: 6.1 },
        { timestamp: 99030, latitude: 46.3, longitude: 6.2 },
        { timestamp: 99060, latitude: 46.3, longitude: 6.2 },
        { timestamp: 99090, latitude: 46.4, longitude: 6.2 }
    ] } })] });
    assert.equal((await archive.read(99000)).aircraft[0].heading, null);
    const east = (await archive.read(99030)).aircraft[0];
    assert.ok(Math.abs(east.heading - 90) < 1, 'Imported points must render a plane pointing east');
    assert.equal((await archive.read(99060)).aircraft[0].heading, east.heading);
    assert.equal((await archive.read(99090)).aircraft[0].heading, 0);
    assert.equal((await archive.read(100000)).aircraft.at(-1).heading, 220);
});
