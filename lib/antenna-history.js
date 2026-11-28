const fs = require('fs/promises');
const path = require('path');
const { genevaDate, previousDate, validDate } = require('./flight-history');
const { COMPASS_SECTORS } = require('./antenna');

const VERSION = 1;
const SESSION_GAP_SECONDS = 60 * 60;
const TIME_ZONE = 'Europe/Zurich';
const MAX_SQUAWKS_PER_FLIGHT = 8;

const hourFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    hour: '2-digit',
    hourCycle: 'h23'
});

function genevaHour(timestampSec) {
    return Number(hourFormatter.format(new Date(timestampSec * 1000)));
}

function createEmptyHourly() {
    return Array.from({ length: 24 }, (_, hour) => ({
        hour,
        samples: 0,
        connectedSamples: 0,
        messageDelta: 0,
        maxTracked: 0,
        sumTracked: 0,
        maxRangeKm: null,
        dfDelta: {}
    }));
}

function createEmptySectors() {
    return Object.fromEntries(COMPASS_SECTORS.map(sector => [sector, { samples: 0, maxRangeKm: null }]));
}

function createEmptyDocument(date) {
    return {
        version: VERSION,
        date,
        telemetry: {
            samples: 0,
            connectedSamples: 0,
            rxConnectedSamples: 0,
            messageDelta: 0,
            timeoutDelta: 0,
            resyncDelta: 0,
            dfDelta: {},
            maxTracked: 0,
            maxAdsbTracked: 0,
            maxNonAdsbTracked: 0,
            sumTracked: 0,
            sumAdsbTracked: 0,
            sumNonAdsbTracked: 0,
            maxRangeKm: null,
            maxRangeAircraft: null,
            maxAltitudeFt: null,
            sectors: createEmptySectors(),
            timingOffsetMaxAbsSec: null,
            timingDriftMaxAbsSec: null,
            hourly: createEmptyHourly(),
            lastCounters: null
        },
        flights: []
    };
}

function airportSummary(airportData) {
    if (!airportData) return null;
    return {
        iata: airportData.iata_code || null,
        icao: airportData.icao_code || null,
        name: airportData.name || null,
        country: airportData.country_name || null
    };
}

function flightDetailsFrom(flight) {
    const details = flight.aircraftDetails || {};
    const route = flight.route || {};
    return {
        icao24: flight.icao24.toLowerCase(),
        callsign: flight.callsign || null,
        registration: details.registration || null,
        model: details.type || null,
        aircraftType: details.icao_type || null,
        manufacturer: details.manufacturer || null,
        operator: details.registered_owner || null,
        airline: route.airline?.name || null,
        origin: airportSummary(route.origin),
        destination: airportSummary(route.destination)
    };
}

function mergeFlightDetails(existing, incoming) {
    const merged = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
        if ((key === 'origin' || key === 'destination') && value) {
            merged[key] = { ...value };
            for (const [field, oldValue] of Object.entries(existing[key] || {})) {
                if (merged[key][field] == null && oldValue != null) merged[key][field] = oldValue;
            }
        } else if (value !== null && value !== undefined) {
            merged[key] = value;
        }
    }
    return merged;
}

function counterDelta(current, previous) {
    if (!Number.isFinite(current) || current < 0) return 0;
    if (!Number.isFinite(previous) || previous < 0) return 0;
    return current >= previous ? current - previous : current;
}

function dfCounterDeltas(currentDf, previousCounters) {
    const currentByDf = currentDf?.byDf || {};
    const currentSince = currentDf?.since ?? null;
    const prevByDf = previousCounters?.dfByDf || null;
    const prevSince = previousCounters?.dfSince ?? null;
    const deltas = {};
    if (!prevByDf) return deltas;
    const sameWindow = currentSince !== null && prevSince !== null && currentSince === prevSince;
    for (const [df, currValue] of Object.entries(currentByDf)) {
        const curr = Number(currValue) || 0;
        const prev = Number(prevByDf[df]) || 0;
        const delta = sameWindow ? (curr >= prev ? curr - prev : curr) : curr;
        if (delta > 0) deltas[df] = delta;
    }
    return deltas;
}

function addCounters(target, addition) {
    for (const [key, value] of Object.entries(addition || {})) {
        if (Number.isFinite(value) && value > 0) {
            target[key] = (target[key] || 0) + value;
        }
    }
}

function updateMaxAbs(currentMax, nextValue) {
    if (!Number.isFinite(nextValue)) return currentMax;
    const absValue = Math.abs(nextValue);
    return currentMax === null || absValue > currentMax ? absValue : currentMax;
}

function updateRangeMetrics(flight, record, telemetry, seenAt) {
    if (flight.distanceKm !== null) {
        record.minDistanceKm = record.minDistanceKm === null ? flight.distanceKm : Math.min(record.minDistanceKm, flight.distanceKm);
        if (record.maxDistanceKm === null || flight.distanceKm > record.maxDistanceKm) {
            record.maxDistanceKm = flight.distanceKm;
            record.maxDistanceBearingDeg = flight.bearingDeg;
            record.maxDistanceSector = flight.sector;
        }
        if (telemetry.maxRangeKm === null || flight.distanceKm > telemetry.maxRangeKm) {
            telemetry.maxRangeKm = flight.distanceKm;
            telemetry.maxRangeAircraft = {
                icao24: record.icao24,
                callsign: record.callsign,
                registration: record.registration,
                model: record.model,
                distanceKm: flight.distanceKm,
                bearingDeg: flight.bearingDeg,
                sector: flight.sector,
                at: seenAt
            };
        }
        if (flight.sector && telemetry.sectors[flight.sector]) {
            const sector = telemetry.sectors[flight.sector];
            sector.samples += 1;
            if (sector.maxRangeKm === null || flight.distanceKm > sector.maxRangeKm) {
                sector.maxRangeKm = flight.distanceKm;
            }
        }
    }
}

function createAntennaHistory({ directory, storage = fs } = {}) {
    if (!directory) throw new Error('Antenna history directory is required');
    const loaded = new Map();
    let lastCounters = null;
    let initializedCounters = false;

    async function load(date) {
        if (loaded.has(date)) return loaded.get(date);
        let document;
        try {
            document = JSON.parse(await storage.readFile(path.join(directory, `${date}.json`), 'utf8'));
            if (document.version !== VERSION || document.date !== date || !document.telemetry || !Array.isArray(document.flights)) {
                throw new Error(`Invalid antenna history for ${date}`);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            document = createEmptyDocument(date);
        }
        loaded.set(date, document);
        return document;
    }

    async function write(document) {
        await storage.mkdir(directory, { recursive: true });
        const destination = path.join(directory, `${document.date}.json`);
        const temporary = `${destination}.${process.pid}.tmp`;
        await storage.writeFile(temporary, JSON.stringify(document));
        await storage.rename(temporary, destination);
    }

    async function ensureInitialCounters(todayDoc, prevDoc) {
        if (initializedCounters) return;
        initializedCounters = true;
        lastCounters = todayDoc.telemetry.lastCounters || prevDoc.telemetry.lastCounters || null;
    }

    function recordTelemetrySample(document, snapshot, seenAt) {
        const telemetry = document.telemetry;
        const monitor = snapshot.monitor;
        const hourBucket = telemetry.hourly[genevaHour(seenAt)];
        const connected = monitor.feeder.status === 'connected';
        const rxConnected = Boolean(monitor.receiver.connected);
        const tracked = monitor.tracking.acTracked ?? snapshot.flights.length;
        const adsbTracked = monitor.tracking.acAdsbTracked ?? snapshot.liveSummary.adsbCount;
        const nonAdsbTracked = monitor.tracking.acNonAdsbTracked ?? snapshot.liveSummary.modesCount;

        const msgDelta = counterDelta(monitor.receiver.numMessages, lastCounters?.numMessages);
        const timeoutDelta = counterDelta(monitor.receiver.numGlobalTimeouts, lastCounters?.numGlobalTimeouts);
        const resyncDelta = counterDelta(monitor.receiver.numResyncs, lastCounters?.numResyncs);
        const dfDeltas = dfCounterDeltas(monitor.dfStats, lastCounters);

        telemetry.samples += 1;
        if (connected) telemetry.connectedSamples += 1;
        if (rxConnected) telemetry.rxConnectedSamples += 1;
        telemetry.messageDelta += msgDelta;
        telemetry.timeoutDelta += timeoutDelta;
        telemetry.resyncDelta += resyncDelta;
        addCounters(telemetry.dfDelta, dfDeltas);

        telemetry.sumTracked += tracked;
        telemetry.sumAdsbTracked += adsbTracked;
        telemetry.sumNonAdsbTracked += nonAdsbTracked;
        telemetry.maxTracked = Math.max(telemetry.maxTracked, tracked);
        telemetry.maxAdsbTracked = Math.max(telemetry.maxAdsbTracked, adsbTracked);
        telemetry.maxNonAdsbTracked = Math.max(telemetry.maxNonAdsbTracked, nonAdsbTracked);
        telemetry.timingOffsetMaxAbsSec = updateMaxAbs(telemetry.timingOffsetMaxAbsSec, monitor.timing.lastOffsetSec);
        telemetry.timingDriftMaxAbsSec = updateMaxAbs(telemetry.timingDriftMaxAbsSec, monitor.timing.lastDriftSec);

        if (snapshot.liveSummary.maxAltitudeFt !== null &&
            (telemetry.maxAltitudeFt === null || snapshot.liveSummary.maxAltitudeFt > telemetry.maxAltitudeFt)) {
            telemetry.maxAltitudeFt = snapshot.liveSummary.maxAltitudeFt;
        }

        hourBucket.samples += 1;
        if (connected) hourBucket.connectedSamples += 1;
        hourBucket.messageDelta += msgDelta;
        hourBucket.sumTracked += tracked;
        hourBucket.maxTracked = Math.max(hourBucket.maxTracked, tracked);
        addCounters(hourBucket.dfDelta, dfDeltas);
        if (snapshot.liveSummary.maxRangeKm !== null &&
            (hourBucket.maxRangeKm === null || snapshot.liveSummary.maxRangeKm > hourBucket.maxRangeKm)) {
            hourBucket.maxRangeKm = snapshot.liveSummary.maxRangeKm;
        }

        lastCounters = {
            capturedAt: seenAt,
            numMessages: monitor.receiver.numMessages,
            numGlobalTimeouts: monitor.receiver.numGlobalTimeouts,
            numResyncs: monitor.receiver.numResyncs,
            dfSince: monitor.dfStats.since,
            dfByDf: monitor.dfStats.byDf
        };
        telemetry.lastCounters = lastCounters;
    }

    async function recordSnapshot(snapshot) {
        if (!snapshot?.monitor) return;
        const seenAt = Number.isFinite(snapshot.capturedAt) ? snapshot.capturedAt : Math.floor(Date.now() / 1000);
        const date = genevaDate(seenAt * 1000);
        const prevDate = previousDate(date);
        const prevDoc = await load(prevDate);
        const todayDoc = await load(date);
        await ensureInitialCounters(todayDoc, prevDoc);

        recordTelemetrySample(todayDoc, snapshot, seenAt);
        const changed = new Set([todayDoc]);
        const documents = [prevDoc, todayDoc];

        for (const flight of snapshot.flights || []) {
            if (!flight?.icao24) continue;
            const details = flightDetailsFrom(flight);
            const flightSeenAt = Number.isFinite(flight.lastSeenAt) ? Math.min(seenAt, flight.lastSeenAt) : seenAt;
            const candidates = documents.flatMap(doc => doc.flights
                .filter(entry => entry.icao24 === details.icao24 &&
                    (entry.callsign === details.callsign || !entry.callsign || !details.callsign) &&
                    seenAt >= entry.lastSeenAt && seenAt - entry.lastSeenAt <= SESSION_GAP_SECONDS)
                .map(entry => ({ doc, entry })));
            const match = candidates.sort((a, b) => b.entry.lastSeenAt - a.entry.lastSeenAt)[0];
            let record;
            if (match) {
                record = Object.assign(match.entry, mergeFlightDetails(match.entry, details), {
                    lastSeenAt: Math.max(match.entry.lastSeenAt, flightSeenAt),
                    samples: (match.entry.samples || 0) + 1
                });
                changed.add(match.doc);
            } else {
                record = {
                    ...details,
                    adsbSeen: false,
                    modesSeen: false,
                    firstSeenAt: flightSeenAt,
                    lastSeenAt: Math.max(flightSeenAt, seenAt),
                    samples: 1,
                    minAltitudeFt: null,
                    maxAltitudeFt: null,
                    maxSpeedKt: null,
                    minDistanceKm: null,
                    maxDistanceKm: null,
                    maxDistanceBearingDeg: null,
                    maxDistanceSector: null,
                    squawks: []
                };
                todayDoc.flights.push(record);
            }

            if (flight.mode === 'adsb') record.adsbSeen = true;
            else record.modesSeen = true;
            if (flight.altitudeFt !== null && flight.altitudeFt > 0) {
                record.minAltitudeFt = record.minAltitudeFt === null ? flight.altitudeFt : Math.min(record.minAltitudeFt, flight.altitudeFt);
                record.maxAltitudeFt = record.maxAltitudeFt === null ? flight.altitudeFt : Math.max(record.maxAltitudeFt, flight.altitudeFt);
            }
            if (flight.speedKt !== null && flight.speedKt > 0) {
                record.maxSpeedKt = record.maxSpeedKt === null ? flight.speedKt : Math.max(record.maxSpeedKt, flight.speedKt);
            }
            if (flight.squawk && !record.squawks.includes(flight.squawk) && record.squawks.length < MAX_SQUAWKS_PER_FLIGHT) {
                record.squawks.push(flight.squawk);
            }
            updateRangeMetrics(flight, record, todayDoc.telemetry, seenAt);
        }

        for (const doc of changed) await write(doc);
        for (const key of loaded.keys()) {
            if (key !== date && key !== prevDate) loaded.delete(key);
        }
    }

    async function readDays(days, now = Date.now(), startOffset = 0) {
        const today = genevaDate(now);
        const documents = [];
        for (let offset = startOffset + days - 1; offset >= startOffset; offset--) {
            const date = new Date(Date.parse(`${today}T00:00:00Z`) - offset * 86400000).toISOString().slice(0, 10);
            documents.push(await load(date));
        }
        return documents;
    }

    async function availableDates(now = Date.now()) {
        let files;
        try {
            files = await storage.readdir(directory);
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
        const today = genevaDate(now);
        return files.filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file))
            .map(file => file.slice(0, 10))
            .filter(date => validDate(date) && date <= today)
            .sort();
    }

    async function readRange(from, to, now = Date.now()) {
        const dates = (await availableDates(now)).filter(date => date >= from && date <= to);
        const documents = [];
        for (const date of dates) documents.push(await load(date));
        return documents;
    }

    return { recordSnapshot, readDays, readRange, availableDates };
}

module.exports = { createAntennaHistory };
