const { getPathHistory, getPathHistoryArchive } = require('../lib/aircraft-service');
const { operatingDayBounds } = require('../lib/path-history');

function createPathHistoryHandler({ read = getPathHistory, readArchive = getPathHistoryArchive, clock = Date.now } = {}) {
    return async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
        const params = new URL(req.url, 'http://localhost').searchParams;
        const all = params.get('all');
        const text = params.get('at');
        if (all !== null) {
            if (all !== '1' || text !== null) return res.status(400).json({ error: 'Use all=1 without at to fetch the full operating-day archive' });
            return res.status(200).json(await readArchive());
        }
        const at = text === null ? null : Number(text);
        const nowMs = clock();
        const now = Math.floor(nowMs / 1000);
        const { dayStart } = operatingDayBounds(nowMs);
        if (text !== null && (!/^\d+$/.test(text) || !Number.isSafeInteger(at) || at < dayStart || at > now))
            return res.status(400).json({ error: 'at must be a Unix timestamp within the current operating day' });
        return res.status(200).json(await read(at));
    };
}

module.exports = createPathHistoryHandler();
module.exports.createPathHistoryHandler = createPathHistoryHandler;
