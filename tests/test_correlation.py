from typing import Literal

from shared.schema import TelemetryObject

from api.main import compute_correlation_alerts, is_military_aircraft


def make_obj(
    *,
    obj_id: str,
    obj_type: Literal["satellite", "aircraft", "ship"],
    lat: float,
    lon: float,
    timestamp: int,
    military: bool | str | None = None,
) -> TelemetryObject:
    meta: dict[str, object] = {}
    if military is not None:
        meta["military"] = military
    return TelemetryObject(
        id=obj_id,
        type=obj_type,
        lat=lat,
        lon=lon,
        altitude=1000 if obj_type == "aircraft" else 0,
        velocity=220 if obj_type == "aircraft" else 6,
        heading=90,
        timestamp=timestamp,
        meta=meta,
    )


def test_is_military_aircraft_accepts_string_flags() -> None:
    military = make_obj(
        obj_id="M-01",
        obj_type="aircraft",
        lat=0.0,
        lon=0.0,
        timestamp=1_700_000_000,
        military="yes",
    )
    civil = make_obj(
        obj_id="C-01",
        obj_type="aircraft",
        lat=0.0,
        lon=0.0,
        timestamp=1_700_000_000,
        military=False,
    )
    assert is_military_aircraft(military) is True
    assert is_military_aircraft(civil) is False


def test_compute_correlation_alerts_emits_comms_loss_alert() -> None:
    now = 1_700_000_000
    objects = {
        "aircraft:M-01": make_obj(
            obj_id="M-01",
            obj_type="aircraft",
            lat=15.0,
            lon=35.0,
            timestamp=now - 400,
            military=True,
        ),
        "ship:S-01": make_obj(
            obj_id="S-01",
            obj_type="ship",
            lat=15.2,
            lon=35.2,
            timestamp=now - 10,
        ),
    }

    alerts, stats = compute_correlation_alerts(objects, now_sec=now)
    assert len(alerts) == 1
    assert alerts[0].type == "mil_ship_comms_loss"
    assert alerts[0].severity == "high"
    assert alerts[0].milId == "M-01"
    assert alerts[0].shipId == "S-01"
    assert stats["alerts"] == 1
    assert stats["military_aircraft_total"] == 1
    assert stats["ship_total"] == 1


def test_compute_correlation_alerts_ignores_civil_aircraft() -> None:
    now = 1_700_000_100
    objects = {
        "aircraft:C-01": make_obj(
            obj_id="C-01",
            obj_type="aircraft",
            lat=10.0,
            lon=10.0,
            timestamp=now - 5,
            military=False,
        ),
        "ship:S-02": make_obj(
            obj_id="S-02",
            obj_type="ship",
            lat=10.1,
            lon=10.1,
            timestamp=now - 5,
        ),
    }

    alerts, stats = compute_correlation_alerts(objects, now_sec=now)
    assert alerts == []
    assert stats["military_aircraft_total"] == 0
    assert stats["ship_total"] == 1
