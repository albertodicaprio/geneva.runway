const GenevaAntenna = (() => {
    const LIVE_POLL_MS = 15_000;
    const INITIAL_BAR_ITEMS = 8;

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, character => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[character]);
    }

    function fmtNum(value, suffix = '') {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
        return `${Number(value).toLocaleString()}${suffix}`;
    }

    function fmtTime(epochSec) {
        if (!Number.isFinite(Number(epochSec)) || Number(epochSec) <= 0) return '—';
        return new Date(Number(epochSec) * 1000).toLocaleTimeString('en-GB', {
            timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', second: '2-digit'
        });
    }

    function fmtDateTime(epochSec) {
        if (!Number.isFinite(Number(epochSec)) || Number(epochSec) <= 0) return '—';
        return new Date(Number(epochSec) * 1000).toLocaleString('en-GB', {
            timeZone: 'Europe/Zurich', dateStyle: 'short', timeStyle: 'medium'
        });
    }

    function dlRows(rows) {
        return `<dl class="antenna-dl">${rows.map(([label, value]) =>
            `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`
        ).join('')}</dl>`;
    }

    function renderBarCard(title, note, data, total, formatter = item => `${item.name} — ${fmtNum(item.count)}`) {
        const items = data?.items || [];
        const rows = items.map((item, index) => {
            const label = item.label || item.name;
            return `<li${index >= INITIAL_BAR_ITEMS ? ' data-extra hidden' : ''}>
                <div class="stats-bar-label"><span>${escapeHtml(label)}</span><strong>${escapeHtml(formatter(item))}</strong></div>
                <progress value="${item.count}" max="${Math.max(total || 1, 1)}"></progress>
            </li>`;
        }).join('');
        return `<section class="stats-chart">
            <h2>${escapeHtml(title)}</h2>
            ${note ? `<p class="history-note">${escapeHtml(note)}</p>` : ''}
            ${rows ? `<ol class="stats-bars">${rows}</ol>` : '<p class="no-aircraft">No recorded data yet.</p>'}
            ${items.length > INITIAL_BAR_ITEMS ? `<label class="stats-show-all"><input type="checkbox" data-antenna-expand> Show all ${items.length}</label>` : ''}
        </section>`;
    }

    function renderLive(data, doc) {
        const statusEl = doc.getElementById('antennaStatus');
        const updatedEl = doc.getElementById('antennaLastUpdated');
        const errorEl = doc.getElementById('antennaError');
        const summaryEl = doc.getElementById('antennaLiveSummary');
        const flightsEl = doc.getElementById('antennaLiveFlights');
        const countEl = doc.getElementById('antennaLiveCount');

        if (!data.configured) {
            statusEl.textContent = data.invalidConfig ? 'Invalid feeder URL config' : 'Feeder not configured';
            statusEl.className = 'data-status weather-status-warning';
            errorEl.hidden = true;
            summaryEl.innerHTML = '<p class="history-note">Set <code>FR24_FEEDER_URL</code> on the server to enable local feeder telemetry and multi-day recording.</p>';
            flightsEl.innerHTML = '<p class="no-aircraft">Feeder not configured.</p>';
            countEl.textContent = '—';
            return;
        }

        const snap = data.snapshot;
        if (data.error) {
            errorEl.textContent = data.error;
            errorEl.hidden = false;
        } else {
            errorEl.hidden = true;
        }

        if (!snap?.monitor) {
            statusEl.textContent = 'Waiting for first sample';
            statusEl.className = 'data-status weather-status-warning';
            summaryEl.innerHTML = '<p class="no-aircraft">No feeder snapshot captured yet.</p>';
            flightsEl.innerHTML = '<p class="no-aircraft">No live aircraft yet.</p>';
            countEl.textContent = '0';
            return;
        }

        const m = snap.monitor;
        const live = snap.liveSummary || {};
        const connected = m.feeder.status === 'connected';
        statusEl.textContent = data.stale
            ? `Stale (${fmtNum(data.cacheAgeSeconds, 's')} old)`
            : `${connected ? 'Feed connected' : `Feed ${m.feeder.status}`} · ${m.feeder.alias || 'FR24'}`;
        statusEl.className = data.stale || !connected ? 'data-status weather-status-warning' : 'data-status';
        updatedEl.textContent = fmtDateTime(snap.capturedAt);

        const kpis = [
            ['Feed Status', m.feeder.status, `${m.feeder.currentMode || '—'} · ${m.feeder.alias || '—'}`],
            ['Tracked Now', fmtNum(m.tracking.acTracked ?? live.total), `${fmtNum(live.adsbCount)} ADS-B · ${fmtNum(live.modesCount)} Mode-S`],
            ['Total Messages', fmtNum(m.receiver.numMessages), `${fmtNum(m.receiver.numGlobalTimeouts)} timeouts · ${fmtNum(m.receiver.numResyncs)} resyncs`],
            [data.locationConfigured ? 'Live Max Range' : 'Live Max Alt',
                data.locationConfigured ? (live.maxRangeKm !== null ? `${live.maxRangeKm.toFixed(1)} km` : '—') : fmtNum(live.maxAltitudeFt, ' ft'),
                data.locationConfigured && live.maxAltitudeFt !== null ? `Max alt ${fmtNum(live.maxAltitudeFt, ' ft')}` : `${fmtNum(live.withCallsignCount)} with callsign`]
        ];

        const dfLiveItems = (m.dfStats?.nonZero || []).map(entry => ({
            name: `DF${entry.df}`,
            label: `DF${entry.df} · ${entry.label}`,
            count: entry.count
        }));

        summaryEl.innerHTML = `
            <div class="antenna-kpis">
                ${kpis.map(([label, value, sub]) => `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(sub)}</small></div>`).join('')}
            </div>
            <div class="antenna-telemetry-grid antenna-block-gap">
                <section class="stats-chart">
                    <h2>Feed &amp; Connection</h2>
                    ${dlRows([
                        ['Alias / Legacy ID', `${m.feeder.alias || '—'} / ${m.feeder.legacyId || '—'}`],
                        ['Feed Type & Mode', `${m.feeder.type || '—'} · ${m.feeder.currentMode || '—'} (cfg ${m.feeder.configuredMode || '—'})`],
                        ['FR24 Server', m.feeder.currentServer],
                        ['Status', `${m.feeder.status} (code ${m.feeder.statusCode ?? '—'})`],
                        ['Last Connected', fmtDateTime(m.feeder.lastConnectedAt)],
                        ['Last Disconnected', fmtDateTime(m.feeder.lastDisconnectedAt)],
                        ['Last AC Sent', `${fmtNum(m.feeder.lastAcSentCount)} at ${fmtTime(m.feeder.lastAcSentAt)}`],
                        ['AC / D11 Map Size', `${fmtNum(m.tracking.acMapSize)} / ${fmtNum(m.tracking.d11MapSize)}`]
                    ])}
                </section>
                <section class="stats-chart">
                    <h2>Receiver, Timing &amp; Build</h2>
                    ${dlRows([
                        ['Receiver / RX', `${m.receiver.type || '—'} · ${m.receiver.connected ? 'connected' : 'disconnected'} (${m.receiver.lastConnectStatus || '—'})`],
                        ['Last RX Connect', fmtDateTime(m.receiver.lastConnectAt)],
                        ['Last RX Timeout', fmtDateTime(m.receiver.lastGlobalTimeoutAt)],
                        ['Msg Ring / Open FDs', `${m.receiver.msgRingLength ?? '—'} (full: ${m.receiver.msgRingFull ? 'yes' : 'no'}) · ${m.receiver.openFds ?? '—'} FDs`],
                        ['Clock Sync', `${m.timing.valid ? 'valid' : 'invalid'} · ${m.timing.source || '—'} (${m.timing.lastResult || '—'})`],
                        ['Offset / Drift', `${m.timing.lastOffsetSec ?? '—'} s / ${m.timing.lastDriftSec ?? '—'} s`],
                        ['NTP / DNS Queries', `${fmtNum(m.timing.ntpQueries)} / ${fmtNum(m.timing.dnsQueries)}`],
                        ['MLAT', `${m.mlat.ok || '—'} (${m.mlat.started || '—'}${m.mlat.problem ? ` · ${m.mlat.problem}` : ''})`],
                        ['Feeder Build', `${m.build.version || '—'} (${m.build.arch || '—'} / ${m.build.os || '—'})`]
                    ])}
                </section>
            </div>
            <div class="antenna-block-gap">
                ${renderBarCard('Current Downlink Format (DF) Window',
                    `Total ${fmtNum(m.dfStats?.total)} frames since ${fmtTime(m.dfStats?.since)}`,
                    { items: dfLiveItems }, m.dfStats?.total || 1,
                    item => fmtNum(item.count))}
            </div>
        `;

        const flights = snap.flights || [];
        countEl.textContent = `${flights.length} aircraft`;
        if (!flights.length) {
            flightsEl.innerHTML = '<p class="no-aircraft">No aircraft currently in flights.json.</p>';
            return;
        }
        const rows = flights.map(flight => {
            const details = flight.aircraftDetails || {};
            const route = flight.route || {};
            const origin = route.origin?.iata_code || route.origin?.icao_code || null;
            const dest = route.destination?.iata_code || route.destination?.icao_code || null;
            const routeLabel = origin && dest ? `${origin} → ${dest}` : origin || dest || '—';
            const model = [details.registration, details.icao_type || details.type].filter(Boolean).join(' · ') || '—';
            const badge = flight.mode === 'adsb'
                ? '<span class="antenna-badge ok">ADS-B</span>'
                : '<span class="antenna-badge muted">Mode-S</span>';
            const rangeText = flight.distanceKm !== null
                ? `${flight.distanceKm.toFixed(1)} km${flight.sector ? ` (${flight.sector} ${flight.bearingDeg}°)` : ''}`
                : (flight.latitude !== null ? `${flight.latitude.toFixed(2)}, ${flight.longitude.toFixed(2)}` : 'No position');
            return `<tr>
                <th scope="row">${escapeHtml(flight.callsign || flight.icao24.toUpperCase())} ${badge}</th>
                <td data-label="ICAO24">${escapeHtml(flight.icao24.toUpperCase())}</td>
                <td data-label="Aircraft">${escapeHtml(model)}</td>
                <td data-label="Airline / Route">${escapeHtml([route.airline?.name || details.registered_owner, routeLabel !== '—' ? routeLabel : null].filter(Boolean).join(' · ') || '—')}</td>
                <td data-label="Altitude">${flight.altitudeFt !== null ? `${fmtNum(flight.altitudeFt, ' ft')} (${fmtNum(flight.altitudeM, ' m')})` : '—'}</td>
                <td data-label="Speed / V/S">${flight.speedKt !== null ? `${fmtNum(flight.speedKt, ' kt')}${flight.verticalRateFpm !== null ? ` · ${flight.verticalRateFpm > 0 ? '+' : ''}${flight.verticalRateFpm} fpm` : ''}` : '—'}</td>
                <td data-label="Squawk">${escapeHtml(flight.squawk || '—')}</td>
                <td data-label="Position / Range">${escapeHtml(rangeText)}</td>
                <td data-label="Seen">${escapeHtml(fmtTime(flight.lastSeenAt))}</td>
            </tr>`;
        }).join('');
        flightsEl.innerHTML = `<div class="history-table-wrap"><table class="history-table">
            <thead><tr>
                <th>Callsign / Mode</th><th>ICAO24</th><th>Aircraft (ADSBdb)</th><th>Airline / Route</th>
                <th>Altitude</th><th>Speed / V/S</th><th>Squawk</th><th>Position / Range</th><th>Last seen</th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table></div>`;
    }

    function renderHourlyChart(hourly) {
        const maxMsgs = Math.max(1, ...hourly.map(h => h.messages || 0));
        const width = 760;
        const height = 220;
        const padL = 48;
        const padR = 16;
        const padT = 16;
        const padB = 34;
        const plotW = width - padL - padR;
        const plotH = height - padT - padB;
        const step = plotW / 24;
        const barW = Math.max(8, step - 6);
        const bars = hourly.map((h, i) => {
            const barH = Math.round(((h.messages || 0) / maxMsgs) * plotH);
            const x = padL + i * step + (step - barW) / 2;
            const y = padT + plotH - barH;
            return `<g><title>${String(h.hour).padStart(2, '0')}:00 · ${fmtNum(h.messages)} msgs · avg ${h.avgTracked} ac (peak ${h.maxTracked})</title>
                <rect class="hourly-landing" x="${x.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${barH}" rx="3"></rect>
                ${i % 3 === 0 ? `<text class="hourly-axis" x="${(x + barW / 2).toFixed(1)}" y="${height - 10}" text-anchor="middle">${String(h.hour).padStart(2, '0')}</text>` : ''}
            </g>`;
        }).join('');
        return `<div class="hourly-chart-scroll"><svg class="hourly-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Hourly feeder messages received">
            <line class="hourly-gridline" x1="${padL}" y1="${padT + plotH}" x2="${width - padR}" y2="${padT + plotH}"></line>
            <line class="hourly-gridline" x1="${padL}" y1="${padT}" x2="${width - padR}" y2="${padT}"></line>
            <text class="hourly-axis" x="${padL - 6}" y="${padT + 4}" text-anchor="end">${fmtNum(maxMsgs)}</text>
            <text class="hourly-axis" x="${padL - 6}" y="${padT + plotH + 4}" text-anchor="end">0</text>
            ${bars}
        </svg></div>`;
    }

    function renderHistory(data, doc) {
        const rangeEl = doc.getElementById('antennaHistoryRange');
        const contentEl = doc.getElementById('antennaHistoryContent');
        const o = data.overview || {};
        rangeEl.textContent = data.from && data.to ? `${data.from} → ${data.to} (${data.days}d)` : `${data.days} day${data.days === 1 ? '' : 's'}`;

        if (!o.samples && !o.totalSessions) {
            contentEl.innerHTML = '<p class="no-aircraft">No historized antenna data recorded for this period yet.</p>';
            return;
        }

        const kpis = [
            ['Messages Logged', fmtNum(o.totalMessages), `${fmtNum(o.samples)} samples · ${o.uptimePct ?? '—'}% feed uptime`],
            ['Distinct Aircraft', fmtNum(o.distinctAircraft), `${fmtNum(o.totalSessions)} sessions (${fmtNum(o.adsbSessions)} ADS-B, ${fmtNum(o.modesOnlySessions)} Mode-S)`],
            ['Peak / Avg Tracked', `${fmtNum(o.peakTracked)} / ${o.avgTracked}`, `Peak ADS-B ${fmtNum(o.peakAdsbTracked)} · Mode-S ${fmtNum(o.peakNonAdsbTracked)}`],
            ['Max Range / Alt',
                o.maxRangeKm !== null ? `${o.maxRangeKm.toFixed(1)} km` : '—',
                `${o.maxRangeAircraft ? `${o.maxRangeAircraft.callsign || o.maxRangeAircraft.icao24.toUpperCase()} (${o.maxRangeAircraft.sector || ''})` : 'Set ANTENNA_LAT/LON for range'} · Max alt ${fmtNum(o.maxAltitudeFt, ' ft')}`]
        ];

        const dailyRows = (data.daily || []).map(day => `<tr>
            <th scope="row">${escapeHtml(day.date)}</th>
            <td data-label="Uptime">${day.uptimePct !== null ? `${day.uptimePct}%` : '—'}</td>
            <td data-label="Messages">${fmtNum(day.messages)}</td>
            <td data-label="Tracked (avg/peak)">${day.avgTracked} / ${fmtNum(day.peakTracked)}</td>
            <td data-label="Aircraft">${fmtNum(day.distinctAircraft)}</td>
            <td data-label="Sessions">${fmtNum(day.sessions)} (${fmtNum(day.adsbSessions)} / ${fmtNum(day.modesOnlySessions)})</td>
            <td data-label="Max Range">${day.maxRangeKm !== null ? `${day.maxRangeKm.toFixed(1)} km` : '—'}</td>
            <td data-label="Timeouts / Resyncs">${fmtNum(day.timeouts)} / ${fmtNum(day.resyncs)}</td>
        </tr>`).join('');

        const dfItems = (data.dfBreakdown || []).map(entry => ({
            name: `DF${entry.df}`,
            label: `DF${entry.df} · ${entry.label}`,
            count: entry.count,
            sharePct: entry.sharePct
        }));
        const dfTotal = dfItems.reduce((sum, item) => sum + item.count, 0);

        const activeSectors = (data.sectors || []).filter(s => s.samples > 0);
        const sectorHtml = activeSectors.length ? `<section class="stats-chart">
            <h2>Compass Sector Reception</h2>
            <p class="history-note">Position observations and maximum distance by azimuth from antenna.</p>
            <div class="antenna-sector-grid">
                ${(data.sectors || []).map(s => `<div class="antenna-sector-cell">
                    <strong>${escapeHtml(s.sector)}</strong>
                    <span>${s.maxRangeKm !== null ? `${s.maxRangeKm.toFixed(1)} km` : '—'}</span>
                    <span>${fmtNum(s.samples)} obs</span>
                </div>`).join('')}
            </div>
        </section>` : '';

        const b = data.breakdowns || {};
        const farthestRows = (data.farthestFlights || []).map(f => `<tr>
            <th scope="row">${escapeHtml(f.callsign || f.icao24.toUpperCase())}</th>
            <td data-label="Aircraft">${escapeHtml([f.registration, f.aircraftType || f.model].filter(Boolean).join(' · ') || '—')}</td>
            <td data-label="Airline">${escapeHtml(f.airline || f.operator || '—')}</td>
            <td data-label="Max Range">${f.maxDistanceKm !== null ? `${f.maxDistanceKm.toFixed(1)} km` : '—'}</td>
            <td data-label="Bearing">${f.maxDistanceSector ? `${f.maxDistanceSector} (${f.maxDistanceBearingDeg}°)` : '—'}</td>
            <td data-label="Max Alt">${fmtNum(f.maxAltitudeFt, ' ft')}</td>
        </tr>`).join('');

        const recentRows = (data.recentSessions || []).map(f => `<tr>
            <th scope="row">${escapeHtml(f.callsign || f.icao24.toUpperCase())}</th>
            <td data-label="Mode">${f.adsbSeen ? '<span class="antenna-badge ok">ADS-B</span>' : '<span class="antenna-badge muted">Mode-S</span>'}</td>
            <td data-label="Aircraft">${escapeHtml([f.registration, f.aircraftType || f.model].filter(Boolean).join(' · ') || '—')}</td>
            <td data-label="Airline / Owner">${escapeHtml(f.airline || f.operator || '—')}</td>
            <td data-label="Route">${escapeHtml(f.origin || f.destination ? `${f.origin?.iata || f.origin?.icao || '?'} → ${f.destination?.iata || f.destination?.icao || '?'}` : '—')}</td>
            <td data-label="Max Range">${f.maxDistanceKm !== null ? `${f.maxDistanceKm.toFixed(1)} km` : '—'}</td>
            <td data-label="Altitudes">${f.maxAltitudeFt !== null ? `${fmtNum(f.minAltitudeFt)}–${fmtNum(f.maxAltitudeFt, ' ft')}` : '—'}</td>
            <td data-label="Last Seen">${escapeHtml(fmtDateTime(f.lastSeenAt))}</td>
        </tr>`).join('');

        contentEl.innerHTML = `
            <div class="antenna-kpis">
                ${kpis.map(([label, value, sub]) => `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong><small>${escapeHtml(sub)}</small></div>`).join('')}
            </div>
            <p class="history-note antenna-note-gap">RX uptime: ${o.rxUptimePct ?? '—'}% · Timeouts: ${fmtNum(o.totalTimeouts)} · Resyncs: ${fmtNum(o.totalResyncs)} · Max clock offset: ${o.maxTimingOffsetSec ?? '—'} s · Max drift: ${o.maxTimingDriftSec ?? '—'} s</p>

            <section class="stats-chart antenna-block-gap">
                <h2>Hourly Message Activity (Geneva Time)</h2>
                <p class="history-note">Messages decoded per hour across the selected period.</p>
                ${renderHourlyChart(data.hourly || [])}
            </section>

            <section class="stats-chart history-section antenna-block-gap">
                <h2>Daily Breakdown</h2>
                <div class="history-table-wrap"><table class="history-table">
                    <thead><tr><th>Date</th><th>Uptime</th><th>Messages</th><th>Tracked (avg/peak)</th><th>Distinct AC</th><th>Sessions (ADS-B / Mode-S)</th><th>Max Range</th><th>Timeouts / Resyncs</th></tr></thead>
                    <tbody>${dailyRows}</tbody>
                </table></div>
            </section>

            <div class="stats-grid antenna-block-gap">
                ${renderBarCard('Downlink Format (DF) Breakdown', `Total ${fmtNum(dfTotal)} frames`, { items: dfItems }, dfTotal || 1, item => `${fmtNum(item.count)} (${item.sharePct}%)`)}
                ${sectorHtml}
                ${renderBarCard('Top Airlines', `Known for ${fmtNum(b.airlines?.known)} of ${fmtNum(b.total)} sessions`, b.airlines, b.total)}
                ${renderBarCard('Top Registered Operators', `Known for ${fmtNum(b.operators?.known)} of ${fmtNum(b.total)} sessions`, b.operators, b.total)}
                ${renderBarCard('Top ICAO Types', `Known for ${fmtNum(b.icaoTypes?.known)} of ${fmtNum(b.total)} sessions`, b.icaoTypes, b.total)}
                ${renderBarCard('Top Aircraft Models', `Known for ${fmtNum(b.models?.known)} of ${fmtNum(b.total)} sessions`, b.models, b.total)}
                ${renderBarCard('Top Registrations', `Known for ${fmtNum(b.registrations?.known)} of ${fmtNum(b.total)} sessions`, b.registrations, b.total)}
                ${renderBarCard('Top Routes', `Known for ${fmtNum(b.routes?.known)} of ${fmtNum(b.total)} sessions`, b.routes, b.total)}
                ${renderBarCard('Top Origin Airports', `Known for ${fmtNum(b.origins?.known)} of ${fmtNum(b.total)} sessions`, b.origins, b.total)}
                ${renderBarCard('Top Destination Airports', `Known for ${fmtNum(b.destinations?.known)} of ${fmtNum(b.total)} sessions`, b.destinations, b.total)}
                ${renderBarCard('Top Squawks', `Known for ${fmtNum(b.squawks?.known)} of ${fmtNum(b.total)} sessions`, b.squawks, b.total)}
            </div>

            ${farthestRows ? `<section class="stats-chart history-section antenna-block-gap">
                <h2>Farthest Receptions (Top 10)</h2>
                <div class="history-table-wrap"><table class="history-table">
                    <thead><tr><th>Flight</th><th>Aircraft</th><th>Airline / Owner</th><th>Max Range</th><th>Bearing</th><th>Max Alt</th></tr></thead>
                    <tbody>${farthestRows}</tbody>
                </table></div>
            </section>` : ''}

            ${recentRows ? `<section class="stats-chart history-section antenna-block-gap">
                <h2>Recent Seen Aircraft (Latest 50)</h2>
                <div class="history-table-wrap"><table class="history-table">
                    <thead><tr><th>Flight</th><th>Mode</th><th>Aircraft (ADSBdb)</th><th>Airline / Owner</th><th>Route</th><th>Max Range</th><th>Altitude</th><th>Last Seen</th></tr></thead>
                    <tbody>${recentRows}</tbody>
                </table></div>
            </section>` : ''}
        `;
    }

    function init(doc = document, win = window) {
        if (!doc.getElementById('antennaLiveSummary')) return;
        let query = '?history=1&days=7';

        async function loadLive() {
            try {
                const response = await fetch('/api/antenna', { cache: 'no-store' });
                if (response.status === 401) {
                    win.location?.replace?.('/');
                    return;
                }
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                renderLive(await response.json(), doc);
            } catch {
                doc.getElementById('antennaStatus').textContent = 'Feeder status unavailable';
            }
        }

        async function loadHistory() {
            try {
                const response = await fetch(`/api/antenna${query}`, { cache: 'no-store' });
                if (response.status === 401) {
                    win.location?.replace?.('/');
                    return;
                }
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                renderHistory(await response.json(), doc);
            } catch {
                doc.getElementById('antennaHistoryContent').innerHTML = '<p class="error">Could not load historized antenna stats.</p>';
            }
        }

        async function loadAvailableDates() {
            try {
                const response = await fetch('/api/antenna?available=1', { cache: 'no-store' });
                if (!response.ok) return;
                const { today, dates } = await response.json();
                const fromInput = doc.getElementById('antennaFrom');
                const toInput = doc.getElementById('antennaTo');
                if (fromInput && toInput) {
                    const minDate = dates?.[0] || today;
                    fromInput.min = minDate;
                    fromInput.max = today;
                    toInput.min = minDate;
                    toInput.max = today;
                    if (!fromInput.value) fromInput.value = minDate;
                    if (!toInput.value) toInput.value = today;
                }
            } catch { /* Optional bounds. */ }
        }

        doc.addEventListener('change', event => {
            if (!event.target?.matches?.('[data-antenna-expand]')) return;
            const list = event.target.closest('section')?.querySelector('.stats-bars');
            if (!list) return;
            for (const item of list.querySelectorAll('[data-extra]')) {
                item.hidden = !event.target.checked;
            }
        });

        for (const button of doc.querySelectorAll('[data-antenna-days]')) {
            button.addEventListener('click', () => {
                for (const other of doc.querySelectorAll('[data-antenna-days]')) {
                    other.setAttribute('aria-pressed', String(other === button));
                }
                query = `?history=1&days=${button.dataset.antennaDays}&offset=${button.dataset.antennaOffset}`;
                void loadHistory();
            });
        }

        const dateForm = doc.getElementById('antennaDateForm');
        if (dateForm) {
            dateForm.addEventListener('submit', event => {
                event.preventDefault();
                const from = doc.getElementById('antennaFrom')?.value;
                const to = doc.getElementById('antennaTo')?.value;
                if (!from || !to || from > to) return;
                for (const button of doc.querySelectorAll('[data-antenna-days]')) {
                    button.setAttribute('aria-pressed', 'false');
                }
                query = `?history=1&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
                void loadHistory();
            });
        }

        void loadLive();
        void loadAvailableDates();
        void loadHistory();
        win.setInterval(() => {
            if (!doc.hidden) void loadLive();
        }, LIVE_POLL_MS);
    }

    return { init, renderLive, renderHistory };
})();

if (typeof document !== 'undefined') {
    GenevaAntenna.init(document, window);
}
if (typeof module !== 'undefined') {
    module.exports = GenevaAntenna;
}
