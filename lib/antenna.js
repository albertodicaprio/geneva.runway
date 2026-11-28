const DF_DESCRIPTIONS = {
    0: 'Short air-air surveillance (ACAS)',
    4: 'Surveillance, altitude reply',
    5: 'Surveillance, identify reply',
    11: 'All-call reply',
    16: 'Long air-air surveillance (ACAS)',
    17: 'Extended squitter (ADS-B)',
    18: 'Extended squitter / non-transponder (TIS-B)',
    19: 'Military extended squitter',
    20: 'Comm-B, altitude reply',
    21: 'Comm-B, identify reply',
    24: 'Comm-D (ELM)'
};

const COMPASS_SECTORS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

function intOrNull(value) {
    if (value === '' || value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function floatOrNull(value) {
    if (value === '' || value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function boolVal(value) {
    return value === true || value === 'yes' || value === '1' || value === 'true';
}

function strOrNull(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validateHttpUrl(value) {
    if (!value) return null;
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Antenna URL must use http or https');
    }
    return url.toString();
}

function parseCoordinate(value, min, max) {
    const text = String(value ?? '').trim();
    if (!text) return null;
    const num = Number(text);
    return Number.isFinite(num) && num >= min && num <= max ? num : null;
}

function resolveAntennaConfig(env = process.env) {
    const feederRaw = (env.FR24_FEEDER_URL || '').trim();
    const monitorOverride = (env.FR24_MONITOR_URL || '').trim();
    const flightsOverride = (env.FR24_FLIGHTS_URL || '').trim();
    let monitorUrl = null;
    let flightsUrl = null;
    try {
        const feederBase = feederRaw ? validateHttpUrl(feederRaw) : null;
        monitorUrl = monitorOverride ? validateHttpUrl(monitorOverride) : feederBase ? new URL('/monitor.json', feederBase).toString() : null;
        flightsUrl = flightsOverride ? validateHttpUrl(flightsOverride) : feederBase ? new URL('/flights.json', feederBase).toString() : null;
    } catch {
        return { configured: false, invalidConfig: true, monitorUrl: null, flightsUrl: null, location: null };
    }
    const lat = parseCoordinate(env.ANTENNA_LAT, -90, 90);
    const lon = parseCoordinate(env.ANTENNA_LON, -180, 180);
    const location = lat !== null && lon !== null ? { lat, lon } : null;
    return {
        configured: Boolean(monitorUrl && flightsUrl),
        invalidConfig: false,
        monitorUrl,
        flightsUrl,
        location
    };
}

function distanceBetweenKm(lat1, lon1, lat2, lon2) {
    const earthRadiusKm = 6371;
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingBetweenDeg(lat1, lon1, lat2, lon2) {
    const toRad = deg => deg * Math.PI / 180;
    const phi1 = toRad(lat1);
    const phi2 = toRad(lat2);
    const dLambda = toRad(lon2 - lon1);
    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

function compassSector(bearingDeg) {
    if (!Number.isFinite(bearingDeg)) return null;
    return COMPASS_SECTORS[Math.round(((bearingDeg % 360) + 360) % 360 / 22.5) % 16];
}

function parseDfStats(rawDfStats) {
    if (typeof rawDfStats !== 'string' || !rawDfStats.trim()) {
        return { total: 0, byDf: {}, nonZero: [] };
    }
    const tokens = rawDfStats.split(',').slice(0, 32);
    const byDf = {};
    const nonZero = [];
    let total = 0;
    tokens.forEach((token, df) => {
        const trimmed = token.trim();
        const count = /^[0-9a-f]+$/i.test(trimmed) ? Number.parseInt(trimmed, 16) : 0;
        const safeCount = Number.isFinite(count) && count >= 0 ? count : 0;
        byDf[df] = safeCount;
        total += safeCount;
        if (safeCount > 0) {
            nonZero.push({
                df,
                label: DF_DESCRIPTIONS[df] || `Downlink Format ${df}`,
                count: safeCount
            });
        }
    });
    nonZero.sort((a, b) => b.count - a.count || a.df - b.df);
    return { total, byDf, nonZero };
}

function normalizeMonitor(raw, now = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid monitor.json payload');
    }
    const dfParsed = parseDfStats(raw['df-stats']);
    const updatedAt = intOrNull(raw.time_update_utc) || intOrNull(raw.last_json_utc) || Math.floor(now / 1000);
    return {
        updatedAt,
        lastJsonAt: intOrNull(raw.last_json_utc),
        feeder: {
            alias: strOrNull(raw.feed_alias),
            legacyId: strOrNull(raw.feed_legacy_id),
            type: strOrNull(raw.feed_type),
            status: strOrNull(raw.feed_status) || 'unknown',
            statusCode: intOrNull(raw.feed_status_code),
            statusMessage: strOrNull(raw.feed_status_message),
            configuredMode: strOrNull(raw.feed_configured_mode),
            currentMode: strOrNull(raw.feed_current_mode),
            currentServer: strOrNull(raw.feed_current_server),
            lastConnectedAt: intOrNull(raw.feed_last_connected_time),
            lastDisconnectedAt: intOrNull(raw.feed_last_disconnected_time),
            lastAttemptAt: intOrNull(raw.feed_last_attempt_time),
            lastAcSentCount: intOrNull(raw.feed_last_ac_sent_num),
            lastAcSentAt: intOrNull(raw.feed_last_ac_sent_time)
        },
        build: {
            version: strOrNull(raw.build_version),
            arch: strOrNull(raw.build_arch),
            os: strOrNull(raw.build_os),
            flavour: strOrNull(raw.build_flavour),
            revision: strOrNull(raw.build_revision),
            timestamp: strOrNull(raw.build_timetamp) || strOrNull(raw.build_timestamp)
        },
        receiver: {
            type: strOrNull(raw.cfg_receiver),
            bsEnabled: boolVal(raw.cfg_bs),
            rawEnabled: boolVal(raw.cfg_raw),
            connected: boolVal(raw.rx_connected),
            lastConnectStatus: strOrNull(raw.last_rx_connect_status),
            lastConnectAt: intOrNull(raw.last_rx_connect_time),
            lastGlobalTimeoutAt: intOrNull(raw.last_rx_global_timeout),
            numMessages: intOrNull(raw.num_messages),
            numGlobalTimeouts: intOrNull(raw.num_global_timeouts),
            numResyncs: intOrNull(raw.num_resyncs),
            msgRingFull: boolVal(raw.msg_ring_full),
            msgRingLength: intOrNull(raw.msg_ring_length),
            openFds: intOrNull(raw.open_fds)
        },
        tracking: {
            acTracked: intOrNull(raw.feed_num_ac_tracked),
            acAdsbTracked: intOrNull(raw.feed_num_ac_adsb_tracked),
            acNonAdsbTracked: intOrNull(raw.feed_num_ac_non_adsb_tracked),
            acMapSize: intOrNull(raw.ac_map_size),
            d11MapSize: intOrNull(raw.d11_map_size)
        },
        timing: {
            valid: boolVal(raw.timing_is_valid),
            source: strOrNull(raw.timing_source),
            timestampSource: strOrNull(raw.timestamp_source),
            lastResult: strOrNull(raw.timing_last_result),
            lastOffsetSec: floatOrNull(raw.timing_last_offset),
            lastDriftSec: floatOrNull(raw.timing_last_drift),
            lastSuccessAt: intOrNull(raw.timing_time_last_success),
            sinceLastSuccessSec: intOrNull(raw.timing_time_since_last_success),
            ntpQueries: intOrNull(raw.ntp_queries),
            dnsQueries: intOrNull(raw.dns_queries),
            localTods: intOrNull(raw.local_tods),
            gpsTods: intOrNull(raw.gps_tods)
        },
        mlat: {
            ok: strOrNull(raw['mlat-ok']),
            started: strOrNull(raw['mlat-started']),
            problem: strOrNull(raw.mlat_problem)
        },
        dfStats: {
            since: intOrNull(raw['df-stats-since']),
            total: dfParsed.total,
            byDf: dfParsed.byDf,
            nonZero: dfParsed.nonZero
        }
    };
}

function hasValidPosition(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon) &&
        !(lat === 0 && lon === 0) &&
        lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function normalizeFlights(raw, { location = null, now = Date.now() } = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Invalid flights.json payload');
    }
    const fallbackTimestamp = Math.floor(now / 1000);
    const flights = [];
    for (const [key, row] of Object.entries(raw)) {
        if (!Array.isArray(row)) continue;
        const icao24 = String(row[0] || key || '').trim().toLowerCase();
        if (!icao24) continue;
        const rawLat = floatOrNull(row[1]);
        const rawLon = floatOrNull(row[2]);
        const withPosition = hasValidPosition(rawLat, rawLon);
        const headingRaw = floatOrNull(row[3]);
        const heading = withPosition && headingRaw !== null
            ? Math.round((((headingRaw % 360) + 360) % 360) * 10) / 10
            : null;
        const rawAltFt = floatOrNull(row[4]);
        const altitudeFt = rawAltFt !== null && (withPosition || rawAltFt !== 0) ? Math.round(rawAltFt) : null;
        const altitudeM = altitudeFt !== null ? Math.round(altitudeFt * 0.3048) : null;
        const rawSpeedKt = floatOrNull(row[5]);
        const speedKt = rawSpeedKt !== null && (withPosition || rawSpeedKt !== 0) ? Math.round(rawSpeedKt) : null;
        const speedKmh = speedKt !== null ? Math.round(speedKt * 1.852) : null;
        const squawkRaw = strOrNull(row[6]);
        const squawk = squawkRaw && squawkRaw !== '0000' ? squawkRaw : null;
        const seenAt = intOrNull(row[10]);
        const lastSeenAt = seenAt && seenAt > 0 ? seenAt : fallbackTimestamp;
        const onGround = Boolean(row[14]);
        const rawVrate = floatOrNull(row[15]);
        const verticalRateFpm = rawVrate !== null && (withPosition || rawVrate !== 0) ? Math.round(rawVrate) : null;
        const callsign = strOrNull(row[16])?.toUpperCase() || null;
        let distanceKm = null;
        let bearingDeg = null;
        let sector = null;
        if (withPosition && location) {
            distanceKm = Math.round(distanceBetweenKm(location.lat, location.lon, rawLat, rawLon) * 10) / 10;
            bearingDeg = Math.round(bearingBetweenDeg(location.lat, location.lon, rawLat, rawLon));
            sector = compassSector(bearingDeg);
        }
        flights.push({
            icao24,
            callsign,
            mode: withPosition ? 'adsb' : 'modes',
            latitude: withPosition ? rawLat : null,
            longitude: withPosition ? rawLon : null,
            heading,
            altitudeFt,
            altitudeM,
            speedKt,
            speedKmh,
            verticalRateFpm,
            squawk,
            onGround,
            lastSeenAt,
            distanceKm,
            bearingDeg,
            sector
        });
    }
    flights.sort((a, b) => {
        if (a.mode !== b.mode) return a.mode === 'adsb' ? -1 : 1;
        if (a.distanceKm !== null && b.distanceKm !== null && a.distanceKm !== b.distanceKm) {
            return a.distanceKm - b.distanceKm;
        }
        if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
        return a.icao24.localeCompare(b.icao24);
    });
    return flights;
}

function summarizeLiveFlights(flights) {
    const list = flights || [];
    let adsbCount = 0;
    let modesCount = 0;
    let withCallsignCount = 0;
    let onGroundCount = 0;
    let maxRangeKm = null;
    let maxAltitudeFt = null;
    for (const flight of list) {
        if (flight.mode === 'adsb') adsbCount += 1;
        else modesCount += 1;
        if (flight.callsign) withCallsignCount += 1;
        if (flight.onGround) onGroundCount += 1;
        if (flight.distanceKm !== null && (maxRangeKm === null || flight.distanceKm > maxRangeKm)) {
            maxRangeKm = flight.distanceKm;
        }
        if (!flight.onGround && flight.altitudeFt !== null && flight.altitudeFt > 0 &&
            (maxAltitudeFt === null || flight.altitudeFt > maxAltitudeFt)) {
            maxAltitudeFt = flight.altitudeFt;
        }
    }
    return {
        total: list.length,
        adsbCount,
        modesCount,
        withCallsignCount,
        onGroundCount,
        airborneCount: list.length - onGroundCount,
        maxRangeKm,
        maxAltitudeFt
    };
}

module.exports = {
    DF_DESCRIPTIONS,
    COMPASS_SECTORS,
    resolveAntennaConfig,
    distanceBetweenKm,
    bearingBetweenDeg,
    compassSector,
    parseDfStats,
    normalizeMonitor,
    normalizeFlights,
    summarizeLiveFlights
};
