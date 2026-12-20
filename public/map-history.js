/* The timeline controls only the map; arrival cards continue to show live data. */
const MapHistory = (() => {
    const STEP_SECONDS = 30;
    const WINDOW_SECONDS = 7200;
    const ACTIVE_POSITION_SECONDS = 120;
    const TRAIL_GAP_SECONDS = 300;
    const ARCHIVE_REFRESH_MS = 60_000;
    const MIN_PLAY_SPEED = 30;
    const MAX_PLAY_SPEED = 360;
    const PLAY_SPEED_STEP = 30;
    const DEFAULT_PLAY_SPEED = 60;
    const MAX_FRAME_DELTA_SECONDS = 0.25;
    const TIME_ZONE = 'Europe/Zurich';

    function speedSummary(speed) {
        if (speed === 30) return '30 seconds per second';
        if (speed === 60) return '1 minute per second';
        const minutes = speed / 60;
        return `${minutes} minute${minutes === 1 ? '' : 's'} per second`;
    }

    function interpolateHeading(start, end, fraction) {
        if (!Number.isFinite(start)) return Number.isFinite(end) ? end : null;
        if (!Number.isFinite(end)) return start;
        const delta = ((end - start + 540) % 360) - 180;
        return (start + delta * fraction + 360) % 360;
    }

    function historicalHeading(points) {
        const last = points.at(-1);
        if (!last) return null;
        if (Number.isFinite(last.heading)) return last.heading;
        let previous = null;
        for (let index = points.length - 2; index >= 0; index -= 1) {
            const point = points[index];
            if (point.latitude !== last.latitude || point.longitude !== last.longitude) {
                previous = point;
                break;
            }
        }
        if (!previous) return null;
        const radians = degrees => degrees * Math.PI / 180;
        const start = radians(previous.latitude);
        const end = radians(last.latitude);
        const longitude = radians(last.longitude - previous.longitude);
        const y = Math.sin(longitude) * Math.cos(end);
        const x = Math.cos(start) * Math.sin(end) - Math.sin(start) * Math.cos(end) * Math.cos(longitude);
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }

    function prepareArchive(raw, fetchedAt = Date.now()) {
        const windowSeconds = Number.isFinite(raw?.windowSeconds) ? raw.windowSeconds : WINDOW_SECONDS;
        const activePositionSeconds = Number.isFinite(raw?.activePositionSeconds)
            ? raw.activePositionSeconds : ACTIVE_POSITION_SECONDS;
        const sessions = (Array.isArray(raw?.sessions) ? raw.sessions : []).map(session => {
            const defaultCategory = session.category === 'arrival' ? 'arrival' : 'other';
            const defaultColor = session.color || '#00bfff';
            const points = (Array.isArray(session.points) ? session.points : []).map(tuple => ({
                timestamp: tuple[0],
                latitude: tuple[1],
                longitude: tuple[2],
                altitude: tuple[3],
                heading: tuple[4],
                velocity: tuple[5],
                category: tuple.length >= 7 ? tuple[6] : defaultCategory,
                color: tuple.length >= 8 ? tuple[7] : defaultColor
            }));
            if (!points.length) return null;
            return {
                id: session.id,
                callsign: session.callsign,
                route: session.route,
                aircraftDetails: session.aircraftDetails,
                firstTimestamp: points[0].timestamp,
                lastTimestamp: points.at(-1).timestamp,
                points
            };
        }).filter(Boolean);
        return {
            availableFrom: raw?.availableFrom ?? null,
            availableTo: raw?.availableTo ?? null,
            dayStart: raw?.dayStart ?? null,
            paused: Boolean(raw?.paused),
            windowSeconds,
            activePositionSeconds,
            fetchedAt,
            sessions
        };
    }

    function sliceArchive(archive, at, { interpolate = false } = {}) {
        const windowSeconds = archive?.windowSeconds ?? WINDOW_SECONDS;
        const activePositionSeconds = archive?.activePositionSeconds ?? ACTIVE_POSITION_SECONDS;
        const windowStart = at - windowSeconds;
        const aircraft = [];
        const generalTraffic = [];
        for (const session of archive?.sessions || []) {
            if (session.lastTimestamp < windowStart || session.firstTimestamp > at) continue;
            const windowPoints = [];
            let lastIdx = -1;
            for (let index = 0; index < session.points.length; index += 1) {
                const point = session.points[index];
                if (point.timestamp > at) break;
                lastIdx = index;
                if (point.timestamp >= windowStart) windowPoints.push(point);
            }
            if (!windowPoints.length) continue;
            let points = windowPoints;
            if (interpolate) {
                const prev = session.points[lastIdx];
                const next = session.points[lastIdx + 1];
                if (next && next.timestamp > prev.timestamp && at > prev.timestamp && at < next.timestamp
                    && next.timestamp - prev.timestamp < TRAIL_GAP_SECONDS) {
                    const fraction = (at - prev.timestamp) / (next.timestamp - prev.timestamp);
                    const tip = {
                        timestamp: at,
                        latitude: prev.latitude + (next.latitude - prev.latitude) * fraction,
                        longitude: prev.longitude + (next.longitude - prev.longitude) * fraction,
                        altitude: Number.isFinite(prev.altitude) && Number.isFinite(next.altitude)
                            ? prev.altitude + (next.altitude - prev.altitude) * fraction : prev.altitude,
                        velocity: Number.isFinite(prev.velocity) && Number.isFinite(next.velocity)
                            ? prev.velocity + (next.velocity - prev.velocity) * fraction : prev.velocity,
                        heading: Number.isFinite(prev.heading) && Number.isFinite(next.heading)
                            ? interpolateHeading(prev.heading, next.heading, fraction) : null,
                        category: prev.category,
                        color: prev.color
                    };
                    points = [...windowPoints, tip];
                }
            }
            const last = points.at(-1);
            const item = {
                ...last,
                icao24: session.id,
                callsign: session.callsign || session.id,
                heading: historicalHeading(points),
                lastPositionUpdate: last.timestamp,
                lastContact: last.timestamp,
                historicalActive: at - last.timestamp < activePositionSeconds,
                track: { color: last.color, points }
            };
            if (session.route) item.route = session.route;
            if (session.aircraftDetails) item.aircraftDetails = session.aircraftDetails;
            (last.category === 'arrival' ? aircraft : generalTraffic).push(item);
        }
        return {
            availableFrom: archive?.availableFrom ?? null,
            availableTo: archive?.availableTo ?? at,
            dayStart: archive?.dayStart ?? null,
            paused: Boolean(archive?.paused),
            windowSeconds,
            historical: true,
            updatedAt: at,
            aircraft,
            generalTraffic,
            recentTracks: []
        };
    }

    function create({ document, fetch, map, now = Date.now, requestFrame, cancelFrame }) {
        const slider = document.getElementById('mapHistoryTime');
        if (!slider) return { init() {}, tick() {}, seek: () => false, stepBy() {}, togglePlayback() {}, changeSpeed() {} };
        const status = document.getElementById('mapHistoryStatus');
        const liveButton = document.getElementById('mapHistoryLive');
        const playButton = document.getElementById('mapHistoryPlay');
        const speedControl = document.getElementById('mapHistorySpeed');
        const speedDownButton = document.getElementById('mapHistorySpeedDown');
        const speedUpButton = document.getElementById('mapHistorySpeedUp');
        const speedValue = document.getElementById('mapHistorySpeedValue');
        const earliest = document.getElementById('mapHistoryEarliest');
        const latest = document.getElementById('mapHistoryLatest');
        const mode = document.getElementById('mapMode');
        const note = document.getElementById('mapPositionNote');
        const stepButtons = [...(document.querySelectorAll?.('[data-history-step]') || [])];
        const scheduleFrame = requestFrame || (typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame : callback => setTimeout(callback, 0));
        const cancelScheduledFrame = cancelFrame || (typeof cancelAnimationFrame === 'function'
            ? cancelAnimationFrame : clearTimeout);

        const fullFormatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: TIME_ZONE, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
        const dayTimeFormatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: TIME_ZONE, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
        });
        const shortTimeFormatter = new Intl.DateTimeFormat('en-GB', {
            timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        });
        const dayKeyFormatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
        });
        const formatTime = timestamp => fullFormatter.format(new Date(timestamp * 1000));
        const formatDayTime = timestamp => dayTimeFormatter.format(new Date(timestamp * 1000));
        const formatShortTime = timestamp => shortTimeFormatter.format(new Date(timestamp * 1000));
        const dayKey = timestamp => dayKeyFormatter.format(new Date(timestamp * 1000));

        let selected = null;
        let availableFrom = null;
        let availableTo = null;
        let dayStart = null;
        let paused = false;
        let checkedAt = -Infinity;
        let availabilityRequest = false;
        let archive = null;
        let archivePromise = null;
        let frameId = null;
        let playing = false;
        let playSpeed = DEFAULT_PLAY_SPEED;
        let playLastClockMs = null;
        let playFrameId = null;
        let lastRenderedStatusSec = null;

        function currentBounds() {
            const rawEnd = paused && Number.isFinite(availableTo) ? availableTo : Math.floor(now() / 1000);
            const sliderMax = Math.floor(rawEnd / STEP_SECONDS) * STEP_SECONDS;
            const rawStart = availableFrom === null ? sliderMax : Math.max(dayStart ?? availableFrom, availableFrom);
            const sliderMin = Math.min(sliderMax, Math.floor(rawStart / STEP_SECONDS) * STEP_SECONDS);
            const unavailable = availableFrom === null || sliderMax <= sliderMin;
            return { rawEnd, sliderMin, sliderMax, unavailable };
        }

        function updateLabels(bounds) {
            if (earliest) {
                earliest.textContent = availableFrom === null ? 'No recordings yet'
                    : dayKey(availableFrom) === dayKey(bounds.rawEnd)
                        ? formatShortTime(availableFrom)
                        : formatDayTime(availableFrom);
            }
            if (latest) {
                latest.textContent = paused && Number.isFinite(availableTo)
                    ? `${formatShortTime(availableTo)} (paused)`
                    : 'Live';
            }
        }

        function sliderPositionFor(bounds, value) {
            return Math.max(bounds.sliderMin, Math.min(bounds.sliderMax - STEP_SECONDS,
                Math.floor(value / STEP_SECONDS) * STEP_SECONDS));
        }

        function describe() {
            const bounds = currentBounds();
            const speedUnavailable = bounds.unavailable || selected === null;
            liveButton.disabled = selected === null;
            slider.disabled = bounds.unavailable;
            if (playButton) {
                playButton.disabled = speedUnavailable;
                playButton.textContent = playing ? '❚❚ Pause' : '▶ Replay';
                playButton.setAttribute('aria-pressed', String(playing));
                playButton.setAttribute('aria-label', playing ? 'Pause replay' : 'Replay to live');
            }
            if (speedControl?.dataset) {
                speedControl.dataset.disabled = String(speedUnavailable);
            }
            if (speedValue) {
                speedValue.textContent = `${playSpeed}×`;
            }
            if (speedDownButton) {
                speedDownButton.disabled = speedUnavailable || playSpeed <= MIN_PLAY_SPEED;
                speedDownButton.setAttribute('aria-label', `Decrease replay speed (currently ${playSpeed}×, ${speedSummary(playSpeed)})`);
            }
            if (speedUpButton) {
                speedUpButton.disabled = speedUnavailable || playSpeed >= MAX_PLAY_SPEED;
                speedUpButton.setAttribute('aria-label', `Increase replay speed (currently ${playSpeed}×, ${speedSummary(playSpeed)})`);
            }
            for (const button of stepButtons) {
                const offset = Number(button.dataset?.historyStep ?? button.getAttribute?.('data-history-step'));
                if (offset < 0) button.disabled = bounds.unavailable || (selected !== null && selected <= bounds.sliderMin);
                else button.disabled = bounds.unavailable || selected === null;
            }
            mode.textContent = selected === null ? 'LIVE POSITION' : 'HISTORY';
            note.textContent = selected === null
                ? 'Aircraft positions may be estimated for up to 60 seconds.'
                : 'Recorded positions · arrival cards above remain live.';
            status?.setAttribute?.('aria-live', playing ? 'off' : 'polite');
            if (!playing) {
                slider.setAttribute('aria-valuetext', selected === null ? 'Live' : `${formatTime(selected)}, Geneva time`);
            }
            updateLabels(bounds);
        }

        function syncRange() {
            const bounds = currentBounds();
            slider.step = STEP_SECONDS;
            slider.min = bounds.sliderMin;
            slider.max = bounds.sliderMax;
            if (selected === null) {
                slider.value = bounds.sliderMax;
            } else if (selected < bounds.sliderMin) {
                selected = bounds.sliderMin;
                slider.value = selected;
            } else if (selected > bounds.sliderMax) {
                selected = bounds.sliderMax;
                slider.value = playing ? sliderPositionFor(bounds, selected) : selected;
            } else if (playing && !bounds.unavailable) {
                slider.value = sliderPositionFor(bounds, selected);
            }
            describe();
            return bounds;
        }

        function liveStatusText() {
            if (availableFrom === null) return 'Waiting for recorded positions. History builds as aircraft are tracked.';
            if (paused) return 'Tracking paused overnight (01:00–05:00 Geneva). Move the slider to explore the previous operating day.';
            return 'Live map · move the slider or use step buttons to explore recorded paths.';
        }

        function historyStatusText(at) {
            const windowSeconds = archive?.windowSeconds ?? WINDOW_SECONDS;
            const pauseNote = paused ? ' Overnight tracking pause (01:00–05:00).' : '';
            return `${formatTime(at - windowSeconds)} – ${formatTime(at)} (Geneva) · recorded trails.${pauseNote}`;
        }

        function applyMetadata(data) {
            availableFrom = data.availableFrom ?? null;
            availableTo = Number.isFinite(data.availableTo) ? data.availableTo : null;
            dayStart = Number.isFinite(data.dayStart) ? data.dayStart : null;
            paused = Boolean(data.paused);
            if (selected === null && archive && dayStart !== null && archive.dayStart !== dayStart) {
                archive = null;
            }
            syncRange();
        }

        async function availability() {
            if (availabilityRequest) return;
            availabilityRequest = true;
            checkedAt = now();
            try {
                const response = await fetch('/api/path-history', { cache: 'no-store' });
                if (!response.ok) throw new Error('History unavailable');
                const data = await response.json();
                applyMetadata(data);
                if (selected === null) status.textContent = liveStatusText();
            } catch {
                if (selected === null) status.textContent = 'Path history is unavailable. Live tracking continues.';
            } finally {
                availabilityRequest = false;
            }
        }

        function tick() {
            syncRange();
            if (now() - checkedAt >= ARCHIVE_REFRESH_MS) void availability();
        }

        function loadArchive() {
            if (archivePromise) return archivePromise;
            archivePromise = (async () => {
                try {
                    const response = await fetch('/api/path-history?all=1', { cache: 'no-store' });
                    if (!response.ok) throw new Error('History unavailable');
                    const data = await response.json();
                    archive = prepareArchive(data, now());
                    applyMetadata(data);
                    return archive;
                } finally {
                    archivePromise = null;
                }
            })();
            return archivePromise;
        }

        function renderNow() {
            frameId = null;
            if (selected === null || !archive) return;
            const at = selected;
            map.setHistory(sliceArchive(archive, at, { interpolate: true }));
            status.textContent = historyStatusText(at);
            lastRenderedStatusSec = Math.floor(at);
        }

        function scheduleRender() {
            if (frameId !== null) return;
            frameId = scheduleFrame(renderNow);
        }

        function stopPlayback() {
            if (!playing && playFrameId === null) return;
            playing = false;
            playLastClockMs = null;
            if (playFrameId !== null) {
                cancelScheduledFrame(playFrameId);
                playFrameId = null;
            }
            describe();
            if (selected !== null && archive) {
                status.textContent = historyStatusText(selected);
                lastRenderedStatusSec = Math.floor(selected);
            }
        }

        function playTick() {
            playFrameId = null;
            if (!playing || selected === null || !archive) return;
            const bounds = currentBounds();
            if (bounds.unavailable) {
                stopPlayback();
                return;
            }
            const currentMs = now();
            const deltaSec = playLastClockMs === null
                ? 0
                : Math.max(0, Math.min(MAX_FRAME_DELTA_SECONDS, (currentMs - playLastClockMs) / 1000));
            playLastClockMs = currentMs;
            const next = selected + deltaSec * playSpeed;
            if (next >= bounds.rawEnd) {
                stopPlayback();
                live();
                return;
            }
            selected = next;
            slider.value = sliderPositionFor(bounds, selected);
            map.setHistory(sliceArchive(archive, selected, { interpolate: true }));
            const wholeSec = Math.floor(selected);
            if (wholeSec !== lastRenderedStatusSec) {
                lastRenderedStatusSec = wholeSec;
                status.textContent = historyStatusText(wholeSec);
                slider.setAttribute('aria-valuetext', `${formatTime(wholeSec)}, Geneva time`);
            }
            playFrameId = scheduleFrame(playTick);
        }

        function startPlayback() {
            const bounds = currentBounds();
            if (bounds.unavailable || selected === null || playing) return;
            if (frameId !== null) {
                cancelScheduledFrame(frameId);
                frameId = null;
            }
            playing = true;
            playLastClockMs = now();
            lastRenderedStatusSec = null;
            describe();
            if (archive) {
                playFrameId = scheduleFrame(playTick);
            } else {
                ensureArchive(false);
            }
        }

        function togglePlayback() {
            if (playing) stopPlayback();
            else startPlayback();
        }

        function changeSpeed(delta) {
            if (!Number.isFinite(delta) || delta === 0) return;
            const next = Math.max(MIN_PLAY_SPEED, Math.min(MAX_PLAY_SPEED, playSpeed + delta));
            if (next === playSpeed) return;
            playSpeed = next;
            describe();
        }

        function ensureArchive(enteringFromLive) {
            if (!archive) {
                map.beginHistory();
                status.textContent = `Loading recorded paths at ${formatTime(selected)} (Geneva)…`;
                void loadArchive()
                    .then(() => {
                        if (selected !== null) {
                            renderNow();
                            if (playing && playFrameId === null) {
                                playLastClockMs = now();
                                playFrameId = scheduleFrame(playTick);
                            }
                        }
                    })
                    .catch(() => {
                        if (selected !== null) {
                            stopPlayback();
                            status.textContent = 'Unable to load recorded paths. Try again or return to live.';
                        }
                    });
                return;
            }
            scheduleRender();
            const isStale = now() - archive.fetchedAt >= ARCHIVE_REFRESH_MS;
            const dayChanged = dayStart !== null && archive.dayStart !== dayStart;
            if (enteringFromLive && (isStale || dayChanged)) {
                void loadArchive()
                    .then(() => {
                        if (selected !== null && !playing) scheduleRender();
                    })
                    .catch(() => { /* Keep showing the cached archive. */ });
            }
        }

        function live() {
            stopPlayback();
            if (frameId !== null) {
                cancelScheduledFrame(frameId);
                frameId = null;
            }
            selected = null;
            lastRenderedStatusSec = null;
            map.setHistory(null);
            status.textContent = liveStatusText();
            syncRange();
        }

        function selectTime({ enteringFromLive = selected === null } = {}) {
            stopPlayback();
            const bounds = currentBounds();
            if (bounds.unavailable) return;
            const value = Number(slider.value);
            if (value >= bounds.sliderMax) {
                live();
                return;
            }
            selected = Math.max(bounds.sliderMin, Math.min(bounds.sliderMax - STEP_SECONDS, value));
            slider.value = selected;
            describe();
            ensureArchive(enteringFromLive);
        }

        function stepBy(offsetSeconds) {
            stopPlayback();
            const bounds = syncRange();
            if (bounds.unavailable || !Number.isFinite(offsetSeconds) || offsetSeconds === 0) return;
            const enteringFromLive = selected === null;
            if (enteringFromLive) {
                if (offsetSeconds > 0) return;
                slider.value = Math.max(bounds.sliderMin, bounds.sliderMax + offsetSeconds);
                selectTime({ enteringFromLive: true });
                return;
            }
            const next = selected + offsetSeconds;
            if (next >= bounds.sliderMax) {
                live();
                return;
            }
            slider.value = Math.max(bounds.sliderMin, next);
            selectTime({ enteringFromLive: false });
        }

        function seek(at) {
            stopPlayback();
            if (availableFrom === null || !Number.isFinite(at)) return false;
            const bounds = syncRange();
            if (bounds.unavailable) return false;
            const snapped = Math.round(at / STEP_SECONDS) * STEP_SECONDS;
            const clamped = Math.max(bounds.sliderMin, Math.min(bounds.sliderMax - STEP_SECONDS, snapped));
            const enteringFromLive = selected === null;
            slider.value = clamped;
            selectTime({ enteringFromLive });
            return true;
        }

        function init() {
            slider.disabled = true;
            map.setTrailTimeHandler?.(seek);
            slider.addEventListener('input', () => selectTime());
            slider.addEventListener('keydown', event => {
                if (slider.disabled || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                event.preventDefault();
                stepBy(event.key === 'ArrowLeft' ? -STEP_SECONDS : STEP_SECONDS);
            });
            for (const button of stepButtons) {
                const offset = Number(button.dataset?.historyStep ?? button.getAttribute?.('data-history-step'));
                button.addEventListener('click', () => stepBy(offset));
            }
            playButton?.addEventListener('click', togglePlayback);
            speedDownButton?.addEventListener('click', () => changeSpeed(-PLAY_SPEED_STEP));
            speedUpButton?.addEventListener('click', () => changeSpeed(PLAY_SPEED_STEP));
            liveButton.addEventListener('click', live);
            tick();
        }

        return { init, tick, seek, stepBy, togglePlayback, changeSpeed };
    }

    return { create, prepareArchive, sliceArchive, historicalHeading, interpolateHeading, STEP_SECONDS,
        MIN_PLAY_SPEED, MAX_PLAY_SPEED, PLAY_SPEED_STEP, DEFAULT_PLAY_SPEED };
})();
if (typeof module !== 'undefined') module.exports = MapHistory;
