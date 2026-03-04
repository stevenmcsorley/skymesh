from __future__ import annotations

import json
import os
import time
from typing import Any

from redis.asyncio import Redis

from shared.schema import LayerName, LayerStatusMessage, LayerState, TelemetryObject

REDIS_URL = os.getenv("REDIS_URL", "redis://redis:6379/0")
REDIS_TELEMETRY_CHANNEL = os.getenv("REDIS_TELEMETRY_CHANNEL", "telemetry")
REDIS_STATUS_CHANNEL = os.getenv("REDIS_STATUS_CHANNEL", "layer_status")


def now_ts() -> int:
    return int(time.time())


def make_redis_client() -> Redis:
    return Redis.from_url(REDIS_URL, decode_responses=True)


async def publish_telemetry(redis: Redis, obj: TelemetryObject | dict[str, Any]) -> None:
    payload = obj.model_dump() if isinstance(obj, TelemetryObject) else obj
    await redis.publish(REDIS_TELEMETRY_CHANNEL, json.dumps(payload))


async def publish_layer_status(
    redis: Redis,
    *,
    layer: LayerName,
    status: LayerState,
    mode: str = "unknown",
    error: str | None = None,
) -> None:
    message = LayerStatusMessage(
        layer=layer,
        status=status,
        mode=mode,
        timestamp=now_ts(),
        error=error,
    )
    await redis.publish(REDIS_STATUS_CHANNEL, message.model_dump_json())
