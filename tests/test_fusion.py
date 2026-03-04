from typing import Literal

from shared.schema import CorrelationAlert, TelemetryObject

from api.main import compute_fusion_cases


def make_obj(
    *,
    obj_id: str,
    obj_type: Literal["satellite", "aircraft", "ship"],
    lat: float,
    lon: float,
    timestamp: int,
    military: bool | None = None,
) -> TelemetryObject:
    meta: dict[str, object] = {}
    if military is not None:
        meta["military"] = military
    return TelemetryObject(
        id=obj_id,
        type=obj_type,
        lat=lat,
        lon=lon,
        altitude=410000 if obj_type == "satellite" else (1000 if obj_type == "aircraft" else 0),
        velocity=7600 if obj_type == "satellite" else (240 if obj_type == "aircraft" else 8),
        heading=90,
        timestamp=timestamp,
        meta=meta,
    )


def test_compute_fusion_cases_adds_disaster_and_satellite_signals() -> None:
    now = 1_700_000_000
    mil = make_obj(
        obj_id="M-01",
        obj_type="aircraft",
        lat=30.0,
        lon=-20.0,
        timestamp=now - 20,
        military=True,
    )
    ship = make_obj(
        obj_id="S-01",
        obj_type="ship",
        lat=30.2,
        lon=-20.2,
        timestamp=now - 15,
    )
    sat = make_obj(
        obj_id="25544",
        obj_type="satellite",
        lat=30.7,
        lon=-20.4,
        timestamp=now - 5,
    )
    alert = CorrelationAlert(
        id="alert:aircraft:M-01:ship:S-01",
        type="mil_ship_proximity",
        severity="high",
        message="Military aircraft near vessel (30 km)",
        distanceKm=30,
        timestamp=now,
        milKey="aircraft:M-01",
        shipKey="ship:S-01",
        milId="M-01",
        shipId="S-01",
        milAgeSec=20,
        shipAgeSec=15,
    )
    disaster_events = [
        {
            "id": "eonet:EONET_1",
            "category": "wildfire",
            "title": "Test Wildfire",
            "lat": 30.1,
            "lon": -20.1,
            "timestamp": now - 60,
            "severity": 0.65,
            "source": "eonet",
            "meta": {},
        }
    ]

    cases, stats = compute_fusion_cases(
        objects={
            "aircraft:M-01": mil,
            "ship:S-01": ship,
            "satellite:25544": sat,
        },
        correlation_alerts=[alert],
        disaster_events=disaster_events,
        now_sec=now,
    )

    assert len(cases) == 1
    case = cases[0]
    assert "disaster_proximity" in case.signals
    assert "satellite_overpass" in case.signals
    assert case.disaster is not None
    assert len(case.satellites) >= 1
    assert case.score >= 55
    assert case.explain.normalizedConfidence == case.confidence
    assert len(case.explain.components) >= 4
    assert any(component.key == "source_reliability" for component in case.explain.components)
    assert any(signal.role == "mil_aircraft" for signal in case.explain.sourceSignals)
    assert stats["cases"] == 1
