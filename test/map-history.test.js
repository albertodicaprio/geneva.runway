const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('../public/map-history');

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
    const elements = Object.fromEntries(['mapHistoryTime', 'mapHistoryStatus', 'mapHistoryLive', 'mapHistoryEarliest',
        'mapHistoryLatest', 'mapMode', 'mapPositionNote'].map(id => [id, {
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
        while (frames.size) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, callback] of batch) callback();
        }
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
        elements, stepButtons, stepButton, requests, maps, timeline, resolve, select, flushFrames,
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
