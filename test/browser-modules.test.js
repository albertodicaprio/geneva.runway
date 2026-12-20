const test = require('node:test');
const assert = require('node:assert/strict');
const card = require('../public/aircraft-card');
const { create, mapMarker, mapPath, mapPosition, trailTimeAt, isGenevaArrival, normalizeAntennaFlight, createArrivalColor } = require('../public/aircraft-map');

const aircraft = (icao24, extra = {}) => ({
    icao24, callsign: icao24, latitude: 46.3, longitude: 6.2, altitude: 10000,
    heading: 90, velocity: 200, distanceKm: 20, verticalRate: -2, approachDirection: '22',
    track: { color: '#00bfff', points: [{ latitude: 46.2, longitude: 6.1 }, { latitude: 46.3, longitude: 6.2 }] },
    ...extra
});

function makeDocument(userId = '') {
    const ids = ['mapPaths', 'mapMarkers', 'showArrivals', 'showGeneralTraffic', 'showDepartures',
        'antennaTrafficControl', 'showAntennaTraffic',
        'mapAircraftDetails', 'mapDetailsHeading', 'mapDetailsAirline', 'mapDetailsModel',
        'mapDetailsOrigin', 'mapDetailsPhoto', 'mapDetailsDestination', 'mapDetailsSpeed',
        'mapDetailsAltitude', 'mapDetailsBearing', 'closeMapDetails', 'mapSection'];
    const elements = Object.fromEntries(ids.map(id => [id, {
        hidden: id === 'antennaTrafficControl',
        dataset: {}, handlers: {}, addEventListener(event, handler) { this.handlers[event] = handler; },
        querySelectorAll() { return this.markers || []; }
    }]));
    return { elements, document: { activeElement: null, documentElement: { dataset: { userId } }, getElementById: id => elements[id] } };
}

function selectEvent(id, key) {
    return { key, target: { closest: () => ({ dataset: { aircraftId: id } }) }, preventDefault() { this.prevented = true; } };
}

test('historical map keeps paths and filters but hides stale markers and ignores live updates until returning to live', () => {
    const { document, elements } = makeDocument();
    const map = create({ document, now: () => 5000000 });
    map.init();
    map.update({ aircraft: [aircraft('LIVE')] });
    map.setHistory({ historical: true, aircraft: [aircraft('PAST'), aircraft('ENDED', { historicalActive: false })],
        generalTraffic: [aircraft('OTHER')] });
    assert.match(elements.mapMarkers.innerHTML, /PAST/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /ENDED|LIVE|OTHER/);
    assert.equal((elements.mapPaths.innerHTML.match(/class="map-trail"/g) || []).length, 2);
    map.update({ aircraft: [aircraft('NEWLIVE')] });
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /NEWLIVE/);
    map.setLayer('general', true);
    assert.match(elements.mapMarkers.innerHTML, /OTHER/);
    map.setHistory(null);
    assert.match(elements.mapMarkers.innerHTML, /NEWLIVE/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /PAST/);
});

test('stepping between historical timestamps keeps the selected aircraft card open until returning to live or leaving the window', () => {
    const { document, elements } = makeDocument();
    const map = create({ document, now: () => 5000000 });
    map.init();
    map.setHistory({ historical: true, aircraft: [aircraft('PAST1', { altitude: 1200 })], generalTraffic: [] });
    elements.mapMarkers.handlers.click(selectEvent('PAST1'));
    assert.equal(map.selectedAircraftId, 'PAST1');
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.equal(elements.mapDetailsAltitude.textContent, '1,200 m');

    map.setHistory({ historical: true, aircraft: [aircraft('PAST1', { altitude: 900 })], generalTraffic: [] });
    assert.equal(map.selectedAircraftId, 'PAST1');
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.equal(elements.mapDetailsAltitude.textContent, '900 m');

    map.setHistory({ historical: true, aircraft: [], generalTraffic: [] });
    assert.equal(map.selectedAircraftId, null);
    assert.equal(elements.mapAircraftDetails.hidden, true);

    map.setHistory({ historical: true, aircraft: [aircraft('PAST1', { altitude: 800 })], generalTraffic: [] });
    elements.mapMarkers.handlers.click(selectEvent('PAST1'));
    assert.equal(map.selectedAircraftId, 'PAST1');
    map.setHistory(null);
    assert.equal(map.selectedAircraftId, null);
});

test('historical map retains arrival trails but removes departed general and Geneva departure trails', () => {
    const { document, elements } = makeDocument();
    const map = create({ document });
    map.init();
    map.setLayer('general', true);
    map.setLayer('departures', true);
    map.setHistory({ historical: true,
        aircraft: [aircraft('LANDED', { historicalActive: false })],
        generalTraffic: [
            aircraft('LEFT', { historicalActive: false }),
            aircraft('DEPARTED', { historicalActive: false, route: { origin: { iata_code: 'GVA' } } }),
            aircraft('CURRENT', { historicalActive: true })
        ] });
    assert.match(elements.mapPaths.innerHTML, /LANDED/);
    assert.match(elements.mapPaths.innerHTML, /CURRENT/);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /LEFT|DEPARTED/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /LANDED|LEFT|DEPARTED/);
    assert.match(elements.mapMarkers.innerHTML, /CURRENT/);
});

test('historical map does not turn a single recorded position into a round trail dot', () => {
    const { document, elements } = makeDocument();
    const map = create({ document });
    map.init();
    map.setHistory({ historical: true, aircraft: [aircraft('SINGLE', {
        historicalActive: true,
        track: { color: 'purple', points: [{ latitude: 46.3, longitude: 6.2 }] }
    })], generalTraffic: [] });
    assert.equal(elements.mapPaths.innerHTML, '');
    assert.match(elements.mapMarkers.innerHTML, /SINGLE/);
});

test('entering history keeps the current map frozen through live updates and layer changes until data arrives', () => {
    const { document, elements } = makeDocument();
    const map = create({ document });
    map.init();
    map.update({ aircraft: [aircraft('LIVE')] });
    const paths = elements.mapPaths.innerHTML, markers = elements.mapMarkers.innerHTML;
    map.beginHistory();
    assert.equal(elements.mapPaths.innerHTML, paths);
    assert.equal(elements.mapMarkers.innerHTML, markers);
    map.update({ aircraft: [aircraft('NEWLIVE')] });
    map.setLayer('general', true);
    assert.equal(elements.mapPaths.innerHTML, paths);
    assert.equal(elements.mapMarkers.innerHTML, markers);
    map.setHistory({ historical: true, aircraft: [aircraft('PAST')] });
    const past = elements.mapMarkers.innerHTML;
    map.beginHistory();
    map.update({ aircraft: [aircraft('LATESTLIVE')] });
    assert.equal(elements.mapMarkers.innerHTML, past);
    map.setHistory(null);
    assert.match(elements.mapMarkers.innerHTML, /LATESTLIVE/);
});

test('featured and list layouts share escaped identity, route, photo, and measurements', () => {
    const plane = aircraft('<GVA>', {
        route: { airline: { name: 'Swiss & Partners' }, origin: { iata_code: 'LHR', name: 'London Heathrow Airport' } },
        aircraftDetails: { type: 'Airbus A320', url_photo_thumbnail: 'https://example.test/plane.jpg' }
    });
    for (const markup of [card.featured(plane), card.list(plane)]) {
        assert.match(markup, /&lt;GVA&gt;/);
        assert.match(markup, /Swiss &amp; Partners/);
        assert.match(markup, /LHR · London Heathrow Airport/);
        assert.match(markup, /Airbus A320/);
        assert.match(markup, /10,000 m/);
        assert.match(markup, /https:\/\/example.test\/plane.jpg/);
        assert.doesNotMatch(markup, /onerror=/);
    }
    assert.match(card.featured(plane), /next-copy|hero-metrics/);
    assert.match(card.list(plane), /arrival-card-main/);
    plane.aircraftDetails.url_photo_thumbnail = 'javascript:alert(1)';
    assert.doesNotMatch(card.list(plane), /<img/);
    const frame = { innerHTML: '<img>' };
    card.handlePhotoError({ target: { tagName: 'IMG', closest: () => frame } });
    assert.match(frame.innerHTML, /Photo unavailable/);
});

test('map layers persist and partition Geneva departures from general traffic', () => {
    const { document, elements } = makeDocument();
    let saved = JSON.stringify({ arrivals: false, general: true, departuresOnly: true });
    const map = create({ document, storage: { getItem: () => saved, setItem: (_, value) => { saved = value; } } });
    map.init();
    assert.equal(elements.showDepartures.checked, true);
    assert.equal(elements.showGeneralTraffic.checked, false);
    map.update({ aircraft: [aircraft('ARRIVAL')], generalTraffic: [
        aircraft('DEPART', { route: { origin: { icao_code: 'lsgg' } } }),
        aircraft('OTHER'), aircraft('UNKNOWN', { route: null })
    ] });
    assert.match(elements.mapMarkers.innerHTML, /DEPART/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /OTHER|ARRIVAL/);
    elements.showGeneralTraffic.checked = true;
    elements.showGeneralTraffic.handlers.change();
    assert.match(elements.mapMarkers.innerHTML, /OTHER|UNKNOWN/);
    assert.equal((elements.mapMarkers.innerHTML.match(/data-aircraft-id="DEPART"/g) || []).length, 1);
    assert.deepEqual(JSON.parse(saved), { arrivals: false, general: true, departures: true });
    elements.showDepartures.checked = false;
    elements.showDepartures.handlers.change();
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /DEPART/);
    elements.showGeneralTraffic.checked = false;
    elements.showGeneralTraffic.handlers.change();
    assert.match(elements.mapMarkers.innerHTML, /Select a traffic layer/);
});

test('retained paths expire and layer changes work when storage is unavailable', () => {
    const { document, elements } = makeDocument();
    const map = create({ document, now: () => 100_000, storage: {
        getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }
    } });
    map.init();
    map.update({ recentTracks: [
        aircraft('RECENT', { expiresAt: 101, track: { color: 'red', points: [
            { latitude: 46.2, longitude: 6.1 }, { latitude: 46.3, longitude: 6.2 }
        ] } }),
        aircraft('EXPIRED', { expiresAt: 100, track: { color: 'purple', points: [
            { latitude: 46.2, longitude: 6.1 }, { latitude: 46.3, longitude: 6.2 }
        ] } })
    ] });
    assert.match(elements.mapPaths.innerHTML, /stroke="red"/);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /purple/);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /map-selected-path/);
    map.setLayer('arrivals', false);
    assert.equal(elements.mapPaths.innerHTML, '');
});

test('selection supports click, Enter, Space, Escape, close and selected-card fallbacks', () => {
    const { document, elements } = makeDocument();
    const plane = aircraft('GENERAL', {
        route: { airline: { name: 'Swiss' }, origin: { name: 'London Heathrow Airport', iata_code: 'LHR' }, destination: { name: 'Geneva Cointrin International Airport', iata_code: 'GVA' } },
        aircraftDetails: { type: 'Airbus A320', url_photo_thumbnail: 'https://example.test/plane.jpg' }
    });
    const map = create({ document });
    map.init();
    map.setLayer('general', true);
    map.update({ generalTraffic: [plane] });
    const event = selectEvent('GENERAL');
    elements.mapMarkers.handlers.click(event);
    assert.equal(map.selectedAircraftId, 'GENERAL');
    assert.match(elements.mapPaths.innerHTML, /map-general-path map-selected-path/);
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.equal(elements.mapDetailsOrigin.textContent, 'London Heathrow Airport (LHR)');
    assert.equal(elements.mapDetailsDestination.textContent, 'Geneva Cointrin International Airport (GVA)');
    assert.equal(elements.mapDetailsSpeed.textContent, '720 km/h');
    assert.match(elements.mapDetailsPhoto.innerHTML, /plane.jpg/);
    plane.velocity = 0; plane.altitude = 0; plane.heading = 359.9;
    map.update();
    assert.equal(elements.mapDetailsSpeed.textContent, '0 km/h');
    assert.equal(elements.mapDetailsBearing.textContent, '0°');
    assert.match(elements.mapMarkers.innerHTML, /aria-expanded="true"/);
    assert.match(elements.mapPaths.innerHTML, /map-general-path map-selected-path/);
    const keyEvent = selectEvent('GENERAL', 'Enter');
    elements.mapMarkers.handlers.keydown(keyEvent);
    assert.equal(keyEvent.prevented, true);
    assert.equal(map.selectedAircraftId, null);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /map-selected-path/);
    const spaceEvent = selectEvent('GENERAL', ' ');
    elements.mapMarkers.handlers.keydown(spaceEvent);
    assert.equal(map.selectedAircraftId, 'GENERAL');
    assert.match(elements.mapPaths.innerHTML, /map-selected-path/);
    elements.mapSection.handlers.keydown({ key: 'Escape' });
    assert.equal(map.selectedAircraftId, null);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /map-selected-path/);
    elements.mapMarkers.handlers.click(event);
    elements.closeMapDetails.handlers.click();
    assert.equal(elements.mapAircraftDetails.hidden, true);
    assert.doesNotMatch(elements.mapPaths.innerHTML, /map-selected-path/);
    elements.mapMarkers.handlers.click(event);
    plane.route = null; plane.aircraftDetails = null; plane.velocity = null; plane.altitude = null; plane.heading = null;
    map.update();
    assert.equal(elements.mapDetailsOrigin.textContent, 'Unknown airport');
    assert.equal(elements.mapDetailsModel.textContent, 'Unknown model');
    assert.equal(elements.mapDetailsSpeed.textContent, '—');
    assert.match(elements.mapDetailsPhoto.innerHTML, /Photo unavailable/);
    map.setLayer('general', false);
    assert.equal(map.selectedAircraftId, null);
    assert.equal(elements.mapAircraftDetails.hidden, true);
});

test('map redraw restores keyboard focus without moving the viewport', () => {
    const { document, elements } = makeDocument();
    let scrollY = 1600;
    const marker = { dataset: { aircraftId: 'GENERAL' }, focus(options) { if (!options?.preventScroll) scrollY = 800; } };
    elements.mapMarkers.markers = [marker];
    document.activeElement = marker;
    const map = create({ document });
    map.setLayer('general', true);
    map.update({ generalTraffic: [aircraft('GENERAL')] });
    assert.equal(scrollY, 1600);
});

test('map markers keep escaped accessible labels without hover tooltips', () => {
    const markup = mapMarker(aircraft('<GENERAL>'), null, 'general');
    assert.match(markup, /aria-label="&lt;GENERAL&gt;/);
    assert.match(markup, /Show aircraft details/);
    assert.doesNotMatch(markup, /<title| title=/);
});

test('retained trails open last-known details after icons disappear and clear selection on expiry', () => {
    const { document, elements } = makeDocument();
    let now = 100000;
    const plane = aircraft('LANDED', { expiresAt: 200, aircraftDetails: { type: 'Airbus A320', registration: 'HB-TEST' },
        route: { airline: { name: 'Swiss' }, origin: { iata_code: 'LHR' }, destination: { iata_code: 'GVA' } } });
    const map = create({ document, now: () => now });
    map.init();
    map.update({ aircraft: [plane] });
    elements.mapMarkers.handlers.click(selectEvent('LANDED'));
    map.update({ aircraft: [], recentTracks: [plane] });
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /LANDED/);
    assert.match(elements.mapPaths.innerHTML, /map-selected-path/);
    elements.closeMapDetails.handlers.click();
    const event = selectEvent('LANDED');
    elements.mapPaths.handlers.click(event);
    assert.equal(map.selectedAircraftId, 'LANDED');
    assert.equal(elements.mapDetailsHeading.textContent, 'LANDED');
    assert.equal(elements.mapDetailsAirline.textContent, 'Swiss');
    assert.equal(elements.mapDetailsModel.textContent, 'Airbus A320');
    assert.equal(elements.mapDetailsAltitude.textContent, '10,000 m');
    assert.match(elements.mapPaths.innerHTML, /aria-expanded="true"/);
    now = 200000;
    map.update();
    assert.equal(elements.mapAircraftDetails.hidden, true);
    assert.equal(map.selectedAircraftId, null);
    assert.equal(elements.mapPaths.innerHTML, '');
});

test('historical trail selection supports keyboard, close focus and layer filtering without a plane icon', () => {
    const { document, elements } = makeDocument();
    const map = create({ document });
    map.init();
    map.setHistory({ historical: true, aircraft: [aircraft('LANDED', { historicalActive: false })], generalTraffic: [] });
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /LANDED/);
    const trail = { dataset: { aircraftId: 'LANDED', mapTarget: 'trail' }, focus(options) { this.focused = options; } };
    elements.mapPaths.markers = [trail];
    const event = { ...selectEvent('LANDED', 'Enter'), target: { closest: () => trail } };
    elements.mapPaths.handlers.keydown(event);
    assert.equal(event.prevented, true);
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.match(elements.mapPaths.innerHTML, /map-flight-path map-selected-path/);
    document.activeElement = trail;
    map.update();
    assert.deepEqual(trail.focused, { preventScroll: true });
    elements.closeMapDetails.handlers.click();
    assert.deepEqual(trail.focused, { preventScroll: true });
    assert.equal(elements.mapAircraftDetails.hidden, true);
    elements.mapPaths.handlers.keydown({ ...event, key: ' ' });
    assert.equal(map.selectedAircraftId, 'LANDED');
    map.setLayer('arrivals', false);
    assert.equal(elements.mapAircraftDetails.hidden, true);
    assert.equal(map.selectedAircraftId, null);
});

test('trail buttons escape aircraft labels and provide a separate broad pointer target', () => {
    const markup = mapPath(aircraft('<TRAIL>'), false);
    assert.match(markup, /role="button" tabindex="0"/);
    assert.match(markup, /aria-label="&lt;TRAIL&gt; trail/);
    assert.match(markup, /class="map-trail-target"/);
    assert.match(markup, /aria-controls="mapAircraftDetails"/);
});

test('clicking a curved trail reports the time at the pointer without opening details', () => {
    const { document, elements } = makeDocument();
    const plane = aircraft('TIMED', { track: { color: 'purple', points: [
        { latitude: 46.2, longitude: 6.1, timestamp: 1000 },
        { latitude: 46.3, longitude: 6.2, timestamp: 1060 }
    ] } });
    const start = mapPosition(46.2, 6.1), end = mapPosition(46.3, 6.2);
    const midpoint = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    assert.equal(trailTimeAt(plane, midpoint.x, midpoint.y, false), 1030);
    const times = [];
    const map = create({ document });
    map.init();
    map.setTrailTimeHandler(at => { times.push(at); return true; });
    map.update({ aircraft: [plane] });
    const svg = { getScreenCTM: () => ({ inverse: () => ({}) }),
        createSVGPoint: () => ({ matrixTransform() { return { x: this.x, y: this.y }; } }) };
    const trail = { dataset: { aircraftId: 'TIMED', mapTarget: 'trail' }, ownerSVGElement: svg };
    elements.mapPaths.handlers.click({ type: 'click', clientX: midpoint.x, clientY: midpoint.y,
        target: { closest: () => trail } });
    assert.deepEqual(times, [1030]);
    assert.equal(map.selectedAircraftId, null);
    assert.equal(elements.mapAircraftDetails.hidden, true);
});

test('trail time follows curved points and ignores missing timestamps', () => {
    const turning = aircraft('TURN', { track: { color: 'purple', points: [
        { latitude: 46.2, longitude: 6.1, timestamp: 1000 },
        { latitude: 46.27, longitude: 6.1, timestamp: 1060 },
        { latitude: 46.27, longitude: 6.2, timestamp: 1180 }
    ] } });
    const bend = mapPosition(46.27, 6.1);
    assert.equal(trailTimeAt(turning, bend.x, bend.y, false), 1060);
    assert.equal(trailTimeAt(aircraft('OLD'), bend.x, bend.y, false), null);
});

test('repeated historical positions do not create dots or sharp joins in a turning trail', () => {
    const turning = aircraft('TURNING', { track: { color: 'purple', points: [
        { latitude: 46.20, longitude: 6.10 },
        { latitude: 46.20, longitude: 6.10 },
        { latitude: 46.25, longitude: 6.15 },
        { latitude: 46.25, longitude: 6.15 },
        { latitude: 46.30, longitude: 6.16 },
        { latitude: 46.30, longitude: 6.16 }
    ] } });
    const visiblePath = mapPath(turning, false).match(/class="map-flight-path" d="([^"]+)"/)[1];
    assert.equal((visiblePath.match(/ C /g) || []).length, 2);
    assert.equal(mapPath(aircraft('STILL', { track: { color: 'purple', points: [
        { latitude: 46.3, longitude: 6.2 }
    ] } }), true), '');
});

test('mapMarker adds glow halo, class, and accessible label for antenna-seen planes while keeping colors', () => {
    const plain = mapMarker(aircraft('PLAIN', { track: { color: 'hsl(90, 90%, 45%)', points: [] } }), null, 'departure');
    assert.doesNotMatch(plain, /map-antenna-aircraft|map-antenna-halo|seen by antenna/);

    const glowing = mapMarker(aircraft('ANT', { track: { color: 'hsl(90, 90%, 45%)', points: [] } }), null, 'departure', true);
    assert.match(glowing, /class="map-aircraft map-departure-aircraft map-antenna-aircraft"/);
    assert.match(glowing, /fill="hsl\(90, 90%, 45%\)"/);
    assert.match(glowing, /<circle class="map-antenna-halo" r="28" fill="url\(#antennaGlow\)" aria-hidden="true"><\/circle>/);
    assert.match(glowing, /aria-label="ANT, 10,000 m, seen by antenna/);
});

test('antenna layer is hidden and blocked for logged-out users', () => {
    const { document, elements } = makeDocument('');
    const storageData = {};
    const map = create({ document, storage: {
        getItem: key => storageData[key] ?? null,
        setItem: (key, value) => { storageData[key] = value; }
    } });
    map.init();
    assert.equal(elements.antennaTrafficControl.hidden, true);
    assert.equal(elements.showAntennaTraffic.checked, false);
    assert.equal(map.isAntennaEnabled(), false);

    map.setLayer('antenna', true);
    assert.equal(map.isAntennaEnabled(), false);
    assert.equal(elements.showAntennaTraffic.checked, false);

    map.setAntennaData({ snapshot: { flights: [
        { icao24: 'abc123', callsign: 'ONLYANT', mode: 'adsb', onGround: false, latitude: 46.3, longitude: 6.2, altitudeM: 2000, heading: 90 }
    ] } });
    map.update({ aircraft: [aircraft('ARR1')] });
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /ONLYANT|map-antenna-aircraft/);
});

test('logged-in additive antenna layer highlights OpenSky matches including Mode-S and persists separately', () => {
    const { document, elements } = makeDocument('user-1');
    const storageData = { 'geneva-map-antenna:user-1': 'true' };
    const map = create({ document, storage: {
        getItem: key => storageData[key] ?? null,
        setItem: (key, value) => { storageData[key] = value; }
    } });
    map.init();
    assert.equal(elements.antennaTrafficControl.hidden, false);
    assert.equal(elements.showAntennaTraffic.checked, true);
    assert.equal(map.isAntennaEnabled(), true);

    // Disable all three OpenSky category checkboxes; antenna-seen planes should still appear with glow.
    elements.showArrivals.checked = false;
    elements.showArrivals.handlers.change();
    elements.showGeneralTraffic.checked = false;
    elements.showGeneralTraffic.handlers.change();
    elements.showDepartures.checked = false;
    elements.showDepartures.handlers.change();
    assert.deepEqual(JSON.parse(storageData['geneva-map-layers']), { arrivals: false, general: false, departures: false });

    map.setAntennaData({ snapshot: { flights: [
        { icao24: 'ARRSEEN', mode: 'modes', onGround: false, latitude: null, longitude: null },
        { icao24: 'depseen', mode: 'adsb', onGround: false, latitude: 46.3, longitude: 6.2, altitudeM: 2500 },
        { icao24: 'genseen', mode: 'modes', onGround: false, latitude: null, longitude: null }
    ] } });
    map.update({
        aircraft: [
            aircraft('arrseen', { callsign: 'ARR_SEEN', track: { color: 'hsl(120, 90%, 45%)', points: [] } }),
            aircraft('arrhidden', { callsign: 'ARR_HIDDEN' })
        ],
        generalTraffic: [
            aircraft('DEPSEEN', { callsign: 'DEP_SEEN', route: { origin: { iata_code: 'GVA' } } }),
            aircraft('GENSEEN', { callsign: 'GEN_SEEN', route: { origin: { iata_code: 'LHR' }, destination: { iata_code: 'ZRH' } } }),
            aircraft('GENHIDDEN', { callsign: 'GEN_HIDDEN' })
        ]
    });

    assert.match(elements.mapMarkers.innerHTML, /ARR_SEEN/);
    assert.match(elements.mapMarkers.innerHTML, /DEP_SEEN/);
    assert.match(elements.mapMarkers.innerHTML, /GEN_SEEN/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /ARR_HIDDEN|GEN_HIDDEN/);
    assert.equal((elements.mapMarkers.innerHTML.match(/map-antenna-aircraft/g) || []).length, 3);
    assert.match(elements.mapMarkers.innerHTML, /map-departure-aircraft map-antenna-aircraft/);
    assert.match(elements.mapMarkers.innerHTML, /map-general-aircraft map-antenna-aircraft/);
    assert.match(elements.mapMarkers.innerHTML, /fill="hsl\(120, 90%, 45%\)"/);

    // Toggle off and verify persistence key is per-account.
    elements.showAntennaTraffic.checked = false;
    elements.showAntennaTraffic.handlers.change();
    assert.equal(storageData['geneva-map-antenna:user-1'], 'false');
    assert.match(elements.mapMarkers.innerHTML, /Select a traffic layer/);
});

test('antenna-only ADS-B planes classify colors, deduplicate against OpenSky, ignore Mode-S/ground, and open details', () => {
    assert.equal(isGenevaArrival({ route: { destination: { iata_code: 'GVA' } }, altitudeM: 6000 }), true);
    assert.equal(isGenevaArrival({ route: { destination: { icao_code: 'lsgg' } }, altitudeM: 7500 }), false);
    assert.equal(isGenevaArrival({ route: { destination: { iata_code: 'ZRH' } }, altitudeM: 2000 }), false);
    assert.equal(normalizeAntennaFlight({ icao24: 'MODES1', mode: 'modes', onGround: false, latitude: 46.3, longitude: 6.2 }), null);
    assert.equal(normalizeAntennaFlight({ icao24: 'GND1', mode: 'adsb', onGround: true, latitude: 46.3, longitude: 6.2 }), null);

    const { document, elements } = makeDocument('user-1');
    const map = create({ document });
    map.init();
    map.setLayer('arrivals', false);
    map.setLayer('antenna', true);

    map.setAntennaData({ snapshot: { flights: [
        { icao24: 'DUP1', callsign: 'DUP_ANT', mode: 'adsb', onGround: false, latitude: 46.3, longitude: 6.2, altitudeM: 2000 },
        { icao24: 'ANTARR', callsign: 'ANT_ARR', mode: 'adsb', onGround: false, latitude: 46.31, longitude: 6.21, altitudeM: 3000, speedKmh: 360, heading: 220,
            route: { origin: { iata_code: 'LHR' }, destination: { iata_code: 'GVA' } } },
        { icao24: 'ANTDEP', callsign: 'ANT_DEP', mode: 'adsb', onGround: false, latitude: 46.32, longitude: 6.22, altitudeM: 1800, speedKt: 200, heading: 40,
            route: { origin: { icao_code: 'LSGG' }, destination: { iata_code: 'CDG' } } },
        { icao24: 'ANTGEN', callsign: 'ANT_GEN', mode: 'adsb', onGround: false, latitude: 46.33, longitude: 6.23, altitudeM: 9000, heading: 90,
            route: { origin: { iata_code: 'MXP' }, destination: { iata_code: 'FRA' } } },
        { icao24: 'MODES2', callsign: 'MODE_S', mode: 'modes', onGround: false, latitude: null, longitude: null },
        { icao24: 'GROUND', callsign: 'ON_GND', mode: 'adsb', onGround: true, latitude: 46.24, longitude: 6.11 }
    ] } });
    map.update({ aircraft: [aircraft('dup1', { callsign: 'DUP_OSKY' })], generalTraffic: [] });

    assert.equal((elements.mapMarkers.innerHTML.match(/data-aircraft-id="dup1"/gi) || []).length, 1);
    assert.match(elements.mapMarkers.innerHTML, /DUP_OSKY/);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /DUP_ANT|MODE_S|ON_GND/);
    assert.match(elements.mapMarkers.innerHTML, new RegExp(`fill="${createArrivalColor('antarr').replace(/[()]/g, '\\$&')}"`));
    assert.match(elements.mapMarkers.innerHTML, /map-departure-aircraft map-antenna-aircraft/);
    assert.match(elements.mapMarkers.innerHTML, /map-general-aircraft map-antenna-aircraft/);
    // No trails generated for antenna-only planes.
    assert.doesNotMatch(elements.mapPaths.innerHTML, /antarr|antdep|antgen/i);

    elements.mapMarkers.handlers.click(selectEvent('antarr'));
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.equal(elements.mapDetailsHeading.textContent, 'ANT_ARR');
    assert.equal(elements.mapDetailsSpeed.textContent, '360 km/h');
    assert.equal(elements.mapDetailsAltitude.textContent, '3,000 m');

    // Selection persists case-insensitively if the plane joins OpenSky.
    map.update({ aircraft: [aircraft('ANTARR', { callsign: 'ANT_ARR_OSKY', altitude: 2800 })], generalTraffic: [] });
    assert.equal(elements.mapAircraftDetails.hidden, false);
    assert.equal(elements.mapDetailsHeading.textContent, 'ANT_ARR_OSKY');
});

test('history mode hides live antenna planes and glow, and sign-out clears them', () => {
    const { document, elements } = makeDocument('user-1');
    const map = create({ document });
    map.init();
    map.setLayer('arrivals', false);
    map.setLayer('antenna', true);
    map.setAntennaData({ snapshot: { flights: [
        { icao24: 'ANT1', callsign: 'ANT_LIVE', mode: 'adsb', onGround: false, latitude: 46.3, longitude: 6.2, altitudeM: 2500, heading: 90 }
    ] } });
    map.update({ aircraft: [] });
    assert.match(elements.mapMarkers.innerHTML, /ANT_LIVE/);

    map.setHistory({ historical: true, aircraft: [], generalTraffic: [] });
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /ANT_LIVE|map-antenna-aircraft/);
    assert.match(elements.mapMarkers.innerHTML, /Live antenna traffic is only shown on the live map/);

    map.setHistory(null);
    assert.match(elements.mapMarkers.innerHTML, /ANT_LIVE/);

    document.documentElement.dataset.userId = '';
    map.syncAuth();
    assert.equal(elements.antennaTrafficControl.hidden, true);
    assert.equal(elements.showAntennaTraffic.checked, false);
    assert.equal(map.isAntennaEnabled(), false);
    assert.doesNotMatch(elements.mapMarkers.innerHTML, /ANT_LIVE|map-antenna-aircraft/);
});
