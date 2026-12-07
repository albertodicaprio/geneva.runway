const { DF_DESCRIPTIONS, COMPASS_SECTORS } = require('./antenna');
const { airportStatsLabel } = require('./stats');

function topCounts(items, getValue, limit = 12) {
    const counts = new Map();
    let known = 0;
    for (const item of items) {
        const values = getValue(item);
        const list = Array.isArray(values) ? values : [values];
        let matched = false;
        for (const raw of list) {
            if (!raw) continue;
            matched = true;
            counts.set(raw, (counts.get(raw) || 0) + 1);
        }
        if (matched) known += 1;
    }
    return {
        known,
        items: [...counts.entries()]
            .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
            .slice(0, limit)
            .map(([name, count]) => ({ name, count }))
    };
}

function topAirports(flights, getAirport, limit = 12) {
    const counts = new Map();
    let known = 0;
    for (const flight of flights) {
        const airport = getAirport(flight);
        const code = airport?.iata?.toUpperCase() || airport?.icao?.toUpperCase();
        const key = code || airport?.name;
        if (!key) continue;
        known += 1;
        const previous = counts.get(key) || { name: code, count: 0 };
        counts.set(key, {
            name: airport.name ? airportStatsLabel(code, airport.name) : previous.name,
            count: previous.count + 1
        });
    }
    return {
        known,
        items: [...counts.values()]
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
            .slice(0, limit)
    };
}

function airportCode(airport) {
    return airport?.iata?.toUpperCase() || airport?.icao?.toUpperCase() || airport?.name || null;
}

function summarizeAntennaPeriod(documents, days) {
    const docs = documents || [];
    const allFlights = docs.flatMap(doc => doc.flights || []);
    const hourly = Array.from({ length: 24 }, (_, hour) => ({
        hour,
        samples: 0,
        connectedSamples: 0,
        messages: 0,
        sumTracked: 0,
        maxTracked: 0,
        maxRangeKm: null
    }));
    const sectors = Object.fromEntries(COMPASS_SECTORS.map(name => [name, { sector: name, samples: 0, maxRangeKm: null }]));
    const dfTotals = {};

    let samples = 0;
    let connectedSamples = 0;
    let rxConnectedSamples = 0;
    let totalMessages = 0;
    let totalTimeouts = 0;
    let totalResyncs = 0;
    let sumTracked = 0;
    let sumAdsbTracked = 0;
    let sumNonAdsbTracked = 0;
    let peakTracked = 0;
    let peakAdsbTracked = 0;
    let peakNonAdsbTracked = 0;
    let maxRangeKm = null;
    let maxRangeAircraft = null;
    let maxAltitudeFt = null;
    let maxTimingOffsetSec = null;
    let maxTimingDriftSec = null;

    const daily = docs.map(doc => {
        const t = doc.telemetry || {};
        const dayFlights = doc.flights || [];
        samples += t.samples || 0;
        connectedSamples += t.connectedSamples || 0;
        rxConnectedSamples += t.rxConnectedSamples || 0;
        totalMessages += t.messageDelta || 0;
        totalTimeouts += t.timeoutDelta || 0;
        totalResyncs += t.resyncDelta || 0;
        sumTracked += t.sumTracked || 0;
        sumAdsbTracked += t.sumAdsbTracked || 0;
        sumNonAdsbTracked += t.sumNonAdsbTracked || 0;
        peakTracked = Math.max(peakTracked, t.maxTracked || 0);
        peakAdsbTracked = Math.max(peakAdsbTracked, t.maxAdsbTracked || 0);
        peakNonAdsbTracked = Math.max(peakNonAdsbTracked, t.maxNonAdsbTracked || 0);

        if (t.maxRangeKm !== null && t.maxRangeKm !== undefined && (maxRangeKm === null || t.maxRangeKm > maxRangeKm)) {
            maxRangeKm = t.maxRangeKm;
            maxRangeAircraft = t.maxRangeAircraft || null;
        }
        if (t.maxAltitudeFt !== null && t.maxAltitudeFt !== undefined && (maxAltitudeFt === null || t.maxAltitudeFt > maxAltitudeFt)) {
            maxAltitudeFt = t.maxAltitudeFt;
        }
        if (Number.isFinite(t.timingOffsetMaxAbsSec) && (maxTimingOffsetSec === null || t.timingOffsetMaxAbsSec > maxTimingOffsetSec)) {
            maxTimingOffsetSec = t.timingOffsetMaxAbsSec;
        }
        if (Number.isFinite(t.timingDriftMaxAbsSec) && (maxTimingDriftSec === null || t.timingDriftMaxAbsSec > maxTimingDriftSec)) {
            maxTimingDriftSec = t.timingDriftMaxAbsSec;
        }

        for (const [df, count] of Object.entries(t.dfDelta || {})) {
            dfTotals[df] = (dfTotals[df] || 0) + (Number(count) || 0);
        }

        for (const sectorName of COMPASS_SECTORS) {
            const s = t.sectors?.[sectorName];
            if (!s) continue;
            sectors[sectorName].samples += s.samples || 0;
            if (s.maxRangeKm !== null && s.maxRangeKm !== undefined &&
                (sectors[sectorName].maxRangeKm === null || s.maxRangeKm > sectors[sectorName].maxRangeKm)) {
                sectors[sectorName].maxRangeKm = s.maxRangeKm;
            }
        }

        (t.hourly || []).forEach((bucket, index) => {
            const target = hourly[index];
            if (!target || !bucket) return;
            target.samples += bucket.samples || 0;
            target.connectedSamples += bucket.connectedSamples || 0;
            target.messages += bucket.messageDelta || 0;
            target.sumTracked += bucket.sumTracked || 0;
            target.maxTracked = Math.max(target.maxTracked, bucket.maxTracked || 0);
            if (bucket.maxRangeKm !== null && bucket.maxRangeKm !== undefined &&
                (target.maxRangeKm === null || bucket.maxRangeKm > target.maxRangeKm)) {
                target.maxRangeKm = bucket.maxRangeKm;
            }
        });

        const dayAdsb = dayFlights.filter(flight => flight.adsbSeen).length;
        return {
            date: doc.date,
            samples: t.samples || 0,
            uptimePct: t.samples ? Math.round((t.connectedSamples || 0) / t.samples * 1000) / 10 : null,
            messages: t.messageDelta || 0,
            timeouts: t.timeoutDelta || 0,
            resyncs: t.resyncDelta || 0,
            peakTracked: t.maxTracked || 0,
            avgTracked: t.samples ? Math.round((t.sumTracked || 0) / t.samples * 10) / 10 : 0,
            maxRangeKm: t.maxRangeKm ?? null,
            maxAltitudeFt: t.maxAltitudeFt ?? null,
            sessions: dayFlights.length,
            distinctAircraft: new Set(dayFlights.map(flight => flight.icao24)).size,
            adsbSessions: dayAdsb,
            modesOnlySessions: dayFlights.length - dayAdsb
        };
    });

    const dfTotalSum = Object.values(dfTotals).reduce((sum, count) => sum + count, 0);
    const dfBreakdown = Object.entries(dfTotals)
        .filter(([, count]) => count > 0)
        .map(([df, count]) => ({
            df: Number(df),
            label: DF_DESCRIPTIONS[Number(df)] || `Downlink Format ${df}`,
            count,
            sharePct: dfTotalSum > 0 ? Math.round(count / dfTotalSum * 1000) / 10 : 0
        }))
        .sort((a, b) => b.count - a.count || a.df - b.df);

    const adsbSessions = allFlights.filter(flight => flight.adsbSeen).length;
    const modesOnlySessions = allFlights.length - adsbSessions;

    const farthestFlights = allFlights
        .filter(flight => flight.maxDistanceKm !== null && flight.maxDistanceKm !== undefined)
        .sort((a, b) => b.maxDistanceKm - a.maxDistanceKm)
        .slice(0, 10);

    const highestFlights = allFlights
        .filter(flight => flight.maxAltitudeFt !== null && flight.maxAltitudeFt > 0)
        .sort((a, b) => b.maxAltitudeFt - a.maxAltitudeFt)
        .slice(0, 10);

    const recentSessions = [...allFlights]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, 50);

    return {
        days,
        overview: {
            samples,
            uptimePct: samples ? Math.round(connectedSamples / samples * 1000) / 10 : null,
            rxUptimePct: samples ? Math.round(rxConnectedSamples / samples * 1000) / 10 : null,
            totalMessages,
            totalTimeouts,
            totalResyncs,
            peakTracked,
            peakAdsbTracked,
            peakNonAdsbTracked,
            avgTracked: samples ? Math.round(sumTracked / samples * 10) / 10 : 0,
            avgAdsbTracked: samples ? Math.round(sumAdsbTracked / samples * 10) / 10 : 0,
            avgNonAdsbTracked: samples ? Math.round(sumNonAdsbTracked / samples * 10) / 10 : 0,
            maxRangeKm,
            maxRangeAircraft,
            maxAltitudeFt,
            maxTimingOffsetSec,
            maxTimingDriftSec,
            totalSessions: allFlights.length,
            adsbSessions,
            modesOnlySessions,
            distinctAircraft: new Set(allFlights.map(flight => flight.icao24)).size
        },
        daily,
        hourly: hourly.map(bucket => ({
            hour: bucket.hour,
            samples: bucket.samples,
            uptimePct: bucket.samples ? Math.round(bucket.connectedSamples / bucket.samples * 1000) / 10 : null,
            messages: bucket.messages,
            avgTracked: bucket.samples ? Math.round(bucket.sumTracked / bucket.samples * 10) / 10 : 0,
            maxTracked: bucket.maxTracked,
            maxRangeKm: bucket.maxRangeKm
        })),
        dfBreakdown,
        sectors: COMPASS_SECTORS.map(name => sectors[name]),
        breakdowns: {
            total: allFlights.length,
            airlines: topCounts(allFlights, flight => flight.airline),
            operators: topCounts(allFlights, flight => flight.operator),
            icaoTypes: topCounts(allFlights, flight => flight.aircraftType),
            models: topCounts(allFlights, flight => flight.model),
            registrations: topCounts(allFlights, flight => flight.registration),
            origins: topAirports(allFlights, flight => flight.origin),
            destinations: topAirports(allFlights, flight => flight.destination),
            routes: topCounts(allFlights, flight => {
                const origin = airportCode(flight.origin);
                const destination = airportCode(flight.destination);
                return origin && destination ? `${origin} → ${destination}` : null;
            }),
            squawks: topCounts(allFlights, flight => flight.squawks)
        },
        farthestFlights,
        highestFlights,
        recentSessions
    };
}

module.exports = { summarizeAntennaPeriod };
