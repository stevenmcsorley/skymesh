# SkyMesh

SkyMesh is a Dockerized multi-domain OSINT telemetry dashboard for tracking satellites, aircraft, and maritime objects on a live 3D Earth globe.

## Phase 1 Features
- Real-time telemetry layers:
  - Satellites from CelesTrak TLE with SGP4 propagation
  - Aircraft from Airplanes.live military feed (`/v2/mil`) plus ADSB.lol civil coverage (`/v2/point/...`), with OpenSky fallback
  - Maritime from external AIS-like endpoint or built-in mock fleet
- Unified normalized schema across all domains.
- FastAPI gateway with:
  - `GET /health`
  - `GET /layers/status`
  - `GET /objects/{id}`
  - `GET /disaster/events`
  - `GET /cameras/list`
  - `GET /correlation/alerts`
  - `GET /fusion/cases`
  - `WS /stream`
- React + TypeScript + Cesium globe with:
  - realistic 3D Earth rendering and atmosphere lighting
  - layer toggles (satellites/aircraft/ships)
  - aircraft class switches: military and civil (independent, both can be shown together)
  - label toggle (callsigns / IDs)
  - aircraft trail tracks + selected satellite orbital ellipse
  - airspace overlay (coarse FIR sectors + sample TFR rings)
  - weather overlay (global clouds + NEXRAD radar WMS)
  - RF coverage/staleness heatmap overlay
  - disaster/event overlay (wildfire, earthquakes, volcanoes, cyclones, floods)
  - webcam / traffic-cam overlay (UK CSV + external feed + mock fallback)
  - correlation/alert overlay (mil-aircraft + vessel proximity/comms-loss)
  - multi-signal fusion cases (correlation + disaster proximity + satellite context)
  - fusion explain panel (score components, staleness penalty, source reliability inputs)
  - map style switch (standard, dark, night vision, astral red, Blender/NASA realistic, Google 3D)
  - layered realistic Earth textures (day, clouds, night lights, specular)
  - click-to-inspect side panel
  - object search (NORAD/callsign/MMSI/id)
  - track mode camera follow from above object
  - dead-reckoning interpolation between updates for smoother motion
- Redis pub/sub telemetry bus.
- Optional Postgres service for Phase 2 storage prep.

## Repo Layout
- `frontend/` React + Vite + Cesium dashboard
- `api/` FastAPI gateway + WebSocket stream server
- `ingestors/satellites/` TLE ingest + SGP4 position propagation
- `ingestors/aircraft/` OpenSky ingest + mock fallback
  - supports `AIRCRAFT_PROVIDER=airplanes_live|opensky`
  - data is classified into `military` and `civil` for simple two-class filtering in UI
  - default civil source is `ADSB_LOL_POINT_GRID` rotating pulls
- `ingestors/maritime/` live provider chain (`myshiptracking -> vtexplorer -> vesselfinder -> external`) + mock fallback
- `shared/` common telemetry schema models
- `infra/` Dockerfiles and infrastructure helpers
- `tests/` basic schema and validation tests

## Normalized Telemetry Schema
```json
{
  "id": "string",
  "type": "satellite | aircraft | ship",
  "lat": 0,
  "lon": 0,
  "altitude": 0,
  "velocity": 0,
  "heading": 0,
  "timestamp": 0,
  "meta": {}
}
```

## Run with Docker
1. Build and start:
```bash
docker compose up --build
```
2. Open:
- Frontend: `http://localhost:3000`
- API health: `http://localhost:8080/health`

Optional Postgres profile:
```bash
docker compose --profile storage up --build
```

## Environment Variables
Use `.env.example` as reference for:
- feed endpoints
- update intervals
- ingest limits
- frontend API/WS URLs

For strongest live ship coverage, set at least one of:
- `AISSTREAM_API_KEY` (recommended starter)
- `MYSHIPTRACKING_API_KEY` (recommended)
- `VTEXPLORER_USERKEY`
- `VESSELFINDER_USERKEY`

Optional maritime controls:
- `MARITIME_PROVIDER=auto|aisstream|myshiptracking|vtexplorer|vesselfinder|external`
- `AISSTREAM_BOUNDS`, `AISSTREAM_CAPTURE_SECONDS`, and `AISSTREAM_MAX_MESSAGES` to tune websocket capture volume
- `MYSHIPTRACKING_ZONES` and `MYSHIPTRACKING_ZONES_PER_POLL` for rotating geographic pulls
- `MARITIME_ENABLE_MOCK_FALLBACK=true|false`

## Known Source Constraints
- Airplanes.live can rate-limit aggressive polling; keep `AIRCRAFT_UPDATE_SECONDS` conservative.
- ADSB.lol point pulls improve civil volume but are region-sampled; tune `ADSB_LOL_POINT_GRID` for your operating areas.
- OpenSky has strict rate limits and can return 429/sparse data without credentials.
- Disaster layer merges USGS + NASA EONET feeds; event timestamps/severity are normalized approximations.
- Camera layer loads `CAMERA_CSV_PATH` first when present (default `TrafficWebCameras.csv`), can merge with `CAMERA_FEED_URL`, and falls back to mock sites.
- Durham-style camera landing pages are auto-resolved to direct iframe feeds when `CAMERA_RESOLVE_IFRAME_LINKS=true`.
- Camera links are rendered in an inline preview panel; some providers still block iframe embedding and require opening in a new tab.
- `Google 3D` map mode is the default renderer and requires a valid `VITE_GOOGLE_MAPS_API_KEY`.
- Correlation/alert layer is computed server-side from current in-memory telemetry and refreshed on a short cache interval.
- `WS /stream` now pushes `correlation_alerts` envelopes (initial snapshot on connect + incremental updates).
- `WS /stream` now also pushes `fusion_cases` envelopes (multi-signal fusion scoring snapshots).
- FIR/TFR overlay in Phase 1 is a curated operational visualization layer (not a certified legal airspace source).
- Maritime APIs generally require keys/credits; with `MARITIME_ENABLE_MOCK_FALLBACK=false`, no synthetic ship data is emitted.
- Track updates are near real-time but not guaranteed continuous per object; availability depends on receiver coverage and source latency.
- Public feeds may have intermittent outages, and layer status will switch to `degraded`/`error` accordingly.
- `WS /stream` accepts client control messages for focus subscriptions:
  - `{"channel":"focus","data":{"selectedKey":"aircraft:abc","trackedKey":"aircraft:abc"}}`
  - API responds by sending higher-rate `telemetry_priority` updates for those keys.

## Validation
- Basic schema tests are in `tests/test_schema.py`.
- Run locally (outside Docker) with:
```bash
pytest -q
```

## Phase 2 TODO
- Historical persistence (Postgres + object timeline playback)
- Proximity/event alerting
- Cross-domain correlation views
- Heatmaps and anomaly detection pipeline
