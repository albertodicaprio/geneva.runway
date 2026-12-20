const test = require('node:test');
const assert = require('node:assert/strict');
const { create, prepareArchive, sliceArchive, interpolateHeading } = require('../public/map-history');

const STEP_OFFSETS = [-3600, -300, -60, 60, 300, 3600];

function makeArchive({ availableFrom = 90000, availableTo = 100020, dayStart = 90000, paused = false, sessions } = {}) {
    return {
        availableFrom,
        availableTo,
        dayStart,
        paused,
        windowSeconds: 7200,
        activePositionSeconds: 120,
        sessions: sessions || [{
            id: 'abc123:SWR123:95000',
            callsign: 'SWR123',
            category: 'arrival',
            color: '#00bfff',
            points: [
                [95000, 46.3, 6.2, 1000, 220, 90],
                [99960, 46.25, 6.15, 700, 225, 80]
            ]
        }]
    };
}

function fixture({ nowMs = 100020000 } = {}) {
    let currentNow = nowMs;
    const stepButtons = STEP_OFFSETS.map(offset => ({
        dataset: { historyStep: String(offset) },
        disabled: true,
        handlers: {},
        addEventListener(event, handler) { this.handlers[event] = handler; },
        getAttribute(name) { return name === 'data-history-step' ? String(offset) : null; }
    }));
    const elements = Object.fromEntries(['mapHistoryTime', 'mapHistoryStatus', 'mapHistoryLive', 'mapHistoryPlay',
        'mapHistorySpeed', 'mapHistorySpeedDown', 'mapHistorySpeedUp', 'mapHistorySpeedValue',
        'mapHistoryEarliest', 'mapHistoryLatest', 'mapMode', 'mapPositionNote'].map(id => [id, {
        dataset: {},
        handlers: {},
        disabled: false,
        addEventListener(event, handler) { this.handlers[event] = handler; },
        setAttribute(key, value) { this[key] = value; }
    }]));
    const requests = [];
    const maps = [];
    const frames = new Map();
    let frameSeq = 0;
    let begun = 0;
    const timeline = create({
        document: {
            getElementById: id => elements[id],
            querySelectorAll: selector => selector === '[data-history-step]' ? stepButtons : []
        },
        now: () => currentNow,
        map: { beginHistory() { begun += 1; }, setHistory: value => maps.push(value) },
        fetch: url => new Promise(resolve => requests.push({ url, resolve })),
        requestFrame: callback => { frames.set(++frameSeq, callback); return frameSeq; },
        cancelFrame: id => frames.delete(id)
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    async function flushFrames() {
        const batch = [...frames.entries()];
        frames.clear();
        for (const [, callback] of batch) callback();
        await flush();
    }
    async function stepFrame(ms = 100) {
        currentNow += ms;
        const batch = [...frames.entries()];
        frames.clear();
        for (const [, callback] of batch) callback();
        await flush();
    }
    async function resolve(index, data, ok = true) {
        requests[index].resolve({ ok, json: async () => data });
        await flush();
        await flushFrames();
    }
    async function select(at) {
        elements.mapHistoryTime.value = at;
        elements.mapHistoryTime.handlers.input();
        await flushFrames();
    }
    const stepButton = offset => stepButtons.find(button => Number(button.dataset.historyStep) === offset);
    return {
        elements, stepButtons, stepButton, requests, maps, timeline, resolve, select, flushFrames, stepFrame,
        get pendingFrames() { return frames.size; },
        get begun() { return begun; },
        advance(ms) { currentNow += ms; }
    };
}

test('timeline fetches the full operating-day archive once lazily and slices subsequent steps client-side', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    assert.equal(f.requests[0].url, '/api/path-history');
    await f.resolve(0, { availableFrom: 90010, availableTo: 100020, dayStart: 90000, paused: false });
    assert.equal(f.elements.mapHistoryTime.disabled, false);
    assert.equal(Number(f.elements.mapHistoryTime.min), 90000);
    assert.equal(Number(f.elements.mapHistoryTime.max), 100020);
    assert.equal((Number(f.elements.mapHistoryTime.max) - Number(f.elements.mapHistoryTime.min)) % 30, 0);
    assert.equal(f.requests.length, 1, 'Initial load must only fetch metadata');

    await f.select(95010);
    assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].url, '/api/path-history?all=1');
    assert.equal(f.begun, 1);
    assert.equal(f.elements.mapMode.textContent, 'HISTORY');
    assert.equal(f.maps.length, 0, 'Keep live map visible until archive arrives');

    await f.resolve(1, makeArchive({ availableFrom: 90010, availableTo: 100020, dayStart: 90000 }));
    assert.equal(f.maps.at(-1).historical, true);
    assert.equal(f.maps.at(-1).updatedAt, 95010);
    assert.equal(f.maps.at(-1).aircraft.length, 1);

    // Slider drags, arrow keys, step buttons, and trail seeks do zero additional fetches.
    await f.select(99960);
    assert.equal(f.maps.at(-1).updatedAt, 99960);
    f.elements.mapHistoryTime.handlers.keydown({ key: 'ArrowLeft', preventDefault() {} });
    await f.flushFrames();
    assert.equal(f.maps.at(-1).updatedAt, 99930);
    f.stepButton(-60).handlers.click();
    await f.flushFrames();
    assert.equal(f.maps.at(-1).updatedAt, 99870);
    assert.equal(f.timeline.seek(95012), true);
    await f.flushFrames();
    assert.equal(f.maps.at(-1).updatedAt, 95010, 'Trail seek snaps to 30s steps');
    assert.equal(f.requests.length, 2, 'No extra fetches while exploring history');

    f.elements.mapHistoryLive.handlers.click();
    assert.equal(f.maps.at(-1), null);
    assert.equal(f.elements.mapMode.textContent, 'LIVE POSITION');
    assert.equal(Number(f.elements.mapHistoryTime.value), 100020);
});

test('rapid selections while the initial archive loads share one request and respect Back to live', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 90000, availableTo: 100020, dayStart: 90000, paused: false });
    await f.select(95010);
    f.stepButton(60).handlers.click();
    f.stepButton(300).handlers.click();
    assert.equal(f.requests.length, 2, 'Concurrent loads must be deduplicated');
    await f.resolve(1, makeArchive());
    assert.equal(f.maps.at(-1).updatedAt, 95370, 'Renders the latest selected timestamp');

    // Also test Back to live winning over an in-flight initial load.
    const f2 = fixture({ nowMs: 100020000 });
    f2.timeline.init();
    await f2.resolve(0, { availableFrom: 90000, availableTo: 100020, dayStart: 90000, paused: false });
    await f2.select(95010);
    f2.elements.mapHistoryLive.handlers.click();
    await f2.resolve(1, makeArchive());
    assert.equal(f2.maps.at(-1), null);
    assert.equal(f2.elements.mapMode.textContent, 'LIVE POSITION');
});

test('quick-step buttons enforce Live/min bounds and return to live at max', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 96000, availableTo: 100020, dayStart: 96000, paused: false });
    // In Live mode, forward buttons are disabled and backward buttons are enabled.
    for (const offset of [-3600, -300, -60]) assert.equal(f.stepButton(offset).disabled, false);
    for (const offset of [60, 300, 3600]) assert.equal(f.stepButton(offset).disabled, true);

    f.stepButton(-60).handlers.click();
    await f.resolve(1, makeArchive({ availableFrom: 96000, availableTo: 100020, dayStart: 96000 }));
    assert.equal(Number(f.elements.mapHistoryTime.value), 99960);
    for (const button of f.stepButtons) assert.equal(button.disabled, false);

    // Stepping forward past max returns to Live.
    f.stepButton(60).handlers.click();
    assert.equal(f.elements.mapMode.textContent, 'LIVE POSITION');
    assert.equal(f.maps.at(-1), null);

    // Stepping backward past min clamps to min and disables backward buttons.
    f.stepButton(-3600).handlers.click();
    await f.flushFrames();
    assert.equal(Number(f.elements.mapHistoryTime.value), 96420);
    f.stepButton(-3600).handlers.click();
    await f.flushFrames();
    assert.equal(Number(f.elements.mapHistoryTime.value), 96000);
    for (const offset of [-3600, -300, -60]) assert.equal(f.stepButton(offset).disabled, true);
    for (const offset of [60, 300, 3600]) assert.equal(f.stepButton(offset).disabled, false);
});

test('unavailable archive keeps the displayed map frozen and surfaces a helpful error', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: null, availableTo: 100020, dayStart: 90000, paused: false });
    assert.equal(f.elements.mapHistoryTime.disabled, true);
    for (const button of f.stepButtons) assert.equal(button.disabled, true);
    assert.match(f.elements.mapHistoryStatus.textContent, /Waiting/);

    const f2 = fixture({ nowMs: 100020000 });
    f2.timeline.init();
    await f2.resolve(0, { availableFrom: 90000, availableTo: 100020, dayStart: 90000, paused: false });
    await f2.select(95010);
    await f2.resolve(1, {}, false);
    assert.equal(f2.maps.length, 0);
    assert.match(f2.elements.mapHistoryStatus.textContent, /Unable to load/);
});

test('overnight pause caps timeline end at 01:00 and re-entering history after 60s refreshes in background', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 90000, availableTo: 99900, dayStart: 90000, paused: true });
    assert.equal(Number(f.elements.mapHistoryTime.max), 99900);
    assert.match(f.elements.mapHistoryLatest.textContent, /paused/);

    f.stepButton(-60).handlers.click();
    await f.resolve(1, makeArchive({ availableFrom: 90000, availableTo: 99900, dayStart: 90000, paused: true }));
    assert.equal(f.maps.at(-1).updatedAt, 99840);
    assert.match(f.elements.mapHistoryStatus.textContent, /pause/i);

    f.elements.mapHistoryLive.handlers.click();
    f.advance(61_000);
    f.stepButton(-60).handlers.click();
    await f.flushFrames();
    assert.equal(f.maps.at(-1).updatedAt, 99840, 'Renders immediately from cached archive');
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[2].url, '/api/path-history?all=1');
    await f.resolve(2, makeArchive({
        availableFrom: 90000, availableTo: 99900, dayStart: 90000, paused: true,
        sessions: [{
            id: 'new:TEST1:99840',
            callsign: 'TEST1',
            category: 'arrival',
            color: '#00bfff',
            points: [[99840, 46.3, 6.2, 500, 220, 70]]
        }]
    }));
    assert.equal(f.maps.at(-1).aircraft[0].callsign, 'TEST1');
});

test('sliceArchive interpolates positions, shortest-arc headings, and trail tips without mutating archive or crossing gaps', () => {
    const raw = makeArchive({
        sessions: [
            {
                id: 'a:WRAP:1000',
                callsign: 'WRAP',
                category: 'arrival',
                color: '#00bfff',
                points: [
                    [1000, 46.2, 6.1, 1000, 350, 100],
                    [1030, 46.3, 6.2, 700, 10, 80, 'other'],
                    [1330, 46.4, 6.3, 500, 20, 70]
                ]
            },
            {
                id: 'b:BEAR:1000',
                callsign: 'BEAR',
                category: 'arrival',
                color: '#ffaa00',
                points: [
                    [1000, 46.2, 6.1, 1000, null, 100],
                    [1030, 46.2, 6.2, 900, null, 90]
                ]
            }
        ]
    });
    const prepared = prepareArchive(raw, 1000);
    const mid = sliceArchive(prepared, 1015, { interpolate: true });
    assert.equal(prepared.sessions[0].points.length, 3, 'Archive points must never be mutated');
    assert.equal(mid.aircraft.length, 2, 'Category stays prev.category until next.timestamp');

    const wrap = mid.aircraft.find(item => item.callsign === 'WRAP');
    assert.ok(Math.abs(wrap.latitude - 46.25) < 1e-6);
    assert.ok(Math.abs(wrap.longitude - 6.15) < 1e-6);
    assert.equal(wrap.altitude, 850);
    assert.equal(wrap.velocity, 90);
    assert.ok(Math.abs(wrap.heading - 0) < 1e-6, 'Shortest arc between 350° and 10° is 0°');
    assert.equal(wrap.track.points.length, 2);
    assert.equal(wrap.track.points[1].timestamp, 1015);

    const bear = mid.aircraft.find(item => item.callsign === 'BEAR');
    assert.ok(Math.abs(bear.heading - 90) < 1, 'Missing heading falls back to segment bearing');

    // No interpolation across >= 300s recording gaps.
    const gap = sliceArchive(prepared, 1180, { interpolate: true });
    const wrapGap = gap.generalTraffic.find(item => item.callsign === 'WRAP');
    assert.equal(wrapGap.track.points.length, 2);
    assert.equal(wrapGap.latitude, 46.3);

    // No interpolation past final recorded point.
    const afterEnd = sliceArchive(prepared, 1050, { interpolate: true });
    const bearEnd = afterEnd.aircraft.find(item => item.callsign === 'BEAR');
    assert.equal(bearEnd.track.points.length, 2);
    assert.equal(bearEnd.longitude, 6.2);

    // Heading helper edge cases.
    assert.equal(interpolateHeading(null, 45, 0.5), 45);
    assert.equal(interpolateHeading(45, null, 0.5), 45);
    assert.equal(interpolateHeading(null, null, 0.5), null);
});

test('replay advances smoothly with speed toggle, clamps frame deltas, pauses in place, and returns to live', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 99000, availableTo: 100020, dayStart: 99000, paused: false });
    // Replay and speed stepper are disabled in Live mode.
    assert.equal(f.elements.mapHistoryPlay.disabled, true);
    assert.equal(f.elements.mapHistorySpeed.dataset.disabled, 'true');
    assert.equal(f.elements.mapHistorySpeedDown.disabled, true);
    assert.equal(f.elements.mapHistorySpeedUp.disabled, true);

    const archive = makeArchive({
        availableFrom: 99000,
        availableTo: 100020,
        dayStart: 99000,
        sessions: [{
            id: 'abc:SWR1:99900',
            callsign: 'SWR1',
            category: 'arrival',
            color: '#00bfff',
            points: [
                [99900, 46.2, 6.1, 1000, 90, 100],
                [99960, 46.2, 6.3, 800, 90, 90],
                [100020, 46.2, 6.5, 600, 90, 80]
            ]
        }]
    });

    await f.select(99900);
    await f.resolve(1, archive);
    assert.equal(f.elements.mapHistoryPlay.disabled, false);
    assert.equal(f.elements.mapHistorySpeed.dataset.disabled, 'false');
    assert.equal(f.elements.mapHistorySpeedDown.disabled, false);
    assert.equal(f.elements.mapHistorySpeedUp.disabled, false);
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '60×');

    // Start replay at default 60x.
    f.elements.mapHistoryPlay.handlers.click();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'true');
    assert.equal(f.elements.mapHistoryPlay.textContent, '❚❚ Pause');
    assert.equal(f.elements.mapHistoryStatus['aria-live'], 'off');

    // 100ms frame at 60x advances by 6 seconds (to 99906).
    await f.stepFrame(100);
    assert.equal(f.maps.at(-1).updatedAt, 99906);
    assert.ok(Math.abs(f.maps.at(-1).aircraft[0].longitude - 6.12) < 1e-6);
    assert.equal(Number(f.elements.mapHistoryTime.value), 99900, 'Slider visually floors to 30s steps');

    // 1-second app tick during playback keeps replay running smoothly without resetting position.
    f.timeline.tick();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'true');
    assert.equal(Number(f.elements.mapHistoryTime.value), 99900);

    // Increase speed in 30x steps without pausing playback (60x -> 120x).
    f.elements.mapHistorySpeedUp.handlers.click();
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '90×');
    f.elements.mapHistorySpeedUp.handlers.click();
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '120×');
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'true');
    await f.stepFrame(100);
    assert.equal(f.maps.at(-1).updatedAt, 99918, '100ms at 120x advances 12s');

    // Clamp at maximum speed (360x) and disable only the + side.
    for (let i = 0; i < 10; i += 1) f.elements.mapHistorySpeedUp.handlers.click();
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '360×');
    assert.equal(f.elements.mapHistorySpeedUp.disabled, true);
    assert.equal(f.elements.mapHistorySpeedDown.disabled, false);

    // Large 5s delta (e.g. backgrounded tab) is clamped to 0.25s -> 90s at 360x? Stay inside bounds by testing at 30x.
    for (let i = 0; i < 12; i += 1) f.elements.mapHistorySpeedDown.handlers.click();
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '30×');
    assert.equal(f.elements.mapHistorySpeedDown.disabled, true);
    assert.equal(f.elements.mapHistorySpeedUp.disabled, false);
    await f.stepFrame(5000);
    assert.equal(f.maps.at(-1).updatedAt, 99925.5);

    // Pause keeps exact fractional position without snapping back.
    f.elements.mapHistoryPlay.handlers.click();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');
    assert.equal(f.elements.mapHistoryPlay.textContent, '▶ Replay');
    assert.equal(f.elements.mapHistoryStatus['aria-live'], 'polite');
    assert.equal(f.pendingFrames, 0);

    // Resume from fractional position.
    f.elements.mapHistoryPlay.handlers.click();
    await f.stepFrame(100);
    assert.equal(f.maps.at(-1).updatedAt, 99928.5);

    // Manual step stops playback cleanly.
    f.elements.mapHistorySpeedUp.handlers.click();
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '60×');
    f.stepButton(60).handlers.click();
    await f.flushFrames();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');

    // Reaching rawEnd stops replay and returns to Live mode.
    await f.select(99990);
    for (let i = 0; i < 4; i += 1) f.elements.mapHistorySpeedUp.handlers.click(); // 180x
    assert.equal(f.elements.mapHistorySpeedValue.textContent, '180×');
    f.elements.mapHistoryPlay.handlers.click();
    await f.stepFrame(250); // +45s -> 100035 >= rawEnd
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');
    assert.equal(f.elements.mapMode.textContent, 'LIVE POSITION');
    assert.equal(f.maps.at(-1), null);
    assert.equal(f.elements.mapHistorySpeed.dataset.disabled, 'true');
    assert.equal(f.elements.mapHistorySpeedDown.disabled, true);
    assert.equal(f.elements.mapHistorySpeedUp.disabled, true);
});

test('clicking Replay while the initial archive fetch is pending starts playback on arrival and stops on error', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 99000, availableTo: 100020, dayStart: 99000, paused: false });
    await f.select(99900);
    f.elements.mapHistoryPlay.handlers.click();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'true');
    assert.equal(f.requests.length, 2);
    await f.resolve(1, makeArchive({ availableFrom: 99000, availableTo: 100020, dayStart: 99000 }));
    await f.stepFrame(100);
    assert.equal(f.maps.at(-1).updatedAt, 99906);

    const f2 = fixture({ nowMs: 100020000 });
    f2.timeline.init();
    await f2.resolve(0, { availableFrom: 99000, availableTo: 100020, dayStart: 99000, paused: false });
    await f2.select(99900);
    f2.elements.mapHistoryPlay.handlers.click();
    await f2.resolve(1, {}, false);
    assert.equal(f2.elements.mapHistoryPlay['aria-pressed'], 'false');
    assert.match(f2.elements.mapHistoryStatus.textContent, /Unable to load/);
});

test('manual slider drag, arrow key, trail seek, and Back to live all stop replay cleanly', async () => {
    const f = fixture({ nowMs: 100020000 });
    f.timeline.init();
    await f.resolve(0, { availableFrom: 99000, availableTo: 100020, dayStart: 99000, paused: false });
    await f.select(99900);
    await f.resolve(1, makeArchive({ availableFrom: 99000, availableTo: 100020, dayStart: 99000 }));

    f.elements.mapHistoryPlay.handlers.click();
    await f.select(99930);
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');

    f.elements.mapHistoryPlay.handlers.click();
    f.elements.mapHistoryTime.handlers.keydown({ key: 'ArrowRight', preventDefault() {} });
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');

    f.elements.mapHistoryPlay.handlers.click();
    f.timeline.seek(99900);
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');

    f.elements.mapHistoryPlay.handlers.click();
    f.elements.mapHistoryLive.handlers.click();
    assert.equal(f.elements.mapHistoryPlay['aria-pressed'], 'false');
    assert.equal(f.elements.mapHistoryPlay.disabled, true);
});
