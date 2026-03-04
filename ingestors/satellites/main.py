from __future__ import annotations

import asyncio
import logging
import math
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx
from sgp4.api import Satrec, jday

from ingestors.common import make_redis_client, publish_layer_status, publish_telemetry
from shared.redis_wait import wait_for_redis
from shared.schema import TelemetryObject

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
LOGGER = logging.getLogger("skymesh.ingestors.satellites")

TLE_URL = os.getenv(
    "TLE_URL",
    "https://celestrak.org/NORAD/elements/gp.php?GROUP=active&FORMAT=tle",
)
SATELLITE_LIMIT = int(os.getenv("SATELLITE_LIMIT", "1200"))
SATELLITE_UPDATE_SECONDS = float(os.getenv("SATELLITE_UPDATE_SECONDS", "5"))
TLE_REFRESH_SECONDS = int(os.getenv("TLE_REFRESH_SECONDS", "1800"))

# WGS84 radii in km
WGS84_A = 6378.137
WGS84_B = 6356.752314245
WGS84_E2 = 1 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A)


@dataclass(slots=True)
class SatelliteRecord:
    sat_id: str
    name: str
    satrec: Satrec


def gmst_from_julian_day(jd_ut1: float) -> float:
    """
    Greenwich mean sidereal time in radians for a UT1 Julian day.
    """
    t = (jd_ut1 - 2451545.0) / 36525.0
    gmst_seconds = (
        67310.54841
        + (876600.0 * 3600 + 8640184.812866) * t
        + 0.093104 * t * t
        - 6.2e-6 * t * t * t
    )
    return (gmst_seconds % 86400.0) * (2.0 * math.pi / 86400.0)


def parse_tle_records(tle_text: str, limit: int) -> list[SatelliteRecord]:
    lines = [line.strip() for line in tle_text.splitlines() if line.strip()]
    records: list[SatelliteRecord] = []

    i = 0
    while i < len(lines) - 1 and len(records) < limit:
        if lines[i].startswith("1 ") and lines[i + 1].startswith("2 "):
            line1, line2 = lines[i], lines[i + 1]
            sat_id = line1[2:7].strip()
            name = sat_id
            i += 2
        elif i + 2 < len(lines) and lines[i + 1].startswith("1 ") and lines[i + 2].startswith("2 "):
            name, line1, line2 = lines[i], lines[i + 1], lines[i + 2]
            sat_id = line1[2:7].strip()
            i += 3
        else:
            i += 1
            continue

        satrec = Satrec.twoline2rv(line1, line2)
        records.append(SatelliteRecord(sat_id=sat_id, name=name, satrec=satrec))

    return records


def eci_to_ecef(position_eci_km: tuple[float, float, float], gmst_rad: float) -> tuple[float, float, float]:
    x, y, z = position_eci_km
    cos_gmst = math.cos(gmst_rad)
    sin_gmst = math.sin(gmst_rad)

    x_ecef = x * cos_gmst + y * sin_gmst
    y_ecef = -x * sin_gmst + y * cos_gmst
    return x_ecef, y_ecef, z


def ecef_to_geodetic(ecef_km: tuple[float, float, float]) -> tuple[float, float, float]:
    x, y, z = ecef_km
    lon = math.atan2(y, x)
    p = math.sqrt(x * x + y * y)

    lat = math.atan2(z, p * (1 - WGS84_E2))
    for _ in range(8):
        sin_lat = math.sin(lat)
        n = WGS84_A / math.sqrt(1 - WGS84_E2 * sin_lat * sin_lat)
        alt = p / math.cos(lat) - n
        lat = math.atan2(z, p * (1 - WGS84_E2 * (n / (n + alt))))

    sin_lat = math.sin(lat)
    n = WGS84_A / math.sqrt(1 - WGS84_E2 * sin_lat * sin_lat)
    alt = p / math.cos(lat) - n

    lat_deg = math.degrees(lat)
    lon_deg = (math.degrees(lon) + 540) % 360 - 180
    alt_m = alt * 1000

    return lat_deg, lon_deg, alt_m


def heading_between_points(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    lat1_r = math.radians(lat1)
    lat2_r = math.radians(lat2)
    dlon_r = math.radians(lon2 - lon1)

    y = math.sin(dlon_r) * math.cos(lat2_r)
    x = math.cos(lat1_r) * math.sin(lat2_r) - math.sin(lat1_r) * math.cos(lat2_r) * math.cos(dlon_r)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def propagate_to_telemetry(record: SatelliteRecord, at_time: datetime) -> TelemetryObject | None:
    jd, fr = jday(
        at_time.year,
        at_time.month,
        at_time.day,
        at_time.hour,
        at_time.minute,
        at_time.second + at_time.microsecond * 1e-6,
    )

    error_code, position_eci, velocity_eci = record.satrec.sgp4(jd, fr)
    if error_code != 0:
        return None

    gmst_rad = gmst_from_julian_day(jd + fr)
    ecef = eci_to_ecef(position_eci, gmst_rad)
    lat, lon, altitude_m = ecef_to_geodetic(ecef)

    speed_m_s = math.sqrt(
        velocity_eci[0] ** 2 + velocity_eci[1] ** 2 + velocity_eci[2] ** 2
    ) * 1000.0

    future_time = at_time + timedelta(seconds=10)
    future_jd, future_fr = jday(
        future_time.year,
        future_time.month,
        future_time.day,
        future_time.hour,
        future_time.minute,
        future_time.second + future_time.microsecond * 1e-6,
    )
    future_err, future_position_eci, _ = record.satrec.sgp4(future_jd, future_fr)
    if future_err == 0:
        future_gmst = gmst_from_julian_day(future_jd + future_fr)
        future_ecef = eci_to_ecef(future_position_eci, future_gmst)
        lat2, lon2, _ = ecef_to_geodetic(future_ecef)
        heading = heading_between_points(lat, lon, lat2, lon2)
    else:
        heading = 0.0

    return TelemetryObject(
        id=record.sat_id,
        type="satellite",
        lat=lat,
        lon=lon,
        altitude=max(0.0, altitude_m),
        velocity=max(0.0, speed_m_s),
        heading=heading,
        timestamp=int(at_time.timestamp()),
        meta={"name": record.name, "source": "live", "provider": "celestrak"},
    )


async def fetch_tle(client: httpx.AsyncClient) -> list[SatelliteRecord]:
    response = await client.get(TLE_URL)
    response.raise_for_status()
    return parse_tle_records(response.text, SATELLITE_LIMIT)


async def run() -> None:
    redis = make_redis_client()
    await wait_for_redis(redis, logger=LOGGER, service_name="satellite-service")

    records: list[SatelliteRecord] = []
    next_tle_refresh = 0.0

    async with httpx.AsyncClient(timeout=20.0) as client:
        while True:
            now_epoch = asyncio.get_running_loop().time()

            if now_epoch >= next_tle_refresh or not records:
                try:
                    records = await fetch_tle(client)
                    next_tle_refresh = now_epoch + TLE_REFRESH_SECONDS
                    await publish_layer_status(
                        redis,
                        layer="satellites",
                        status="ok",
                        mode="live",
                    )
                    LOGGER.info("Loaded %d satellite TLE records", len(records))
                except Exception as exc:  # noqa: BLE001
                    await publish_layer_status(
                        redis,
                        layer="satellites",
                        status="error",
                        mode="unknown",
                        error=str(exc),
                    )
                    LOGGER.warning("TLE refresh failed: %s", exc)
                    await asyncio.sleep(10)
                    continue

            now = datetime.now(timezone.utc)
            published = 0
            for record in records:
                obj = propagate_to_telemetry(record, now)
                if obj is None:
                    continue
                await publish_telemetry(redis, obj)
                published += 1

            LOGGER.info("Published %d satellite positions", published)
            await asyncio.sleep(SATELLITE_UPDATE_SECONDS)


if __name__ == "__main__":
    asyncio.run(run())
