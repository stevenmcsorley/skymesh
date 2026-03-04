from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import random
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qsl

import httpx

from ingestors.common import make_redis_client, now_ts, publish_layer_status, publish_telemetry
from shared.redis_wait import wait_for_redis
from shared.schema import TelemetryObject

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
LOGGER = logging.getLogger("skymesh.ingestors.maritime")


def env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


MARITIME_PROVIDER = os.getenv("MARITIME_PROVIDER", "auto").strip().lower()
MARITIME_SOURCE_URL = os.getenv("MARITIME_SOURCE_URL", "").strip()
MARITIME_UPDATE_SECONDS = float(os.getenv("MARITIME_UPDATE_SECONDS", "15"))
MARITIME_LIMIT = int(os.getenv("MARITIME_LIMIT", "1200"))
MARITIME_MOCK_COUNT = int(os.getenv("MARITIME_MOCK_COUNT", "350"))
MARITIME_HTTP_TIMEOUT_SECONDS = float(os.getenv("MARITIME_HTTP_TIMEOUT_SECONDS", "20"))
MARITIME_ENABLE_MOCK_FALLBACK = env_bool("MARITIME_ENABLE_MOCK_FALLBACK", True)
MARITIME_ASSUME_SPEED_KNOTS = env_bool("MARITIME_ASSUME_SPEED_KNOTS", True)

MYSHIPTRACKING_API_KEY = os.getenv("MYSHIPTRACKING_API_KEY", "").strip()
MYSHIPTRACKING_BASE_URL = os.getenv("MYSHIPTRACKING_BASE_URL", "https://api.myshiptracking.com/api/v2").strip()
MYSHIPTRACKING_ZONES = os.getenv(
    "MYSHIPTRACKING_ZONES",
    "-95,-65,22,48;-12,25,35,62;31,66,10,31;95,135,1,36;115,155,-40,-12;-82,-35,-42,10",
).strip()
MYSHIPTRACKING_ZONES_PER_POLL = max(1, int(os.getenv("MYSHIPTRACKING_ZONES_PER_POLL", "2")))

VTEXPLORER_USERKEY = os.getenv("VTEXPLORER_USERKEY", "").strip()
VTEXPLORER_URL = os.getenv("VTEXPLORER_URL", "https://api.vtexplorer.com/livedata").strip()
VTEXPLORER_QUERY = os.getenv("VTEXPLORER_QUERY", "").strip()

VESSELFINDER_USERKEY = os.getenv("VESSELFINDER_USERKEY", "").strip()
VESSELFINDER_URL = os.getenv("VESSELFINDER_URL", "https://api.vesselfinder.com/livedata").strip()
VESSELFINDER_QUERY = os.getenv("VESSELFINDER_QUERY", "").strip()

AISSTREAM_API_KEY = os.getenv("AISSTREAM_API_KEY", "").strip()
AISSTREAM_URL = os.getenv("AISSTREAM_URL", "wss://stream.aisstream.io/v0/stream").strip()
AISSTREAM_BOUNDS = os.getenv(
    "AISSTREAM_BOUNDS",
    "28,-20,62,40;10,40,35,66;1,95,36,135;24,-82,48,-66",
).strip()
AISSTREAM_FILTER_MESSAGE_TYPES = os.getenv(
    "AISSTREAM_FILTER_MESSAGE_TYPES",
    "PositionReport,StandardClassBPositionReport,ExtendedClassBPositionReport",
).strip()
AISSTREAM_CAPTURE_SECONDS = max(2.0, float(os.getenv("AISSTREAM_CAPTURE_SECONDS", "8")))
AISSTREAM_MAX_MESSAGES = max(200, int(os.getenv("AISSTREAM_MAX_MESSAGES", "5000")))

_zone_cursor = 0


@dataclass(slots=True)
class MockShip:
    mmsi: str
    lat: float
    lon: float
    heading: float
    speed_m_s: float


@dataclass(slots=True)
class GeoZone:
    min_lon: float
    max_lon: float
    min_lat: float
    max_lat: float

    @property
    def name(self) -> str:
        return f"{self.min_lon},{self.max_lon},{self.min_lat},{self.max_lat}"


def wrap_lon(lon: float) -> float:
    if lon > 180:
        return lon - 360
    if lon < -180:
        return lon + 360
    return lon


def move(lat: float, lon: float, heading_deg: float, distance_m: float) -> tuple[float, float]:
    heading = math.radians(heading_deg)
    dlat = (distance_m * math.cos(heading)) / 111_320
    lat2 = max(-80.0, min(80.0, lat + dlat))

    lon_scale = max(0.1, math.cos(math.radians(lat2)))
    dlon = (distance_m * math.sin(heading)) / (111_320 * lon_scale)
    lon2 = wrap_lon(lon + dlon)
    return lat2, lon2


def create_mock_fleet(count: int) -> list[MockShip]:
    rng = random.Random(7331)

    corridors = [
        (-20, 5, -40, 20),      # Atlantic belt
        (5, 35, 35, 70),        # Mediterranean / Europe
        (1, 25, 90, 125),       # Indian Ocean lanes
        (20, 45, 120, 155),     # East Asia
        (-40, -15, 110, 160),   # Southern Pacific routes
    ]

    fleet: list[MockShip] = []
    for idx in range(count):
        box = corridors[idx % len(corridors)]
        lat = rng.uniform(box[0], box[1])
        lon = rng.uniform(box[2], box[3])
        fleet.append(
            MockShip(
                mmsi=f"{200000000 + idx}",
                lat=lat,
                lon=lon,
                heading=rng.uniform(0, 359),
                speed_m_s=rng.uniform(2.5, 9.0),
            )
        )

    return fleet


def tick_mock_fleet(fleet: list[MockShip], dt_s: float) -> list[TelemetryObject]:
    rng = random.Random(now_ts())
    ts = now_ts()

    output: list[TelemetryObject] = []
    for ship in fleet:
        ship.heading = (ship.heading + rng.uniform(-1.5, 1.5)) % 360
        ship.lat, ship.lon = move(ship.lat, ship.lon, ship.heading, ship.speed_m_s * dt_s)

        output.append(
            TelemetryObject(
                id=ship.mmsi,
                type="ship",
                lat=ship.lat,
                lon=ship.lon,
                altitude=0.0,
                velocity=ship.speed_m_s,
                heading=ship.heading,
                timestamp=ts,
                meta={"source": "mock", "provider": "mock-fleet", "mmsi": ship.mmsi},
            )
        )

    return output


def parse_provider_query(query: str) -> dict[str, str]:
    if not query:
        return {}
    return dict(parse_qsl(query, keep_blank_values=False))


def to_float(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return float(text)
        except ValueError:
            return None
    return None


def parse_timestamp(value: Any) -> int:
    now = now_ts()
    if value is None:
        return now

    if isinstance(value, (int, float)):
        timestamp = int(value)
        if timestamp > 1_000_000_000_000:
            timestamp //= 1000
        if timestamp < 1_000_000:
            # Some sources report "seconds ago" as small values.
            return max(1, now - max(0, timestamp))
        return max(1, timestamp)

    if isinstance(value, str):
        text = value.strip()
        if not text:
            return now
        if text.isdigit():
            return parse_timestamp(int(text))
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return max(1, int(parsed.timestamp()))
        except ValueError:
            return now

    return now


def normalize_keys(item: dict[str, Any]) -> dict[str, Any]:
    output: dict[str, Any] = {}
    for key, value in item.items():
        if not isinstance(key, str):
            continue
        output[key.strip().lower()] = value
    return output


def first_value(item: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in item:
            value = item[key]
            if value is None:
                continue
            if isinstance(value, str) and not value.strip():
                continue
            return value
    return None


def extract_rows(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]

    if isinstance(payload, dict):
        for key in ("vessels", "data", "results", "items", "ships", "objects"):
            value = payload.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]

        for key in ("result", "response", "payload"):
            nested = payload.get(key)
            if isinstance(nested, dict):
                nested_rows = extract_rows(nested)
                if nested_rows:
                    return nested_rows

        return [payload]

    return []


def extract_error(payload: Any) -> str | None:
    if not isinstance(payload, dict):
        return None

    for key in ("error", "message", "detail", "reason"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()

    return None


def parse_velocity_m_s(item: dict[str, Any]) -> tuple[float, str]:
    for key in (
        "velocity",
        "speed",
        "sog",
        "speedoverground",
        "knots",
        "sog_knots",
        "speed_knots",
        "spd",
    ):
        raw = first_value(item, key)
        parsed = to_float(raw)
        if parsed is None:
            continue

        if MARITIME_ASSUME_SPEED_KNOTS and key in {
            "speed",
            "sog",
            "speedoverground",
            "knots",
            "sog_knots",
            "speed_knots",
            "spd",
        }:
            return max(0.0, parsed * 0.514444), key

        return max(0.0, parsed), key

    return 0.0, ""


def parse_external_records(data: Any, limit: int, *, provider: str) -> list[TelemetryObject]:
    rows = extract_rows(data)

    output: list[TelemetryObject] = []
    for raw_item in rows:
        item = normalize_keys(raw_item)

        obj_id = first_value(item, "mmsi", "id", "ship_id", "shipid", "identifier", "vessel_id", "imo")
        lat_raw = first_value(item, "lat", "latitude", "y")
        lon_raw = first_value(item, "lon", "lng", "longitude", "x")

        lat = to_float(lat_raw)
        lon = to_float(lon_raw)
        if obj_id is None or lat is None or lon is None:
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue

        velocity, speed_field = parse_velocity_m_s(item)
        heading = to_float(first_value(item, "cog", "course", "heading", "track", "bearing")) or 0.0
        timestamp = parse_timestamp(
            first_value(
                item,
                "timestamp",
                "last_update",
                "lastupdated",
                "last_seen",
                "time",
                "datetime",
                "msgtime",
                "locupdatetime",
                "seen",
            )
        )
        mmsi = str(obj_id).strip()
        if not mmsi:
            continue

        try:
            output.append(
                TelemetryObject(
                    id=mmsi,
                    type="ship",
                    lat=lat,
                    lon=lon,
                    altitude=0.0,
                    velocity=velocity,
                    heading=heading,
                    timestamp=timestamp,
                    meta={
                        "source": "live",
                        "provider": provider,
                        "mmsi": mmsi,
                        "name": first_value(item, "name", "shipname", "vessel_name"),
                        "callsign": first_value(item, "callsign", "call_sign"),
                        "imo": first_value(item, "imo"),
                        "flag": first_value(item, "flag", "country"),
                        "ship_type": first_value(item, "ship_type", "type", "vessel_type"),
                        "status": first_value(item, "status", "nav_status"),
                        "destination": first_value(item, "destination"),
                        "speed_field": speed_field or None,
                    },
                )
            )
        except Exception:  # noqa: BLE001
            continue

        if len(output) >= limit:
            break

    return output


def dedupe_ships(objects: list[TelemetryObject]) -> list[TelemetryObject]:
    deduped: dict[str, TelemetryObject] = {}
    for obj in objects:
        existing = deduped.get(obj.id)
        if existing is None or obj.timestamp >= existing.timestamp:
            deduped[obj.id] = obj
    return list(deduped.values())


def parse_myshiptracking_zones(raw: str) -> list[GeoZone]:
    zones: list[GeoZone] = []
    for chunk in raw.split(";"):
        text = chunk.strip()
        if not text:
            continue
        parts = [part.strip() for part in text.split(",")]
        if len(parts) != 4:
            LOGGER.warning("Invalid MYSHIPTRACKING_ZONES entry (expected 4 numbers): %s", text)
            continue

        try:
            min_lon, max_lon, min_lat, max_lat = (float(value) for value in parts)
        except ValueError:
            LOGGER.warning("Invalid MYSHIPTRACKING_ZONES numeric value: %s", text)
            continue

        if min_lon >= max_lon or min_lat >= max_lat:
            LOGGER.warning("Invalid MYSHIPTRACKING_ZONES bounds: %s", text)
            continue

        zones.append(
            GeoZone(
                min_lon=max(-180.0, min(180.0, min_lon)),
                max_lon=max(-180.0, min(180.0, max_lon)),
                min_lat=max(-89.9, min(89.9, min_lat)),
                max_lat=max(-89.9, min(89.9, max_lat)),
            )
        )

    return zones


def parse_aisstream_bounds(raw: str) -> list[list[list[float]]]:
    bounds: list[list[list[float]]] = []
    for chunk in raw.split(";"):
        text = chunk.strip()
        if not text:
            continue
        parts = [part.strip() for part in text.split(",")]
        if len(parts) != 4:
            LOGGER.warning("Invalid AISSTREAM_BOUNDS entry (expected 4 numbers): %s", text)
            continue

        try:
            min_lat, min_lon, max_lat, max_lon = (float(value) for value in parts)
        except ValueError:
            LOGGER.warning("Invalid AISSTREAM_BOUNDS numeric value: %s", text)
            continue

        if min_lat >= max_lat or min_lon >= max_lon:
            LOGGER.warning("Invalid AISSTREAM_BOUNDS limits: %s", text)
            continue

        bounds.append([
            [max(-89.9, min(89.9, min_lat)), max(-180.0, min(180.0, min_lon))],
            [max(-89.9, min(89.9, max_lat)), max(-180.0, min(180.0, max_lon))],
        ])

    return bounds


def next_zones(zones: list[GeoZone], per_poll: int) -> list[GeoZone]:
    if not zones:
        return []

    global _zone_cursor

    selected: list[GeoZone] = []
    for offset in range(min(per_poll, len(zones))):
        idx = (_zone_cursor + offset) % len(zones)
        selected.append(zones[idx])

    _zone_cursor = (_zone_cursor + len(selected)) % len(zones)
    return selected


async def fetch_myshiptracking(client: httpx.AsyncClient, zones: list[GeoZone]) -> tuple[list[TelemetryObject], list[str]]:
    if not MYSHIPTRACKING_API_KEY:
        raise RuntimeError("MYSHIPTRACKING_API_KEY is not configured")
    if not zones:
        raise RuntimeError("MYSHIPTRACKING_ZONES is empty or invalid")

    endpoint = f"{MYSHIPTRACKING_BASE_URL.rstrip('/')}/vessel/zone"
    headers = {
        "Authorization": f"Bearer {MYSHIPTRACKING_API_KEY}",
        "x-api-key": MYSHIPTRACKING_API_KEY,
    }

    warnings: list[str] = []
    telemetry: list[TelemetryObject] = []
    selected = next_zones(zones, MYSHIPTRACKING_ZONES_PER_POLL)

    for zone in selected:
        params = {
            "minlon": zone.min_lon,
            "maxlon": zone.max_lon,
            "minlat": zone.min_lat,
            "maxlat": zone.max_lat,
        }
        response = await client.get(endpoint, params=params, headers=headers)
        if response.status_code in {401, 403}:
            raise RuntimeError("authentication failed; verify MYSHIPTRACKING_API_KEY")
        response.raise_for_status()
        payload = response.json()
        api_error = extract_error(payload)
        records = parse_external_records(payload, MARITIME_LIMIT, provider="myshiptracking")
        if api_error and not records:
            warnings.append(f"zone {zone.name}: {api_error}")
            continue

        for obj in records:
            obj.meta["zone"] = zone.name
        telemetry.extend(records)

        if len(telemetry) >= MARITIME_LIMIT:
            break

    return dedupe_ships(telemetry)[:MARITIME_LIMIT], warnings


async def fetch_vtexplorer(client: httpx.AsyncClient) -> list[TelemetryObject]:
    if not VTEXPLORER_USERKEY:
        raise RuntimeError("VTEXPLORER_USERKEY is not configured")

    params = parse_provider_query(VTEXPLORER_QUERY)
    params["userkey"] = VTEXPLORER_USERKEY

    response = await client.get(VTEXPLORER_URL, params=params)
    if response.status_code in {401, 403}:
        raise RuntimeError("authentication failed; verify VTEXPLORER_USERKEY")
    response.raise_for_status()
    payload = response.json()
    api_error = extract_error(payload)
    if api_error and "invalid" in api_error.lower():
        raise RuntimeError(api_error)

    return parse_external_records(payload, MARITIME_LIMIT, provider="vtexplorer")


async def fetch_vesselfinder(client: httpx.AsyncClient) -> list[TelemetryObject]:
    if not VESSELFINDER_USERKEY:
        raise RuntimeError("VESSELFINDER_USERKEY is not configured")

    params = parse_provider_query(VESSELFINDER_QUERY)
    params["userkey"] = VESSELFINDER_USERKEY

    response = await client.get(VESSELFINDER_URL, params=params)
    if response.status_code in {401, 403}:
        raise RuntimeError("authentication failed; verify VESSELFINDER_USERKEY")
    response.raise_for_status()
    payload = response.json()
    api_error = extract_error(payload)
    if api_error and "invalid" in api_error.lower():
        raise RuntimeError(api_error)

    return parse_external_records(payload, MARITIME_LIMIT, provider="vesselfinder")


async def fetch_external_maritime(client: httpx.AsyncClient) -> list[TelemetryObject]:
    if not MARITIME_SOURCE_URL:
        raise RuntimeError("MARITIME_SOURCE_URL is not configured")

    response = await client.get(MARITIME_SOURCE_URL)
    response.raise_for_status()
    payload = response.json()
    return parse_external_records(payload, MARITIME_LIMIT, provider="external-maritime")


def parse_aisstream_message(payload: Any) -> TelemetryObject | None:
    if not isinstance(payload, dict):
        return None

    meta_raw = payload.get("MetaData")
    meta = normalize_keys(meta_raw) if isinstance(meta_raw, dict) else {}

    message_container = payload.get("Message")
    report: dict[str, Any] | None = None
    message_type = "unknown"
    if isinstance(message_container, dict):
        for key, value in message_container.items():
            if isinstance(value, dict):
                report = value
                message_type = str(key)
                break
        if report is None:
            report = message_container
    if not isinstance(report, dict):
        return None

    item = normalize_keys(report)

    lat = to_float(first_value(item, "lat", "latitude", "y"))
    lon = to_float(first_value(item, "lon", "longitude", "lng", "x"))
    if lat is None or lon is None:
        return None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return None

    mmsi = first_value(item, "userid", "mmsi", "id")
    if mmsi is None:
        mmsi = first_value(meta, "mmsi", "userid")
    if mmsi is None:
        return None
    mmsi_text = str(mmsi).strip()
    if not mmsi_text:
        return None

    sog_knots = to_float(first_value(item, "sog", "speed", "speedoverground", "knots")) or 0.0
    heading = to_float(first_value(item, "cog", "course", "trueheading", "heading")) or 0.0
    timestamp = parse_timestamp(
        first_value(meta, "time_utc", "timestamp", "time", "last_update")
        or first_value(item, "timestamp", "time")
    )

    return TelemetryObject(
        id=mmsi_text,
        type="ship",
        lat=lat,
        lon=lon,
        altitude=0.0,
        velocity=max(0.0, sog_knots * 0.514444),
        heading=heading,
        timestamp=timestamp,
        meta={
            "source": "live",
            "provider": "aisstream",
            "mmsi": mmsi_text,
            "name": first_value(meta, "shipname", "name") or first_value(item, "name", "shipname"),
            "callsign": first_value(meta, "callsign") or first_value(item, "callsign"),
            "imo": first_value(meta, "imo"),
            "ship_type": first_value(meta, "shiptype") or first_value(item, "shiptype", "type"),
            "destination": first_value(meta, "destination"),
            "message_type": message_type,
        },
    )


async def fetch_aisstream() -> list[TelemetryObject]:
    if not AISSTREAM_API_KEY:
        raise RuntimeError("AISSTREAM_API_KEY is not configured")

    bounds = parse_aisstream_bounds(AISSTREAM_BOUNDS)
    if not bounds:
        raise RuntimeError("AISSTREAM_BOUNDS is empty or invalid")

    filter_message_types = [item.strip() for item in AISSTREAM_FILTER_MESSAGE_TYPES.split(",") if item.strip()]
    request_payload: dict[str, Any] = {
        "APIKey": AISSTREAM_API_KEY,
        "BoundingBoxes": bounds,
    }
    if filter_message_types:
        request_payload["FilterMessageTypes"] = filter_message_types

    try:
        import websockets
    except ImportError as exc:  # pragma: no cover - dependency should exist in runtime image
        raise RuntimeError("websockets package is required for AISStream provider") from exc

    by_id: dict[str, TelemetryObject] = {}
    total_messages = 0
    loop = asyncio.get_running_loop()
    deadline = loop.time() + AISSTREAM_CAPTURE_SECONDS

    try:
        async with websockets.connect(
            AISSTREAM_URL,
            ping_interval=20,
            ping_timeout=20,
            close_timeout=2,
            max_size=4_000_000,
        ) as socket:
            await socket.send(json.dumps(request_payload))

            while loop.time() < deadline:
                if len(by_id) >= MARITIME_LIMIT or total_messages >= AISSTREAM_MAX_MESSAGES:
                    break
                timeout = max(0.1, min(1.0, deadline - loop.time()))
                try:
                    raw = await asyncio.wait_for(socket.recv(), timeout=timeout)
                except asyncio.TimeoutError:
                    continue

                total_messages += 1
                if isinstance(raw, bytes):
                    raw = raw.decode("utf-8", errors="ignore")

                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError:
                    continue

                obj = parse_aisstream_message(payload)
                if obj is None:
                    continue
                by_id[obj.id] = obj
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(f"AISStream connection failed: {exc}") from exc

    output = list(by_id.values())
    if not output:
        raise RuntimeError("provider returned no usable rows")
    return output[:MARITIME_LIMIT]


async def fetch_live_maritime(client: httpx.AsyncClient, zones: list[GeoZone]) -> tuple[list[TelemetryObject], str, list[str]]:
    provider = MARITIME_PROVIDER
    errors: list[str] = []

    providers: list[tuple[str, Any]] = []
    if provider == "auto":
        providers = [
            ("aisstream", fetch_aisstream),
            ("myshiptracking", lambda: fetch_myshiptracking(client, zones)),
            ("vtexplorer", lambda: fetch_vtexplorer(client)),
            ("vesselfinder", lambda: fetch_vesselfinder(client)),
            ("external", lambda: fetch_external_maritime(client)),
        ]
    elif provider == "aisstream":
        providers = [("aisstream", fetch_aisstream)]
    elif provider == "myshiptracking":
        providers = [("myshiptracking", lambda: fetch_myshiptracking(client, zones))]
    elif provider == "vtexplorer":
        providers = [("vtexplorer", lambda: fetch_vtexplorer(client))]
    elif provider == "vesselfinder":
        providers = [("vesselfinder", lambda: fetch_vesselfinder(client))]
    elif provider in {"external", "source_url"}:
        providers = [("external", lambda: fetch_external_maritime(client))]
    else:
        raise RuntimeError(f"Unsupported MARITIME_PROVIDER: {provider}")

    for name, fetcher in providers:
        try:
            raw_result = await fetcher()
            warnings: list[str] = []
            if isinstance(raw_result, tuple):
                telemetry = raw_result[0]
                warnings = list(raw_result[1])
            else:
                telemetry = raw_result
            telemetry = dedupe_ships(telemetry)[:MARITIME_LIMIT]
            if not telemetry:
                raise RuntimeError("provider returned no usable rows")
            return telemetry, name, errors + warnings
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{name}: {exc}")

    raise RuntimeError("; ".join(errors) if errors else "No maritime provider configured")


async def run() -> None:
    redis = make_redis_client()
    await wait_for_redis(redis, logger=LOGGER, service_name="maritime-service")

    mock_fleet = create_mock_fleet(MARITIME_MOCK_COUNT)
    zones = parse_myshiptracking_zones(MYSHIPTRACKING_ZONES)

    async with httpx.AsyncClient(timeout=MARITIME_HTTP_TIMEOUT_SECONDS) as client:
        while True:
            telemetry: list[TelemetryObject]
            mode = "live"

            try:
                telemetry, active_provider, provider_issues = await fetch_live_maritime(client, zones)
                layer_status = "degraded" if provider_issues else "ok"
                error_message = "; ".join(provider_issues) if provider_issues else None
                await publish_layer_status(
                    redis,
                    layer="ships",
                    status=layer_status,
                    mode="live",
                    error=error_message,
                )
            except Exception as exc:  # noqa: BLE001
                if not MARITIME_ENABLE_MOCK_FALLBACK:
                    LOGGER.error("Live maritime feed unavailable and mock fallback disabled: %s", exc)
                    await publish_layer_status(
                        redis,
                        layer="ships",
                        status="error",
                        mode="live",
                        error=str(exc),
                    )
                    await asyncio.sleep(MARITIME_UPDATE_SECONDS)
                    continue

                LOGGER.warning("Live maritime feed unavailable, using mock fleet: %s", exc)
                telemetry = tick_mock_fleet(mock_fleet, MARITIME_UPDATE_SECONDS)
                mode = "mock"
                active_provider = "mock-fleet"
                await publish_layer_status(
                    redis,
                    layer="ships",
                    status="degraded",
                    mode="mock",
                    error=str(exc),
                )

            published = 0
            for obj in telemetry:
                if mode == "mock":
                    obj.meta["source"] = "mock"
                await publish_telemetry(redis, obj)
                published += 1

            LOGGER.info("Published %d ship objects (%s via %s)", published, mode, active_provider)
            await asyncio.sleep(MARITIME_UPDATE_SECONDS)


if __name__ == "__main__":
    asyncio.run(run())
