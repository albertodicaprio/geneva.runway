# Geneva Runway

A self-hosted Geneva Airport (LSGG / GVA) plane-spotting web app built for a home-network machine or Docker host.

## Pages

- **Overview (`/`)**: Live map of confirmed Geneva arrivals (with estimated runway `04`/`22` direction), optional general traffic and GVA departure layers, and a 24-hour map timeline slider.
- **Arrivals (`/arrivals.html`)**: Live confirmed arrivals sorted by altitude plus a two-hour recent landings table.
- **Stats (`/stats.html`)**: Daily and multi-day traffic summaries (guests see the last 3 Geneva-local days; signing in unlocks the full archive).
- **Weather (`/weather.html`)**: Current conditions and 5-day Geneva Airport forecast from Open-Meteo with wind-based runway estimates.
- **Antenna (`/antenna.html`, signed-in only)**: Live local Flightradar24 feeder telemetry (`monitor.json` / `flights.json`), ADSBdb-enriched aircraft table, DF0–DF31 frame breakdown, and multi-day reception history.

## Prerequisites

- **Node.js 24 LTS** (see `.nvmrc`) for local development, or **Docker Engine + Docker Compose v2** (`docker compose`).
- **OpenSky Network** API client credentials (`OPENSKY_NETWORK_CLIENT_ID`, `OPENSKY_NETWORK_CLIENT_SECRET`).
- For public HTTPS behind Caddy: DNS records pointing to your host and router port-forwarding for TCP `80` and `443`.

## Configuration (`.env`)

Create an ignored `.env` file in the repository root (see [.env.example](.env.example) for all optional settings):

```dotenv
# Required for live aircraft tracking
OPENSKY_NETWORK_CLIENT_ID=your-client-id
OPENSKY_NETWORK_CLIENT_SECRET=your-client-secret

# Caddy site address: use http://:80 for local Compose, or your public domain(s) in prod
CADDY_SITE_ADDRESS=http://:80

# Umami analytics (required by docker-compose.yml; generate secrets with: openssl rand -hex 32)
UMAMI_BIND_ADDRESS=192.168.0.184
UMAMI_PORT=3001
UMAMI_WEBSITE_ID=
UMAMI_DB_PASSWORD=replace-with-random-hex
UMAMI_APP_SECRET=replace-with-random-hex
UMAMI_TWO_FACTOR_ENCRYPTION_KEY=replace-with-64-hex-chars
```

Never commit `.env` or place credentials in source control.

## Run Locally (Without Docker)

```sh
npm ci
npm start
```

Open `http://127.0.0.1:3000/`. By default, local runs store cache files in the OS temp directory and history/settings under `./data/` (ignored by Git); set `AIRCRAFT_CACHE_FILE=./data/aircraft-cache.json` to persist the live cache across restarts.

Run the test suite (no OpenSky, Google, or Telegram credentials required):

```sh
npm test
```

## Run with Docker Compose

- **Local HTTP testing:** keep `CADDY_SITE_ADDRESS=http://:80` in `.env`, then run:

  ```sh
  docker compose up -d --build app caddy
  ```

  Open `http://127.0.0.1/`.

- **Full stack / production HTTPS:** set `CADDY_SITE_ADDRESS` to your domain(s) (default in `docker-compose.yml` is `https://gva-runway.duckdns.org, https://gva-runway.ahpc.ch`) and ensure ports `80` and `443` reach the host, then run:

  ```sh
  docker compose up -d --build
  ```

Persistent caches, flight/antenna history, user settings, and Telegram links live in the named `aircraft_data` volume (`/app/data/`). Avoid `docker compose down -v` if you want to keep saved data and Caddy certificates.

## Optional Integrations

### Google Sign-In

Unlocks saved Day/Night/Auto themes, Telegram alerts, full Stats history, and the **Antenna** page. Add to `.env`:

```dotenv
APP_ORIGIN=http://127.0.0.1:3000
GOOGLE_OAUTH_CLIENT_ID=your-google-web-client-id
GOOGLE_OAUTH_CLIENT_SECRET=your-google-web-client-secret
```

- `APP_ORIGIN` must be the exact browser origin without `/auth/google/callback`:
  - `npm start`: `http://127.0.0.1:3000`
  - Local Docker Compose via Caddy: `http://127.0.0.1`
  - Production HTTPS: `https://your-domain`
- Register `<APP_ORIGIN>/auth/google/callback` as an **Authorized redirect URI** in your Google OAuth Web client.

### Local FR24 Antenna Stats

Displays `/antenna.html` when signed in and records multi-day feeder/reception statistics. All feeder URLs and coordinates remain strictly server-side (`fr24key` is stripped):

```dotenv
FR24_FEEDER_URL=http://antenna.local:8754
# Optional endpoint overrides and antenna coordinates for range/bearing stats:
# FR24_MONITOR_URL=
# FR24_FLIGHTS_URL=
# ANTENNA_LAT=46.2381
# ANTENNA_LON=6.1093
```

### Telegram Alerts

Allows signed-in users to connect a private Telegram chat for runway change, busy arrival, possible holding, and possible go-around notifications:

1. Create a bot via `@BotFather` (`/newbot`) and disable group joining (`/setjoingroups`).
2. Add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME` (without `@`) to `.env`. Use separate bots for dev and prod.

### Umami Analytics

Compose starts Umami `3.4.0` and PostgreSQL `15-alpine`. Caddy serves only `/script.js` and `/api/send`, while the Umami admin UI listens only on `UMAMI_BIND_ADDRESS:UMAMI_PORT` on your LAN. Once you create a site in Umami, paste its UUID into `UMAMI_WEBSITE_ID` in `.env` and recreate `app`.

## Data Sources & Attribution

- Live positions: [OpenSky Network](https://opensky-network.org/)
- Aircraft & route enrichment: [ADSBdb](https://www.adsbdb.com/)
- Weather: [Open-Meteo](https://open-meteo.com/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/))
- Runway geometry: [OurAirports LSGG dataset](https://ourairports.com/airports/LSGG/runways.html)
- Third-party icons & notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
