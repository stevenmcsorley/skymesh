from __future__ import annotations

import asyncio
import logging
import math
import os
import random
from dataclasses import dataclass
from typing import Any

import httpx

from ingestors.common import make_redis_client, now_ts, publish_layer_status, publish_telemetry
from shared.redis_wait import wait_for_redis
from shared.schema import TelemetryObject

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
LOGGER = logging.getLogger("skymesh.ingestors.aircraft")


def env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


AIRCRAFT_PROVIDER = os.getenv("AIRCRAFT_PROVIDER", "airplanes_live").strip().lower()
OPENSKY_URL = os.getenv("OPENSKY_URL", "https://opensky-network.org/api/states/all").strip()
OPENSKY_USERNAME = os.getenv("OPENSKY_USERNAME")
OPENSKY_PASSWORD = os.getenv("OPENSKY_PASSWORD")
AIRPLANES_LIVE_BASE_URL = os.getenv("AIRPLANES_LIVE_BASE_URL", "https://api.airplanes.live/v2").strip()
AIRPLANES_LIVE_ENDPOINT = os.getenv("AIRPLANES_LIVE_ENDPOINT", "/mil").strip()
ADSB_LOL_ENABLE = env_bool("ADSB_LOL_ENABLE", True)
ADSB_LOL_BASE_URL = os.getenv("ADSB_LOL_BASE_URL", "https://api.adsb.lol/v2").strip().rstrip("/")
ADSB_LOL_POINT_GRID = os.getenv(
    "ADSB_LOL_POINT_GRID",
    "40.71,-74.00,250;34.05,-118.25,250;51.50,-0.12,250;48.85,2.35,250;35.68,139.76,250;1.35,103.82,250;25.20,55.27,250;-33.86,151.21,250;19.43,-99.13,250;28.61,77.21,250",
).strip()
ADSB_LOL_POINTS_PER_POLL = max(1, int(os.getenv("ADSB_LOL_POINTS_PER_POLL", "3")))
AIRCRAFT_UPDATE_SECONDS = float(os.getenv("AIRCRAFT_UPDATE_SECONDS", "10"))
AIRCRAFT_LIMIT = int(os.getenv("AIRCRAFT_LIMIT", "1500"))
AIRCRAFT_MOCK_COUNT = int(os.getenv("AIRCRAFT_MOCK_COUNT", "250"))
_adsb_point_cursor = 0


@dataclass(slots=True)
class MockAircraft:
    ident: str
    lat: float
    lon: float
    heading: float
    speed_m_s: float
    altitude_m: float


@dataclass(slots=True)
class AirspacePoint:
    lat: float
    lon: float
    radius_nm: int

    @property
    def name(self) -> str:
        return f"{self.lat:.2f},{self.lon:.2f},{self.radius_nm}"


def wrap_lon(lon: float) -> float:
    if lon > 180:
        return lon - 360
    if lon < -180:
        return lon + 360
    return lon


def move(lat: float, lon: float, heading_deg: float, distance_m: float) -> tuple[float, float]:
    heading = math.radians(heading_deg)
    dlat = (distance_m * math.cos(heading)) / 111_320
    lat2 = max(-89.9, min(89.9, lat + dlat))

    lon_scale = max(0.1, math.cos(math.radians(lat2)))
    dlon = (distance_m * math.sin(heading)) / (111_320 * lon_scale)
    lon2 = wrap_lon(lon + dlon)
    return lat2, lon2


def create_mock_fleet(count: int) -> list[MockAircraft]:
    rng = random.Random(1337)
    fleet: list[MockAircraft] = []
    for idx in range(count):
        fleet.append(
            MockAircraft(
                ident=f"MOCK-{idx:04d}",
                lat=rng.uniform(-65, 75),
                lon=rng.uniform(-180, 180),
                heading=rng.uniform(0, 359),
                speed_m_s=rng.uniform(180, 270),
                altitude_m=rng.uniform(8_000, 12_000),
            )
        )
    return fleet


def tick_mock_fleet(fleet: list[MockAircraft], dt_s: float) -> list[TelemetryObject]:
    rng = random.Random(now_ts())
    output: list[TelemetryObject] = []
    ts = now_ts()

    for aircraft in fleet:
        aircraft.heading = (aircraft.heading + rng.uniform(-2.0, 2.0)) % 360
        distance = aircraft.speed_m_s * dt_s
        aircraft.lat, aircraft.lon = move(aircraft.lat, aircraft.lon, aircraft.heading, distance)

        output.append(
            TelemetryObject(
                id=aircraft.ident,
                type="aircraft",
                lat=aircraft.lat,
                lon=aircraft.lon,
                altitude=aircraft.altitude_m,
                velocity=aircraft.speed_m_s,
                heading=aircraft.heading,
                timestamp=ts,
                meta={"source": "mock", "provider": "mock-fleet", "callsign": aircraft.ident},
            )
        )

    return output


def parse_opensky(payload: dict[str, object], limit: int) -> list[TelemetryObject]:
    rows = payload.get("states")
    if not isinstance(rows, list):
        return []

    output: list[TelemetryObject] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 11:
            continue

        lon = row[5]
        lat = row[6]
        if lon is None or lat is None:
            continue

        callsign = str(row[1] or "").strip()
        icao24 = str(row[0] or "").strip().lower()
        ident = icao24 or callsign
        if not ident:
            continue

        altitude = row[13] if len(row) > 13 and row[13] is not None else row[7]
        velocity = row[9]
        heading = row[10]
        timestamp = row[4] or row[3] or now_ts()

        try:
            output.append(
                TelemetryObject(
                    id=ident,
                    type="aircraft",
                    lat=float(lat),
                    lon=float(lon),
                    altitude=float(altitude or 0.0),
                    velocity=float(velocity or 0.0),
                    heading=float(heading or 0.0),
                    timestamp=int(timestamp),
                    meta={
                        "source": "live",
                        "provider": "opensky",
                        "icao24": icao24,
                        "callsign": callsign,
                        "origin_country": row[2],
                        "on_ground": row[8],
                        "military": False,
                    },
                )
            )
        except Exception:  # noqa: BLE001
            continue

        if len(output) >= limit:
            break

    return output


def parse_airplanes_live(payload: dict[str, Any], limit: int, provider: str) -> list[TelemetryObject]:
    rows = payload.get("ac")
    if not isinstance(rows, list):
        return []

    output: list[TelemetryObject] = []
    now = now_ts()

    for item in rows:
        if not isinstance(item, dict):
            continue

        lat = item.get("lat")
        lon = item.get("lon")
        if lat is None or lon is None:
            continue

        db_flags_raw = item.get("dbFlags", 0)
        try:
            db_flags = int(db_flags_raw)
        except Exception:  # noqa: BLE001
            db_flags = 0
        is_military = bool(db_flags & 1)

        callsign = str(item.get("flight", "") or "").strip()
        icao_hex = str(item.get("hex", "") or "").strip().lower()
        tail_number = str(item.get("r", "") or "").strip()
        ident = icao_hex or tail_number or callsign
        if not ident:
            continue

        alt_raw = item.get("alt_geom")
        if alt_raw is None:
            alt_raw = item.get("alt_baro")

        if isinstance(alt_raw, str):
            if alt_raw.lower() == "ground":
                altitude_m = 0.0
            else:
                try:
                    altitude_m = float(alt_raw) * 0.3048
                except ValueError:
                    altitude_m = 0.0
        else:
            altitude_m = float(alt_raw or 0.0) * 0.3048

        gs_knots = float(item.get("gs") or 0.0)
        velocity_m_s = max(0.0, gs_knots * 0.514444)
        heading = float(
            item.get("track")
            or item.get("true_heading")
            or item.get("mag_heading")
            or 0.0
        )

        seen_seconds = float(item.get("seen") or 0.0)
        timestamp = max(1, int(now - max(0.0, seen_seconds)))

        try:
            output.append(
                TelemetryObject(
                    id=ident,
                    type="aircraft",
                    lat=float(lat),
                    lon=float(lon),
                    altitude=max(0.0, altitude_m),
                    velocity=velocity_m_s,
                    heading=heading,
                    timestamp=timestamp,
                    meta={
                        "source": "live",
                        "provider": provider,
                        "callsign": callsign,
                        "icao24": icao_hex,
                        "tail_number": tail_number,
                        "aircraft_type": item.get("t"),
                        "description": item.get("desc"),
                        "db_flags": db_flags,
                        "military": is_military,
                    },
                )
            )
        except Exception:  # noqa: BLE001
            continue

        if len(output) >= limit:
            break

    return output


async def fetch_opensky(client: httpx.AsyncClient, limit: int) -> list[TelemetryObject]:
    auth = None
    if OPENSKY_USERNAME and OPENSKY_PASSWORD:
        auth = (OPENSKY_USERNAME, OPENSKY_PASSWORD)

    response = await client.get(OPENSKY_URL, auth=auth)
    response.raise_for_status()
    data = response.json()
    return parse_opensky(data, limit)


async def fetch_airplanes_live(client: httpx.AsyncClient, limit: int) -> list[TelemetryObject]:
    endpoint = AIRPLANES_LIVE_ENDPOINT if AIRPLANES_LIVE_ENDPOINT.startswith("/") else f"/{AIRPLANES_LIVE_ENDPOINT}"
    url = f"{AIRPLANES_LIVE_BASE_URL.rstrip('/')}{endpoint}"
    response = await client.get(url)
    response.raise_for_status()
    data = response.json()
    return parse_airplanes_live(data, limit, "airplanes_live")


def parse_airspace_points(raw: str) -> list[AirspacePoint]:
    points: list[AirspacePoint] = []
    for chunk in raw.split(";"):
        text = chunk.strip()
        if not text:
            continue
        parts = [part.strip() for part in text.split(",")]
        if len(parts) != 3:
            LOGGER.warning("Invalid ADSB_LOL_POINT_GRID entry (expected lat,lon,radius): %s", text)
            continue
        try:
            lat = float(parts[0])
            lon = float(parts[1])
            radius_nm = int(float(parts[2]))
        except ValueError:
            LOGGER.warning("Invalid ADSB_LOL_POINT_GRID numeric value: %s", text)
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            LOGGER.warning("Invalid ADSB_LOL_POINT_GRID coordinate: %s", text)
            continue
        if radius_nm <= 0 or radius_nm > 250:
            LOGGER.warning("ADSB_LOL radius out of range (1..250): %s", text)
            continue
        points.append(AirspacePoint(lat=lat, lon=lon, radius_nm=radius_nm))
    return points


def next_airspace_points(points: list[AirspacePoint], per_poll: int) -> list[AirspacePoint]:
    if not points:
        return []

    global _adsb_point_cursor

    selected: list[AirspacePoint] = []
    for offset in range(min(per_poll, len(points))):
        idx = (_adsb_point_cursor + offset) % len(points)
        selected.append(points[idx])

    _adsb_point_cursor = (_adsb_point_cursor + len(selected)) % len(points)
    return selected


async def fetch_adsb_lol_point(
    client: httpx.AsyncClient, point: AirspacePoint, limit: int
) -> list[TelemetryObject]:
    url = f"{ADSB_LOL_BASE_URL}/point/{point.lat}/{point.lon}/{point.radius_nm}"
    response = await client.get(url)
    if response.status_code == 429:
        raise RuntimeError("rate limited")
    response.raise_for_status()

    data = response.json()
    if isinstance(data, dict):
        detail = str(data.get("detail", "")).lower()
        if "rate limit" in detail:
            raise RuntimeError("rate limited")

    telemetry = parse_airplanes_live(data, limit, "adsb_lol")
    for obj in telemetry:
        obj.meta["point"] = point.name
    return telemetry


async def fetch_adsb_lol_civil(
    client: httpx.AsyncClient, points: list[AirspacePoint], limit: int
) -> tuple[list[TelemetryObject], list[str]]:
    if not ADSB_LOL_ENABLE:
        raise RuntimeError("ADSB_LOL_ENABLE is false")
    if not points:
        raise RuntimeError("ADSB_LOL_POINT_GRID has no valid points")

    selected = next_airspace_points(points, ADSB_LOL_POINTS_PER_POLL)
    telemetry: list[TelemetryObject] = []
    warnings: list[str] = []

    for point in selected:
        try:
            tracks = await fetch_adsb_lol_point(client, point, limit)
            telemetry.extend(track for track in tracks if not bool(track.meta.get("military")))
            if len(telemetry) >= limit:
                break
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"point {point.name}: {exc}")

    return dedupe_aircraft(telemetry)[:limit], warnings


def dedupe_aircraft(objects: list[TelemetryObject]) -> list[TelemetryObject]:
    deduped: dict[str, TelemetryObject] = {}
    for obj in objects:
        icao = str(obj.meta.get("icao24", "")).strip().lower()
        key = f"icao:{icao}" if icao else f"id:{obj.id}"
        existing = deduped.get(key)
        if existing is None:
            deduped[key] = obj
            continue

        existing_military = bool(existing.meta.get("military"))
        current_military = bool(obj.meta.get("military"))
        if current_military and not existing_military:
            deduped[key] = obj

    return list(deduped.values())


async def fetch_live_aircraft(client: httpx.AsyncClient, points: list[AirspacePoint]) -> tuple[list[TelemetryObject], list[str]]:
    if AIRCRAFT_PROVIDER == "opensky":
        return await fetch_opensky(client, AIRCRAFT_LIMIT), []

    if AIRCRAFT_PROVIDER != "airplanes_live":
        raise RuntimeError(f"Unsupported AIRCRAFT_PROVIDER: {AIRCRAFT_PROVIDER}")

    errors: list[str] = []
    telemetry: list[TelemetryObject] = []

    try:
        military = await fetch_airplanes_live(client, AIRCRAFT_LIMIT)
        telemetry.extend(military)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"airplanes_live: {exc}")

    civil_limit = max(300, AIRCRAFT_LIMIT // 2)
    try:
        civil_tracks, civil_warnings = await fetch_adsb_lol_civil(client, points, civil_limit)
        telemetry.extend(civil_tracks)
        errors.extend(civil_warnings)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"adsb_lol: {exc}")
        try:
            opensky_tracks = await fetch_opensky(client, civil_limit)
            telemetry.extend(track for track in opensky_tracks if not bool(track.meta.get("military")))
        except Exception as opensky_exc:  # noqa: BLE001
            errors.append(f"opensky: {opensky_exc}")

    return dedupe_aircraft(telemetry), errors


async def run() -> None:
    redis = make_redis_client()
    await wait_for_redis(redis, logger=LOGGER, service_name="aircraft-service")

    mock_fleet = create_mock_fleet(AIRCRAFT_MOCK_COUNT)
    points = parse_airspace_points(ADSB_LOL_POINT_GRID)

    async with httpx.AsyncClient(timeout=20.0) as client:
        while True:
            telemetry: list[TelemetryObject]
            mode = "live"

            try:
                telemetry, non_fatal_errors = await fetch_live_aircraft(client, points)
                if not telemetry:
                    source_error = "; ".join(non_fatal_errors) if non_fatal_errors else "No usable aircraft rows"
                    raise RuntimeError(source_error)

                await publish_layer_status(
                    redis,
                    layer="aircraft",
                    status="degraded" if non_fatal_errors else "ok",
                    mode="live",
                    error="; ".join(non_fatal_errors) if non_fatal_errors else None,
                )
            except Exception as exc:  # noqa: BLE001
                LOGGER.warning("Live aircraft feed unavailable, using mock fleet: %s", exc)
                telemetry = tick_mock_fleet(mock_fleet, AIRCRAFT_UPDATE_SECONDS)
                mode = "mock"
                await publish_layer_status(
                    redis,
                    layer="aircraft",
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

            LOGGER.info("Published %d aircraft objects (%s)", published, mode)
            await asyncio.sleep(AIRCRAFT_UPDATE_SECONDS)


if __name__ == "__main__":
    asyncio.run(run())
