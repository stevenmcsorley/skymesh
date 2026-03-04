import pytest
from pydantic import ValidationError

from shared.schema import TelemetryObject


def test_heading_normalization_wraps_to_0_359() -> None:
    obj = TelemetryObject(
        id="25544",
        type="satellite",
        lat=10.0,
        lon=20.0,
        altitude=408000,
        velocity=7670,
        heading=725.0,
        timestamp=1767139200,
        meta={},
    )
    assert obj.heading == 5.0


def test_invalid_latitude_raises() -> None:
    with pytest.raises(ValidationError):
        TelemetryObject(
            id="BAD",
            type="ship",
            lat=200,
            lon=20,
            altitude=0,
            velocity=3,
            heading=90,
            timestamp=1767139200,
            meta={},
        )
