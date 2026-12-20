const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { genevaDate } = require('../lib/flight-history');

const projectRoot = path.join(__dirname, '..');
let server;
let baseUrl;
let testCacheDir;

test('path history endpoint serves local archive metadata and validates requested times', async () => {
    const response = await fetch(`${baseUrl}/api/path-history`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const metadata = await response.json();
    assert.equal(metadata.windowSeconds, 7200);
    assert.equal(Number.isFinite(metadata.dayStart), true);
    assert.equal(Number.isFinite(metadata.availableTo), true);
    assert.equal(typeof metadata.paused, 'boolean');
    assert.equal(metadata.aircraft, undefined);
    const full = await fetch(`${baseUrl}/api/path-history?all=1`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-encoding'), 'gzip');
    assert.equal(full.headers.get('vary'), 'Accept-Encoding');
    const archive = await full.json();
    assert.equal(Array.isArray(archive.sessions), true);
    assert.equal(archive.sessions.length, 1);
    assert.equal(archive.sessions[0].points.length, 40);
    const history = await fetch(`${baseUrl}/api/path-history?at=${metadata.dayStart}`);
    assert.equal(history.status, 200);
    assert.equal((await history.json()).historical, true);
    assert.equal((await fetch(`${baseUrl}/api/path-history?at=0`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/path-history?all=2`)).status, 400);
});

before(async () => {
    testCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geneva-runway-test-'));
    const today = genevaDate(Date.now());
    const previous = new Date(Date.parse(`${today}T00:00:00Z`) - 2 * 86400000).toISOString().slice(0, 10);
    const directory = path.join(testCacheDir, 'flight-history');
    fs.mkdirSync(directory, { recursive: true });
    for (const [date, category] of [[previous, 'arrival'], [today, 'departure']]) {
        fs.writeFileSync(path.join(directory, `${date}.json`), JSON.stringify({ version: 1, date,
            flights: [{ category, airline: 'Swiss', firstSeenAt: Date.now() / 1000 }] }));
    }
    const { operatingDayBounds } = require('../lib/path-history');
    const startTs = operatingDayBounds(Date.now()).dayStart;
    fs.writeFileSync(path.join(testCacheDir, 'path-history.json'), JSON.stringify({
        version: 1,
        sessions: [{
            identity: 'abc123:SWR123',
            id: `abc123:SWR123:${startTs}`,
            details: { icao24: 'abc123', callsign: 'SWR123' },
            points: Array.from({ length: 40 }, (_, i) => ({
                timestamp: startTs + i * 30,
                latitude: 46.2 + i * 0.005,
                longitude: 6.1 + i * 0.005,
                altitude: 2000 - i * 50,
                heading: 220,
                velocity: 100,
                category: 'arrival',
                color: '#00bfff'
            }))
        }]
    }));
    server = spawn(process.execPath, ['server.js'], {
        cwd: projectRoot,
        env: { ...process.env, PORT: '0', TMPDIR: testCacheDir,
            OPENSKY_NETWORK_CLIENT_ID: '', OPENSKY_NETWORK_CLIENT_SECRET: '' },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    baseUrl = await new Promise((resolve, reject) => {
        let output = '';
        const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 5_000);

        server.stdout.on('data', chunk => {
            output += chunk;
            const match = output.match(/http:\/\/[^:]+:(\d+)/);
            if (match) {
                clearTimeout(timeout);
                resolve(`http://127.0.0.1:${match[1]}`);
            }
        });
        server.once('error', reject);
        server.stderr.on('data', chunk => { output += chunk; });
    });
});

after(() => {
    server?.kill();
    if (testCacheDir) fs.rmSync(testCacheDir, { recursive: true, force: true });
});

test('static responses include restrictive browser security headers', async () => {
    const response = await fetch(`${baseUrl}/`);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
});

test('all pages provide direct navigation and arrivals includes history at the bottom', async () => {
    for (const [path, title, sectionIds] of [
        ['/', 'Geneva Airport plane spotting', ['mapSection']],
        ['/arrivals.html', 'Arrivals', ['aircraftList', 'flightHistory']],
        ['/stats.html', 'Stats', ['landingSummary']],
        ['/weather.html', 'Weather', ['weatherForecast']]
    ]) {
        const response = await fetch(`${baseUrl}${path}`);
        assert.equal(response.status, 200);
        const html = await response.text();
        assert.match(html, new RegExp(`<h1>${title}</h1>`));
        assert.match(html, /href="\/"/);
        assert.match(html, /href="\/arrivals.html"/);
        assert.doesNotMatch(html, /href="\/history.html"/);
        assert.match(html, /href="\/stats.html"/);
        assert.match(html, /href="\/weather.html"/);
        assert.match(html, /id="signIn"/);
        assert.match(html, /id="signOut"/);
        assert.match(html, /src="auth.js"/);
        assert.match(html, /src="telegram.js"/);
        assert.ok(html.indexOf('<h2>Profile</h2>') < html.indexOf('<h2>Telegram Integration</h2>'));
        assert.doesNotMatch(html, /<h2>Settings<\/h2>/);
        assert.ok(html.indexOf('id="nightModeToggle"') < html.indexOf('<h2>Telegram Integration</h2>'));
        assert.ok(html.indexOf('<h2>Telegram Integration</h2>') < html.indexOf('<h3>Alerts</h3>'));
        assert.match(html, /data-user-id=""/);
        assert.ok(html.includes(`href="${path}" aria-current="page"`));
        for (const sectionId of sectionIds) assert.ok(html.includes(`id="${sectionId}"`));
        if (path === '/') {
            assert.match(html, /id="mapHistoryPlay"/);
            assert.match(html, /id="mapHistorySpeedDown"/);
            assert.match(html, /id="mapHistorySpeedUp"/);
            assert.match(html, /id="mapHistorySpeedValue"/);
        }
        if (path === '/arrivals.html') {
            assert.ok(html.indexOf('id="aircraftList"') < html.indexOf('id="flightHistory"'));
            assert.match(html, /id="historyCount"/);
        }
        for (const otherId of ['mapSection', 'aircraftList', 'flightHistory', 'landingSummary']) {
            if (!sectionIds.includes(otherId)) assert.ok(!html.includes(`id="${otherId}"`));
        }
    }
});

test('the old history URL redirects to recent landings on arrivals', async () => {
    for (const method of ['GET', 'HEAD']) {
        const response = await fetch(`${baseUrl}/history.html`, { method, redirect: 'manual' });
        assert.equal(response.status, 301);
        assert.equal(response.headers.get('location'), '/arrivals.html#historyHeading');
    }
});

test('retired aviation weather links redirect to the forecast and the removed API returns 404', async () => {
    for (const method of ['GET', 'HEAD']) {
        const response = await fetch(`${baseUrl}/aviation-weather.html`, { method, redirect: 'manual' });
        assert.equal(response.status, 301);
        assert.equal(response.headers.get('location'), '/weather.html');
    }
    assert.equal((await fetch(`${baseUrl}/api/aviation-weather`)).status, 404);
    const weather = await (await fetch(`${baseUrl}/weather.html`)).text();
    assert.doesNotMatch(weather, /METAR|TAF/);
    assert.equal((weather.match(/class="history-note"/g) || []).length, 1);
    const overview = await (await fetch(`${baseUrl}/`)).text();
    assert.match(overview, /Weather runway estimates:/);
    assert.match(overview, /Wind compass:/);
    assert.match(overview, /Last arrival:/);
});

test('the stats API serves archive summaries without requiring OpenSky', async () => {
    const response = await fetch(`${baseUrl}/api/stats`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const summary = await response.json();
    assert.equal(summary.days, 3);
    assert.equal(summary.landing.total, 1);
    assert.equal(summary.general.total, 0);
    assert.equal(summary.takeoffs.total, 1);
    assert.equal((await fetch(`${baseUrl}/api/stats?days=7`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/stats?days=30`)).status, 403);
    const yesterday = await fetch(`${baseUrl}/api/stats?days=1&offset=1`);
    assert.equal(yesterday.status, 200);
    assert.equal((await yesterday.json()).days, 1);
    assert.equal((await fetch(`${baseUrl}/api/stats?days=7&offset=1`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/stats?days=365`)).status, 400);
});

test('stats availability and date ranges use only recorded Geneva days', async () => {
    const today = genevaDate(Date.now());
    const previous = new Date(Date.parse(`${today}T00:00:00Z`) - 2 * 86400000).toISOString().slice(0, 10);
    const recent = today;
    const missing = new Date(Date.parse(`${today}T00:00:00Z`) - 1 * 86400000).toISOString().slice(0, 10);
    const directory = path.join(testCacheDir, 'flight-history');
    const old = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
    fs.writeFileSync(path.join(directory, `${old}.json`), JSON.stringify({ version: 1, date: old,
        flights: [{ category: 'arrival', airline: 'Hidden' }] }));
    assert.equal((await fetch(`${baseUrl}/api/stats?from=${old}&to=${recent}`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/stats?available=1`, { headers: { Cookie: 'gva-session=forged' } })).status, 200);
    const availability = await fetch(`${baseUrl}/api/stats?available=1`);
    assert.equal(availability.status, 200);
    assert.deepEqual(await availability.json(), { today, dates: [previous, recent], historyLimited: true });
    const range = await fetch(`${baseUrl}/api/stats?from=${previous}&to=${recent}`);
    assert.equal(range.status, 200);
    const summary = await range.json();
    assert.equal(summary.days, 3);
    assert.equal(summary.landing.total, 1);
    assert.equal(summary.takeoffs.total, 1);
    assert.deepEqual(summary.overview, { total: 2, aircraft: 0, airlines: 1, airports: 0, landings: 1, takeoffs: 1, general: 0 });
    const filtered = await fetch(`${baseUrl}/api/stats?from=${previous}&to=${recent}&landingFilter=missing&takeoffsFilter=SWISS`);
    assert.equal(filtered.status, 200);
    const filteredSummary = await filtered.json();
    assert.equal(filteredSummary.landing.total, 0);
    assert.equal(filteredSummary.takeoffs.total, 1);
    assert.deepEqual(filteredSummary.overview, summary.overview);
    const hourlyFiltered = await (await fetch(`${baseUrl}/api/stats?from=${previous}&to=${recent}&hourlyFilter=missing`)).json();
    assert.equal(summary.hourly.reduce((sum, hour) => sum + hour.landings + hour.takeoffs, 0), 2);
    assert.equal(hourlyFiltered.hourly.reduce((sum, hour) => sum + hour.landings + hour.takeoffs, 0), 0);
    assert.deepEqual(hourlyFiltered.overview, summary.overview);
    assert.equal((await fetch(`${baseUrl}/api/stats?from=${missing}&to=${recent}`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/stats?from=2026-02-30&to=${recent}`)).status, 400);
    const future = new Date(Date.parse(`${today}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    assert.equal((await fetch(`${baseUrl}/api/stats?from=${today}&to=${future}`)).status, 400);
});

test('the aircraft API does not allow cross-origin browser access', async () => {
    const response = await fetch(`${baseUrl}/api/aircraft`, { method: 'OPTIONS' });

    assert.equal(response.status, 405);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${baseUrl}/api/aircraft?after=invalid`)).status, 400);
});

test('malformed percent-encoded paths return 400 and leave the server healthy', async () => {
    for (const pathname of ['/%ZZ', '/%E0%A4%A']) {
        const response = await fetch(`${baseUrl}${pathname}`);
        assert.equal(response.status, 400);
        assert.equal(await response.text(), 'Bad request');
    }
    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
});

test('antenna page and API require sign-in while public nav keeps the link hidden', async () => {
    for (const pathname of ['/', '/arrivals.html', '/stats.html', '/weather.html']) {
        const html = await (await fetch(`${baseUrl}${pathname}`)).text();
        assert.match(html, /href="\/antenna\.html" id="antennaNavLink"[^>]*hidden/);
    }
    for (const pathname of ['/antenna.html', '/api/antenna']) {
        const response = await fetch(`${baseUrl}${pathname}`, { headers: { Cookie: 'gva-session=forged' } });
        assert.equal(response.status, 401);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const body = await response.text();
        assert.doesNotMatch(body, /antenna\.local|fr24key/);
    }
});
