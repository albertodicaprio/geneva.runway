const fs = require('fs/promises');
const path = require('path');

const GENEVA_TIME_ZONE = 'Europe/Zurich';
const OPERATING_DAY_START_HOUR = 5;
const PAUSE_START_HOUR = 1;
const WINDOW_SECONDS = 2 * 60 * 60;
const ACTIVE_POSITION_SECONDS = 120;
const TRAIL_GAP_SECONDS = 5 * 60;

const genevaFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: GENEVA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
});

function genevaParts(timestampMs) {
    const parts = Object.fromEntries(genevaFormatter.formatToParts(new Date(timestampMs)).map(part => [part.type, part.value]));
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second)
    };
}

function genevaWallClockToUnixSeconds(year, month, day, hour, minute = 0, second = 0) {
    const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    let estimate = targetUtc;
    for (let i = 0; i < 3; i += 1) {
        const parts = genevaParts(estimate);
        const actualUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
        estimate += targetUtc - actualUtc;
    }
    return Math.floor(estimate / 1000);
}

function operatingDayBounds(nowMs = Date.now()) {
    const parts = genevaParts(nowMs);
    const nowSec = Math.floor(nowMs / 1000);
    if (parts.hour >= OPERATING_DAY_START_HOUR) {
        return {
            dayStart: genevaWallClockToUnixSeconds(parts.year, parts.month, parts.day, OPERATING_DAY_START_HOUR),
            availableTo: nowSec,
            paused: false
        };
    }
    const previous = new Date(Date.UTC(parts.year, parts.month - 1, parts.day - 1));
    const dayStart = genevaWallClockToUnixSeconds(
        previous.getUTCFullYear(),
        previous.getUTCMonth() + 1,
        previous.getUTCDate(),
        OPERATING_DAY_START_HOUR
    );
    if (parts.hour < PAUSE_START_HOUR) {
        return { dayStart, availableTo: nowSec, paused: false };
    }
    return {
        dayStart,
        availableTo: genevaWallClockToUnixSeconds(parts.year, parts.month, parts.day, PAUSE_START_HOUR),
        paused: true
    };
}

function roundOrNull(value, decimals) {
    if (!Number.isFinite(value)) return null;
    if (decimals === 0) return Math.round(value);
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

function compactAirport(airport) {
    if (!airport) return undefined;
    const result = {};
    if (airport.iata_code) result.iata_code = airport.iata_code;
    if (airport.icao_code) result.icao_code = airport.icao_code;
    if (airport.name) result.name = airport.name;
    return Object.keys(result).length ? result : undefined;
}

function compactRoute(route) {
    if (!route) return undefined;
    const result = {};
    if (route.airline?.name) result.airline = { name: route.airline.name };
    const origin = compactAirport(route.origin);
    const destination = compactAirport(route.destination);
    if (origin) result.origin = origin;
    if (destination) result.destination = destination;
    return Object.keys(result).length ? result : undefined;
}

function compactAircraftDetails(details) {
    if (!details) return undefined;
    const result = {};
    if (details.type) result.type = details.type;
    if (details.icao_type) result.icao_type = details.icao_type;
    if (details.url_photo_thumbnail) result.url_photo_thumbnail = details.url_photo_thumbnail;
    return Object.keys(result).length ? result : undefined;
}

function compactSession(session) {
    const last = session.points.at(-1);
    const category = last.category === 'arrival' ? 'arrival' : 'other';
    const color = last.color || '#00bfff';
    const entry = {
        id: session.id,
        callsign: session.details.callsign || session.details.icao24 || null,
        category,
        color,
        points: session.points.map(point => {
            const pointCategory = point.category === 'arrival' ? 'arrival' : 'other';
            const pointColor = point.color || '#00bfff';
            const tuple = [
                point.timestamp,
                roundOrNull(point.latitude, 5),
                roundOrNull(point.longitude, 5),
                roundOrNull(point.altitude, 0),
                roundOrNull(point.heading, 1),
                roundOrNull(point.velocity, 1)
            ];
            if (pointColor !== color) tuple.push(pointCategory, pointColor);
            else if (pointCategory !== category) tuple.push(pointCategory);
            return tuple;
        })
    };
    const route = compactRoute(session.details.route);
    if (route) entry.route = route;
    const aircraftDetails = compactAircraftDetails(session.details.aircraftDetails);
    if (aircraftDetails) entry.aircraftDetails = aircraftDetails;
    return entry;
}

function joinNearbySessions(savedSessions) {
    const byIdentity = new Map();
    for (const session of savedSessions) {
        if (!byIdentity.has(session.identity)) byIdentity.set(session.identity, []);
        for (const point of session.points) byIdentity.get(session.identity).push({ point, details: session.details });
    }
    const joined = [];
    for (const [identity, observations] of byIdentity) {
        let current;
        for (const { point, details } of observations.sort((a, b) => a.point.timestamp - b.point.timestamp)) {
            if (!current || point.timestamp - current.points.at(-1).timestamp >= TRAIL_GAP_SECONDS) {
                current = { identity, id: `${identity}:${point.timestamp}`, details, points: [] };
                joined.push(current);
            }
            current.details = details;
            current.points.push(point);
        }
    }
    return joined;
}

function historicalHeading(points) {
    const last = points.at(-1);
    if (Number.isFinite(last.heading)) return last.heading;
    const previous = points.findLast(point => point.latitude !== last.latitude || point.longitude !== last.longitude);
    if (!previous) return null;
    const radians = degrees => degrees * Math.PI / 180;
    const start = radians(previous.latitude), end = radians(last.latitude);
    const longitude = radians(last.longitude - previous.longitude);
    const y = Math.sin(longitude) * Math.cos(end);
    const x = Math.cos(start) * Math.sin(end) - Math.sin(start) * Math.cos(end) * Math.cos(longitude);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

// Independent of the live trail cache and the longer-lived Stats summaries.
function createPathHistory({ file = null, storage = fs, clock = Date.now } = {}) {
    let sessions = null;
    let queue = Promise.resolve();
    function serial(operation) {
        const result = queue.then(operation);
        queue = result.catch(() => {});
        return result;
    }
    async function load() {
        if (sessions) return;
        try {
            const saved = file ? JSON.parse(await storage.readFile(file, 'utf8')) : { version: 1, sessions: [] };
            if (saved.version !== 1 || !Array.isArray(saved.sessions)) throw new Error('Invalid path archive');
            sessions = joinNearbySessions(saved.sessions);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            sessions = [];
        }
    }
    function prune() {
        const cutoff = operatingDayBounds(clock()).dayStart;
        for (const session of sessions) session.points = session.points.filter(point => point.timestamp >= cutoff);
        sessions = sessions.filter(session => session.points.length);
    }
    async function save() {
        if (!file) return;
        await storage.mkdir(path.dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.tmp`;
        await storage.writeFile(temporary, JSON.stringify({ version: 1, sessions }));
        await storage.rename(temporary, file);
    }
    function recordSnapshot(snapshot) {
        return serial(async () => {
            await load();
            prune();
            const now = Math.floor(clock() / 1000);
            const { dayStart } = operatingDayBounds(clock());
            const arrivals = new Set([...(snapshot.aircraft || []), ...(snapshot.recentTracks || [])]
                .map(item => item.icao24));
            const byIdentity = new Map();
            for (const session of sessions) {
                if (!byIdentity.has(session.identity)) byIdentity.set(session.identity, []);
                byIdentity.get(session.identity).push(session);
            }
            const incoming = new Map([...(snapshot.recentTracks || []), ...(snapshot.generalTraffic || []),
                ...(snapshot.aircraft || [])].map(aircraft => [aircraft.icao24, aircraft]));
            for (const aircraft of incoming.values()) {
                if (!aircraft.icao24 || aircraft.onGround) continue;
                const identity = `${aircraft.icao24.toLowerCase()}:${String(aircraft.callsign || '').trim().toUpperCase()}`;
                const previous = byIdentity.get(identity) || [];
                const category = arrivals.has(aircraft.icao24) ? 'arrival' : 'other';
                const color = aircraft.track?.color || '#00bfff';
                // The live cache can predate the archive, including aircraft already gone.
                // Import its recorded coordinates without inventing past flight measurements.
                const observations = new Map((aircraft.track?.points || [])
                    .filter(point => [point.timestamp, point.latitude, point.longitude].every(Number.isFinite)
                        && point.timestamp >= dayStart && point.timestamp <= now)
                    .map(point => [point.timestamp, { timestamp: point.timestamp, latitude: point.latitude,
                        longitude: point.longitude, altitude: null, heading: null, velocity: null,
                        verticalRate: null, category, color, imported: true }]));
                const timestamp = aircraft.lastPositionUpdate;
                if ([timestamp, aircraft.latitude, aircraft.longitude].every(Number.isFinite)
                    && timestamp <= now && now - timestamp < ACTIVE_POSITION_SECONDS) {
                    observations.set(timestamp, { timestamp, latitude: aircraft.latitude, longitude: aircraft.longitude,
                        altitude: aircraft.altitude, heading: aircraft.heading, velocity: aircraft.velocity,
                        verticalRate: aircraft.verticalRate, category, color });
                }
                if (!observations.size) continue;
                // Prefer the archive's actual observations over sparse cached trail points.
                for (const session of previous) for (const point of session.points) {
                    const candidate = observations.get(point.timestamp);
                    if (!candidate || candidate.imported || !point.imported) observations.set(point.timestamp, point);
                }
                const { track, ...details } = aircraft;
                const rebuilt = [];
                let session;
                for (const point of [...observations.values()].sort((a, b) => a.timestamp - b.timestamp)) {
                    if (!session || point.timestamp - session.points.at(-1).timestamp >= TRAIL_GAP_SECONDS) {
                        session = { identity, id: `${identity}:${point.timestamp}`, details, points: [] };
                        rebuilt.push(session);
                    }
                    session.points.push(point);
                }
                byIdentity.set(identity, rebuilt);
            }
            sessions = [...byIdentity.values()].flat();
            await save();
        });
    }
    function metadata(nowMs) {
        const nowSec = Math.floor(nowMs / 1000);
        const bounds = operatingDayBounds(nowMs);
        const availableFrom = sessions.length ? Math.min(...sessions.map(session => session.points[0].timestamp)) : null;
        const latestPoint = sessions.length ? Math.max(...sessions.map(session => session.points.at(-1).timestamp)) : null;
        const availableTo = bounds.paused
            ? Math.min(nowSec, Math.max(bounds.availableTo, latestPoint ?? bounds.availableTo))
            : bounds.availableTo;
        return {
            availableFrom,
            availableTo,
            dayStart: bounds.dayStart,
            paused: bounds.paused,
            windowSeconds: WINDOW_SECONDS,
            activePositionSeconds: ACTIVE_POSITION_SECONDS
        };
    }
    function read(at = null) {
        return serial(async () => {
            await load();
            const before = sessions.reduce((sum, session) => sum + session.points.length, 0);
            prune();
            if (sessions.reduce((sum, session) => sum + session.points.length, 0) !== before) await save();
            const result = metadata(clock());
            if (at === null) return result;
            const aircraft = [], generalTraffic = [];
            for (const session of sessions) {
                const points = session.points.filter(point => point.timestamp >= at - WINDOW_SECONDS && point.timestamp <= at);
                if (!points.length) continue;
                const last = points.at(-1);
                const item = { ...session.details, ...last, icao24: session.id,
                    heading: historicalHeading(points),
                    callsign: session.details.callsign || session.details.icao24,
                    lastPositionUpdate: last.timestamp, lastContact: last.timestamp,
                    historicalActive: at - last.timestamp < ACTIVE_POSITION_SECONDS,
                    track: { color: last.color, points } };
                (last.category === 'arrival' ? aircraft : generalTraffic).push(item);
            }
            return { ...result, historical: true, updatedAt: at, aircraft, generalTraffic, recentTracks: [] };
        });
    }
    function readArchive() {
        return serial(async () => {
            await load();
            const before = sessions.reduce((sum, session) => sum + session.points.length, 0);
            prune();
            if (sessions.reduce((sum, session) => sum + session.points.length, 0) !== before) await save();
            return { ...metadata(clock()), sessions: sessions.map(compactSession) };
        });
    }
    return { recordSnapshot, read, readArchive };
}

module.exports = { createPathHistory, operatingDayBounds, WINDOW_SECONDS, ACTIVE_POSITION_SECONDS };
