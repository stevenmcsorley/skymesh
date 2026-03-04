from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

TelemetryType = Literal["satellite", "aircraft", "ship"]
LayerName = Literal["satellites", "aircraft", "ships"]
LayerState = Literal["ok", "degraded", "error", "unknown", "stale"]
LayerMode = Literal["live", "mock", "unknown"]
AlertSeverity = Literal["low", "medium", "high"]
CorrelationAlertType = Literal["mil_ship_proximity", "mil_ship_comms_loss"]


class TelemetryObject(BaseModel):
    id: str = Field(min_length=1)
    type: TelemetryType
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    altitude: float
    velocity: float = Field(ge=0.0)
    heading: float = Field(ge=0.0, lt=360.0)
    timestamp: int = Field(gt=0)
    meta: dict[str, Any] = Field(default_factory=dict)

    @field_validator("heading", mode="before")
    @classmethod
    def normalize_heading(cls, value: Any) -> float:
        if value is None:
            return 0.0
        return float(value) % 360.0


class TelemetryMessage(BaseModel):
    channel: Literal["telemetry"]
    data: TelemetryObject


class LayerStatusMessage(BaseModel):
    channel: Literal["layer_status"] = "layer_status"
    layer: LayerName
    status: LayerState
    mode: LayerMode = "unknown"
    timestamp: int = Field(gt=0)
    error: str | None = None


class CorrelationAlert(BaseModel):
    id: str = Field(min_length=1)
    type: CorrelationAlertType
    severity: AlertSeverity
    message: str = Field(min_length=1)
    distanceKm: float = Field(ge=0.0)
    timestamp: int = Field(gt=0)
    milKey: str = Field(min_length=1)
    shipKey: str = Field(min_length=1)
    milId: str = Field(min_length=1)
    shipId: str = Field(min_length=1)
    milAgeSec: int = Field(ge=0)
    shipAgeSec: int = Field(ge=0)


class FusionDisasterContext(BaseModel):
    id: str = Field(min_length=1)
    category: str = Field(min_length=1)
    title: str = Field(min_length=1)
    distanceKm: float = Field(ge=0.0)
    source: str = Field(min_length=1)


class FusionSatelliteContext(BaseModel):
    id: str = Field(min_length=1)
    distanceKm: float = Field(ge=0.0)


class FusionScoreComponent(BaseModel):
    key: str = Field(min_length=1)
    label: str = Field(min_length=1)
    points: float
    detail: str = Field(min_length=1)


class FusionSourceSignal(BaseModel):
    role: str = Field(min_length=1)
    source: str = Field(min_length=1)
    reliability: float = Field(ge=0.0, le=1.0)


class FusionExplain(BaseModel):
    baseConfidence: float = Field(ge=0.0, le=1.0)
    rawConfidence: float = Field(ge=0.0)
    normalizedConfidence: float = Field(ge=0.0, le=1.0)
    reliabilityAdjustment: float
    stalenessPenalty: float = Field(ge=0.0)
    components: list[FusionScoreComponent] = Field(default_factory=list)
    sourceSignals: list[FusionSourceSignal] = Field(default_factory=list)
    thresholds: dict[str, float] = Field(default_factory=dict)


class FusionCase(BaseModel):
    id: str = Field(min_length=1)
    timestamp: int = Field(gt=0)
    severity: AlertSeverity
    score: int = Field(ge=0, le=100)
    confidence: float = Field(ge=0.0, le=1.0)
    title: str = Field(min_length=1)
    message: str = Field(min_length=1)
    signals: list[str] = Field(default_factory=list)
    milKey: str = Field(min_length=1)
    shipKey: str = Field(min_length=1)
    milId: str = Field(min_length=1)
    shipId: str = Field(min_length=1)
    distanceKm: float = Field(ge=0.0)
    disaster: FusionDisasterContext | None = None
    satellites: list[FusionSatelliteContext] = Field(default_factory=list)
    explain: FusionExplain
