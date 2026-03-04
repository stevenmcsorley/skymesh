# SkyMesh - Codex Build Prompt (Phase 1)

Project name: **SkyMesh**

Build a Dockerized multi-domain OSINT geospatial telemetry platform that displays real-time satellites, aircraft, and ships on a realistic interactive 3D Earth globe with layer toggles and object tracking.

## Goals
- Ingest open-source telemetry from:
  - Satellites (TLE + SGP4 propagation)
  - Aircraft (OpenSky or ADS-B compatible public feed)
  - Ships (open AIS source; mock provider allowed if live access is limited)
- Normalize all feeds into one schema and stream updates to the UI in near real time.
- Render a performant 3D globe dashboard where users can toggle layers, click objects, inspect metadata, and track selected objects.

## Required Stack
- Frontend: React + TypeScript + Vite
- Globe engine: CesiumJS (preferred for geospatial accuracy) or Three.js
- Backend/API: FastAPI (Python) or Node.js (Express/Fastify)
- Streaming: WebSocket endpoint for live telemetry
- Message bus: Redis pub/sub
- Storage: optional Postgres for historical playback prep
- Containerization: Docker + Docker Compose

## Phase 1 Functional Requirements

### Data layers
1. Satellites
- Pull TLE from CelesTrak-compatible public endpoints.
- Use SGP4 propagation (for example via `satellite.js` or Python equivalent).
- Update computed positions every 1-5 seconds.

2. Aircraft
- Pull live aircraft states from OpenSky/ADS-B compatible endpoint.
- Display heading, altitude, speed, timestamp.

3. Maritime
- Pull AIS-like vessel states from an open endpoint.
- If blocked by licensing/API limits, provide a mock ingest adapter with same normalized output.

### Unified object schema
Use this schema end-to-end:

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

### Frontend behavior
- Realistic Earth globe with textures, lighting, and atmosphere.
- Layer toggles: Satellites, Aircraft, Ships.
- Click marker -> right-side details panel:
  - ID
  - Type
  - Velocity
  - Altitude
  - Heading
  - Last update
- Track mode:
  - Select object and smoothly follow it with camera lock.
- Search bar:
  - Search by NORAD ID, callsign, MMSI, or object ID.
- Dark “intel operations” UI theme.

### Performance targets
- Handle 5,000+ active objects with stable interaction.
- Use batching/instancing for markers.
- Only render visible/near-frustum entities when possible.
- Interpolate position updates for smooth motion.

## Service Layout
- `frontend/` - React app and globe rendering
- `api/` - gateway exposing REST + WebSocket
- `ingestors/satellites/`
- `ingestors/aircraft/`
- `ingestors/maritime/`
- `shared/` - schema/types/utils
- `infra/` - docker and env templates

## Docker Compose Requirements
Include at minimum:
- `frontend` (port 3000)
- `api` (port 8080)
- `redis` (port 6379)
- optional `postgres` (port 5432)

Use healthchecks and startup ordering (`depends_on` with health conditions where supported).

## API Contract (Minimum)
- `GET /health`
- `GET /layers/status`
- `GET /objects/:id`
- `WS /stream` for normalized telemetry events

WebSocket message example:

```json
{
  "channel": "telemetry",
  "data": {
    "id": "25544",
    "type": "satellite",
    "lat": 37.8,
    "lon": -122.4,
    "altitude": 408000,
    "velocity": 7670,
    "heading": 132.5,
    "timestamp": 1767139200
  }
}
```

## Delivery Checklist
- Full project scaffold with runnable docker compose.
- Working globe UI with layer toggles and marker rendering.
- At least one live data source integrated end-to-end per domain (or mock fallback with adapter).
- README with:
  - prerequisites
  - env vars
  - run instructions
  - known source/API constraints
- Clear TODO list for Phase 2 (historical playback, alerts, correlation).

## Implementation Guidance
- Prefer adapter interfaces per source (`fetch -> normalize -> publish`).
- Keep source-specific fields in `meta`.
- Treat rate limits and unavailable feeds as first-class states in UI and API.
- Add basic tests for normalization and schema validation.

