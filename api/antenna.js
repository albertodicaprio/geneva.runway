const { createAntennaService } = require('../lib/antenna-service');
const { genevaDate, validDate } = require('../lib/flight-history');
const { summarizeAntennaPeriod } = require('../lib/antenna-stats');

function createAntennaHandler({ getUser = () => null, clock = Date.now, service = createAntennaService() } = {}) {
    return async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET');
            return res.status(405).json({ error: 'Method not allowed' });
        }
        if (!getUser(req)) {
            return res.status(401).json({ error: 'Sign in to view antenna stats.' });
        }

        const params = new URL(req.url, 'http://localhost').searchParams;
        const today = genevaDate(clock());

        if (params.get('available') === '1') {
            const dates = await service.getHistoryDates();
            return res.status(200).json({ today, dates });
        }

        if (params.get('history') === '1') {
            if (params.has('from') || params.has('to')) {
                const from = params.get('from');
                const to = params.get('to');
                if (!validDate(from) || !validDate(to) || from > to || to > today) {
                    return res.status(400).json({ error: 'Invalid date range' });
                }
                const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
                const documents = await service.getHistoryRange(from, to);
                return res.status(200).json({ from, to, ...summarizeAntennaPeriod(documents, days) });
            }
            const days = params.get('days') || '7';
            const offset = params.get('offset') || '0';
            if (!['1', '3', '7', '30'].includes(days)) {
                return res.status(400).json({ error: 'days must be 1, 3, 7, or 30' });
            }
            if (!['0', '1'].includes(offset) || (offset === '1' && days !== '1')) {
                return res.status(400).json({ error: 'offset must be 0, or 1 when days is 1' });
            }
            const documents = await service.getHistoryDays(Number(days), Number(offset));
            return res.status(200).json(summarizeAntennaPeriod(documents, Number(days)));
        }

        const live = await service.getStatus();
        return res.status(200).json(live);
    };
}

module.exports = createAntennaHandler();
module.exports.createAntennaHandler = createAntennaHandler;
