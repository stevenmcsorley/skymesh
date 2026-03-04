from __future__ import annotations

import asyncio
import logging

from redis.asyncio import Redis


async def wait_for_redis(
    redis: Redis,
    *,
    logger: logging.Logger,
    service_name: str,
    max_attempts: int = 0,
    base_delay_seconds: float = 1.0,
    max_delay_seconds: float = 10.0,
) -> None:
    """
    Retry pinging Redis until it becomes reachable.

    max_attempts=0 means retry forever.
    """
    attempts = 0
    while True:
        try:
            await redis.ping()
            logger.info("%s connected to Redis", service_name)
            return
        except Exception as exc:  # noqa: BLE001
            attempts += 1
            if max_attempts > 0 and attempts >= max_attempts:
                raise

            delay = min(max_delay_seconds, base_delay_seconds * (2 ** min(attempts - 1, 4)))
            logger.warning(
                "%s Redis unavailable (%s). Retrying in %.1fs",
                service_name,
                exc,
                delay,
            )
            await asyncio.sleep(delay)
