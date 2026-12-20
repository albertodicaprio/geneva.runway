const http = require('http');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const zlib = require('zlib');

loadLocalEnv();

const aircraftHandler = require('./api/aircraft');
const pathHistoryHandler = require('./api/path-history');
const { createStatsHandler } = require('./api/stats');
const { createAntennaHandler } = require('./api/antenna');
const weatherHandler = require('./api/weather');
const { startAircraftRefreshScheduler } = require('./lib/aircraft-service');
const { createAntennaService } = require('./lib/antenna-service');
const { createAuth } = require('./lib/auth');
const { createAuthAnalytics, validWebsiteId: isValidWebsiteId } = require('./lib/auth-analytics');
const analytics = createAuthAnalytics();
const auth = createAuth({ analytics });
const statsHandler = createStatsHandler({ getUser: req => auth.getUser(req) });
const antennaService = createAntennaService();
const antennaHandler = createAntennaHandler({ getUser: req => auth.getUser(req), service: antennaService });
const { createTelegram } = require('./lib/telegram');
const { createTelegramHandler } = require('./api/telegram');
const telegram = createTelegram({ analytics });
const telegramHandler = createTelegramHandler({ auth, telegram });

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const ANTENNA_PAGE_PATH = path.join(PUBLIC_DIR, 'antenna.html');
const websiteId = (process.env.UMAMI_WEBSITE_ID || '').trim();
const validWebsiteId = isValidWebsiteId(websiteId);
const analyticsScript = validWebsiteId
    ? `<script defer src="/script.js" data-website-id="${websiteId}" data-do-not-track="true" data-exclude-search="true" data-exclude-hash="true"></script>`
    : '';

if (websiteId && !validWebsiteId) {
    console.warn('UMAMI_WEBSITE_ID must be a UUID; analytics is disabled.');
}

const CONTENT_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

const SECURITY_HEADERS = {
    'Content-Security-Policy': [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' https: http:",
        "connect-src 'self'",
        "font-src 'self'",
        "form-action 'self'"
    ].join('; '),
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
};

function parseEnvValue(value) {
    const trimmed = value.trim();
    const quote = trimmed[0];

    if ((quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
        return trimmed.slice(1, -1);
    }

    return trimmed;
}

function loadLocalEnv() {
    const envPath = path.join(__dirname, '.env');

    if (!fsSync.existsSync(envPath)) {
        return;
    }

    const contents = fsSync.readFileSync(envPath, 'utf8');
    for (const line of contents.split(/\r?\n/)) {
        const trimmed = line.trim();

        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }

        const separatorIndex = trimmed.indexOf('=');
        if (separatorIndex === -1) {
            continue;
        }

        const key = trimmed.slice(0, separatorIndex).trim();
        const value = parseEnvValue(trimmed.slice(separatorIndex + 1));

        if (key && process.env[key] === undefined) {
            process.env[key] = value;
        }
    }
}

function createApiResponseAdapter(req, res) {
    return {
        setHeader(name, value) {
            res.setHeader(name, value);
        },
        status(statusCode) {
            res.statusCode = statusCode;
            return this;
        },
        json(body) {
            if (!res.hasHeader('Content-Type')) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
            }
            const payload = Buffer.from(JSON.stringify(body));
            const acceptsGzip = /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
            if (payload.length >= 1024 && acceptsGzip && !res.hasHeader('Content-Encoding')) {
                zlib.gzip(payload, (error, compressed) => {
                    if (error || res.headersSent) {
                        if (!res.writableEnded) res.end(payload);
                        return;
                    }
                    res.setHeader('Content-Encoding', 'gzip');
                    res.setHeader('Vary', 'Accept-Encoding');
                    res.end(compressed);
                });
                return;
            }
            res.end(payload);
        },
        end(body) {
            res.end(body);
        }
    };
}

async function handleApi(handler, req, res) {
    try {
        await handler(req, createApiResponseAdapter(req, res));
    } catch (error) {
        console.error('Unhandled API error:', error);
        if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.end(JSON.stringify({ error: 'Internal server error' }));
    }
}

function getStaticFilePath(urlPathname) {
    const pathname = urlPathname === '/' ? '/index.html' : urlPathname;
    const decodedPath = decodeURIComponent(pathname);
    const filePath = path.normalize(path.join(PUBLIC_DIR, decodedPath));

    if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
        return null;
    }

    return filePath;
}

async function serveStatic(req, res, urlPathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.statusCode = 405;
        res.setHeader('Allow', 'GET, HEAD');
        res.end('Method not allowed');
        return;
    }

    if (urlPathname === '/aviation-weather.html') {
        res.statusCode = 301;
        res.setHeader('Location', '/weather.html');
        res.end();
        return;
    }

    if (urlPathname === '/history.html') {
        res.statusCode = 301;
        res.setHeader('Location', '/arrivals.html#historyHeading');
        res.end();
        return;
    }

    const filePath = getStaticFilePath(urlPathname);
    if (!filePath) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
    }

    const isHtml = path.extname(filePath) === '.html';
    const user = isHtml ? auth.getUser(req) : null;
    if (filePath === ANTENNA_PAGE_PATH && !user) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        res.end('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Sign in required · Geneva Air Traffic</title><link rel="stylesheet" href="style.css"></head><body><div class="container"><main><section class="stats-chart"><h1>Sign in required</h1><p>Sign in with your account to view FR24 antenna statistics.</p><p><a class="theme-toggle" href="/auth/google?returnTo=%2Fantenna.html">Login</a> <a class="theme-toggle" href="/">Back to overview</a></p></section></main></div></body></html>');
        return;
    }

    try {
        const contents = await fs.readFile(filePath);
        const contentType = CONTENT_TYPES[path.extname(filePath)] || 'application/octet-stream';

        res.statusCode = 200;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-store');

        if (req.method === 'HEAD') {
            res.end();
            return;
        }

        const settings = user ? await auth.getSettings(req) : null;
        const body = isHtml
            ? contents.toString('utf8').replace('<!-- UMAMI_TRACKER -->', analyticsScript)
                .replace('<html lang="en">', `<html lang="en" data-user-id="${user ? encodeURIComponent(user.id).replace(/'/g, '%27') : ''}" data-theme-preference="${user ? settings?.theme || '' : 'auto'}">`)
            : contents;
        res.end(body);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EISDIR') {
            res.statusCode = 404;
            res.end('Not found');
            return;
        }

        console.error('Static file error:', error);
        res.statusCode = 500;
        res.end('Internal server error');
    }
}

const server = http.createServer(async (req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        res.setHeader(name, value);
    }

    try {
        const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        if (await telegramHandler(req, res, url) || await auth.handle(req, res, url)) {
            return;
        } else if (url.pathname === '/api/aircraft') {
            await handleApi(aircraftHandler, req, res);
        } else if (url.pathname === '/api/path-history') {
            await handleApi(pathHistoryHandler, req, res);
        } else if (url.pathname === '/api/stats') {
            await handleApi(statsHandler, req, res);
        } else if (url.pathname === '/api/antenna') {
            await handleApi(antennaHandler, req, res);
        } else if (url.pathname === '/api/weather') {
            await handleApi(weatherHandler, req, res);

        } else {
            await serveStatic(req, res, url.pathname);
        }
    } catch (error) {
        const invalidUrl = error instanceof URIError || error.code === 'ERR_INVALID_URL';
        if (!invalidUrl) console.error('Request failed:', error);
        if (res.headersSent) {
            res.end();
            return;
        }
        res.statusCode = invalidUrl ? 400 : 500;
        res.end(invalidUrl ? 'Bad request' : 'Internal server error');
    }
});

server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, HOST, () => {
    const address = server.address();
    const listeningPort = typeof address === 'object' && address ? address.port : PORT;
    console.log(`Geneva Runway app listening on http://${HOST}:${listeningPort}`);
    startAircraftRefreshScheduler();
    antennaService.startScheduler();
    void telegram.startPolling();
    telegram.startAlertScheduler();
});

let shuttingDown = false;
async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    // Bound shutdown even if a browser is waiting for the next aircraft update.
    const deadline = setTimeout(() => process.exit(0), 9000);
    deadline.unref();
    await Promise.all([
        telegram.stopPolling(),
        telegram.stopAlertScheduler(),
        Promise.resolve(antennaService.stopScheduler()),
        new Promise(resolve => server.close(resolve))
    ]);
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
