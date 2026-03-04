from __future__ import annotations

import asyncio
import csv
import html as html_lib
import json
import logging
import math
import os
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx
import h3
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from redis.asyncio import Redis

from shared.redis_wait import wait_for_redis
from shared.schema import (
    CorrelationAlert,
    FusionCase,
    FusionDisasterContext,
    FusionExplain,
    FusionScoreComponent,
    FusionSourceSignal,
    FusionSatelliteContext,
    LayerStatusMessage,
    TelemetryMessage,
    TelemetryObject,
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
LOGGER = logging.getLogger("skymesh.api")

REDIS_URL = os.getenv("REDIS_URL", "redis://redis:6379/0")
REDIS_TELEMETRY_CHANNEL = os.getenv("REDIS_TELEMETRY_CHANNEL", "telemetry")
REDIS_STATUS_CHANNEL = os.getenv("REDIS_STATUS_CHANNEL", "layer_status")
LAYER_STALE_SECONDS = int(os.getenv("LAYER_STALE_SECONDS", "30"))
DISASTER_REFRESH_SECONDS = int(os.getenv("DISASTER_REFRESH_SECONDS", "300"))
DISASTER_HTTP_TIMEOUT_SECONDS = float(os.getenv("DISASTER_HTTP_TIMEOUT_SECONDS", "15"))
GNSS_REFRESH_SECONDS = int(os.getenv("GNSS_REFRESH_SECONDS", "300"))
GNSS_HTTP_TIMEOUT_SECONDS = float(os.getenv("GNSS_HTTP_TIMEOUT_SECONDS", "20"))
GNSS_LOOKBACK_DAYS = int(os.getenv("GNSS_LOOKBACK_DAYS", "4"))
GNSS_MAX_EVENTS = int(os.getenv("GNSS_MAX_EVENTS", "180"))
GNSS_MAX_CELLS = int(os.getenv("GNSS_MAX_CELLS", "1400"))
STANFORD_GNSS_BASE_URL = os.getenv("STANFORD_GNSS_BASE_URL", "https://waas-nas.stanford.edu/data").rstrip("/")
CAMERA_REFRESH_SECONDS = int(os.getenv("CAMERA_REFRESH_SECONDS", "180"))
CAMERA_HTTP_TIMEOUT_SECONDS = float(os.getenv("CAMERA_HTTP_TIMEOUT_SECONDS", "15"))
CAMERA_FEED_URL = os.getenv("CAMERA_FEED_URL", "").strip()
CAMERA_CSV_PATH = os.getenv("CAMERA_CSV_PATH", "TrafficWebCameras.csv").strip()
CAMERA_MAX_SITES = int(os.getenv("CAMERA_MAX_SITES", "500"))
CAMERA_RESOLVE_IFRAME_LINKS = os.getenv("CAMERA_RESOLVE_IFRAME_LINKS", "true").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
CAMERA_IFRAME_RESOLVE_LIMIT = int(os.getenv("CAMERA_IFRAME_RESOLVE_LIMIT", "200"))
CAMERA_IFRAME_RESOLVE_TIMEOUT_SECONDS = float(os.getenv("CAMERA_IFRAME_RESOLVE_TIMEOUT_SECONDS", "8"))
CAMERA_ENABLE_MOCK_FALLBACK = os.getenv("CAMERA_ENABLE_MOCK_FALLBACK", "true").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
PRIORITY_PUSH_INTERVAL_SECONDS = float(os.getenv("PRIORITY_PUSH_INTERVAL_SECONDS", "0.25"))
PRIORITY_MAX_KEYS_PER_CLIENT = int(os.getenv("PRIORITY_MAX_KEYS_PER_CLIENT", "2"))
PRIORITY_MAX_PROJECTION_SECONDS = int(os.getenv("PRIORITY_MAX_PROJECTION_SECONDS", "300"))
CORRELATION_REFRESH_SECONDS = int(os.getenv("CORRELATION_REFRESH_SECONDS", "5"))
CORRELATION_MAX_ALERTS = int(os.getenv("CORRELATION_MAX_ALERTS", "36"))
CORRELATION_MAX_MILITARY = int(os.getenv("CORRELATION_MAX_MILITARY", "260"))
CORRELATION_MAX_SHIPS = int(os.getenv("CORRELATION_MAX_SHIPS", "1800"))
CORRELATION_MAX_DISTANCE_KM = float(os.getenv("CORRELATION_MAX_DISTANCE_KM", "130"))
CORRELATION_HIGH_DISTANCE_KM = float(os.getenv("CORRELATION_HIGH_DISTANCE_KM", "45"))
CORRELATION_MED_DISTANCE_KM = float(os.getenv("CORRELATION_MED_DISTANCE_KM", "80"))
CORRELATION_STALE_SECONDS = int(os.getenv("CORRELATION_STALE_SECONDS", "120"))
CORRELATION_PREFILTER_DEGREES = float(os.getenv("CORRELATION_PREFILTER_DEGREES", "3.5"))
FUSION_REFRESH_SECONDS = int(os.getenv("FUSION_REFRESH_SECONDS", "5"))
FUSION_MAX_CASES = int(os.getenv("FUSION_MAX_CASES", "24"))
FUSION_DISASTER_MAX_DISTANCE_KM = float(os.getenv("FUSION_DISASTER_MAX_DISTANCE_KM", "450"))
FUSION_SATELLITE_MAX_DISTANCE_KM = float(os.getenv("FUSION_SATELLITE_MAX_DISTANCE_KM", "1200"))
FUSION_SATELLITE_LIMIT_PER_CASE = int(os.getenv("FUSION_SATELLITE_LIMIT_PER_CASE", "3"))

SOURCE_RELIABILITY: dict[str, float] = {
    "airplanes_live": 0.75,
    "adsb_lol": 0.69,
    "opensky": 0.64,
    "myshiptracking": 0.78,
    "vtexplorer": 0.72,
    "vesselfinder": 0.72,
    "external": 0.6,
    "usgs": 0.92,
    "eonet": 0.87,
    "celestrak": 0.9,
    "tle": 0.86,
    "mock": 0.24,
}


LAYER_BY_TYPE = {
    "satellite": "satellites",
    "aircraft": "aircraft",
    "ship": "ships",
}
OBJECT_KEY_PREFIXES = ("satellite:", "aircraft:", "ship:")
IFRAME_SRC_RE = re.compile(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", re.IGNORECASE)
NON_CAMERA_IFRAME_HOST_TOKENS = (
    "googletagmanager.com",
    "google.com/recaptcha",
    "doubleclick.net",
    "cookiebot.com",
)


class RuntimeState:
    def __init__(self) -> None:
        self.redis: Redis | None = None
        self.pubsub: Any = None
        self.tasks: list[asyncio.Task[Any]] = []
        self.broadcast_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=50000)

        self.objects: dict[str, TelemetryObject] = {}
        self.layer_objects: dict[str, set[str]] = {
            "satellites": set(),
            "aircraft": set(),
            "ships": set(),
        }
        self.ws_clients: set[WebSocket] = set()
        self.ws_focus_keys: dict[WebSocket, set[str]] = {}
        self.ws_send_locks: dict[WebSocket, asyncio.Lock] = {}

        self.layer_status: dict[str, dict[str, Any]] = {
            "satellites": {
                "status": "unknown",
                "mode": "unknown",
                "last_update": None,
                "count": 0,
                "error": None,
            },
            "aircraft": {
                "status": "unknown",
                "mode": "unknown",
                "last_update": None,
                "count": 0,
                "error": None,
            },
            "ships": {
                "status": "unknown",
                "mode": "unknown",
                "last_update": None,
                "count": 0,
                "error": None,
            },
        }
        self.disaster_events: list[dict[str, Any]] = []
        self.disaster_last_fetch: int | None = None
        self.disaster_last_error: str | None = None
        self.disaster_lock = asyncio.Lock()
        self.gnss_snapshot: dict[str, Any] = {"date": None, "events": [], "cells": [], "status": {}}
        self.gnss_last_fetch: int | None = None
        self.gnss_last_error: str | None = None
        self.gnss_lock = asyncio.Lock()
        self.camera_sites: list[dict[str, Any]] = []
        self.camera_last_fetch: int | None = None
        self.camera_last_error: str | None = None
        self.camera_lock = asyncio.Lock()

        self.telemetry_revision: int = 0
        self.correlation_alerts: list[CorrelationAlert] = []
        self.correlation_last_compute: int | None = None
        self.correlation_revision: int | None = None
        self.correlation_last_error: str | None = None
        self.correlation_last_stats: dict[str, Any] = {}
        self.correlation_last_broadcast_revision: int | None = None
        self.correlation_lock = asyncio.Lock()

        self.fusion_cases: list[FusionCase] = []
        self.fusion_last_compute: int | None = None
        self.fusion_revision: str | None = None
        self.fusion_last_error: str | None = None
        self.fusion_last_stats: dict[str, Any] = {}
        self.fusion_last_broadcast_revision: str | None = None
        self.fusion_lock = asyncio.Lock()


state = RuntimeState()


def object_key(obj_type: str, obj_id: str) -> str:
    return f"{obj_type}:{obj_id}"


def is_valid_object_key(value: str) -> bool:
    if not value:
        return False
    if ":" not in value:
        return False
    if not value.startswith(OBJECT_KEY_PREFIXES):
        return False
    _, obj_id = value.split(":", 1)
    return bool(obj_id)


def move_with_heading(lat: float, lon: float, heading_deg: float, distance_meters: float) -> tuple[float, float]:
    heading = math.radians(heading_deg)
    d_lat = (distance_meters * math.cos(heading)) / 111_320.0
    lat2 = max(-89.9, min(89.9, lat + d_lat))
    lon_scale = max(0.1, math.cos(math.radians(lat2)))
    d_lon = (distance_meters * math.sin(heading)) / (111_320.0 * lon_scale)
    lon2 = lon + d_lon
    if lon2 > 180.0:
        lon2 -= 360.0
    if lon2 < -180.0:
        lon2 += 360.0
    return lat2, lon2


def project_priority_telemetry(obj: TelemetryObject, now_sec: float) -> TelemetryObject:
    max_projection = 20.0 if obj.type == "satellite" else float(PRIORITY_MAX_PROJECTION_SECONDS)
    age = max(0.0, min(max_projection, now_sec - float(obj.timestamp)))
    if age <= 0.0 or obj.velocity <= 0.0:
        projected_lat = obj.lat
        projected_lon = obj.lon
    else:
        projected_lat, projected_lon = move_with_heading(obj.lat, obj.lon, obj.heading, obj.velocity * age)

    projected_timestamp = max(obj.timestamp, int(now_sec))
    projected_meta = dict(obj.meta)
    projected_meta["priority"] = True
    projected_meta["priority_age_sec"] = round(age, 3)

    return obj.model_copy(
        update={
            "lat": projected_lat,
            "lon": projected_lon,
            "timestamp": projected_timestamp,
            "meta": projected_meta,
        }
    )


def update_client_focus_keys(websocket: WebSocket, payload: Any) -> None:
    if not isinstance(payload, dict):
        return
    if payload.get("channel") != "focus":
        return
    data = payload.get("data")
    if not isinstance(data, dict):
        return

    max_keys = max(0, PRIORITY_MAX_KEYS_PER_CLIENT)
    if max_keys == 0:
        state.ws_focus_keys[websocket] = set()
        return

    ordered_keys: list[str] = []

    selected_key = data.get("selectedKey")
    tracked_key = data.get("trackedKey")
    for candidate in (selected_key, tracked_key):
        if isinstance(candidate, str):
            key = candidate.strip()
            if is_valid_object_key(key) and key not in ordered_keys:
                ordered_keys.append(key)

    raw_keys = data.get("keys")
    if isinstance(raw_keys, list):
        for candidate in raw_keys:
            if not isinstance(candidate, str):
                continue
            key = candidate.strip()
            if is_valid_object_key(key) and key not in ordered_keys:
                ordered_keys.append(key)

    state.ws_focus_keys[websocket] = set(ordered_keys[:max_keys])


def unregister_ws_client(websocket: WebSocket) -> None:
    state.ws_clients.discard(websocket)
    state.ws_focus_keys.pop(websocket, None)
    state.ws_send_locks.pop(websocket, None)


async def safe_send_json(websocket: WebSocket, message: dict[str, Any]) -> bool:
    send_lock = state.ws_send_locks.get(websocket)
    if send_lock is None:
        send_lock = asyncio.Lock()
        state.ws_send_locks[websocket] = send_lock
    try:
        async with send_lock:
            await websocket.send_json(message)
        return True
    except Exception:  # noqa: BLE001
        return False


def apply_staleness(layer_snapshot: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    now = int(time.time())
    result: dict[str, dict[str, Any]] = {}
    for layer, data in layer_snapshot.items():
        item = dict(data)
        last_update = item.get("last_update")
        if isinstance(last_update, int) and now - last_update > LAYER_STALE_SECONDS:
            if item.get("status") not in {"error", "degraded"}:
                item["status"] = "stale"
        result[layer] = item
    return result


async def enqueue_broadcast(message: dict[str, Any]) -> None:
    try:
        state.broadcast_queue.put_nowait(message)
    except asyncio.QueueFull:
        _ = state.broadcast_queue.get_nowait()
        state.broadcast_queue.put_nowait(message)


def update_layer_count(layer: str) -> None:
    state.layer_status[layer]["count"] = len(state.layer_objects[layer])


def parse_iso_to_ts(value: str | None) -> int | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp())
    except ValueError:
        return None


def stanford_asset_url(path: str | None) -> str | None:
    if not path:
        return None
    return urljoin(f"{STANFORD_GNSS_BASE_URL}/", path.lstrip("/"))


def normalize_gnss_event(kind: str, payload_date: str, raw: dict[str, Any]) -> dict[str, Any] | None:
    event_id = str(raw.get("eventId") or "").strip()
    if not event_id:
        return None
    lat = raw.get("latitude")
    lon = raw.get("longitude")
    if lat is None or lon is None:
        return None

    image_path = raw.get("trajectoryImage") or raw.get("beforeDuringAfterImage") or raw.get("trueRegionImage")
    return {
        "id": f"stanford:{kind}:{payload_date}:{event_id}",
        "kind": kind,
        "date": payload_date,
        "lat": float(lat),
        "lon": float(lon),
        "startTime": parse_iso_to_ts(raw.get("startTime")),
        "endTime": parse_iso_to_ts(raw.get("endTime")),
        "affectedFlights": int(raw.get("numFltAffected") or 0),
        "imageUrl": stanford_asset_url(str(image_path)) if image_path else None,
        "videoUrl": stanford_asset_url(str(raw.get("flightTrajectoryVideo"))) if raw.get("flightTrajectoryVideo") else None,
        "source": "stanford",
        "meta": {
            "eventId": event_id,
            "trueRegionImage": stanford_asset_url(str(raw.get("trueRegionImage"))) if raw.get("trueRegionImage") else None,
            "beforeDuringAfterImage": (
                stanford_asset_url(str(raw.get("beforeDuringAfterImage"))) if raw.get("beforeDuringAfterImage") else None
            ),
            "trajectoryImage": stanford_asset_url(str(raw.get("trajectoryImage"))) if raw.get("trajectoryImage") else None,
        },
    }


def h3_boundary_lonlat(h3_index: str) -> list[list[float]] | None:
    try:
        boundary = h3.cell_to_boundary(h3_index)
    except Exception:
        return None

    ring = [[float(lon), float(lat)] for lat, lon in boundary]
    if ring and ring[0] != ring[-1]:
        ring.append(ring[0])
    return ring or None


def severity_score(*, affected: int, seen: int) -> float:
    if seen <= 0:
        return min(1.0, affected / 10.0)
    ratio = affected / max(1, seen)
    density_bonus = min(0.24, seen / 120.0)
    return max(0.02, min(1.0, ratio + density_bonus))


def parse_gnss_heatmap_cells(kind: str, payload: Any) -> list[dict[str, Any]]:
    data = payload.get("data") if isinstance(payload, dict) else None
    if not data:
        return []

    output: list[dict[str, Any]] = []

    if kind == "jamming" and isinstance(data, list):
        for index, item in enumerate(data):
            h3_index = str(item.get("h3Index") or "").strip()
            if not h3_index:
                continue
            boundary = h3_boundary_lonlat(h3_index)
            if not boundary:
                continue
            affected = int(item.get("lowQualityCount") or 0)
            seen = int(item.get("totalAircraftCount") or 0)
            output.append(
                {
                    "id": f"stanford:jamming:{h3_index}:{index}",
                    "kind": kind,
                    "h3Index": h3_index,
                    "severity": severity_score(affected=affected, seen=seen),
                    "affectedFlights": affected,
                    "seenAircraft": seen,
                    "timestamp": parse_iso_to_ts(item.get("timestamp")),
                    "boundary": boundary,
                }
            )
        return output

    if kind == "spoofing" and isinstance(data, dict):
        aggregated: dict[str, dict[str, Any]] = {}
        for event_id, items in data.items():
            if not isinstance(items, list):
                continue
            for item in items:
                h3_index = str(item.get("h3Index") or "").strip()
                if not h3_index:
                    continue
                bucket = aggregated.setdefault(
                    h3_index,
                    {
                        "id": f"stanford:spoofing:{h3_index}:{event_id}",
                        "kind": kind,
                        "h3Index": h3_index,
                        "affectedFlights": 0,
                        "seenAircraft": 0,
                        "timestamp": None,
                    },
                )
                bucket["affectedFlights"] += int(item.get("spoofedFlightCount") or 0)
                bucket["seenAircraft"] += int(item.get("seenAircraftCount") or 0)
        for bucket in aggregated.values():
            boundary = h3_boundary_lonlat(bucket["h3Index"])
            if not boundary:
                continue
            affected = int(bucket["affectedFlights"])
            seen = int(bucket["seenAircraft"])
            output.append(
                {
                    **bucket,
                    "severity": severity_score(affected=affected, seen=seen),
                    "boundary": boundary,
                }
            )

    return output


def normalized_camera_kind(value: Any) -> str:
    raw = str(value or "").strip().lower()
    if any(token in raw for token in ("traffic", "road", "highway", "dot", "freeway", "motorway")):
        return "traffic"
    return "webcam"


def make_mock_camera_sites(now_sec: int | None = None) -> list[dict[str, Any]]:
    if now_sec is None:
        now_sec = int(time.time())

    seeds = [
        ("mock-la-101", "US-101 Hollywood Fwy", 34.1002, -118.3295, "traffic", "mock"),
        ("mock-la-i405", "I-405 Sepulveda Pass", 34.0777, -118.4706, "traffic", "mock"),
        ("mock-sf-bay-bridge", "Bay Bridge East Span", 37.7983, -122.3778, "traffic", "mock"),
        ("mock-seattle-i5", "I-5 Downtown Seattle", 47.6124, -122.3326, "traffic", "mock"),
        ("mock-nyc-times", "Times Square Webcam", 40.7580, -73.9855, "webcam", "mock"),
        ("mock-nyc-fdr", "FDR Drive East 34th", 40.7444, -73.9719, "traffic", "mock"),
        ("mock-boston-i93", "I-93 Zakim Bridge", 42.3680, -71.0604, "traffic", "mock"),
        ("mock-miami-i95", "I-95 Miami Downtown", 25.7830, -80.1995, "traffic", "mock"),
        ("mock-london-a40", "A40 Paddington", 51.5156, -0.1828, "traffic", "mock"),
        ("mock-paris-seine", "Paris Seine River Cam", 48.8584, 2.2945, "webcam", "mock"),
        ("mock-berlin-a100", "A100 Berlin Ring", 52.5012, 13.3416, "traffic", "mock"),
        ("mock-tokyo-shibuya", "Shibuya Crossing Cam", 35.6595, 139.7005, "webcam", "mock"),
        ("mock-singapore-pie", "PIE Bukit Timah", 1.3402, 103.7786, "traffic", "mock"),
        ("mock-dubai-sz", "Sheikh Zayed Rd", 25.2048, 55.2708, "traffic", "mock"),
        ("mock-sydney-harbour", "Sydney Harbour Cam", -33.8523, 151.2108, "webcam", "mock"),
        ("mock-sao-paulo-marginal", "Marginal Pinheiros", -23.5987, -46.6967, "traffic", "mock"),
    ]

    cameras: list[dict[str, Any]] = []
    for index, (cam_id, title, lat, lon, kind, source) in enumerate(seeds):
        cameras.append(
            {
                "id": cam_id,
                "title": title,
                "lat": lat,
                "lon": lon,
                "timestamp": now_sec - ((index % 5) * 15),
                "source": source,
                "status": "ok",
                "kind": kind,
                "streamUrl": None,
                "previewUrl": None,
                "meta": {"seed": True},
            }
        )
    return cameras


def merge_camera_sites(*collections: list[dict[str, Any]]) -> list[dict[str, Any]]:
    output_by_id: dict[str, dict[str, Any]] = {}
    for cameras in collections:
        for item in cameras:
            camera_id = str(item.get("id") or "").strip()
            if not camera_id:
                continue
            existing = output_by_id.get(camera_id)
            if existing is None or int(item.get("timestamp", 0)) >= int(existing.get("timestamp", 0)):
                output_by_id[camera_id] = item
    output = list(output_by_id.values())
    output.sort(key=lambda item: int(item.get("timestamp", 0)), reverse=True)
    return output[: max(0, CAMERA_MAX_SITES)]


def parse_camera_csv_rows(rows: list[dict[str, Any]], now_sec: int | None = None) -> list[dict[str, Any]]:
    if now_sec is None:
        now_sec = int(time.time())

    output_by_id: dict[str, dict[str, Any]] = {}
    for index, row in enumerate(rows):
        normalized: dict[str, Any] = {}
        for key, value in row.items():
            if not isinstance(key, str):
                continue
            normalized[key.strip().lower()] = value

        lat_raw = normalized.get("lat", normalized.get("latitude"))
        lon_raw = normalized.get("long", normalized.get("lon", normalized.get("longitude")))
        try:
            lat = float(lat_raw)
            lon = float(lon_raw)
        except Exception:  # noqa: BLE001
            continue
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue

        camera_id = str(
            normalized.get("camera")
            or normalized.get("id")
            or normalized.get("camera id")
            or normalized.get("camera name")
            or f"csv-camera-{index + 1}"
        ).strip()
        if not camera_id:
            continue

        title = str(normalized.get("camera name") or normalized.get("name") or normalized.get("title") or camera_id).strip()
        if not title:
            title = camera_id

        kind = normalized_camera_kind(
            normalized.get("camera type") or normalized.get("type") or normalized.get("category") or title
        )
        status_raw = str(normalized.get("status") or "ok").strip().lower()
        status = "ok" if status_raw in {"ok", "live", "online", "active", "up"} else status_raw

        stream_url_raw = (
            normalized.get("link")
            or normalized.get("streamurl")
            or normalized.get("stream_url")
            or normalized.get("url")
        )
        stream_url = str(stream_url_raw).strip() if stream_url_raw else None
        if stream_url == "":
            stream_url = None

        timestamp_raw = normalized.get("timestamp") or normalized.get("updated_at") or normalized.get("updated")
        timestamp = now_sec
        if isinstance(timestamp_raw, (int, float)):
            timestamp = int(timestamp_raw)
        elif isinstance(timestamp_raw, str):
            timestamp = parse_iso_to_ts(timestamp_raw) or now_sec

        source = str(normalized.get("source") or "traffic_web_cameras_csv").strip().lower() or "traffic_web_cameras_csv"
        area = str(normalized.get("camera area") or "").strip()
        if area:
            source = f"uk-{area.lower().replace(' ', '_')}"

        meta = {
            "camera": normalized.get("camera"),
            "cameraName": normalized.get("camera name"),
            "cameraType": normalized.get("camera type"),
            "cameraArea": normalized.get("camera area"),
            "easting": normalized.get("easting"),
            "northing": normalized.get("northing"),
        }

        candidate = {
            "id": camera_id,
            "title": title,
            "lat": lat,
            "lon": lon,
            "timestamp": timestamp,
            "source": source,
            "status": status,
            "kind": kind,
            "streamUrl": stream_url,
            "previewUrl": None,
            "meta": meta,
        }
        existing = output_by_id.get(camera_id)
        if existing is None or int(candidate["timestamp"]) >= int(existing["timestamp"]):
            output_by_id[camera_id] = candidate

    output = list(output_by_id.values())
    output.sort(key=lambda item: int(item["timestamp"]), reverse=True)
    return output[: max(0, CAMERA_MAX_SITES)]


def load_camera_sites_from_csv(path: str, now_sec: int | None = None) -> list[dict[str, Any]]:
    csv_path = Path(path)
    if not csv_path.is_file():
        return []
    with csv_path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        rows = [dict(row) for row in reader if isinstance(row, dict)]
    return parse_camera_csv_rows(rows, now_sec=now_sec)


def should_resolve_camera_landing_page(url: str) -> bool:
    if not url:
        return False
    parsed = urlparse(url)
    host = parsed.netloc.lower()
    if not host:
        return False
    if host.endswith("durham.gov.uk") and "/article/" in parsed.path:
        return True
    return False


def extract_iframe_src(html_text: str, page_url: str) -> str | None:
    candidates: list[tuple[int, str]] = []
    for match in IFRAME_SRC_RE.finditer(html_text):
        raw_src = html_lib.unescape(match.group(1).strip())
        if not raw_src:
            continue
        resolved = urljoin(page_url, raw_src)
        parsed = urlparse(resolved)
        if parsed.scheme not in {"http", "https"}:
            continue

        host = parsed.netloc.lower()
        joined = f"{host}{parsed.path}".lower()
        if any(token in joined for token in NON_CAMERA_IFRAME_HOST_TOKENS):
            continue

        score = 0
        if "ussgroup" in host:
            score += 120
        if any(token in joined for token in ("camera", "webcam", "traffic", "dutmc", "stream", "live")):
            score += 25
        if parsed.path.lower().endswith(".html"):
            score += 6
        if host.endswith("durham.gov.uk"):
            score -= 8

        candidates.append((score, resolved))

    if not candidates:
        return None

    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


async def resolve_camera_embed_links(cameras: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    if not CAMERA_RESOLVE_IFRAME_LINKS or not cameras:
        return cameras, 0

    candidates: list[dict[str, Any]] = []
    for camera in cameras[: max(0, CAMERA_IFRAME_RESOLVE_LIMIT)]:
        stream_url = str(camera.get("streamUrl") or "").strip()
        if should_resolve_camera_landing_page(stream_url):
            candidates.append(camera)

    if not candidates:
        return cameras, 0

    resolved_count = 0
    timeout = httpx.Timeout(CAMERA_IFRAME_RESOLVE_TIMEOUT_SECONDS)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        for camera in candidates:
            stream_url = str(camera.get("streamUrl") or "").strip()
            try:
                response = await client.get(
                    stream_url,
                    headers={"User-Agent": "SkyMesh/0.1 camera-resolver"},
                )
                response.raise_for_status()
                iframe_src = extract_iframe_src(response.text, stream_url)
                if iframe_src:
                    meta = dict(camera.get("meta") or {})
                    meta["landingUrl"] = stream_url
                    camera["meta"] = meta
                    camera["streamUrl"] = iframe_src
                    resolved_count += 1
            except Exception:  # noqa: BLE001
                continue

    return cameras, resolved_count


def parse_camera_feed(payload: Any, now_sec: int | None = None) -> list[dict[str, Any]]:
    if now_sec is None:
        now_sec = int(time.time())

    source_hint = "external"
    candidates: list[dict[str, Any]] = []

    if isinstance(payload, list):
        candidates = [item for item in payload if isinstance(item, dict)]
    elif isinstance(payload, dict):
        if isinstance(payload.get("source"), str) and payload.get("source"):
            source_hint = str(payload.get("source")).strip().lower()
        for key in ("cameras", "items", "results", "data", "list", "sites"):
            value = payload.get(key)
            if isinstance(value, list):
                candidates.extend(item for item in value if isinstance(item, dict))
        features = payload.get("features")
        if isinstance(features, list):
            for feature in features:
                if not isinstance(feature, dict):
                    continue
                props = feature.get("properties")
                geometry = feature.get("geometry")
                if not isinstance(props, dict):
                    continue
                if not isinstance(geometry, dict):
                    continue
                coords = geometry.get("coordinates")
                if not (isinstance(coords, list) and len(coords) >= 2):
                    continue
                merged = dict(props)
                merged.setdefault("lon", coords[0])
                merged.setdefault("lat", coords[1])
                candidates.append(merged)
    else:
        return []

    output_by_id: dict[str, dict[str, Any]] = {}
    for index, raw in enumerate(candidates):
        lat_raw = raw.get("lat", raw.get("latitude"))
        lon_raw = raw.get("lon", raw.get("lng", raw.get("longitude")))
        try:
            lat = float(lat_raw)
            lon = float(lon_raw)
        except Exception:  # noqa: BLE001
            continue

        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue

        camera_id = str(
            raw.get("id")
            or raw.get("camera_id")
            or raw.get("cameraId")
            or raw.get("uuid")
            or raw.get("name")
            or f"external-camera-{index}"
        ).strip()
        if not camera_id:
            continue

        title = str(raw.get("title") or raw.get("name") or raw.get("label") or camera_id).strip()
        if not title:
            title = camera_id

        source = str(raw.get("source") or raw.get("provider") or source_hint).strip().lower() or source_hint
        status = str(raw.get("status") or raw.get("state") or "ok").strip().lower() or "ok"
        kind = normalized_camera_kind(raw.get("kind") or raw.get("type") or raw.get("category") or title)

        stream_url_raw = raw.get("streamUrl", raw.get("stream_url", raw.get("url", raw.get("link"))))
        stream_url = str(stream_url_raw).strip() if stream_url_raw else None
        if stream_url == "":
            stream_url = None

        preview_url_raw = raw.get("previewUrl", raw.get("preview_url", raw.get("image", raw.get("snapshot"))))
        preview_url = str(preview_url_raw).strip() if preview_url_raw else None
        if preview_url == "":
            preview_url = None

        timestamp_raw = raw.get("timestamp") or raw.get("updated_at") or raw.get("updated") or raw.get("last_update")
        timestamp = now_sec
        if isinstance(timestamp_raw, (int, float)):
            timestamp = int(timestamp_raw)
        elif isinstance(timestamp_raw, str):
            timestamp = parse_iso_to_ts(timestamp_raw) or now_sec

        existing = output_by_id.get(camera_id)
        candidate = {
            "id": camera_id,
            "title": title,
            "lat": lat,
            "lon": lon,
            "timestamp": timestamp,
            "source": source,
            "status": status,
            "kind": kind,
            "streamUrl": stream_url,
            "previewUrl": preview_url,
            "meta": {},
        }
        if existing is None or int(candidate["timestamp"]) >= int(existing["timestamp"]):
            output_by_id[camera_id] = candidate

    output = list(output_by_id.values())
    output.sort(key=lambda item: int(item["timestamp"]), reverse=True)
    return output[: max(0, CAMERA_MAX_SITES)]


async def refresh_camera_sites() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    now = int(time.time())
    csv_cameras: list[dict[str, Any]] = []
    csv_error: str | None = None
    resolved_embed_count = 0
    if CAMERA_CSV_PATH:
        try:
            csv_cameras = load_camera_sites_from_csv(CAMERA_CSV_PATH, now_sec=now)
            if csv_cameras:
                csv_cameras, resolved_embed_count = await resolve_camera_embed_links(csv_cameras)
        except Exception as exc:  # noqa: BLE001
            csv_error = f"csv load failed: {exc}"

    feed_error: str | None = None
    if CAMERA_FEED_URL:
        try:
            async with httpx.AsyncClient(timeout=CAMERA_HTTP_TIMEOUT_SECONDS) as client:
                response = await client.get(CAMERA_FEED_URL)
                response.raise_for_status()
                payload = response.json()
            feed_cameras = parse_camera_feed(payload, now_sec=now)
            if feed_cameras:
                merged = merge_camera_sites(feed_cameras, csv_cameras) if csv_cameras else feed_cameras
                merged, merged_resolved = await resolve_camera_embed_links(merged)
                source_name = "external+csv" if csv_cameras else "external"
                error_note = csv_error if csv_error else None
                return merged, {
                    "cached": False,
                    "mode": "live",
                    "source": source_name,
                    "feed_url": CAMERA_FEED_URL,
                    "csv_path": CAMERA_CSV_PATH if csv_cameras else None,
                    "count": len(merged),
                    "resolved_iframe_links": max(resolved_embed_count, merged_resolved),
                    "error": error_note,
                }
            if csv_cameras:
                return csv_cameras, {
                    "cached": False,
                    "mode": "live",
                    "source": "csv_fallback",
                    "feed_url": CAMERA_FEED_URL,
                    "csv_path": CAMERA_CSV_PATH,
                    "count": len(csv_cameras),
                    "resolved_iframe_links": resolved_embed_count,
                    "error": "camera feed returned no usable records; using csv fallback",
                }
            if not CAMERA_ENABLE_MOCK_FALLBACK:
                raise ValueError("camera feed returned no usable camera records")
            fallback = make_mock_camera_sites(now_sec=now)
            return fallback, {
                "cached": False,
                "mode": "mock",
                "source": "mock_fallback",
                "feed_url": CAMERA_FEED_URL,
                "csv_path": CAMERA_CSV_PATH if CAMERA_CSV_PATH else None,
                "count": len(fallback),
                "resolved_iframe_links": resolved_embed_count,
                "error": "camera feed returned no usable records; using mock fallback",
            }
        except Exception as exc:  # noqa: BLE001
            feed_error = str(exc)
            if csv_cameras:
                return csv_cameras, {
                    "cached": False,
                    "mode": "live",
                    "source": "csv_fallback",
                    "feed_url": CAMERA_FEED_URL,
                    "csv_path": CAMERA_CSV_PATH,
                    "count": len(csv_cameras),
                    "resolved_iframe_links": resolved_embed_count,
                    "error": f"camera feed failed: {feed_error}",
                }
            if not CAMERA_ENABLE_MOCK_FALLBACK:
                raise
            fallback = make_mock_camera_sites(now_sec=now)
            return fallback, {
                "cached": False,
                "mode": "mock",
                "source": "mock_fallback",
                "feed_url": CAMERA_FEED_URL,
                "csv_path": CAMERA_CSV_PATH if CAMERA_CSV_PATH else None,
                "count": len(fallback),
                "resolved_iframe_links": resolved_embed_count,
                "error": feed_error,
            }

    if csv_cameras:
        return csv_cameras, {
            "cached": False,
            "mode": "live",
            "source": "csv",
            "csv_path": CAMERA_CSV_PATH,
            "count": len(csv_cameras),
            "resolved_iframe_links": resolved_embed_count,
            "error": csv_error,
        }

    cameras = make_mock_camera_sites(now_sec=now)
    fallback_error = csv_error or feed_error
    return cameras, {
        "cached": False,
        "mode": "mock",
        "source": "mock",
        "csv_path": CAMERA_CSV_PATH if CAMERA_CSV_PATH else None,
        "count": len(cameras),
        "resolved_iframe_links": resolved_embed_count,
        "error": fallback_error,
    }


async def get_camera_sites() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    now = int(time.time())
    last_fetch = state.camera_last_fetch
    if last_fetch is not None and now - last_fetch < CAMERA_REFRESH_SECONDS and state.camera_sites:
        return state.camera_sites, {
            "cached": True,
            "last_fetch": last_fetch,
            "error": state.camera_last_error,
            "count": len(state.camera_sites),
        }

    async with state.camera_lock:
        now = int(time.time())
        last_fetch = state.camera_last_fetch
        if last_fetch is not None and now - last_fetch < CAMERA_REFRESH_SECONDS and state.camera_sites:
            return state.camera_sites, {
                "cached": True,
                "last_fetch": last_fetch,
                "error": state.camera_last_error,
                "count": len(state.camera_sites),
            }

        try:
            cameras, status = await refresh_camera_sites()
            state.camera_sites = cameras
            state.camera_last_fetch = now
            state.camera_last_error = None if not status.get("error") else str(status.get("error"))
            return cameras, {
                **status,
                "last_fetch": now,
            }
        except Exception as exc:  # noqa: BLE001
            state.camera_last_error = str(exc)
            if state.camera_sites:
                return state.camera_sites, {
                    "cached": True,
                    "last_fetch": state.camera_last_fetch,
                    "error": state.camera_last_error,
                    "count": len(state.camera_sites),
                }
            raise


def normalized_severity(value: float, max_value: float) -> float:
    if max_value <= 0:
        return 0.5
    return max(0.0, min(1.0, value / max_value))


def is_military_aircraft(obj: TelemetryObject) -> bool:
    if obj.type != "aircraft":
        return False
    value = obj.meta.get("military")
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "t", "yes", "y", "mil", "military"}
    return False


def source_name_from_meta(meta: dict[str, Any]) -> str:
    source = str(meta.get("source", "unknown")).strip().lower()
    return source or "unknown"


def source_reliability(source: str) -> float:
    return SOURCE_RELIABILITY.get(source, 0.56)


def haversine_km(a_lat: float, a_lon: float, b_lat: float, b_lon: float) -> float:
    d_lat = math.radians(b_lat - a_lat)
    d_lon = math.radians(b_lon - a_lon)
    lat1 = math.radians(a_lat)
    lat2 = math.radians(b_lat)

    sin_dlat = math.sin(d_lat / 2)
    sin_dlon = math.sin(d_lon / 2)
    aa = sin_dlat * sin_dlat + math.cos(lat1) * math.cos(lat2) * sin_dlon * sin_dlon
    c = 2 * math.atan2(math.sqrt(aa), math.sqrt(max(0.0, 1 - aa)))
    return 6371.0 * c


def compute_correlation_alerts(
    objects: dict[str, TelemetryObject], now_sec: int | None = None
) -> tuple[list[CorrelationAlert], dict[str, Any]]:
    if now_sec is None:
        now_sec = int(time.time())

    military: list[tuple[str, TelemetryObject]] = []
    ships: list[tuple[str, TelemetryObject]] = []
    for key, obj in objects.items():
        if is_military_aircraft(obj):
            military.append((key, obj))
            continue
        if obj.type == "ship":
            ships.append((key, obj))

    max_military = min(len(military), max(0, CORRELATION_MAX_MILITARY))
    max_ships = min(len(ships), max(0, CORRELATION_MAX_SHIPS))
    candidate_alerts: list[CorrelationAlert] = []
    evaluated_pairs = 0

    for mil_key, mil_obj in military[:max_military]:
        nearest: tuple[str, TelemetryObject, float] | None = None

        for ship_key, ship_obj in ships[:max_ships]:
            if (
                abs(mil_obj.lat - ship_obj.lat) > CORRELATION_PREFILTER_DEGREES
                or abs(mil_obj.lon - ship_obj.lon) > CORRELATION_PREFILTER_DEGREES
            ):
                continue

            evaluated_pairs += 1
            distance_km = haversine_km(mil_obj.lat, mil_obj.lon, ship_obj.lat, ship_obj.lon)
            if nearest is None or distance_km < nearest[2]:
                nearest = (ship_key, ship_obj, distance_km)

        if nearest is None:
            continue

        ship_key, ship_obj, distance_km = nearest
        if distance_km > CORRELATION_MAX_DISTANCE_KM:
            continue

        mil_age_sec = max(0, now_sec - mil_obj.timestamp)
        ship_age_sec = max(0, now_sec - ship_obj.timestamp)
        comms_loss = mil_age_sec > CORRELATION_STALE_SECONDS or ship_age_sec > CORRELATION_STALE_SECONDS

        severity = "low"
        if comms_loss or distance_km <= CORRELATION_HIGH_DISTANCE_KM:
            severity = "high"
        elif distance_km <= CORRELATION_MED_DISTANCE_KM:
            severity = "medium"

        candidate_alerts.append(
            CorrelationAlert(
                id=f"alert:{mil_key}:{ship_key}",
                type="mil_ship_comms_loss" if comms_loss else "mil_ship_proximity",
                severity=severity,
                message=(
                    f"Military aircraft near vessel with stale comms ({round(distance_km)} km)"
                    if comms_loss
                    else f"Military aircraft near vessel ({round(distance_km)} km)"
                ),
                distanceKm=distance_km,
                timestamp=now_sec,
                milKey=mil_key,
                shipKey=ship_key,
                milId=mil_obj.id,
                shipId=ship_obj.id,
                milAgeSec=mil_age_sec,
                shipAgeSec=ship_age_sec,
            )
        )

    severity_rank = {"high": 3, "medium": 2, "low": 1}
    candidate_alerts.sort(key=lambda alert: (-severity_rank[alert.severity], alert.distanceKm))
    alerts = candidate_alerts[: max(0, CORRELATION_MAX_ALERTS)]

    return alerts, {
        "military_aircraft_total": len(military),
        "ship_total": len(ships),
        "military_aircraft_evaluated": max_military,
        "ships_evaluated": max_ships,
        "pairs_evaluated": evaluated_pairs,
        "alerts": len(alerts),
    }


async def get_correlation_alerts() -> tuple[list[CorrelationAlert], dict[str, Any]]:
    now = int(time.time())
    if (
        state.correlation_revision == state.telemetry_revision
        and state.correlation_last_compute is not None
        and now - state.correlation_last_compute < CORRELATION_REFRESH_SECONDS
    ):
        return state.correlation_alerts, {
            "cached": True,
            "last_compute": state.correlation_last_compute,
            "revision": state.correlation_revision,
            "stats": state.correlation_last_stats,
            "error": state.correlation_last_error,
        }

    async with state.correlation_lock:
        now = int(time.time())
        if (
            state.correlation_revision == state.telemetry_revision
            and state.correlation_last_compute is not None
            and now - state.correlation_last_compute < CORRELATION_REFRESH_SECONDS
        ):
            return state.correlation_alerts, {
                "cached": True,
                "last_compute": state.correlation_last_compute,
                "revision": state.correlation_revision,
                "stats": state.correlation_last_stats,
                "error": state.correlation_last_error,
            }

        try:
            alerts, stats = compute_correlation_alerts(state.objects, now_sec=now)
            state.correlation_alerts = alerts
            state.correlation_last_compute = now
            state.correlation_revision = state.telemetry_revision
            state.correlation_last_error = None
            state.correlation_last_stats = stats
            return alerts, {
                "cached": False,
                "last_compute": now,
                "revision": state.correlation_revision,
                "stats": stats,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            state.correlation_last_error = str(exc)
            if state.correlation_last_compute is not None:
                return state.correlation_alerts, {
                    "cached": True,
                    "last_compute": state.correlation_last_compute,
                    "revision": state.correlation_revision,
                    "stats": state.correlation_last_stats,
                    "error": state.correlation_last_error,
                }
            raise


def midpoint_lon(a_lon: float, b_lon: float) -> float:
    delta = ((b_lon - a_lon + 540.0) % 360.0) - 180.0
    mid = a_lon + delta / 2.0
    return ((mid + 540.0) % 360.0) - 180.0


def severity_from_score(score: int) -> str:
    if score >= 80:
        return "high"
    if score >= 55:
        return "medium"
    return "low"


def compute_fusion_cases(
    *,
    objects: dict[str, TelemetryObject],
    correlation_alerts: list[CorrelationAlert],
    disaster_events: list[dict[str, Any]],
    now_sec: int | None = None,
) -> tuple[list[FusionCase], dict[str, Any]]:
    if now_sec is None:
        now_sec = int(time.time())

    satellites = [(key, obj) for key, obj in objects.items() if obj.type == "satellite"]
    disaster_latlon_max_delta = FUSION_DISASTER_MAX_DISTANCE_KM / 111.0 + 1.0
    satellite_latlon_max_delta = FUSION_SATELLITE_MAX_DISTANCE_KM / 111.0 + 1.0

    cases: list[FusionCase] = []
    cases_with_disaster = 0
    cases_with_satellite_context = 0
    used_alerts = correlation_alerts[: max(0, FUSION_MAX_CASES * 2)]
    for alert in used_alerts:
        mil_obj = objects.get(alert.milKey)
        ship_obj = objects.get(alert.shipKey)
        if mil_obj is None or ship_obj is None:
            continue

        center_lat = (mil_obj.lat + ship_obj.lat) / 2.0
        center_lon = midpoint_lon(mil_obj.lon, ship_obj.lon)

        nearest_disaster: FusionDisasterContext | None = None
        for event in disaster_events:
            try:
                event_lat = float(event.get("lat"))
                event_lon = float(event.get("lon"))
            except Exception:  # noqa: BLE001
                continue

            if (
                abs(center_lat - event_lat) > disaster_latlon_max_delta
                or abs(center_lon - event_lon) > disaster_latlon_max_delta
            ):
                continue

            distance_km = haversine_km(center_lat, center_lon, event_lat, event_lon)
            if distance_km > FUSION_DISASTER_MAX_DISTANCE_KM:
                continue
            if nearest_disaster is None or distance_km < nearest_disaster.distanceKm:
                event_id = str(event.get("id") or "").strip()
                category = str(event.get("category") or "").strip()
                title = str(event.get("title") or "").strip()
                if not event_id or not category or not title:
                    continue
                source = str(event.get("source") or "unknown").strip().lower() or "unknown"
                nearest_disaster = FusionDisasterContext(
                    id=event_id,
                    category=category,
                    title=title,
                    distanceKm=distance_km,
                    source=source,
                )

        nearby_satellites: list[FusionSatelliteContext] = []
        for sat_key, sat_obj in satellites:
            if (
                abs(center_lat - sat_obj.lat) > satellite_latlon_max_delta
                or abs(center_lon - sat_obj.lon) > satellite_latlon_max_delta
            ):
                continue
            distance_km = haversine_km(center_lat, center_lon, sat_obj.lat, sat_obj.lon)
            if distance_km > FUSION_SATELLITE_MAX_DISTANCE_KM:
                continue
            nearby_satellites.append(
                FusionSatelliteContext(id=sat_key.split(":", 1)[1], distanceKm=distance_km)
            )

        nearby_satellites.sort(key=lambda sat: sat.distanceKm)
        nearby_satellites = nearby_satellites[: max(0, FUSION_SATELLITE_LIMIT_PER_CASE)]

        signals: list[str] = [alert.type]
        if nearest_disaster is not None:
            signals.append("disaster_proximity")
            cases_with_disaster += 1
        if nearby_satellites:
            signals.append("satellite_overpass")
            cases_with_satellite_context += 1

        mil_source = source_name_from_meta(mil_obj.meta)
        ship_source = source_name_from_meta(ship_obj.meta)
        source_signals = [
            FusionSourceSignal(
                role="mil_aircraft",
                source=mil_source,
                reliability=source_reliability(mil_source),
            ),
            FusionSourceSignal(
                role="ship",
                source=ship_source,
                reliability=source_reliability(ship_source),
            ),
        ]
        if nearest_disaster is not None:
            source_signals.append(
                FusionSourceSignal(
                    role="disaster",
                    source=nearest_disaster.source,
                    reliability=source_reliability(nearest_disaster.source),
                )
            )

        components: list[FusionScoreComponent] = []

        def add_component(key: str, label: str, delta: float, detail: str) -> None:
            components.append(
                FusionScoreComponent(
                    key=key,
                    label=label,
                    points=round(delta * 100, 2),
                    detail=detail,
                )
            )

        base_confidence = 0.35
        confidence = base_confidence
        add_component(
            "base",
            "Baseline Signal Presence",
            base_confidence,
            "Baseline confidence for valid mil-aircraft and ship pairing.",
        )

        if alert.severity == "high":
            severity_bonus = 0.25
        elif alert.severity == "medium":
            severity_bonus = 0.15
        else:
            severity_bonus = 0.08
        confidence += severity_bonus
        add_component(
            "correlation_severity",
            "Correlation Alert Severity",
            severity_bonus,
            f"Correlation alert severity is {alert.severity}.",
        )

        if alert.type == "mil_ship_comms_loss":
            comms_bonus = 0.08
            confidence += comms_bonus
            add_component(
                "comms_loss",
                "Comms-Loss Condition",
                comms_bonus,
                "Stale telemetry detected for military or ship track.",
            )

        if nearest_disaster is not None:
            disaster_presence_bonus = 0.16
            disaster_distance_bonus = max(
                0.0, (FUSION_DISASTER_MAX_DISTANCE_KM - nearest_disaster.distanceKm) / 2000.0
            )
            confidence += disaster_presence_bonus + disaster_distance_bonus
            add_component(
                "disaster_context",
                "Disaster Proximity Context",
                disaster_presence_bonus + disaster_distance_bonus,
                (
                    f"Nearest {nearest_disaster.category} is "
                    f"{round(nearest_disaster.distanceKm)} km away."
                ),
            )

        if nearby_satellites:
            nearest_satellite_distance = nearby_satellites[0].distanceKm
            satellite_bonus = min(0.14, 0.05 * len(nearby_satellites))
            if nearest_satellite_distance <= 500:
                satellite_bonus += 0.03
            confidence += satellite_bonus
            add_component(
                "satellite_context",
                "Satellite Overpass Context",
                satellite_bonus,
                (
                    f"{len(nearby_satellites)} satellites in context; "
                    f"nearest at {round(nearest_satellite_distance)} km."
                ),
            )

        staleness_penalty = min(0.18, (alert.milAgeSec + alert.shipAgeSec) / 4000.0)
        confidence -= staleness_penalty
        add_component(
            "staleness_penalty",
            "Telemetry Staleness Penalty",
            -staleness_penalty,
            f"Mil age {alert.milAgeSec}s + ship age {alert.shipAgeSec}s reduces confidence.",
        )

        aggregate_reliability = sum(signal.reliability for signal in source_signals) / len(source_signals)
        reliability_adjustment = (aggregate_reliability - 0.6) * 0.18
        confidence += reliability_adjustment
        add_component(
            "source_reliability",
            "Source Reliability Adjustment",
            reliability_adjustment,
            f"Aggregate source reliability {aggregate_reliability:.2f}.",
        )

        raw_confidence = confidence
        confidence = max(0.08, min(0.98, confidence))
        if confidence != raw_confidence:
            add_component(
                "normalization_clip",
                "Confidence Clipping",
                confidence - raw_confidence,
                "Confidence normalized into [0.08, 0.98] operational range.",
            )

        score = int(round(confidence * 100))
        severity = severity_from_score(score)
        title = "Multi-signal maritime-air fusion"
        message_parts = [
            f"{alert.milId} ↔ {alert.shipId} ({round(alert.distanceKm)} km)",
            alert.type.replace("_", " "),
        ]
        if nearest_disaster is not None:
            message_parts.append(
                f"near {nearest_disaster.category} ({round(nearest_disaster.distanceKm)} km)"
            )
        if nearby_satellites:
            message_parts.append(f"{len(nearby_satellites)} satellite context")

        cases.append(
            FusionCase(
                id=f"fusion:{alert.id}",
                timestamp=now_sec,
                severity=severity,
                score=score,
                confidence=confidence,
                title=title,
                message=" | ".join(message_parts),
                signals=signals,
                milKey=alert.milKey,
                shipKey=alert.shipKey,
                milId=alert.milId,
                shipId=alert.shipId,
                distanceKm=alert.distanceKm,
                disaster=nearest_disaster,
                satellites=nearby_satellites,
                explain=FusionExplain(
                    baseConfidence=base_confidence,
                    rawConfidence=raw_confidence,
                    normalizedConfidence=confidence,
                    reliabilityAdjustment=reliability_adjustment,
                    stalenessPenalty=staleness_penalty,
                    components=components,
                    sourceSignals=source_signals,
                    thresholds={
                        "correlationHighDistanceKm": float(CORRELATION_HIGH_DISTANCE_KM),
                        "correlationMediumDistanceKm": float(CORRELATION_MED_DISTANCE_KM),
                        "correlationMaxDistanceKm": float(CORRELATION_MAX_DISTANCE_KM),
                        "disasterMaxDistanceKm": float(FUSION_DISASTER_MAX_DISTANCE_KM),
                        "satelliteMaxDistanceKm": float(FUSION_SATELLITE_MAX_DISTANCE_KM),
                    },
                ),
            )
        )

    severity_rank = {"high": 3, "medium": 2, "low": 1}
    cases.sort(key=lambda case: (-case.score, -severity_rank[case.severity], case.distanceKm))
    final_cases = cases[: max(0, FUSION_MAX_CASES)]
    return final_cases, {
        "input_alerts": len(correlation_alerts),
        "used_alerts": len(used_alerts),
        "cases": len(final_cases),
        "disaster_events": len(disaster_events),
        "satellite_pool": len(satellites),
        "cases_with_disaster_context": cases_with_disaster,
        "cases_with_satellite_context": cases_with_satellite_context,
    }


async def get_fusion_cases() -> tuple[list[FusionCase], dict[str, Any]]:
    now = int(time.time())
    target_revision = f"{state.telemetry_revision}:{state.disaster_last_fetch or 0}"
    if (
        state.fusion_revision == target_revision
        and state.fusion_last_compute is not None
        and now - state.fusion_last_compute < FUSION_REFRESH_SECONDS
    ):
        return state.fusion_cases, {
            "cached": True,
            "last_compute": state.fusion_last_compute,
            "revision": state.fusion_revision,
            "stats": state.fusion_last_stats,
            "error": state.fusion_last_error,
        }

    async with state.fusion_lock:
        now = int(time.time())
        target_revision = f"{state.telemetry_revision}:{state.disaster_last_fetch or 0}"
        if (
            state.fusion_revision == target_revision
            and state.fusion_last_compute is not None
            and now - state.fusion_last_compute < FUSION_REFRESH_SECONDS
        ):
            return state.fusion_cases, {
                "cached": True,
                "last_compute": state.fusion_last_compute,
                "revision": state.fusion_revision,
                "stats": state.fusion_last_stats,
                "error": state.fusion_last_error,
            }

        try:
            correlation_alerts, _ = await get_correlation_alerts()
            disaster_events = state.disaster_events
            if not disaster_events:
                try:
                    disaster_events, _ = await get_disaster_events()
                except Exception:  # noqa: BLE001
                    disaster_events = []
            target_revision = f"{state.telemetry_revision}:{state.disaster_last_fetch or 0}"

            cases, stats = compute_fusion_cases(
                objects=state.objects,
                correlation_alerts=correlation_alerts,
                disaster_events=disaster_events,
                now_sec=now,
            )
            state.fusion_cases = cases
            state.fusion_last_compute = now
            state.fusion_revision = target_revision
            state.fusion_last_error = None
            state.fusion_last_stats = stats
            return cases, {
                "cached": False,
                "last_compute": now,
                "revision": state.fusion_revision,
                "stats": stats,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            state.fusion_last_error = str(exc)
            if state.fusion_last_compute is not None:
                return state.fusion_cases, {
                    "cached": True,
                    "last_compute": state.fusion_last_compute,
                    "revision": state.fusion_revision,
                    "stats": state.fusion_last_stats,
                    "error": state.fusion_last_error,
                }
            raise


def correlation_alerts_envelope(
    alerts: list[CorrelationAlert], status: dict[str, Any], *, timestamp: int | None = None
) -> dict[str, Any]:
    if timestamp is None:
        timestamp = int(time.time())
    return {
        "channel": "correlation_alerts",
        "data": {
            "timestamp": timestamp,
            "alerts": [alert.model_dump(mode="json") for alert in alerts],
            "status": status,
        },
    }


def fusion_cases_envelope(
    cases: list[FusionCase], status: dict[str, Any], *, timestamp: int | None = None
) -> dict[str, Any]:
    if timestamp is None:
        timestamp = int(time.time())
    return {
        "channel": "fusion_cases",
        "data": {
            "timestamp": timestamp,
            "cases": [case.model_dump(mode="json") for case in cases],
            "status": status,
        },
    }


async def broadcast_correlation_alerts(*, force: bool = False) -> None:
    alerts, status = await get_correlation_alerts()
    revision = status.get("revision")
    if not force and revision == state.correlation_last_broadcast_revision:
        return

    await enqueue_broadcast(correlation_alerts_envelope(alerts, status))
    if isinstance(revision, int):
        state.correlation_last_broadcast_revision = revision


async def broadcast_fusion_cases(*, force: bool = False) -> None:
    cases, status = await get_fusion_cases()
    revision = status.get("revision")
    if not force and revision == state.fusion_last_broadcast_revision:
        return

    await enqueue_broadcast(fusion_cases_envelope(cases, status))
    if isinstance(revision, str):
        state.fusion_last_broadcast_revision = revision


async def correlation_alert_publisher() -> None:
    interval = max(1, CORRELATION_REFRESH_SECONDS)
    while True:
        try:
            await broadcast_correlation_alerts(force=False)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("Failed to publish correlation alerts: %s", exc)
        await asyncio.sleep(interval)


async def fusion_case_publisher() -> None:
    interval = max(1, FUSION_REFRESH_SECONDS)
    while True:
        try:
            await broadcast_fusion_cases(force=False)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("Failed to publish fusion cases: %s", exc)
        await asyncio.sleep(interval)


async def fetch_usgs_earthquakes(client: httpx.AsyncClient) -> list[dict[str, Any]]:
    response = await client.get("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson")
    response.raise_for_status()
    payload = response.json()

    features = payload.get("features")
    if not isinstance(features, list):
        return []

    output: list[dict[str, Any]] = []
    for feature in features[:500]:
        if not isinstance(feature, dict):
            continue

        properties = feature.get("properties")
        geometry = feature.get("geometry")
        if not isinstance(properties, dict) or not isinstance(geometry, dict):
            continue

        coordinates = geometry.get("coordinates")
        if not isinstance(coordinates, list) or len(coordinates) < 2:
            continue

        try:
            lon = float(coordinates[0])
            lat = float(coordinates[1])
        except Exception:  # noqa: BLE001
            continue

        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue

        mag_raw = properties.get("mag")
        try:
            magnitude = float(mag_raw) if mag_raw is not None else 0.0
        except Exception:  # noqa: BLE001
            magnitude = 0.0

        time_ms = properties.get("time")
        timestamp = int(time.time())
        if isinstance(time_ms, (int, float)):
            timestamp = max(1, int(time_ms / 1000))

        quake_id = str(feature.get("id") or "").strip()
        if not quake_id:
            continue

        output.append(
            {
                "id": f"eq:{quake_id}",
                "category": "earthquake",
                "title": str(properties.get("place") or "Earthquake"),
                "lat": lat,
                "lon": lon,
                "timestamp": timestamp,
                "severity": normalized_severity(max(0.0, magnitude), 8.0),
                "source": "usgs",
                "meta": {
                    "magnitude": magnitude,
                    "url": properties.get("url"),
                    "status": properties.get("status"),
                },
            }
        )

    return output


def classify_eonet_category(categories: list[dict[str, Any]], title: str) -> str | None:
    lower_title = title.lower()
    category_ids = {str(item.get("id") or "").strip().lower() for item in categories}

    if "wildfires" in category_ids:
        return "wildfire"
    if "volcanoes" in category_ids:
        return "volcano"
    if "severe storms" in category_ids:
        if any(word in lower_title for word in ("hurricane", "typhoon", "cyclone", "tropical storm")):
            return "cyclone"
        return "storm"
    if "floods" in category_ids:
        return "flood"
    return None


async def fetch_eonet_events(client: httpx.AsyncClient) -> list[dict[str, Any]]:
    response = await client.get("https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=250")
    response.raise_for_status()
    payload = response.json()

    events = payload.get("events")
    if not isinstance(events, list):
        return []

    output: list[dict[str, Any]] = []
    for event in events:
        if not isinstance(event, dict):
            continue

        event_id = str(event.get("id") or "").strip()
        title = str(event.get("title") or "").strip()
        categories = event.get("categories")
        geometry = event.get("geometry")
        if not event_id or not title or not isinstance(categories, list) or not isinstance(geometry, list):
            continue

        category = classify_eonet_category([item for item in categories if isinstance(item, dict)], title)
        if category is None:
            continue

        latest = geometry[-1] if geometry else None
        if not isinstance(latest, dict):
            continue
        coords = latest.get("coordinates")
        if not isinstance(coords, list) or len(coords) < 2:
            continue

        try:
            lon = float(coords[0])
            lat = float(coords[1])
        except Exception:  # noqa: BLE001
            continue

        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue

        timestamp = parse_iso_to_ts(str(latest.get("date") or "")) or int(time.time())
        severity = 0.55
        if category in {"cyclone", "flood"}:
            severity = 0.72
        elif category in {"wildfire", "volcano"}:
            severity = 0.64

        output.append(
            {
                "id": f"eonet:{event_id}",
                "category": category,
                "title": title,
                "lat": lat,
                "lon": lon,
                "timestamp": timestamp,
                "severity": severity,
                "source": "eonet",
                "meta": {
                    "link": event.get("link"),
                    "categories": categories,
                },
            }
        )

    return output


def dedupe_disaster_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    deduped: dict[str, dict[str, Any]] = {}
    for event in events:
        event_id = str(event.get("id") or "")
        if not event_id:
            continue
        previous = deduped.get(event_id)
        if previous is None or int(event.get("timestamp", 0)) >= int(previous.get("timestamp", 0)):
            deduped[event_id] = event
    return list(deduped.values())


async def fetch_latest_stanford_dataset(
    client: httpx.AsyncClient, kind: str, dataset_name: str
) -> tuple[str, Any] | None:
    now = datetime.now(timezone.utc)
    for day_offset in range(max(1, GNSS_LOOKBACK_DAYS)):
        candidate = now - timedelta(days=day_offset)
        date_path = candidate.strftime("%Y/%m/%d")
        url = f"{STANFORD_GNSS_BASE_URL}/{kind}/{date_path}/{dataset_name}.json"
        response = await client.get(url, follow_redirects=True)
        if response.status_code == 404:
            continue
        response.raise_for_status()
        return candidate.strftime("%Y-%m-%d"), response.json()
    return None


async def refresh_gnss_snapshot() -> tuple[dict[str, Any], dict[str, Any]]:
    async with httpx.AsyncClient(timeout=GNSS_HTTP_TIMEOUT_SECONDS, verify=False) as client:
        tasks = {
            "jamming_events": fetch_latest_stanford_dataset(client, "jamming", "events"),
            "jamming_heatmap": fetch_latest_stanford_dataset(client, "jamming", "heatmap"),
            "spoofing_events": fetch_latest_stanford_dataset(client, "spoofing", "events"),
            "spoofing_heatmap": fetch_latest_stanford_dataset(client, "spoofing", "heatmap"),
        }
        results = await asyncio.gather(*tasks.values(), return_exceptions=True)

    events: list[dict[str, Any]] = []
    cells: list[dict[str, Any]] = []
    available_dates: list[str] = []
    status: dict[str, Any] = {}

    for task_name, result in zip(tasks.keys(), results, strict=False):
        if isinstance(result, Exception):
            status[task_name] = {"status": "error", "error": str(result)}
            continue
        if result is None:
            status[task_name] = {"status": "missing"}
            continue
        payload_date, payload = result
        available_dates.append(payload_date)
        status[task_name] = {"status": "ok", "date": payload_date}
        if task_name.endswith("events"):
            kind = "jamming" if task_name.startswith("jamming") else "spoofing"
            raw_events = payload.get("data") if isinstance(payload, dict) else []
            if isinstance(raw_events, list):
                for item in raw_events:
                    normalized = normalize_gnss_event(kind, payload_date, item)
                    if normalized is not None:
                        events.append(normalized)
        else:
            kind = "jamming" if task_name.startswith("jamming") else "spoofing"
            cells.extend(parse_gnss_heatmap_cells(kind, payload))

    events.sort(
        key=lambda item: (
            int(item.get("affectedFlights") or 0),
            int(item.get("startTime") or 0),
        ),
        reverse=True,
    )
    cells.sort(
        key=lambda item: (
            float(item.get("severity") or 0),
            int(item.get("affectedFlights") or 0),
        ),
        reverse=True,
    )

    snapshot = {
        "date": max(available_dates) if available_dates else None,
        "events": events[:GNSS_MAX_EVENTS],
        "cells": cells[:GNSS_MAX_CELLS],
        "status": status,
    }
    return snapshot, status


async def get_gnss_snapshot() -> tuple[dict[str, Any], dict[str, Any]]:
    now = int(time.time())
    last_fetch = state.gnss_last_fetch
    if last_fetch is not None and now - last_fetch < GNSS_REFRESH_SECONDS and state.gnss_snapshot.get("cells"):
        return state.gnss_snapshot, {"cached": True, "last_fetch": last_fetch, "error": state.gnss_last_error}

    async with state.gnss_lock:
        now = int(time.time())
        last_fetch = state.gnss_last_fetch
        if last_fetch is not None and now - last_fetch < GNSS_REFRESH_SECONDS and state.gnss_snapshot.get("cells"):
            return state.gnss_snapshot, {
                "cached": True,
                "last_fetch": last_fetch,
                "error": state.gnss_last_error,
            }

        try:
            snapshot, source_status = await refresh_gnss_snapshot()
            state.gnss_snapshot = snapshot
            state.gnss_last_fetch = now
            state.gnss_last_error = None
            return snapshot, {
                "cached": False,
                "last_fetch": now,
                "source_status": source_status,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            state.gnss_last_error = str(exc)
            if state.gnss_snapshot.get("cells") or state.gnss_snapshot.get("events"):
                return state.gnss_snapshot, {
                    "cached": True,
                    "last_fetch": state.gnss_last_fetch,
                    "error": state.gnss_last_error,
                }
            raise


async def refresh_disaster_events() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    async with httpx.AsyncClient(timeout=DISASTER_HTTP_TIMEOUT_SECONDS) as client:
        usgs_task = fetch_usgs_earthquakes(client)
        eonet_task = fetch_eonet_events(client)
        results = await asyncio.gather(usgs_task, eonet_task, return_exceptions=True)

    events: list[dict[str, Any]] = []
    source_status: dict[str, Any] = {}

    for source_name, result in (("usgs", results[0]), ("eonet", results[1])):
        if isinstance(result, Exception):
            source_status[source_name] = {"status": "error", "error": str(result)}
            continue
        source_status[source_name] = {"status": "ok", "count": len(result)}
        events.extend(result)

    deduped = dedupe_disaster_events(events)
    deduped.sort(key=lambda item: int(item.get("timestamp", 0)), reverse=True)
    return deduped[:600], source_status


async def get_disaster_events() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    now = int(time.time())
    last_fetch = state.disaster_last_fetch
    if last_fetch is not None and now - last_fetch < DISASTER_REFRESH_SECONDS and state.disaster_events:
        return state.disaster_events, {"cached": True, "last_fetch": last_fetch, "error": state.disaster_last_error}

    async with state.disaster_lock:
        now = int(time.time())
        last_fetch = state.disaster_last_fetch
        if last_fetch is not None and now - last_fetch < DISASTER_REFRESH_SECONDS and state.disaster_events:
            return state.disaster_events, {
                "cached": True,
                "last_fetch": last_fetch,
                "error": state.disaster_last_error,
            }

        try:
            events, source_status = await refresh_disaster_events()
            state.disaster_events = events
            state.disaster_last_fetch = now
            state.disaster_last_error = None
            return events, {
                "cached": False,
                "last_fetch": now,
                "source_status": source_status,
                "error": None,
            }
        except Exception as exc:  # noqa: BLE001
            state.disaster_last_error = str(exc)
            if state.disaster_events:
                return state.disaster_events, {
                    "cached": True,
                    "last_fetch": state.disaster_last_fetch,
                    "error": state.disaster_last_error,
                }
            raise


async def process_telemetry_message(raw_data: str) -> None:
    payload = json.loads(raw_data)
    telemetry = TelemetryObject.model_validate(payload)

    key = object_key(telemetry.type, telemetry.id)
    state.objects[key] = telemetry
    state.telemetry_revision += 1

    layer = LAYER_BY_TYPE[telemetry.type]
    state.layer_objects[layer].add(key)
    update_layer_count(layer)

    source = str(telemetry.meta.get("source", "live")).lower()
    state.layer_status[layer]["mode"] = "mock" if source == "mock" else "live"
    state.layer_status[layer]["status"] = "ok"
    state.layer_status[layer]["last_update"] = telemetry.timestamp
    state.layer_status[layer]["error"] = None

    envelope = TelemetryMessage(channel="telemetry", data=telemetry).model_dump(mode="json")
    await enqueue_broadcast(envelope)


async def process_layer_status_message(raw_data: str) -> None:
    payload = json.loads(raw_data)
    status_message = LayerStatusMessage.model_validate(payload)

    layer_state = state.layer_status[status_message.layer]
    layer_state["status"] = status_message.status
    layer_state["mode"] = status_message.mode
    layer_state["last_update"] = status_message.timestamp
    layer_state["error"] = status_message.error

    await enqueue_broadcast(
        {
            "channel": "layer_status",
            "data": status_message.model_dump(mode="json"),
        }
    )


async def redis_listener() -> None:
    assert state.pubsub is not None
    async for message in state.pubsub.listen():
        if message.get("type") != "message":
            continue

        channel = message.get("channel")
        raw_data = message.get("data")
        if not isinstance(raw_data, str):
            continue

        try:
            if channel == REDIS_TELEMETRY_CHANNEL:
                await process_telemetry_message(raw_data)
            elif channel == REDIS_STATUS_CHANNEL:
                await process_layer_status_message(raw_data)
        except Exception as exc:  # noqa: BLE001
            LOGGER.warning("Failed to process Redis message: %s", exc)


async def websocket_broadcaster() -> None:
    while True:
        message = await state.broadcast_queue.get()
        if not state.ws_clients:
            continue

        dead_clients: list[WebSocket] = []
        for ws in list(state.ws_clients):
            sent = await safe_send_json(ws, message)
            if not sent:
                dead_clients.append(ws)

        for ws in dead_clients:
            unregister_ws_client(ws)


async def priority_stream_publisher() -> None:
    sleep_interval = max(0.08, PRIORITY_PUSH_INTERVAL_SECONDS)
    while True:
        await asyncio.sleep(sleep_interval)
        if not state.ws_focus_keys:
            continue

        now_sec = time.time()
        dead_clients: list[WebSocket] = []
        for ws, focus_keys in list(state.ws_focus_keys.items()):
            if ws not in state.ws_clients:
                dead_clients.append(ws)
                continue
            if not focus_keys:
                continue

            for key in tuple(focus_keys):
                telemetry = state.objects.get(key)
                if telemetry is None:
                    continue
                priority_telemetry = project_priority_telemetry(telemetry, now_sec)
                envelope = TelemetryMessage(channel="telemetry", data=priority_telemetry).model_dump(mode="json")
                envelope["channel"] = "telemetry_priority"
                sent = await safe_send_json(ws, envelope)
                if not sent:
                    dead_clients.append(ws)
                    break

        for ws in dead_clients:
            unregister_ws_client(ws)


@asynccontextmanager
async def lifespan(_: FastAPI):
    state.redis = Redis.from_url(REDIS_URL, decode_responses=True)
    await wait_for_redis(state.redis, logger=LOGGER, service_name="api")

    state.pubsub = state.redis.pubsub(ignore_subscribe_messages=True)
    await state.pubsub.subscribe(REDIS_TELEMETRY_CHANNEL, REDIS_STATUS_CHANNEL)

    state.tasks.append(asyncio.create_task(redis_listener(), name="redis-listener"))
    state.tasks.append(asyncio.create_task(websocket_broadcaster(), name="ws-broadcaster"))
    state.tasks.append(asyncio.create_task(priority_stream_publisher(), name="priority-stream-publisher"))
    state.tasks.append(asyncio.create_task(correlation_alert_publisher(), name="correlation-alert-publisher"))
    state.tasks.append(asyncio.create_task(fusion_case_publisher(), name="fusion-case-publisher"))

    LOGGER.info("SkyMesh API started")
    try:
        yield
    finally:
        for task in state.tasks:
            task.cancel()
        await asyncio.gather(*state.tasks, return_exceptions=True)
        state.tasks.clear()

        if state.pubsub is not None:
            await state.pubsub.unsubscribe(REDIS_TELEMETRY_CHANNEL, REDIS_STATUS_CHANNEL)
            await state.pubsub.close()

        if state.redis is not None:
            await state.redis.close()
        LOGGER.info("SkyMesh API stopped")


app = FastAPI(title="SkyMesh API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in os.getenv("CORS_ALLOW_ORIGINS", "*").split(",")],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, Any]:
    focused_clients = sum(1 for keys in state.ws_focus_keys.values() if keys)
    return {
        "status": "ok",
        "timestamp": int(time.time()),
        "ws_clients": len(state.ws_clients),
        "priority_clients": focused_clients,
        "objects": len(state.objects),
        "layers": apply_staleness(state.layer_status),
    }


@app.get("/layers/status")
async def layers_status() -> dict[str, Any]:
    return apply_staleness(state.layer_status)


@app.get("/objects/{object_id}")
async def get_object(object_id: str) -> dict[str, Any]:
    if ":" in object_id:
        obj = state.objects.get(object_id)
        if obj is None:
            raise HTTPException(status_code=404, detail="Object not found")
        return obj.model_dump(mode="json")

    for obj_type in ("satellite", "aircraft", "ship"):
        key = object_key(obj_type, object_id)
        obj = state.objects.get(key)
        if obj is not None:
            return obj.model_dump(mode="json")

    raise HTTPException(status_code=404, detail="Object not found")


@app.get("/disaster/events")
async def disaster_events() -> dict[str, Any]:
    try:
        events, status = await get_disaster_events()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"Disaster feed unavailable: {exc}") from exc

    return {
        "timestamp": int(time.time()),
        "events": events,
        "status": status,
    }


@app.get("/rf/gnss")
async def rf_gnss() -> dict[str, Any]:
    try:
        snapshot, status = await get_gnss_snapshot()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"GNSS interference feed unavailable: {exc}") from exc

    return {
        "timestamp": int(time.time()),
        **snapshot,
        "status": status,
    }


@app.get("/cameras/list")
async def camera_sites() -> dict[str, Any]:
    try:
        cameras, status = await get_camera_sites()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"Camera feeds unavailable: {exc}") from exc

    return {
        "timestamp": int(time.time()),
        "cameras": cameras,
        "status": status,
    }


@app.get("/correlation/alerts")
async def correlation_alerts() -> dict[str, Any]:
    try:
        alerts, status = await get_correlation_alerts()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"Correlation engine unavailable: {exc}") from exc

    return {
        "timestamp": int(time.time()),
        "alerts": [alert.model_dump(mode="json") for alert in alerts],
        "status": status,
    }


@app.get("/fusion/cases")
async def fusion_cases() -> dict[str, Any]:
    try:
        cases, status = await get_fusion_cases()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"Fusion engine unavailable: {exc}") from exc

    return {
        "timestamp": int(time.time()),
        "cases": [case.model_dump(mode="json") for case in cases],
        "status": status,
    }


@app.websocket("/stream")
async def stream(websocket: WebSocket) -> None:
    await websocket.accept()
    state.ws_clients.add(websocket)
    state.ws_focus_keys[websocket] = set()
    state.ws_send_locks[websocket] = asyncio.Lock()

    connected_sent = await safe_send_json(
        websocket,
        {
            "channel": "system",
            "data": {
                "status": "connected",
                "timestamp": int(time.time()),
            },
        }
    )
    if not connected_sent:
        unregister_ws_client(websocket)
        return
    try:
        alerts, status = await get_correlation_alerts()
        sent = await safe_send_json(websocket, correlation_alerts_envelope(alerts, status))
        if not sent:
            unregister_ws_client(websocket)
            return
    except Exception as exc:  # noqa: BLE001
        LOGGER.warning("Failed to push initial correlation alerts to websocket client: %s", exc)
    try:
        cases, status = await get_fusion_cases()
        sent = await safe_send_json(websocket, fusion_cases_envelope(cases, status))
        if not sent:
            unregister_ws_client(websocket)
            return
    except Exception as exc:  # noqa: BLE001
        LOGGER.warning("Failed to push initial fusion cases to websocket client: %s", exc)

    try:
        while True:
            raw = await websocket.receive_text()
            if not raw:
                continue
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                continue
            update_client_focus_keys(websocket, payload)
    except WebSocketDisconnect:
        pass
    finally:
        unregister_ws_client(websocket)
