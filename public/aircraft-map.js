/* Geneva map rendering, layer preferences, and selection. */
const AircraftMap = (() => {
    const cardModule = typeof AircraftCard !== 'undefined' ? AircraftCard : require('./aircraft-card');
    const { escapeHtml, altitude: formatAltitude } = cardModule;
    const MAP_WIDTH = 1748;
    const MAP_HEIGHT = 1747;
    const MAP_X_SCALE = 1023.9218009042783;
    const MAP_X_OFFSET = -5412.222393087557;
    const MAP_Y_SCALE = -58671.31391937124;
    const MAP_Y_OFFSET = 54495.2374689763;
    const ARRIVAL_TRACK_HUES = [35, 48, 65, 90, 120, 145, 280, 295];
    const MAX_ARRIVAL_ALTITUDE_METRES = 7000;

    function createArrivalColor(icao24) {
        const hash = [...String(icao24).toLowerCase()].reduce((value, character) =>
            (Math.imul(value, 31) + character.charCodeAt(0)) >>> 0, 0);
        return `hsl(${ARRIVAL_TRACK_HUES[hash % ARRIVAL_TRACK_HUES.length]}, 90%, 45%)`;
    }

    function sameAircraftId(first, second) {
        return first != null && second != null && String(first).toLowerCase() === String(second).toLowerCase();
    }

    function webMercatorLatitude(latitude) {
        return Math.log(Math.tan(Math.PI / 4 + latitude * Math.PI / 360));
    }

    function mapCoordinates(latitude, longitude) {
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude <= -85 || latitude >= 85) return null;
        const x = MAP_X_SCALE * longitude + MAP_X_OFFSET;
        const y = MAP_Y_SCALE * webMercatorLatitude(latitude) + MAP_Y_OFFSET;
        return { x, y };
    }

    function mapPosition(latitude, longitude) {
        const position = mapCoordinates(latitude, longitude);
        if (!position) return null;
        const { x, y } = position;
        if (x < 0 || x > MAP_WIDTH || y < 0 || y > MAP_HEIGHT) return null;
        return position;
    }

    function smoothMapPath(points) {
        if (points.length < 2) return '';
        const coordinate = value => value.toFixed(1);
        let path = `M ${coordinate(points[0].x)} ${coordinate(points[0].y)}`;

        for (let index = 0; index < points.length - 1; index += 1) {
            const [firstControl, secondControl] = curveControls(points, index);
            const next = points[index + 1];
            path += ` C ${coordinate(firstControl.x)} ${coordinate(firstControl.y)} ${coordinate(secondControl.x)} ${coordinate(secondControl.y)} ${coordinate(next.x)} ${coordinate(next.y)}`;
        }

        return path;
    }

    function curveControls(points, index) {
        const previous = points[index - 1] || points[index];
        const current = points[index];
        const next = points[index + 1];
        const following = points[index + 2] || next;
        return [
            { x: current.x + (next.x - previous.x) / 6, y: current.y + (next.y - previous.y) / 6 },
            { x: next.x - (following.x - current.x) / 6, y: next.y - (following.y - current.y) / 6 }
        ];
    }

    function pathPoints(aircraft, includeEstimatedPosition) {
        const points = (aircraft.track?.points || [])
            .map(point => ({ ...mapCoordinates(point.latitude, point.longitude), timestamp: point.timestamp }))
            .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
            .filter((point, index, valid) => index === 0 || point.x !== valid[index - 1].x || point.y !== valid[index - 1].y);
        if (includeEstimatedPosition) {
            const position = mapCoordinates(aircraft.latitude, aircraft.longitude);
            const last = points.at(-1);
            if (position && (!last || last.x !== position.x || last.y !== position.y))
                points.push({ ...position, timestamp: last?.timestamp });
        }
        return points;
    }

    function trailTimeAt(aircraft, x, y, includeEstimatedPosition = true) {
        const points = pathPoints(aircraft, includeEstimatedPosition);
        if (points.length < 2) return null;
        let nearest = { distance: Infinity, time: null };
        for (let index = 0; index < points.length - 1; index += 1) {
            const start = points[index], end = points[index + 1];
            if (!Number.isFinite(start.timestamp) || !Number.isFinite(end.timestamp)) continue;
            const [first, second] = curveControls(points, index);
            const position = t => {
                const u = 1 - t;
                return { x: u ** 3 * start.x + 3 * u ** 2 * t * first.x + 3 * u * t ** 2 * second.x + t ** 3 * end.x,
                    y: u ** 3 * start.y + 3 * u ** 2 * t * first.y + 3 * u * t ** 2 * second.y + t ** 3 * end.y };
            };
            let previous = position(0);
            for (let step = 1; step <= 16; step += 1) {
                const next = position(step / 16);
                const dx = next.x - previous.x, dy = next.y - previous.y;
                const fraction = Math.max(0, Math.min(1, ((x - previous.x) * dx + (y - previous.y) * dy) / (dx * dx + dy * dy || 1)));
                const distance = (x - previous.x - fraction * dx) ** 2 + (y - previous.y - fraction * dy) ** 2;
                if (distance < nearest.distance) nearest = { distance, time: Math.round(start.timestamp +
                    (end.timestamp - start.timestamp) * ((step - 1 + fraction) / 16)) };
                previous = next;
            }
        }
        return nearest.time;
    }

    function mapPath(aircraft, includeEstimatedPosition = true, layer = 'arrivals', selectedAircraftId = null) {
        // Archived snapshots can repeat a coordinate; drawing those as separate curves creates loops at turns.
        const points = pathPoints(aircraft, includeEstimatedPosition);
        if (points.length < 2 || !aircraft.track?.color) return '';
        const path = smoothMapPath(points);
        const selectedClass = sameAircraftId(selectedAircraftId, aircraft.icao24) ? ' map-selected-path' : '';
        const label = `${aircraft.callsign || aircraft.icao24 || 'Unknown aircraft'} trail. Click to go to this time; press Enter for aircraft details`;
        return `<g class="map-trail" role="button" tabindex="0" data-aircraft-id="${escapeHtml(aircraft.icao24)}" data-map-target="trail" aria-controls="mapAircraftDetails" aria-expanded="${sameAircraftId(selectedAircraftId, aircraft.icao24)}" aria-label="${escapeHtml(label)}">
            <path class="map-flight-path${layer === 'arrivals' ? '' : ` map-${layer}-path`}${selectedClass}" d="${path}" stroke="${escapeHtml(aircraft.track.color)}" aria-hidden="true"></path>
            <path class="map-trail-target" d="${path}" aria-hidden="true"></path>
        </g>`;
    }

    function mapMarker(aircraft, selectedAircraftId, layer = 'arrivals', seenByAntenna = false) {
        const position = mapPosition(aircraft.latitude, aircraft.longitude);
        if (!position) return '';
        const callsign = aircraft.callsign || aircraft.icao24 || 'Unknown aircraft';
        const altitude = formatAltitude(aircraft.altitude);
        const heading = Number.isFinite(aircraft.heading) ? aircraft.heading : 0;
        const headingClass = Number.isFinite(aircraft.heading) ? '' : ' heading-unknown';
        const antennaClass = seenByAntenna ? ' map-antenna-aircraft' : '';
        const airportLabel = airport => airport?.iata_code || airport?.icao_code || airport?.name || 'Unknown';
        const routeLabel = `${airportLabel(aircraft.route?.origin)} → ${airportLabel(aircraft.route?.destination)}`;
        const antennaLabel = seenByAntenna ? ', seen by antenna' : '';
        const label = `${callsign}, ${altitude}${antennaLabel}\n${routeLabel}`;
        const halo = seenByAntenna ? '<circle class="map-antenna-halo" r="28" fill="url(#antennaGlow)" aria-hidden="true"></circle>' : '';
        const icon = Number.isFinite(aircraft.heading)
            ? `<g transform="scale(1.5)"><path class="map-aircraft-icon" d="M 0 -15 L 3 -5 L 12 0 L 12 4 L 3 2 L 2 11 L 6 15 L 6 18 L 0 14 L -6 18 L -6 15 L -2 11 L -3 2 L -12 4 L -12 0 L -3 -5 Z" transform="rotate(${heading})"></path></g>`
            : '<circle class="map-aircraft-icon" r="12"></circle>';
        return `<g class="map-aircraft${headingClass}${layer === 'arrivals' ? '' : ` map-${layer}-aircraft`}${antennaClass}" transform="translate(${position.x} ${position.y})" fill="${escapeHtml(aircraft.track?.color || '#a020d0')}" role="button" tabindex="0" data-aircraft-id="${escapeHtml(aircraft.icao24)}" aria-controls="mapAircraftDetails" aria-expanded="${sameAircraftId(selectedAircraftId, aircraft.icao24)}" aria-label="${escapeHtml(label)}. Show aircraft details">
            ${halo}${icon}<text class="map-aircraft-label" x="17" y="4">${escapeHtml(callsign)}</text>
        </g>`;
    }


    function isGenevaDeparture(aircraft) {
        const origin = aircraft.route?.origin;
        return origin?.iata_code?.toUpperCase() === 'GVA' || origin?.icao_code?.toUpperCase() === 'LSGG';
    }

    function isGenevaArrival(aircraft) {
        const destination = aircraft.route?.destination;
        const headingToGeneva = destination?.iata_code?.toUpperCase() === 'GVA' || destination?.icao_code?.toUpperCase() === 'LSGG';
        if (!headingToGeneva) return false;
        const altitude = Number.isFinite(aircraft.altitude) ? aircraft.altitude : aircraft.altitudeM;
        return !Number.isFinite(altitude) || altitude <= MAX_ARRIVAL_ALTITUDE_METRES;
    }

    function normalizeAntennaFlight(flight) {
        if (!flight || flight.mode !== 'adsb' || flight.onGround) return null;
        const icao24 = typeof flight.icao24 === 'string' ? flight.icao24.trim().toLowerCase() : '';
        if (!icao24 || !Number.isFinite(flight.latitude) || !Number.isFinite(flight.longitude)) return null;
        const altitude = Number.isFinite(flight.altitude) ? flight.altitude
            : Number.isFinite(flight.altitudeM) ? flight.altitudeM : null;
        const velocity = Number.isFinite(flight.velocity) ? flight.velocity
            : Number.isFinite(flight.speedKmh) ? flight.speedKmh / 3.6
                : Number.isFinite(flight.speedKt) ? flight.speedKt * 0.514444 : null;
        const verticalRate = Number.isFinite(flight.verticalRate) ? flight.verticalRate
            : Number.isFinite(flight.verticalRateFpm) ? flight.verticalRateFpm * 0.00508 : null;
        const antennaCategory = isGenevaArrival({ ...flight, altitude }) ? 'arrivals'
            : isGenevaDeparture(flight) ? 'departure' : 'general';
        return {
            ...flight,
            icao24,
            altitude,
            velocity,
            verticalRate,
            antennaCategory,
            ...(antennaCategory === 'arrivals' ? { track: { color: createArrivalColor(icao24), points: [] } } : {})
        };
    }

    function create({ document, storage, card = cardModule, now = Date.now }) {
        const layers = { arrivals: true, general: false, departures: false };
        let antennaEnabled = false;
        let antennaFlights = [];
        let antennaIds = new Set();
        let lastUserId = null;
        let onAntennaChange = null;
        let selectedAircraftId = null;
        let selectedTarget = 'marker';
        let snapshot = null;
        let history = null;
        let initialized = false;
        let onTrailTime = null;
        const current = () => history || snapshot;
        const userId = () => document.documentElement?.dataset?.userId || '';
        const antennaStorageKey = id => id ? `geneva-map-antenna:${id}` : null;
        const isAntennaActive = () => Boolean(antennaEnabled && userId() && !current()?.historical);
        const isSeenByAntenna = aircraft => Boolean(isAntennaActive() && aircraft?.icao24 && antennaIds.has(String(aircraft.icao24).toLowerCase()));

        function layerData() {
            const data = current();
            const antennaActive = isAntennaActive();
            const openSkyArrivals = Array.isArray(data?.aircraft) ? data.aircraft : [];
            const allGeneral = Array.isArray(data?.generalTraffic)
                ? data.generalTraffic.filter(aircraft => aircraft.historicalActive !== false) : [];
            const openSkyDepartures = allGeneral.filter(isGenevaDeparture);
            const openSkyGeneral = allGeneral.filter(aircraft => !isGenevaDeparture(aircraft));
            const arrivals = layers.arrivals ? openSkyArrivals
                : antennaActive ? openSkyArrivals.filter(isSeenByAntenna) : [];
            const general = layers.general ? openSkyGeneral
                : antennaActive ? openSkyGeneral.filter(isSeenByAntenna) : [];
            const departures = layers.departures ? openSkyDepartures
                : antennaActive ? openSkyDepartures.filter(isSeenByAntenna) : [];
            let antennaOnlyArrivals = [];
            let antennaOnlyDepartures = [];
            let antennaOnlyGeneral = [];
            if (antennaActive) {
                const openSkyIds = new Set([...openSkyArrivals, ...allGeneral]
                    .filter(aircraft => aircraft?.icao24)
                    .map(aircraft => String(aircraft.icao24).toLowerCase()));
                const antennaOnly = antennaFlights.filter(item => !openSkyIds.has(item.icao24));
                antennaOnlyArrivals = antennaOnly.filter(item => item.antennaCategory === 'arrivals');
                antennaOnlyDepartures = antennaOnly.filter(item => item.antennaCategory === 'departure');
                antennaOnlyGeneral = antennaOnly.filter(item => item.antennaCategory === 'general');
            }
            return { arrivals, general, departures, antennaOnlyArrivals, antennaOnlyDepartures, antennaOnlyGeneral };
        }
        function visibleAircraft() {
            const { arrivals, general, departures, antennaOnlyArrivals, antennaOnlyDepartures, antennaOnlyGeneral } = layerData();
            return [...arrivals, ...general, ...departures, ...antennaOnlyArrivals, ...antennaOnlyDepartures, ...antennaOnlyGeneral]
                .filter(aircraft => aircraft.historicalActive !== false)
                .filter(aircraft => mapPosition(aircraft.latitude, aircraft.longitude));
        }
        function retainedTracks() {
            return layers.arrivals && Array.isArray(current()?.recentTracks)
                ? current().recentTracks.filter(track => Number.isFinite(track.expiresAt) && track.expiresAt > now() / 1000) : [];
        }
        function selectableAircraft() {
            const { arrivals, general, departures, antennaOnlyArrivals, antennaOnlyDepartures, antennaOnlyGeneral } = layerData();
            return [...arrivals, ...general, ...departures, ...antennaOnlyArrivals, ...antennaOnlyDepartures, ...antennaOnlyGeneral, ...retainedTracks()];
        }
        function focusAircraft(id, target = 'marker') {
            const markers = document.getElementById('mapMarkers');
            const paths = document.getElementById('mapPaths');
            const containers = target === 'trail' ? [paths, markers] : [markers, paths];
            containers.flatMap(container => [...container.querySelectorAll('[data-aircraft-id]')])
                .find(item => sameAircraftId(item.dataset.aircraftId, id))?.focus({ preventScroll: true });
        }
        function details() {
            const panel = document.getElementById('mapAircraftDetails');
            const list = selectableAircraft();
            const aircraft = list.find(item => item.icao24 === selectedAircraftId)
                || list.find(item => sameAircraftId(item.icao24, selectedAircraftId));
            panel.hidden = !aircraft;
            if (aircraft) card.selected(aircraft, document);
            else selectedAircraftId = null;
        }
        function update(nextSnapshot = snapshot) {
            const liveChanged = nextSnapshot !== snapshot;
            snapshot = nextSnapshot;
            if (history && liveChanged) return;
            const data = current();
            const focusedId = document.activeElement?.dataset?.aircraftId;
            const focusedTarget = document.activeElement?.dataset?.mapTarget;
            details();
            const { arrivals, general, departures, antennaOnlyArrivals, antennaOnlyDepartures, antennaOnlyGeneral } = layerData();
            const recentTracks = retainedTracks();
            const includeLivePosition = !data?.historical;
            const paths = document.getElementById('mapPaths');
            const markers = document.getElementById('mapMarkers');
            paths.innerHTML = [
                ...general.map(item => mapPath(item, includeLivePosition, 'general', selectedAircraftId)),
                ...departures.map(item => mapPath(item, includeLivePosition, 'departure', selectedAircraftId)),
                ...recentTracks.map(item => mapPath(item, false, 'arrivals', selectedAircraftId)),
                ...arrivals.map(item => mapPath(item, includeLivePosition, 'arrivals', selectedAircraftId))
            ].filter(Boolean).join('');
            const markup = [
                ...general.filter(item => item.historicalActive !== false).map(item => mapMarker(item, selectedAircraftId, 'general', isSeenByAntenna(item))),
                ...antennaOnlyGeneral.map(item => mapMarker(item, selectedAircraftId, 'general', true)),
                ...departures.filter(item => item.historicalActive !== false).map(item => mapMarker(item, selectedAircraftId, 'departure', isSeenByAntenna(item))),
                ...antennaOnlyDepartures.map(item => mapMarker(item, selectedAircraftId, 'departure', true)),
                ...arrivals.filter(item => item.historicalActive !== false).map(item => mapMarker(item, selectedAircraftId, 'arrivals', isSeenByAntenna(item))),
                ...antennaOnlyArrivals.map(item => mapMarker(item, selectedAircraftId, 'arrivals', true))
            ].filter(Boolean).join('');
            const empty = !layers.arrivals && !layers.general && !layers.departures
                ? (data?.historical && antennaEnabled && userId()
                    ? 'Live antenna traffic is only shown on the live map. Select a traffic layer or return to live.'
                    : !isAntennaActive() ? 'Select a traffic layer to show aircraft.' : 'No aircraft in the selected layers are within this map area.')
                : 'No aircraft in the selected layers are within this map area.';
            markers.innerHTML = markup || (paths.innerHTML ? '' : `<text class="map-empty" x="874" y="874" text-anchor="middle">${empty}</text>`);
            if (focusedId) focusAircraft(focusedId, focusedTarget);
        }
        function setAntennaData(antennaPayload, { render = true } = {}) {
            const flights = antennaPayload?.snapshot?.flights || antennaPayload?.flights || [];
            const list = Array.isArray(flights) ? flights : [];
            antennaIds = new Set(list
                .filter(flight => flight && !flight.onGround && typeof flight.icao24 === 'string' && flight.icao24.trim())
                .map(flight => flight.icao24.trim().toLowerCase()));
            antennaFlights = list.map(normalizeAntennaFlight).filter(Boolean);
            if (render && !history) update();
        }
        function syncAuth() {
            const id = userId();
            const antennaControl = document.getElementById('antennaTrafficControl');
            const antennaInput = document.getElementById('showAntennaTraffic');
            if (antennaControl) antennaControl.hidden = !id;
            const changed = id !== lastUserId;
            lastUserId = id;
            if (!id) {
                antennaEnabled = false;
                antennaFlights = [];
                antennaIds = new Set();
                if (antennaInput) antennaInput.checked = false;
                if (changed) onAntennaChange?.(false);
                update();
                return;
            }
            if (changed) {
                let saved = false;
                try { saved = storage?.getItem(antennaStorageKey(id)) === 'true'; } catch { /* Storage may be unavailable. */ }
                antennaEnabled = saved;
                if (antennaInput) antennaInput.checked = saved;
                onAntennaChange?.(antennaEnabled);
                update();
            }
        }
        function setLayer(key, enabled) {
            if (key === 'antenna') {
                const id = userId();
                const antennaInput = document.getElementById('showAntennaTraffic');
                if (!id) {
                    antennaEnabled = false;
                    if (antennaInput) antennaInput.checked = false;
                    return;
                }
                antennaEnabled = Boolean(enabled);
                if (antennaInput) antennaInput.checked = antennaEnabled;
                try { storage?.setItem(antennaStorageKey(id), String(antennaEnabled)); } catch { /* Keep this page's choice. */ }
                onAntennaChange?.(antennaEnabled);
                update();
                return;
            }
            if (!(key in layers)) return;
            layers[key] = Boolean(enabled);
            try { storage?.setItem('geneva-map-layers', JSON.stringify(layers)); } catch { /* Keep this page's choice. */ }
            update();
        }
        function init() {
            if (initialized) return;
            initialized = true;
            try {
                const saved = JSON.parse(storage?.getItem('geneva-map-layers'));
                if (typeof saved?.departures !== 'boolean' && saved?.departuresOnly === true) layers.departures = saved.general === true;
                for (const key of Object.keys(layers)) if (typeof saved?.[key] === 'boolean') layers[key] = saved[key];
                if (saved?.departuresOnly === true && typeof saved?.departures !== 'boolean') layers.general = false;
            } catch { /* Storage may be unavailable. */ }
            for (const [key, id] of [['arrivals', 'showArrivals'], ['general', 'showGeneralTraffic'], ['departures', 'showDepartures']]) {
                const input = document.getElementById(id);
                input.checked = layers[key];
                input.addEventListener('change', () => setLayer(key, input.checked));
            }
            const antennaInput = document.getElementById('showAntennaTraffic');
            if (antennaInput) antennaInput.addEventListener('change', () => setLayer('antenna', antennaInput.checked));
            syncAuth();
            const markers = document.getElementById('mapMarkers');
            const paths = document.getElementById('mapPaths');
            const select = event => {
                const marker = event.target.closest('[data-aircraft-id]');
                if (!marker) return;
                if (event.type === 'click' && marker.dataset.mapTarget === 'trail' && onTrailTime) {
                    const svg = marker.ownerSVGElement;
                    const matrix = svg?.getScreenCTM();
                    if (matrix && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
                        const point = svg.createSVGPoint();
                        point.x = event.clientX;
                        point.y = event.clientY;
                        const local = point.matrixTransform(matrix.inverse());
                        const item = selectableAircraft().find(aircraft => aircraft.icao24 === marker.dataset.aircraftId);
                        const at = item && trailTimeAt(item, local.x, local.y, !current()?.historical &&
                            !retainedTracks().includes(item));
                        if (at !== null && at !== undefined && onTrailTime(at)) return;
                    }
                }
                selectedTarget = marker.dataset.mapTarget || 'marker';
                selectedAircraftId = selectedAircraftId === marker.dataset.aircraftId ? null : marker.dataset.aircraftId;
                update();
            };
            for (const container of [markers, paths]) {
                container.addEventListener('click', select);
                container.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(event); }
                });
            }
            const close = () => {
                const id = selectedAircraftId;
                selectedAircraftId = null;
                update();
                focusAircraft(id, selectedTarget);
            };
            document.getElementById('closeMapDetails').addEventListener('click', close);
            document.getElementById('mapSection').addEventListener('keydown', event => {
                if (event.key === 'Escape' && selectedAircraftId) close();
            });
        }
        function beginHistory() {
            // Freeze the displayed snapshot while the requested time is loading.
            if (!history) history = snapshot || { historical: true, aircraft: [], generalTraffic: [] };
        }
        function setHistory(value) {
            if (!value || !history) selectedAircraftId = null;
            history = value;
            update();
        }
        return { init, update, beginHistory, setHistory, setLayer, visibleAircraft,
            syncAuth, setAntennaData, isAntennaEnabled: () => Boolean(antennaEnabled && userId()),
            setAntennaToggleHandler(handler) { onAntennaChange = handler; },
            setTrailTimeHandler(handler) { onTrailTime = handler; }, get selectedAircraftId() { return selectedAircraftId; } };
    }
    return { create, mapPosition, mapPath, mapMarker, isGenevaDeparture, isGenevaArrival, normalizeAntennaFlight, createArrivalColor, trailTimeAt };
})();

if (typeof module !== 'undefined') module.exports = AircraftMap;
