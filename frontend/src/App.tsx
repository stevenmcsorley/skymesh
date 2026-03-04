import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { GlobeView, type GlobeHandle } from "./components/GlobeView";
import { TrafficLens } from "./components/TrafficLens";
import type {
  CameraSite,
  CorrelationAlert,
  DisasterEvent,
  FusionCase,
  GnssInterferenceSnapshot,
  LayerStatus,
  MapStyle,
  TelemetryEnvelope,
  TelemetryObject,
  TelemetryType,
} from "./types";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:8080";
const WS_URL = import.meta.env.VITE_WS_URL ?? "ws://localhost:8080/stream";
const GOOGLE_MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? "";

const INITIAL_LAYERS: Record<TelemetryType, boolean> = {
  satellite: true,
  aircraft: false,
  ship: false,
};

const EMPTY_LAYER_STATUS: Record<"satellites" | "aircraft" | "ships", LayerStatus> = {
  satellites: { status: "unknown", mode: "unknown", last_update: null, count: 0, error: null },
  aircraft: { status: "unknown", mode: "unknown", last_update: null, count: 0, error: null },
  ships: { status: "unknown", mode: "unknown", last_update: null, count: 0, error: null },
};

function formatTimestamp(timestamp: number | null): string {
  if (!timestamp) {
    return "-";
  }
  return new Date(timestamp * 1000).toLocaleTimeString();
}

function formatPct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function typeKey(type: TelemetryType, id: string): string {
  return `${type}:${id}`;
}

function parseTelemetryEnvelope(raw: string): TelemetryEnvelope | null {
  try {
    const data = JSON.parse(raw) as TelemetryEnvelope;
    return data;
  } catch {
    return null;
  }
}

function isMilitaryObject(obj: TelemetryObject): boolean {
  if (obj.type !== "aircraft") {
    return false;
  }
  const value = obj.meta.military;
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "military";
  }
  return false;
}

function midpointLon(aLon: number, bLon: number): number {
  const delta = ((bLon - aLon + 540) % 360) - 180;
  const mid = aLon + delta / 2;
  return ((mid + 540) % 360) - 180;
}

type SelectionAnchor = {
  x: number;
  y: number;
  visible: boolean;
};

type SelectOptions = {
  clearFusionSelection?: boolean;
  focus?: boolean;
  track?: boolean;
};

type ObjectTooltipLayout = {
  left: number;
  top: number;
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
  attachX: number;
  attachY: number;
  viewWidth: number;
  viewHeight: number;
};

type AccordionState = {
  telemetry: boolean;
  filters: boolean;
  overlays: boolean;
  display: boolean;
};

type IntelAccordionState = {
  context: boolean;
  parameters: boolean;
  density: boolean;
  alerts: boolean;
  fusion: boolean;
};

type SensorStyle = "normal" | "crt" | "nvg" | "flir" | "noir";

type FusionHistoryPoint = {
  timestamp: number;
  score: number;
  confidence: number;
};

type FocusPreset = {
  id: string;
  label: string;
  lat: number;
  lon: number;
  altitudeMeters: number;
};

type UiIconName =
  | "telemetry"
  | "overlays"
  | "context"
  | "filters"
  | "density"
  | "fusion"
  | "coverage"
  | "satellite"
  | "aircraft"
  | "ship"
  | "military"
  | "civil"
  | "label"
  | "tracks"
  | "orbits"
  | "traffic"
  | "airspace"
  | "weather"
  | "rf"
  | "disaster"
  | "alert"
  | "camera";

function UiIcon({ name }: { name: UiIconName }) {
  const common = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  const cls = `ui-icon ui-icon-${name}`;
  switch (name) {
    case "telemetry":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M3 12h4l2 3 4-8 2 5h6" {...common} />
        </svg>
      );
    case "overlays":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect x="5" y="5" width="10" height="10" rx="2" {...common} />
          <rect x="9" y="9" width="10" height="10" rx="2" {...common} />
        </svg>
      );
    case "context":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <circle cx="12" cy="12" r="8.2" {...common} />
          <circle cx="12" cy="12" r="2.2" {...common} />
        </svg>
      );
    case "filters":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M4 7h16M7 12h10M10 17h4" {...common} />
        </svg>
      );
    case "density":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M6 18V11M12 18V7M18 18V4" {...common} />
        </svg>
      );
    case "fusion":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M7 12a4 4 0 1 1 4 4H7v-4zM17 12a4 4 0 1 0-4 4h4v-4z" {...common} />
        </svg>
      );
    case "satellite":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect x="9" y="8" width="6" height="8" rx="1" {...common} />
          <rect x="3" y="8" width="4" height="8" rx="1" {...common} />
          <rect x="17" y="8" width="4" height="8" rx="1" {...common} />
          <path d="M7 12h2M15 12h2M12 5v3M12 16v3" {...common} />
        </svg>
      );
    case "ship":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M4 13h16l-1.8 4L12 20l-6.2-3L4 13z" {...common} />
          <path d="M8 13V8h8v5M11 8V5h2v3" {...common} />
        </svg>
      );
    case "military":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M12 3l3.7 6 4.3 1.1-3.2 1.8 1.7 5-2.5-.8-3.9-3.2-3.9 3.2-2.5.8 1.7-5-3.2-1.8L8.3 9 12 3z" {...common} />
        </svg>
      );
    case "civil":
    case "aircraft":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M12 3l2.4 6.1 5.2 2.2-1 2-5.1-1 .8 5.1-2.3.9-2-4.8-2 4.8-2.3-.9.8-5.1-5.1 1-1-2 5.2-2.2L12 3z" {...common} />
        </svg>
      );
    case "airspace":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <circle cx="12" cy="12" r="8.2" {...common} />
          <path d="M4 12h16M12 4v16" {...common} />
        </svg>
      );
    case "weather":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M7 16h10a3 3 0 0 0 .2-6 4.5 4.5 0 0 0-8.6-1.3A3.3 3.3 0 0 0 7 16z" {...common} />
        </svg>
      );
    case "rf":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M12 5v14M8 9l-3 3 3 3M16 9l3 3-3 3" {...common} />
        </svg>
      );
    case "disaster":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M6 18l4-8 2 3 2-5 4 10H6zM12 4v3M10 6h4" {...common} />
        </svg>
      );
    case "alert":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M12 3l9 16H3L12 3zM12 10v4M12 17h.01" {...common} />
        </svg>
      );
    case "camera":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect x="4" y="8" width="12" height="8" rx="2" {...common} />
          <circle cx="10" cy="12" r="2.4" {...common} />
          <path d="M16 10l4-2v8l-4-2z" {...common} />
        </svg>
      );
    case "label":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M6 7h8l4 4-8 8-4-4V7zM9 10h.01" {...common} />
        </svg>
      );
    case "tracks":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M4 16c3-8 7-8 10 0 2-4 4-4 6 0" {...common} />
        </svg>
      );
    case "orbits":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <ellipse cx="12" cy="12" rx="8" ry="4.8" {...common} />
          <circle cx="12" cy="12" r="1.6" {...common} />
        </svg>
      );
    case "coverage":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <circle cx="12" cy="12" r="1.6" {...common} />
          <circle cx="12" cy="12" r="4.8" {...common} />
          <circle cx="12" cy="12" r="8.4" {...common} />
        </svg>
      );
    case "traffic":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path d="M7 5h10l-1 7H8L7 5zM9 12v5M15 12v5M9 17h6" {...common} />
        </svg>
      );
  }
}

const SENSOR_STYLE_OPTIONS: Array<{ id: SensorStyle; label: string }> = [
  { id: "crt", label: "CRT" },
  { id: "nvg", label: "NVG" },
  { id: "flir", label: "FLIR" },
  { id: "noir", label: "Noir" },
  { id: "normal", label: "Normal" },
];

const FOCUS_PRESETS: FocusPreset[] = [
  { id: "london", label: "London", lat: 51.5072, lon: -0.1276, altitudeMeters: 45_000 },
  { id: "austin", label: "Austin", lat: 30.2672, lon: -97.7431, altitudeMeters: 38_000 },
  { id: "nyc", label: "New York", lat: 40.7128, lon: -74.006, altitudeMeters: 48_000 },
  { id: "tokyo", label: "Tokyo", lat: 35.6762, lon: 139.6503, altitudeMeters: 50_000 },
  { id: "dubai", label: "Dubai", lat: 25.2048, lon: 55.2708, altitudeMeters: 42_000 },
  { id: "dc", label: "Washington DC", lat: 38.9072, lon: -77.0369, altitudeMeters: 40_000 },
];
const DEFAULT_CONTEXT_PRESET = FOCUS_PRESETS[0];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function highestSeverity(items: Array<{ severity: "low" | "medium" | "high" }>): "low" | "medium" | "high" | null {
  if (items.some((item) => item.severity === "high")) {
    return "high";
  }
  if (items.some((item) => item.severity === "medium")) {
    return "medium";
  }
  if (items.some((item) => item.severity === "low")) {
    return "low";
  }
  return null;
}

function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const toRad = Math.PI / 180;
  const dLat = (bLat - aLat) * toRad;
  const dLon = (bLon - aLon) * toRad;
  const lat1 = aLat * toRad;
  const lat2 = bLat * toRad;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const aa = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  const c = 2 * Math.atan2(Math.sqrt(aa), Math.sqrt(Math.max(0, 1 - aa)));
  return 6371 * c;
}

function bearingDeg(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const toRad = Math.PI / 180;
  const toDeg = 180 / Math.PI;
  const lat1 = aLat * toRad;
  const lat2 = bLat * toRad;
  const dLon = (bLon - aLon) * toRad;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * toDeg + 360) % 360;
}

function closingRateKmMin(a: TelemetryObject, b: TelemetryObject): number {
  const toRad = Math.PI / 180;
  const avgLatRad = ((a.lat + b.lat) * 0.5) * toRad;
  const metersPerLat = 111_320;
  const metersPerLon = Math.max(1, 111_320 * Math.cos(avgLatRad));

  const dx = (b.lon - a.lon) * metersPerLon;
  const dy = (b.lat - a.lat) * metersPerLat;
  const distance = Math.hypot(dx, dy);
  if (distance < 1) {
    return 0;
  }

  const unitX = dx / distance;
  const unitY = dy / distance;
  const aHeadingRad = (a.heading * Math.PI) / 180;
  const bHeadingRad = (b.heading * Math.PI) / 180;
  const ax = Math.sin(aHeadingRad) * a.velocity;
  const ay = Math.cos(aHeadingRad) * a.velocity;
  const bx = Math.sin(bHeadingRad) * b.velocity;
  const by = Math.cos(bHeadingRad) * b.velocity;
  const relativeAlong = (bx - ax) * unitX + (by - ay) * unitY;
  const closingMs = -relativeAlong;
  return (closingMs * 60) / 1000;
}

function formatAge(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return "-";
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  if (seconds < 3600) {
    return `${(seconds / 60).toFixed(1)}m`;
  }
  return `${(seconds / 3600).toFixed(1)}h`;
}

function compassDirection(heading: number): string {
  const labels = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const index = Math.round((((heading % 360) + 360) % 360) / 45) % labels.length;
  return labels[index];
}

function sparklinePoints(series: number[], width: number, height: number): string {
  if (series.length === 0) {
    return "";
  }
  const min = Math.min(...series, 0);
  const max = Math.max(...series, 1);
  const span = Math.max(0.001, max - min);
  const stepX = series.length > 1 ? width / (series.length - 1) : width;
  return series
    .map((value, index) => {
      const x = index * stepX;
      const y = height - ((value - min) / span) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function formatUtcReadout(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function formatStyleLabel(value: string): string {
  return value
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function telemetryDisplayName(object: TelemetryObject): string {
  if (object.type === "satellite") {
    const name = String(object.meta.name ?? "").trim();
    if (name) {
      return name;
    }
  }
  if (object.type === "aircraft") {
    const callsign = String(object.meta.callsign ?? "").trim();
    if (callsign) {
      return callsign;
    }
  }
  if (object.type === "ship") {
    const name = String(object.meta.name ?? "").trim();
    if (name) {
      return name;
    }
  }
  return object.id;
}

export default function App() {
  const globeRef = useRef<GlobeHandle | null>(null);
  const objectStoreRef = useRef<Map<string, TelemetryObject>>(new Map());
  const wsRef = useRef<WebSocket | null>(null);
  const selectedKeyRef = useRef<string | null>(null);
  const trackedKeyRef = useRef<string | null>(null);
  const lastFocusPayloadRef = useRef<string>("");
  const lastCountersUpdateRef = useRef<number>(0);
  const objectCountsRef = useRef<Record<TelemetryType, number>>({
    satellite: 0,
    aircraft: 0,
    ship: 0,
  });
  const militaryCountRef = useRef(0);
  const civilCountRef = useRef(0);

  const [connected, setConnected] = useState(false);
  const [layers, setLayers] = useState(INITIAL_LAYERS);
  const [layerStatus, setLayerStatus] = useState(EMPTY_LAYER_STATUS);
  const [showMilitaryAircraft, setShowMilitaryAircraft] = useState(true);
  const [showCivilAircraft, setShowCivilAircraft] = useState(true);
  const [showLabels, setShowLabels] = useState(false);
  const [showAircraftTracks, setShowAircraftTracks] = useState(true);
  const [showSatelliteOrbits, setShowSatelliteOrbits] = useState(true);
  const [showSatelliteCoverage, setShowSatelliteCoverage] = useState(true);
  const [showSatelliteCoverageBeams, setShowSatelliteCoverageBeams] = useState(true);
  const [showAirspaceLayer, setShowAirspaceLayer] = useState(false);
  const [showWeatherLayer, setShowWeatherLayer] = useState(false);
  const [showRfHeatmap, setShowRfHeatmap] = useState(false);
  const [showDisasterLayer, setShowDisasterLayer] = useState(false);
  const [showCorrelationLayer, setShowCorrelationLayer] = useState(false);
  const [showCameraLayer, setShowCameraLayer] = useState(false);
  const [showFusionCases, setShowFusionCases] = useState(true);
  const [satelliteDensity, setSatelliteDensity] = useState(0.95);
  const [aircraftDensity, setAircraftDensity] = useState(0.9);
  const [shipDensity, setShipDensity] = useState(1);
  const [satelliteCoverageDensity, setSatelliteCoverageDensity] = useState(1);
  const [satelliteCoverageScale, setSatelliteCoverageScale] = useState(1);
  const [trafficDensity, setTrafficDensity] = useState(1.3);
  const [mapStyle] = useState<MapStyle>("google_3d");
  const [sensorStyle, setSensorStyle] = useState<SensorStyle>("crt");
  const [layerAccordions, setLayerAccordions] = useState<AccordionState>({
    telemetry: true,
    filters: false,
    overlays: false,
    display: false,
  });
  const [intelAccordions, setIntelAccordions] = useState<IntelAccordionState>({
    context: true,
    parameters: true,
    density: true,
    alerts: false,
    fusion: false,
  });

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [trackedKey, setTrackedKey] = useState<string | null>(null);
  const [selectedObject, setSelectedObject] = useState<TelemetryObject | null>(null);
  const [selectionAnchor, setSelectionAnchor] = useState<SelectionAnchor>({ x: 0, y: 0, visible: false });
  const [selectedDisasterId, setSelectedDisasterId] = useState<string | null>(null);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);
  const [selectedFusionCaseId, setSelectedFusionCaseId] = useState<string | null>(null);
  const [selectedCorrelationAlertId, setSelectedCorrelationAlertId] = useState<string | null>(null);

  const [counts, setCounts] = useState<Record<TelemetryType, number>>({
    satellite: 0,
    aircraft: 0,
    ship: 0,
  });
  const [militaryAircraftCount, setMilitaryAircraftCount] = useState(0);
  const [civilAircraftCount, setCivilAircraftCount] = useState(0);
  const [dataRevision, setDataRevision] = useState(0);
  const [disasterEvents, setDisasterEvents] = useState<DisasterEvent[]>([]);
  const [disasterLastUpdate, setDisasterLastUpdate] = useState<number | null>(null);
  const [gnssSnapshot, setGnssSnapshot] = useState<GnssInterferenceSnapshot>({
    date: null,
    events: [],
    cells: [],
    status: {},
  });
  const [gnssLastUpdate, setGnssLastUpdate] = useState<number | null>(null);
  const [cameraSites, setCameraSites] = useState<CameraSite[]>([]);
  const [cameraLastUpdate, setCameraLastUpdate] = useState<number | null>(null);
  const [cameraMode, setCameraMode] = useState<string>("unknown");
  const [correlationAlerts, setCorrelationAlerts] = useState<CorrelationAlert[]>([]);
  const [fusionCases, setFusionCases] = useState<FusionCase[]>([]);
  const [fusionHistory, setFusionHistory] = useState<Record<string, FusionHistoryPoint[]>>({});
  const [hudNow, setHudNow] = useState(() => Date.now());
  const [showTrafficLens, setShowTrafficLens] = useState(false);
  const [trafficLensCenter, setTrafficLensCenter] = useState<{
    lat: number;
    lon: number;
    label: string;
    radiusKm: number;
  } | null>({
    lat: DEFAULT_CONTEXT_PRESET.lat,
    lon: DEFAULT_CONTEXT_PRESET.lon,
    label: DEFAULT_CONTEXT_PRESET.label,
    radiusKm: 90,
  });

  selectedKeyRef.current = selectedKey;
  trackedKeyRef.current = trackedKey;

  const sendFocusSubscription = () => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const payload = {
      channel: "focus",
      data: {
        selectedKey: selectedKeyRef.current,
        trackedKey: trackedKeyRef.current,
      },
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastFocusPayloadRef.current) {
      return;
    }

    try {
      socket.send(serialized);
      lastFocusPayloadRef.current = serialized;
    } catch {
      // Ignore transient socket write errors; connection lifecycle handlers will recover.
    }
  };

  useEffect(() => {
    const pullLayerStatus = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/layers/status`);
        if (!response.ok) {
          return;
        }
        const data = (await response.json()) as Record<"satellites" | "aircraft" | "ships", LayerStatus>;
        setLayerStatus(data);
      } catch {
        // Ignore transient API failures.
      }
    };

    pullLayerStatus();
    const intervalId = window.setInterval(pullLayerStatus, 5000);
    return () => window.clearInterval(intervalId);
  }, []);

  useEffect(() => {
    const intervalId = window.setInterval(() => setHudNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const pullDisasterEvents = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/disaster/events`);
        if (!response.ok) {
          return;
        }
        const payload = (await response.json()) as { events?: DisasterEvent[] };
        if (cancelled || !Array.isArray(payload.events)) {
          return;
        }
        setDisasterEvents(payload.events);
        setDisasterLastUpdate(Math.floor(Date.now() / 1000));
      } catch {
        // Keep last known disaster snapshot when the source is temporarily unavailable.
      }
    };

    pullDisasterEvents();
    const intervalId = window.setInterval(pullDisasterEvents, 180_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const pullGnssSnapshot = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/rf/gnss`);
        if (!response.ok) {
          return;
        }
        const payload = (await response.json()) as GnssInterferenceSnapshot & { timestamp?: number };
        if (cancelled) {
          return;
        }
        setGnssSnapshot({
          date: payload.date ?? null,
          events: Array.isArray(payload.events) ? payload.events : [],
          cells: Array.isArray(payload.cells) ? payload.cells : [],
          status: typeof payload.status === "object" && payload.status ? payload.status : {},
        });
        setGnssLastUpdate(typeof payload.timestamp === "number" ? payload.timestamp : Math.floor(Date.now() / 1000));
      } catch {
        // Keep last known GNSS snapshot when source is temporarily unavailable.
      }
    };

    pullGnssSnapshot();
    const intervalId = window.setInterval(pullGnssSnapshot, 300_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const pullCameraSites = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/cameras/list`);
        if (!response.ok) {
          return;
        }
        const payload = (await response.json()) as {
          timestamp?: number;
          cameras?: CameraSite[];
          status?: { mode?: string };
        };
        if (cancelled || !Array.isArray(payload.cameras)) {
          return;
        }
        setCameraSites(payload.cameras);
        setCameraLastUpdate(typeof payload.timestamp === "number" ? payload.timestamp : Math.floor(Date.now() / 1000));
        setCameraMode(typeof payload.status?.mode === "string" ? payload.status.mode : "unknown");
      } catch {
        // Keep last known camera snapshot when source is temporarily unavailable.
      }
    };

    pullCameraSites();
    const intervalId = window.setInterval(pullCameraSites, 180_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const socket = new WebSocket(WS_URL);
    wsRef.current = socket;
    lastFocusPayloadRef.current = "";

    socket.onopen = () => {
      if (cancelled) {
        socket.close();
        return;
      }
      setConnected(true);
      sendFocusSubscription();
    };

    socket.onerror = () => {
      if (cancelled) {
        return;
      }
      setConnected(false);
    };

    socket.onclose = () => {
      if (cancelled) {
        return;
      }
      setConnected(false);
      if (wsRef.current === socket) {
        wsRef.current = null;
      }
    };

    socket.onmessage = (event) => {
      if (cancelled) {
        return;
      }
      const message = parseTelemetryEnvelope(event.data);
      if (!message) {
        return;
      }

      if (message.channel === "telemetry" || message.channel === "telemetry_priority") {
        const isPriorityMessage = message.channel === "telemetry_priority";
        const obj = message.data as TelemetryObject;
        const key = typeKey(obj.type, obj.id);
        const previous = objectStoreRef.current.get(key);
        objectStoreRef.current.set(key, obj);
        globeRef.current?.upsertObject(obj);

        if (!previous && !isPriorityMessage) {
          objectCountsRef.current[obj.type] += 1;
          if (obj.type === "aircraft") {
            if (isMilitaryObject(obj)) {
              militaryCountRef.current += 1;
            } else {
              civilCountRef.current += 1;
            }
          }
        } else if (!isPriorityMessage && obj.type === "aircraft" && previous) {
          const previousMilitary = isMilitaryObject(previous);
          const nextMilitary = isMilitaryObject(obj);
          if (previousMilitary !== nextMilitary) {
            if (nextMilitary) {
              militaryCountRef.current += 1;
              civilCountRef.current = Math.max(0, civilCountRef.current - 1);
            } else {
              civilCountRef.current += 1;
              militaryCountRef.current = Math.max(0, militaryCountRef.current - 1);
            }
          }
        }

        if (selectedKeyRef.current === key) {
          setSelectedObject(obj);
        }

        if (!isPriorityMessage) {
          const now = Date.now();
          if (now - lastCountersUpdateRef.current > 500) {
            setCounts({ ...objectCountsRef.current });
            setMilitaryAircraftCount(militaryCountRef.current);
            setCivilAircraftCount(civilCountRef.current);
            setDataRevision((value) => value + 1);
            lastCountersUpdateRef.current = now;
          }
        }
      }

      if (message.channel === "layer_status") {
        const payload = message.data as {
          layer: "satellites" | "aircraft" | "ships";
          status: string;
          mode: string;
          timestamp: number;
          error?: string;
        };

        setLayerStatus((previous) => ({
          ...previous,
          [payload.layer]: {
            ...previous[payload.layer],
            status: payload.status,
            mode: payload.mode,
            last_update: payload.timestamp,
            error: payload.error ?? null,
          },
        }));
      }

      if (message.channel === "correlation_alerts") {
        const payload = message.data as { alerts?: CorrelationAlert[] };
        if (Array.isArray(payload.alerts)) {
          setCorrelationAlerts(payload.alerts);
        }
      }

      if (message.channel === "fusion_cases") {
        const payload = message.data as { timestamp?: number; cases?: FusionCase[] };
        if (Array.isArray(payload.cases)) {
          const cases = payload.cases;
          setFusionCases(cases);
          const fallbackTimestamp = typeof payload.timestamp === "number"
            ? payload.timestamp
            : Math.floor(Date.now() / 1000);
          setFusionHistory((previous) => {
            const next: Record<string, FusionHistoryPoint[]> = {};
            for (const fusionCase of cases) {
              const priorSeries = previous[fusionCase.id] ?? [];
              const pointTimestamp = Number.isFinite(fusionCase.timestamp) ? fusionCase.timestamp : fallbackTimestamp;
              const point: FusionHistoryPoint = {
                timestamp: pointTimestamp,
                score: fusionCase.score,
                confidence: fusionCase.confidence,
              };
              const last = priorSeries[priorSeries.length - 1];
              let series = priorSeries;
              if (!last) {
                series = [point];
              } else if (last.timestamp === point.timestamp) {
                series = [...priorSeries.slice(0, -1), point];
              } else if (
                last.score !== point.score
                || Math.abs(last.confidence - point.confidence) > 0.0005
                || point.timestamp - last.timestamp >= 20
              ) {
                series = [...priorSeries, point];
              }
              if (series.length > 36) {
                series = series.slice(series.length - 36);
              }
              next[fusionCase.id] = series;
            }
            return next;
          });
        }
      }
    };

    return () => {
      cancelled = true;
      if (wsRef.current === socket) {
        wsRef.current = null;
      }
      if (socket.readyState === WebSocket.OPEN) {
        socket.close();
      }
    };
  }, []);

  useEffect(() => {
    sendFocusSubscription();
  }, [selectedKey, trackedKey]);

  const selectedSummary = useMemo(() => {
    if (!selectedObject) {
      return null;
    }

    return {
      displayName: telemetryDisplayName(selectedObject),
      id: selectedObject.id,
      type: selectedObject.type,
      altitudeKm: (selectedObject.altitude / 1000).toFixed(1),
      velocity: selectedObject.velocity.toFixed(1),
      heading: selectedObject.heading.toFixed(1),
      lat: selectedObject.lat.toFixed(3),
      lon: selectedObject.lon.toFixed(3),
      timestamp: formatTimestamp(selectedObject.timestamp),
      source: String(selectedObject.meta.source ?? "unknown"),
      military: selectedObject.type === "aircraft" ? isMilitaryObject(selectedObject) : null,
      callsign: String(selectedObject.meta.callsign ?? "").trim() || null,
    };
  }, [selectedObject]);

  const selectedDisasterSummary = useMemo(() => {
    if (!selectedDisasterId) {
      return null;
    }
    const event = disasterEvents.find((item) => item.id === selectedDisasterId);
    if (!event) {
      return null;
    }
    return {
      id: event.id,
      title: event.title,
      category: event.category,
      severity: event.severity.toFixed(2),
      lat: event.lat.toFixed(3),
      lon: event.lon.toFixed(3),
      timestamp: formatTimestamp(event.timestamp),
      source: event.source,
    };
  }, [disasterEvents, selectedDisasterId]);

  const selectedCameraSummary = useMemo(() => {
    if (!selectedCameraId) {
      return null;
    }
    const camera = cameraSites.find((item) => item.id === selectedCameraId);
    if (!camera) {
      return null;
    }
    return {
      id: camera.id,
      title: camera.title,
      kind: camera.kind,
      status: camera.status,
      lat: camera.lat.toFixed(3),
      lon: camera.lon.toFixed(3),
      timestamp: formatTimestamp(camera.timestamp),
      source: camera.source,
      streamUrl: camera.streamUrl,
      previewUrl: camera.previewUrl,
    };
  }, [cameraSites, selectedCameraId]);
  const selectedCameraHasLiveView = useMemo(
    () => Boolean(selectedCameraSummary?.streamUrl || selectedCameraSummary?.previewUrl),
    [selectedCameraSummary]
  );

  const selectedFusionCase = useMemo(
    () => fusionCases.find((fusionCase) => fusionCase.id === selectedFusionCaseId) ?? null,
    [fusionCases, selectedFusionCaseId]
  );
  const selectedCorrelationAlert = useMemo(
    () => correlationAlerts.find((alert) => alert.id === selectedCorrelationAlertId) ?? null,
    [correlationAlerts, selectedCorrelationAlertId]
  );

  const selectedFusionLinkedAlert = useMemo(() => {
    if (!selectedFusionCase) {
      return null;
    }
    return (
      correlationAlerts.find(
        (alert) => alert.milKey === selectedFusionCase.milKey && alert.shipKey === selectedFusionCase.shipKey
      ) ?? null
    );
  }, [selectedFusionCase, correlationAlerts]);

  const selectedFusionObjects = useMemo(() => {
    if (!selectedFusionCase) {
      return null;
    }
    const mil = objectStoreRef.current.get(selectedFusionCase.milKey) ?? null;
    const ship = objectStoreRef.current.get(selectedFusionCase.shipKey) ?? null;
    return { mil, ship };
  }, [selectedFusionCase, dataRevision]);

  const selectedAlertObjects = useMemo(() => {
    if (!selectedCorrelationAlert) {
      return null;
    }
    const mil = objectStoreRef.current.get(selectedCorrelationAlert.milKey) ?? null;
    const ship = objectStoreRef.current.get(selectedCorrelationAlert.shipKey) ?? null;
    return { mil, ship };
  }, [selectedCorrelationAlert, dataRevision]);

  const activeIntelObjects = selectedFusionObjects ?? selectedAlertObjects;
  const activeIntelSeverity = selectedFusionCase?.severity ?? selectedCorrelationAlert?.severity ?? null;
  const activeIntelDistanceKm = selectedFusionCase?.distanceKm ?? selectedCorrelationAlert?.distanceKm ?? null;
  const activeIntelMilAgeSec = selectedCorrelationAlert?.milAgeSec ?? selectedFusionLinkedAlert?.milAgeSec ?? null;
  const activeIntelShipAgeSec = selectedCorrelationAlert?.shipAgeSec ?? selectedFusionLinkedAlert?.shipAgeSec ?? null;
  const activeIntelRelative = useMemo(() => {
    if (!activeIntelObjects?.mil || !activeIntelObjects.ship) {
      return null;
    }
    const mil = activeIntelObjects.mil;
    const ship = activeIntelObjects.ship;
    const distanceKm = haversineKm(mil.lat, mil.lon, ship.lat, ship.lon);
    const bearing = bearingDeg(mil.lat, mil.lon, ship.lat, ship.lon);
    const closingKmMin = closingRateKmMin(mil, ship);
    return {
      distanceKm,
      bearing,
      bearingLabel: compassDirection(bearing),
      closingKmMin,
      trendLabel: closingKmMin >= 0 ? "closing" : "opening",
    };
  }, [activeIntelObjects]);
  const activeIntelDisaster = useMemo(() => {
    if (!selectedFusionCase?.disaster) {
      return null;
    }
    return disasterEvents.find((event) => event.id === selectedFusionCase.disaster?.id) ?? null;
  }, [disasterEvents, selectedFusionCase]);
  const activeProvenance = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1000);
    const rows: Array<{ key: string; label: string; source: string; age: string }> = [];
    if (activeIntelObjects?.mil) {
      const source = String(activeIntelObjects.mil.meta.source ?? "unknown");
      const age = activeIntelMilAgeSec ?? Math.max(0, nowSec - activeIntelObjects.mil.timestamp);
      rows.push({ key: "mil", label: "MIL feed", source, age: formatAge(age) });
    }
    if (activeIntelObjects?.ship) {
      const source = String(activeIntelObjects.ship.meta.source ?? "unknown");
      const age = activeIntelShipAgeSec ?? Math.max(0, nowSec - activeIntelObjects.ship.timestamp);
      rows.push({ key: "ship", label: "Ship feed", source, age: formatAge(age) });
    }
    if (selectedFusionCase?.disaster) {
      const source = selectedFusionCase.disaster.source;
      const age = activeIntelDisaster ? Math.max(0, nowSec - activeIntelDisaster.timestamp) : null;
      rows.push({ key: "disaster", label: "Disaster", source, age: formatAge(age) });
    }
    if (selectedFusionCase && selectedFusionCase.satellites.length > 0) {
      rows.push({
        key: "sat",
        label: "Satellite ctx",
        source: `${selectedFusionCase.satellites.length} nearby`,
        age: "live",
      });
    }
    return rows;
  }, [
    activeIntelDisaster,
    activeIntelMilAgeSec,
    activeIntelObjects,
    activeIntelShipAgeSec,
    selectedFusionCase,
  ]);
  const selectedFusionHistory = useMemo(() => {
    if (!selectedFusionCase) {
      return [];
    }
    return fusionHistory[selectedFusionCase.id] ?? [];
  }, [fusionHistory, selectedFusionCase]);
  const selectedFusionScoreTrend = useMemo(
    () => selectedFusionHistory.map((point) => point.score),
    [selectedFusionHistory]
  );
  const selectedFusionConfidenceTrend = useMemo(
    () => selectedFusionHistory.map((point) => point.confidence * 100),
    [selectedFusionHistory]
  );
  const scoreSparklinePath = useMemo(
    () => sparklinePoints(selectedFusionScoreTrend, 166, 30),
    [selectedFusionScoreTrend]
  );
  const confidenceSparklinePath = useMemo(
    () => sparklinePoints(selectedFusionConfidenceTrend, 166, 30),
    [selectedFusionConfidenceTrend]
  );

  const totalObjects = counts.satellite + counts.aircraft + counts.ship;
  const activeTelemetryLayers = Number(layers.satellite) + Number(layers.aircraft) + Number(layers.ship);
  const activeOverlayLayers = [
    showAirspaceLayer,
    showTrafficLens,
    showWeatherLayer,
    showRfHeatmap,
    showDisasterLayer,
    showCorrelationLayer,
    showCameraLayer,
  ].filter(Boolean).length;
  const alertTopSeverity = highestSeverity(correlationAlerts);
  const fusionTopSeverity = highestSeverity(fusionCases);
  const activeSensorLabel = SENSOR_STYLE_OPTIONS.find((option) => option.id === sensorStyle)?.label ?? "CRT";
  const satelliteDensityPct = Math.round(satelliteDensity * 100);
  const aircraftDensityPct = Math.round(aircraftDensity * 100);
  const shipDensityPct = Math.round(shipDensity * 100);
  const satelliteCoverageDensityPct = Math.round(satelliteCoverageDensity * 100);
  const satelliteCoveragePct = Math.round(satelliteCoverageScale * 100);
  const trafficDensityPct = Math.round(trafficDensity * 100);
  const selectedHudLabel = selectedSummary?.displayName
    ?? selectedDisasterSummary?.title
    ?? selectedCameraSummary?.title
    ?? selectedFusionCase?.title
    ?? selectedCorrelationAlert?.milId
    ?? "Global Scan";

  const objectTooltipLayout = useMemo<ObjectTooltipLayout | null>(() => {
    if ((!selectedSummary && !selectedDisasterSummary && !selectedCameraSummary) || !selectionAnchor.visible) {
      return null;
    }
    const viewWidth = typeof window === "undefined" ? 1600 : window.innerWidth;
    const viewHeight = typeof window === "undefined" ? 900 : window.innerHeight;
    const isCompact = viewWidth <= 1320;
    const leftSafe = isCompact ? 18 : 278;
    const rightSafe = isCompact ? 18 : 278;
    const bottomSafe = isCompact ? 148 : 176;

    const width = selectedCameraSummary && selectedCameraHasLiveView ? 320 : selectedSummary ? 258 : 240;
    const height = selectedSummary ? 214 : selectedCameraSummary ? (selectedCameraHasLiveView ? 390 : 222) : 176;
    const margin = 12;
    const sideOffset = 20;
    const verticalOffset = 10;

    let left = selectionAnchor.x + sideOffset;
    if (left + width > viewWidth - rightSafe - margin) {
      left = selectionAnchor.x - width - sideOffset;
    }
    left = clamp(left, leftSafe + margin, viewWidth - rightSafe - width - margin);

    let top = selectionAnchor.y - height - verticalOffset;
    if (top < 76) {
      top = selectionAnchor.y + verticalOffset;
    }
    top = clamp(top, 76, viewHeight - bottomSafe - height - margin);

    const centerX = left + width / 2;
    const attachX = clamp(selectionAnchor.x, left + 14, left + width - 14);
    const attachY = selectionAnchor.y >= top + height / 2 ? top + height : top;

    return {
      left,
      top,
      width,
      height,
      anchorX: selectionAnchor.x,
      anchorY: selectionAnchor.y,
      attachX: Math.abs(selectionAnchor.x - centerX) > width / 2 ? attachX : centerX,
      attachY,
      viewWidth,
      viewHeight,
    };
  }, [selectedSummary, selectedDisasterSummary, selectedCameraSummary, selectedCameraHasLiveView, selectionAnchor]);

  const fusionTooltipLayout = useMemo<ObjectTooltipLayout | null>(() => {
    if ((!selectedFusionCase && !selectedCorrelationAlert) || !selectionAnchor.visible || !objectTooltipLayout) {
      return null;
    }
    const viewWidth = typeof window === "undefined" ? 1600 : window.innerWidth;
    const viewHeight = typeof window === "undefined" ? 900 : window.innerHeight;
    const isCompact = viewWidth <= 1320;
    const leftSafe = isCompact ? 18 : 278;
    const rightSafe = isCompact ? 18 : 278;
    const bottomSafe = isCompact ? 148 : 176;
    const width = 310;
    const height = selectedFusionCase ? 396 : 312;
    const margin = 12;
    const sideOffset = 24;

    const anchorX = selectionAnchor.x;
    const anchorY = selectionAnchor.y;
    const objectCenterX = objectTooltipLayout.left + objectTooltipLayout.width / 2;
    const putLeft = objectCenterX > anchorX;

    let left = putLeft ? anchorX - width - sideOffset : anchorX + sideOffset;
    if (left + width > viewWidth - rightSafe - margin) {
      left = anchorX - width - sideOffset;
    }
    if (left < leftSafe + margin) {
      left = anchorX + sideOffset;
    }
    left = clamp(left, leftSafe + margin, viewWidth - rightSafe - width - margin);

    let top = objectTooltipLayout.top + 8;
    top = clamp(top, 76, viewHeight - bottomSafe - height - margin);

    const centerX = left + width / 2;
    const attachX = clamp(anchorX, left + 14, left + width - 14);
    const attachY = anchorY >= top + height / 2 ? top + height : top;

    return {
      left,
      top,
      width,
      height,
      anchorX,
      anchorY,
      attachX: Math.abs(anchorX - centerX) > width / 2 ? attachX : centerX,
      attachY,
      viewWidth,
      viewHeight,
    };
  }, [selectedFusionCase, selectedCorrelationAlert, selectionAnchor, objectTooltipLayout]);

  const objectTooltipCardStyle = useMemo<CSSProperties | null>(() => {
    if (!objectTooltipLayout) {
      return null;
    }
    return {
      left: `${objectTooltipLayout.left}px`,
      top: `${objectTooltipLayout.top}px`,
      width: `${objectTooltipLayout.width}px`,
    };
  }, [objectTooltipLayout]);

  const fusionTooltipCardStyle = useMemo<CSSProperties | null>(() => {
    if (!fusionTooltipLayout) {
      return null;
    }
    return {
      left: `${fusionTooltipLayout.left}px`,
      top: `${fusionTooltipLayout.top}px`,
      width: `${fusionTooltipLayout.width}px`,
    };
  }, [fusionTooltipLayout]);

  useEffect(() => {
    if (!selectedFusionCaseId) {
      return;
    }
    const exists = fusionCases.some((fusionCase) => fusionCase.id === selectedFusionCaseId);
    if (!exists) {
      setSelectedFusionCaseId(null);
    }
  }, [fusionCases, selectedFusionCaseId]);

  useEffect(() => {
    if (!selectedCorrelationAlertId) {
      return;
    }
    const exists = correlationAlerts.some((alert) => alert.id === selectedCorrelationAlertId);
    if (!exists) {
      setSelectedCorrelationAlertId(null);
    }
  }, [correlationAlerts, selectedCorrelationAlertId]);

  useEffect(() => {
    if (!selectedDisasterId) {
      return;
    }
    const exists = disasterEvents.some((event) => event.id === selectedDisasterId);
    if (!exists) {
      setSelectedDisasterId(null);
    }
  }, [disasterEvents, selectedDisasterId]);

  useEffect(() => {
    if (!selectedCameraId) {
      return;
    }
    const exists = cameraSites.some((camera) => camera.id === selectedCameraId);
    if (!exists) {
      setSelectedCameraId(null);
    }
  }, [cameraSites, selectedCameraId]);

  const setLayerVisibility = (layer: TelemetryType) => {
    setLayers((previous) => {
      const next = { ...previous, [layer]: !previous[layer] };
      globeRef.current?.setLayerVisibility(layer, next[layer]);
      return next;
    });
  };

  const toggleLayerAccordion = (section: keyof AccordionState) => {
    setLayerAccordions((previous) => ({ ...previous, [section]: !previous[section] }));
  };

  const toggleIntelAccordion = (section: keyof IntelAccordionState) => {
    setIntelAccordions((previous) => ({ ...previous, [section]: !previous[section] }));
  };

  const updateTrafficLensCenter = (lat: number, lon: number, label: string, radiusKm = 90) => {
    setTrafficLensCenter({ lat, lon, label, radiusKm });
  };

  const handleSelect = (key: string | null, options?: SelectOptions) => {
    if (!key) {
      setSelectedKey(null);
      setSelectedObject(null);
      setSelectedDisasterId(null);
      setSelectedCameraId(null);
      setTrackedKey(null);
      setSelectionAnchor({ x: 0, y: 0, visible: false });
      if (options?.clearFusionSelection ?? true) {
        setSelectedFusionCaseId(null);
        setSelectedCorrelationAlertId(null);
      }
      return;
    }
    setSelectedKey(key);
    setSelectedDisasterId(null);
    setSelectedCameraId(null);
    const selected = objectStoreRef.current.get(key) ?? null;
    setSelectedObject(selected);
    if (selected) {
      updateTrafficLensCenter(
        selected.lat,
        selected.lon,
        telemetryDisplayName(selected),
        selected.type === "satellite" ? 260 : selected.type === "ship" ? 120 : 90
      );
    }
    setShowTrafficLens(false);
    if (typeof options?.track === "boolean") {
      setTrackedKey(options.track ? key : null);
    } else {
      setTrackedKey(null);
    }
    if (options?.focus) {
      globeRef.current?.focusObject(key);
    }
    if (options?.clearFusionSelection ?? true) {
      setSelectedFusionCaseId(null);
      setSelectedCorrelationAlertId(null);
    }
  };

  const handleDisasterSelect = (disasterId: string | null) => {
    if (!disasterId) {
      setSelectedDisasterId(null);
      return;
    }
    setSelectedDisasterId(disasterId);
    setSelectedCameraId(null);
    setSelectedKey(null);
    setSelectedObject(null);
    setTrackedKey(null);
    setSelectedFusionCaseId(null);
    setSelectedCorrelationAlertId(null);
    const event = disasterEvents.find((item) => item.id === disasterId);
    if (event) {
      updateTrafficLensCenter(event.lat, event.lon, event.title, 120);
      globeRef.current?.focusArea(event.lat, event.lon, 60_000);
    }
    setShowTrafficLens(false);
  };

  const handleCameraSelect = (cameraId: string | null) => {
    if (!cameraId) {
      setSelectedCameraId(null);
      return;
    }
    setSelectedCameraId(cameraId);
    setSelectedDisasterId(null);
    setSelectedKey(null);
    setSelectedObject(null);
    setTrackedKey(null);
    setSelectedFusionCaseId(null);
    setSelectedCorrelationAlertId(null);
    const camera = cameraSites.find((item) => item.id === cameraId);
    if (camera) {
      updateTrafficLensCenter(camera.lat, camera.lon, camera.title, 40);
      setShowTrafficLens(false);
      globeRef.current?.focusArea(camera.lat, camera.lon, mapStyle === "google_3d" ? 1_800 : 28_000);
    }
  };

  const focusFusionArea = (fusionCase: FusionCase) => {
    const mil = objectStoreRef.current.get(fusionCase.milKey);
    const ship = objectStoreRef.current.get(fusionCase.shipKey);
    if (mil && ship) {
      const lat = (mil.lat + ship.lat) / 2;
      const lon = midpointLon(mil.lon, ship.lon);
      updateTrafficLensCenter(lat, lon, fusionCase.title, 120);
      globeRef.current?.focusArea(lat, lon, 300_000);
      return;
    }
    if (mil) {
      updateTrafficLensCenter(mil.lat, mil.lon, telemetryDisplayName(mil), 90);
      globeRef.current?.focusArea(mil.lat, mil.lon, 260_000);
      return;
    }
    if (ship) {
      updateTrafficLensCenter(ship.lat, ship.lon, telemetryDisplayName(ship), 90);
      globeRef.current?.focusArea(ship.lat, ship.lon, 220_000);
    }
  };

  const layerCards: Array<{
    type: TelemetryType;
    label: string;
    icon: UiIconName;
    statusKey: "satellites" | "aircraft" | "ships";
  }> = [
    { type: "satellite", label: "Satellites", icon: "satellite", statusKey: "satellites" },
    { type: "aircraft", label: "Aircraft", icon: "aircraft", statusKey: "aircraft" },
    { type: "ship", label: "Ships", icon: "ship", statusKey: "ships" },
  ];

  return (
    <div className={`app-shell sensor-${sensorStyle}`}>
      <div className="hud-grain" aria-hidden="true" />

      <header className="top-bar">
        <div className="brand-stack">
          <small className="brand-kicker">PASSIVE VISION // SPATIAL INTEL // LIVE FEEDS</small>
          <h1>SkyMesh</h1>
          <p>Open-source telemetry fusion over a live Earth digital twin</p>
        </div>
        <div className="hud-readout">
          <div className="hud-readout-row">
            <span>Active Style</span>
            <strong>{activeSensorLabel}</strong>
          </div>
          <div className="hud-readout-row">
            <span>Map</span>
            <strong>{formatStyleLabel(mapStyle)}</strong>
          </div>
          <div className="hud-readout-row">
            <span>Target</span>
            <strong>{selectedHudLabel}</strong>
          </div>
          <div className="hud-readout-row">
            <span>UTC</span>
            <strong>{formatUtcReadout(hudNow)}</strong>
          </div>
          <div className={`status-pill ${connected ? "online" : "offline"}`}>
            {connected ? "STREAM ONLINE" : "STREAM OFFLINE"}
          </div>
        </div>
      </header>

      <section className="sensor-stage" aria-label="Sensor viewport">
        <div className="sensor-stage-head">
          <div className="sensor-stage-line">
            <span className="sensor-stage-kicker">TOP SECRET // SI-TK // NOFORN</span>
            <strong>{selectedHudLabel}</strong>
          </div>
          <div className="sensor-stage-line sensor-stage-line-right">
            <span>{totalObjects} objects</span>
            <strong>{activeTelemetryLayers}/3 telemetry · {activeOverlayLayers} overlays</strong>
          </div>
        </div>

        <div className="sensor-viewport-shell">
          <div className="sensor-viewport">
            <GlobeView
              ref={globeRef}
              onSelect={handleSelect}
              onDisasterSelect={handleDisasterSelect}
              onCameraSelect={handleCameraSelect}
              onSelectionAnchorChange={setSelectionAnchor}
              onSelectionTelemetryChange={(obj) => setSelectedObject(obj)}
              trackedKey={trackedKey}
              selectedKey={selectedKey}
              selectedDisasterId={selectedDisasterId}
              selectedCameraId={selectedCameraId}
              layerVisibility={layers}
              showMilitaryAircraft={showMilitaryAircraft}
              showCivilAircraft={showCivilAircraft}
              showLabels={showLabels}
              showAircraftTracks={showAircraftTracks}
              showSatelliteOrbits={showSatelliteOrbits}
              showSatelliteCoverage={showSatelliteCoverage}
              showSatelliteCoverageBeams={showSatelliteCoverageBeams}
              showAirspaceLayer={showAirspaceLayer}
              showWeatherLayer={showWeatherLayer}
              showRfHeatmap={showRfHeatmap}
              showDisasterLayer={showDisasterLayer}
              showCorrelationLayer={showCorrelationLayer}
              showCameraLayer={showCameraLayer}
              showTrafficFlow={showTrafficLens}
              satelliteDensity={satelliteDensity}
              aircraftDensity={aircraftDensity}
              shipDensity={shipDensity}
              satelliteCoverageDensity={satelliteCoverageDensity}
              satelliteCoverageScale={satelliteCoverageScale}
              trafficDensity={trafficDensity}
              disasterEvents={disasterEvents}
              gnssSnapshot={gnssSnapshot}
              cameraSites={cameraSites}
              correlationAlerts={correlationAlerts}
              mapStyle={mapStyle}
              cameraFocusCenter={trafficLensCenter}
              onTrackingBreak={() => setTrackedKey(null)}
            />
            <TrafficLens
              apiKey={GOOGLE_MAPS_API_KEY}
              visible={mapStyle === "google_3d" && showWeatherLayer}
              showTraffic={false}
              showWeather={showWeatherLayer}
              center={trafficLensCenter}
              markerLabel={selectedCameraSummary?.title ?? selectedHudLabel}
              cameraSites={cameraSites}
              selectedCameraId={selectedCameraId}
              onSelectCamera={handleCameraSelect}
              onClose={() => {
                setShowTrafficLens(false);
                setShowWeatherLayer(false);
              }}
            />
            <div className="sensor-reticle" aria-hidden="true" />
            <div className="sensor-overlay sensor-overlay-left" aria-hidden="true">
              <span>Display</span>
              <strong>{activeSensorLabel}</strong>
              <small>{formatStyleLabel(mapStyle)} map</small>
            </div>
            <div className="sensor-overlay sensor-overlay-right" aria-hidden="true">
              <span>Telemetry</span>
              <strong>{counts.aircraft} AIR / {counts.ship} SEA</strong>
              <small>{counts.satellite} SAT · {correlationAlerts.length} alerts</small>
            </div>
          </div>
        </div>

        <div className="sensor-toolbar">
          <div className="sensor-toolbar-row">
            <div className="sensor-toolbar-section sensor-toolbar-section-locations">
              <span className="sensor-toolbar-label">Locations</span>
              <div className="sensor-chip-row">
                {FOCUS_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="sensor-chip"
                  onClick={() => {
                    updateTrafficLensCenter(preset.lat, preset.lon, preset.label, 80);
                    setShowTrafficLens(false);
                    globeRef.current?.focusArea(preset.lat, preset.lon, preset.altitudeMeters);
                  }}
                >
                  {preset.label}
                </button>
                ))}
              </div>
            </div>
          </div>

          <div className="sensor-toolbar-row sensor-toolbar-row-bottom">
            <div className="sensor-toolbar-section sensor-toolbar-section-styles">
              <span className="sensor-toolbar-label">Style Presets</span>
              <div className="sensor-chip-row">
                {SENSOR_STYLE_OPTIONS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={`sensor-chip ${sensorStyle === option.id ? "active" : ""}`}
                    onClick={() => setSensorStyle(option.id)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="sensor-toolbar-readout">
              <span>Selected</span>
              <strong>{selectedHudLabel}</strong>
              <small>{trackedKey ? "tracking live" : "selection only"}</small>
            </div>
          </div>
        </div>
      </section>

      {(selectedSummary || selectedDisasterSummary || selectedCameraSummary) && objectTooltipLayout && objectTooltipCardStyle && (
        <>
          <svg
            className="object-tooltip-wire"
            viewBox={`0 0 ${objectTooltipLayout.viewWidth} ${objectTooltipLayout.viewHeight}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line
              x1={objectTooltipLayout.anchorX}
              y1={objectTooltipLayout.anchorY}
              x2={objectTooltipLayout.attachX}
              y2={objectTooltipLayout.attachY}
            />
          </svg>
          <div
            className="object-tooltip-anchor"
            style={{
              left: `${objectTooltipLayout.anchorX}px`,
              top: `${objectTooltipLayout.anchorY}px`,
            }}
            aria-hidden="true"
          />
          <aside className="object-tooltip" style={objectTooltipCardStyle}>
            <div className="object-tooltip-head">
              <strong>{selectedSummary?.displayName ?? selectedDisasterSummary?.title ?? selectedCameraSummary?.title}</strong>
              <span>{selectedSummary?.type ?? (selectedDisasterSummary ? "disaster" : selectedCameraSummary?.kind)}</span>
            </div>
            {selectedSummary && (
              <>
                <div className="object-tooltip-grid">
                  <span>Object ID</span>
                  <strong>{selectedSummary.id}</strong>
                  {selectedSummary.callsign && selectedSummary.callsign !== selectedSummary.displayName && (
                    <>
                      <span>Callsign</span>
                      <strong>{selectedSummary.callsign}</strong>
                    </>
                  )}
                  <span>Velocity</span>
                  <strong>{selectedSummary.velocity} m/s</strong>
                  <span>Altitude</span>
                  <strong>{selectedSummary.altitudeKm} km</strong>
                  <span>Heading</span>
                  <strong>{selectedSummary.heading}°</strong>
                  <span>Coordinates</span>
                  <strong>
                    {selectedSummary.lat}, {selectedSummary.lon}
                  </strong>
                  <span>Last Update</span>
                  <strong>{selectedSummary.timestamp}</strong>
                </div>
                <button
                  type="button"
                  className={`track-button object-tooltip-track ${trackedKey === selectedKey ? "tracking" : ""}`}
                  onClick={() => {
                    if (!selectedKey) {
                      return;
                    }
                    if (trackedKey === selectedKey) {
                      setTrackedKey(null);
                      return;
                    }
                    handleSelect(selectedKey, { clearFusionSelection: false, focus: true, track: true });
                  }}
                >
                  {trackedKey === selectedKey ? "Stop Tracking" : "Track Object"}
                </button>
              </>
            )}
            {selectedDisasterSummary && !selectedSummary && (
              <div className="object-tooltip-grid">
                <span>Event ID</span>
                <strong>{selectedDisasterSummary.id}</strong>
                <span>Category</span>
                <strong>{selectedDisasterSummary.category}</strong>
                <span>Severity</span>
                <strong>{selectedDisasterSummary.severity}</strong>
                <span>Coordinates</span>
                <strong>
                  {selectedDisasterSummary.lat}, {selectedDisasterSummary.lon}
                </strong>
                <span>Last Update</span>
                <strong>{selectedDisasterSummary.timestamp}</strong>
                <span>Source</span>
                <strong>{selectedDisasterSummary.source}</strong>
              </div>
            )}
            {selectedCameraSummary && !selectedSummary && !selectedDisasterSummary && (
              <>
                <div className="object-tooltip-grid">
                  <span>Camera ID</span>
                  <strong>{selectedCameraSummary.id}</strong>
                  <span>Status</span>
                  <strong>{selectedCameraSummary.status}</strong>
                  <span>Coordinates</span>
                  <strong>
                    {selectedCameraSummary.lat}, {selectedCameraSummary.lon}
                  </strong>
                  <span>Last Update</span>
                  <strong>{selectedCameraSummary.timestamp}</strong>
                  <span>Source</span>
                  <strong>{selectedCameraSummary.source}</strong>
                </div>
                {selectedCameraSummary.previewUrl && (
                  <div className="camera-viewer">
                    <img src={selectedCameraSummary.previewUrl} alt={selectedCameraSummary.title} loading="lazy" />
                  </div>
                )}
                {!selectedCameraSummary.previewUrl && selectedCameraSummary.streamUrl && (
                  <div className="camera-viewer">
                    <iframe
                      src={selectedCameraSummary.streamUrl}
                      title={`${selectedCameraSummary.title} camera feed`}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      allow="autoplay; fullscreen"
                    />
                  </div>
                )}
                {selectedCameraSummary.streamUrl && (
                  <>
                    <p className="camera-viewer-hint">If preview is blocked by site policy, open the camera link.</p>
                    <button
                      type="button"
                      className="track-button object-tooltip-track"
                      onClick={() => {
                        setShowTrafficLens(true);
                        updateTrafficLensCenter(
                          Number(selectedCameraSummary.lat),
                          Number(selectedCameraSummary.lon),
                          selectedCameraSummary.title,
                          35
                        );
                        globeRef.current?.focusArea(
                          Number(selectedCameraSummary.lat),
                          Number(selectedCameraSummary.lon),
                          mapStyle === "google_3d" ? 1_600 : 24_000
                        );
                      }}
                    >
                      City Mode
                    </button>
                    <a
                      className="track-button object-tooltip-track object-tooltip-link"
                      href={selectedCameraSummary.streamUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Open Camera
                    </a>
                  </>
                )}
              </>
            )}
          </aside>
        </>
      )}

      {(selectedFusionCase || selectedCorrelationAlert) && fusionTooltipLayout && fusionTooltipCardStyle && (
        <>
          <svg
            className="fusion-tooltip-wire"
            viewBox={`0 0 ${fusionTooltipLayout.viewWidth} ${fusionTooltipLayout.viewHeight}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line
              x1={fusionTooltipLayout.anchorX}
              y1={fusionTooltipLayout.anchorY}
              x2={fusionTooltipLayout.attachX}
              y2={fusionTooltipLayout.attachY}
            />
          </svg>
          <aside className="object-tooltip fusion-tooltip" style={fusionTooltipCardStyle}>
            <div className="object-tooltip-head">
              <strong>{selectedFusionCase ? selectedFusionCase.title : "Correlation Alert"}</strong>
              {activeIntelSeverity && (
                <span className={`fusion-severity-pill ${activeIntelSeverity}`}>{activeIntelSeverity.toUpperCase()}</span>
              )}
            </div>
            <p className="fusion-message">
              {selectedFusionCase?.message ?? selectedCorrelationAlert?.message}
            </p>
            {selectedFusionCase && (
              <div className="fusion-score-track" role="presentation">
                <div className="fusion-score-fill" style={{ width: `${selectedFusionCase.score}%` }} />
              </div>
            )}
            <div className="object-tooltip-grid fusion-tooltip-grid">
              {selectedFusionCase && (
                <>
                  <span>Score / Confidence</span>
                  <strong>
                    {selectedFusionCase.score} / {formatPct(selectedFusionCase.confidence)}
                  </strong>
                </>
              )}
              {activeIntelDistanceKm !== null && (
                <>
                  <span>Separation</span>
                  <strong>{Math.round(activeIntelDistanceKm)} km</strong>
                </>
              )}
              {activeIntelRelative && (
                <>
                  <span>Bearing (MIL→SHIP)</span>
                  <strong>
                    {activeIntelRelative.bearing.toFixed(0)}° {activeIntelRelative.bearingLabel}
                  </strong>
                  <span>Relative Motion</span>
                  <strong>
                    {Math.abs(activeIntelRelative.closingKmMin).toFixed(2)} km/min {activeIntelRelative.trendLabel}
                  </strong>
                </>
              )}
              {activeIntelMilAgeSec !== null && (
                <>
                  <span>Mil Track Age</span>
                  <strong>{activeIntelMilAgeSec}s</strong>
                </>
              )}
              {activeIntelShipAgeSec !== null && (
                <>
                  <span>Ship Track Age</span>
                  <strong>{activeIntelShipAgeSec}s</strong>
                </>
              )}
              <span>MIL / SHIP</span>
              <strong>
                {(selectedFusionCase?.milId ?? selectedCorrelationAlert?.milId) ?? "-"}
                {" ↔ "}
                {(selectedFusionCase?.shipId ?? selectedCorrelationAlert?.shipId) ?? "-"}
              </strong>
              {activeIntelObjects?.mil && activeIntelObjects?.ship && (
                <>
                  <span>Live Coordinates</span>
                  <strong>
                    {activeIntelObjects.mil.lat.toFixed(2)},{activeIntelObjects.mil.lon.toFixed(2)} · {" "}
                    {activeIntelObjects.ship.lat.toFixed(2)},{activeIntelObjects.ship.lon.toFixed(2)}
                  </strong>
                </>
              )}
              {selectedFusionCase && (
                <>
                  <span>Reliability Adj</span>
                  <strong>
                    {selectedFusionCase.explain.reliabilityAdjustment >= 0 ? "+" : ""}
                    {(selectedFusionCase.explain.reliabilityAdjustment * 100).toFixed(1)}
                  </strong>
                  <span>Staleness Penalty</span>
                  <strong>-{(selectedFusionCase.explain.stalenessPenalty * 100).toFixed(1)}</strong>
                </>
              )}
            </div>
            {selectedFusionCase && selectedFusionHistory.length > 1 && (
              <div className="fusion-trend-block">
                <div className="fusion-trend-head">
                  <span>Score Trend</span>
                  <small>{selectedFusionHistory.length} points</small>
                </div>
                <svg viewBox="0 0 166 30" preserveAspectRatio="none" aria-hidden="true">
                  <polyline points={scoreSparklinePath} />
                </svg>
                <div className="fusion-trend-head">
                  <span>Confidence Trend</span>
                  <small>{selectedFusionCase.confidence ? formatPct(selectedFusionCase.confidence) : "0%"}</small>
                </div>
                <svg viewBox="0 0 166 30" preserveAspectRatio="none" aria-hidden="true">
                  <polyline className="confidence" points={confidenceSparklinePath} />
                </svg>
              </div>
            )}
            {activeProvenance.length > 0 && (
              <div className="fusion-provenance">
                {activeProvenance.map((row) => (
                  <div key={row.key} className="fusion-provenance-row">
                    <span>{row.label}</span>
                    <strong>{row.source}</strong>
                    <small>{row.age}</small>
                  </div>
                ))}
              </div>
            )}
            {selectedFusionCase?.explain.components.length ? (
              <div className="fusion-evidence-list">
                {selectedFusionCase.explain.components.slice(0, 3).map((component) => (
                  <p key={`${selectedFusionCase.id}:${component.key}`}>
                    <strong>{component.label}</strong> {component.detail}
                  </p>
                ))}
              </div>
            ) : null}
            {selectedFusionCase && (
              <div className="fusion-source-signals">
                {selectedFusionCase.explain.sourceSignals.map((signal) => (
                  <span key={`${selectedFusionCase.id}:${signal.role}:${signal.source}`} className="fusion-chip">
                    {signal.role}: {signal.source} ({formatPct(signal.reliability)})
                  </span>
                ))}
              </div>
            )}
            <button
              type="button"
              className="track-button object-tooltip-track"
              onClick={() => {
                if (selectedFusionCase) {
                  focusFusionArea(selectedFusionCase);
                } else if (selectedCorrelationAlert) {
                  globeRef.current?.focusObject(selectedCorrelationAlert.milKey);
                }
              }}
            >
              Focus Alert Area
            </button>
          </aside>
        </>
      )}

      <aside className="control-panel reveal-delay-1">
        <h2>Data Layers</h2>
        <div className="panel-summary-row">
          <span>
            <strong>{totalObjects}</strong> objects
          </span>
          <span>{activeTelemetryLayers}/3 live · {activeOverlayLayers} overlays</span>
        </div>

        <div className={`accordion ${layerAccordions.telemetry ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleLayerAccordion("telemetry")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="telemetry" /></span>Telemetry</span>
            <small>{layerAccordions.telemetry ? "collapse" : `${totalObjects} objects · ${activeTelemetryLayers}/3 on`}</small>
          </button>
          {layerAccordions.telemetry && (
            <div className="accordion-body">
              {layerCards.map((layer) => (
                <button
                  key={layer.type}
                  className={`layer-button ${layers[layer.type] ? "enabled" : "disabled"}`}
                  onClick={() => setLayerVisibility(layer.type)}
                  type="button"
                >
                  <span className="layer-main">
                    <span className="layer-icon"><UiIcon name={layer.icon} /></span>
                    <span>{layer.label}</span>
                  </span>
                  <span>{counts[layer.type]}</span>
                  <small>
                    {layerStatus[layer.statusKey].status} · {layerStatus[layer.statusKey].mode}
                  </small>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className={`accordion ${layerAccordions.overlays ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleLayerAccordion("overlays")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="overlays" /></span>Overlays</span>
            <small>{layerAccordions.overlays ? "collapse" : `${activeOverlayLayers} enabled`}</small>
          </button>
          {layerAccordions.overlays && (
            <div className="accordion-body">
              <button
                className={`layer-button ${showAirspaceLayer ? "enabled" : "disabled"}`}
                onClick={() => setShowAirspaceLayer((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="airspace" /></span><span>Airspace</span></span>
                <span>{showAirspaceLayer ? "on" : "off"}</span>
                <small>FIR sectors + TFR rings</small>
              </button>
              <button
                className={`layer-button ${showWeatherLayer ? "enabled" : "disabled"}`}
                onClick={() => {
                  if (!trafficLensCenter) {
                    return;
                  }
                  setShowWeatherLayer((value) => !value);
                }}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="weather" /></span><span>Weather</span></span>
                <span>{showWeatherLayer ? "on" : "off"}</span>
                <small>{trafficLensCenter ? "live forecast + cloud cover" : "select city or object first"}</small>
              </button>
              <button
                className={`layer-button ${showRfHeatmap ? "enabled" : "disabled"}`}
                onClick={() => setShowRfHeatmap((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="rf" /></span><span>RF Heatmap</span></span>
                <span>{showRfHeatmap ? "on" : "off"}</span>
                <small>
                  {gnssLastUpdate
                    ? `stanford · ${gnssSnapshot.events.length} events · ${formatTimestamp(gnssLastUpdate)}`
                    : "coverage / staleness"}
                </small>
              </button>
              <button
                className={`layer-button ${showDisasterLayer ? "enabled" : "disabled"}`}
                onClick={() => setShowDisasterLayer((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="disaster" /></span><span>Disaster Events</span></span>
                <span>{showDisasterLayer ? disasterEvents.length : 0}</span>
                <small>
                  {disasterLastUpdate ? `updated ${formatTimestamp(disasterLastUpdate)}` : "waiting for feed"}
                </small>
              </button>
              <button
                className={`layer-button ${showCorrelationLayer ? "enabled" : "disabled"}`}
                onClick={() => setShowCorrelationLayer((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="alert" /></span><span>Correlation Alerts</span></span>
                <span>{showCorrelationLayer ? correlationAlerts.length : 0}</span>
                <small>mil-air + vessel proximity/comms-loss</small>
              </button>
              <button
                className={`layer-button ${showCameraLayer ? "enabled" : "disabled"}`}
                onClick={() => setShowCameraLayer((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="camera" /></span><span>CCTV Mesh</span></span>
                <span>{showCameraLayer ? cameraSites.length : 0}</span>
                <small>
                  {cameraLastUpdate ? `${cameraMode} · updated ${formatTimestamp(cameraLastUpdate)}` : "waiting for feed"}
                </small>
              </button>
            </div>
          )}
        </div>
      </aside>

      <aside className="intel-panel reveal-delay-2">
        <h2>Context</h2>
        <div className="panel-summary-row">
          <span>{selectedHudLabel}</span>
          <span>{trackedKey ? "tracking live" : "free camera"}</span>
        </div>
        <div className="context-snapshot">
          <div className="context-snapshot-row">
            <span>Coverage</span>
            <strong>{showSatelliteCoverage ? "ON" : "OFF"}</strong>
          </div>
          <div className="context-snapshot-row">
            <span>Beams</span>
            <strong>{showSatelliteCoverageBeams ? "ON" : "OFF"}</strong>
          </div>
          <div className="context-snapshot-row">
            <span>Alerts/Fusion</span>
            <strong>{correlationAlerts.length}/{fusionCases.length}</strong>
          </div>
        </div>

        <div className={`accordion ${intelAccordions.context ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleIntelAccordion("context")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="context" /></span>Context</span>
            <small>{intelAccordions.context ? "collapse" : `${totalObjects} objects`}</small>
          </button>
          {intelAccordions.context && (
            <div className="accordion-body density-grid">
              <div className="density-control">
                <div className="density-control-head">
                  <span>Target</span>
                  <strong>{selectedHudLabel}</strong>
                </div>
                <small>map {formatStyleLabel(mapStyle)} · {trackedKey ? "tracking" : "static focus"}</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Telemetry</span>
                  <strong>{activeTelemetryLayers}/3 ON</strong>
                </div>
                <small>
                  sat {counts.satellite} · air {counts.aircraft} · sea {counts.ship}
                </small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Intel</span>
                  <strong>{correlationAlerts.length} / {fusionCases.length}</strong>
                </div>
                <small>alerts / fusion cases active</small>
              </div>
            </div>
          )}
        </div>

        <div className={`accordion ${intelAccordions.parameters ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleIntelAccordion("parameters")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="filters" /></span>Tracking & Filters</span>
            <small>
              {intelAccordions.parameters
                ? "collapse"
                : `${militaryAircraftCount} mil / ${civilAircraftCount} civ`}
            </small>
          </button>
          {intelAccordions.parameters && (
            <div className="accordion-body">
              <button
                className={`layer-button ${showMilitaryAircraft ? "enabled" : "disabled"}`}
                onClick={() => setShowMilitaryAircraft((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="military" /></span><span>Military Aircraft</span></span>
                <span>{showMilitaryAircraft ? militaryAircraftCount : 0}</span>
                <small>{showMilitaryAircraft ? "visible" : "hidden"}</small>
              </button>
              <button
                className={`layer-button ${showCivilAircraft ? "enabled" : "disabled"}`}
                onClick={() => setShowCivilAircraft((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="civil" /></span><span>Civil Aircraft</span></span>
                <span>{showCivilAircraft ? civilAircraftCount : 0}</span>
                <small>{showCivilAircraft ? "visible" : "hidden"}</small>
              </button>
              <button
                className={`layer-button ${showLabels ? "enabled" : "disabled"}`}
                onClick={() => setShowLabels((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="label" /></span><span>Labels</span></span>
                <span>{showLabels ? "on" : "off"}</span>
                <small>persistent label overlay</small>
              </button>
              <button
                className={`layer-button ${showAircraftTracks ? "enabled" : "disabled"}`}
                onClick={() => setShowAircraftTracks((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="tracks" /></span><span>Aircraft Tracks</span></span>
                <span>{showAircraftTracks ? "on" : "off"}</span>
                <small>live trail history line</small>
              </button>
              <button
                className={`layer-button ${showSatelliteOrbits ? "enabled" : "disabled"}`}
                onClick={() => setShowSatelliteOrbits((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="orbits" /></span><span>Satellite Orbits</span></span>
                <span>{showSatelliteOrbits ? "on" : "off"}</span>
                <small>predicted orbital path</small>
              </button>
              <button
                className={`layer-button ${showSatelliteCoverage ? "enabled" : "disabled"}`}
                onClick={() => setShowSatelliteCoverage((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="coverage" /></span><span>Satellite Coverage</span></span>
                <span>{showSatelliteCoverage ? "on" : "off"}</span>
                <small>ground footprint from active satellites</small>
              </button>
              <button
                className={`layer-button ${showSatelliteCoverageBeams ? "enabled" : "disabled"}`}
                onClick={() => setShowSatelliteCoverageBeams((value) => !value)}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="coverage" /></span><span>Coverage Beams</span></span>
                <span>{showSatelliteCoverageBeams ? "on" : "off"}</span>
                <small>satellite-to-ground cone lines</small>
              </button>
              <button
                className={`layer-button ${showTrafficLens ? "enabled" : "disabled"}`}
                onClick={() => {
                  if (!trafficLensCenter) {
                    return;
                  }
                  setShowTrafficLens((value) => !value);
                }}
                type="button"
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="traffic" /></span><span>Traffic Flow</span></span>
                <span>{showTrafficLens ? "on" : "off"}</span>
                <small>{trafficLensCenter ? "animated road particles near focus" : "select city or camera first"}</small>
              </button>
            </div>
          )}
        </div>

        <div className={`accordion ${intelAccordions.density ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleIntelAccordion("density")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="density" /></span>Density</span>
            <small>
              {intelAccordions.density
                ? "collapse"
                : `${satelliteDensityPct}% sat · ${aircraftDensityPct}% air · ${trafficDensityPct}% traffic`}
            </small>
          </button>
          {intelAccordions.density && (
            <div className="accordion-body density-grid">
              <div className="density-control">
                <div className="density-control-head">
                  <span>Satellite Density</span>
                  <strong>{satelliteDensityPct}%</strong>
                </div>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={satelliteDensityPct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.1, 1);
                    setSatelliteDensity(next);
                  }}
                />
                <small>{Math.round(counts.satellite * satelliteDensity)} est visible</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Aircraft Density</span>
                  <strong>{aircraftDensityPct}%</strong>
                </div>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={aircraftDensityPct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.1, 1);
                    setAircraftDensity(next);
                  }}
                />
                <small>{Math.round(counts.aircraft * aircraftDensity)} est visible</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Ship Density</span>
                  <strong>{shipDensityPct}%</strong>
                </div>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={shipDensityPct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.1, 1);
                    setShipDensity(next);
                  }}
                />
                <small>{Math.round(counts.ship * shipDensity)} est visible</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Sat Coverage Density</span>
                  <strong>{satelliteCoverageDensityPct}%</strong>
                </div>
                <input
                  type="range"
                  min={30}
                  max={220}
                  step={10}
                  value={satelliteCoverageDensityPct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.3, 2.2);
                    setSatelliteCoverageDensity(next);
                  }}
                />
                <small>{showSatelliteCoverage ? "camera-focused footprint count" : "enable satellite coverage to apply"}</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Sat Coverage Scale</span>
                  <strong>{satelliteCoveragePct}%</strong>
                </div>
                <input
                  type="range"
                  min={50}
                  max={180}
                  step={10}
                  value={satelliteCoveragePct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.5, 1.8);
                    setSatelliteCoverageScale(next);
                  }}
                />
                <small>{showSatelliteCoverage ? "footprint radius multiplier" : "enable satellite coverage to apply"}</small>
              </div>
              <div className="density-control">
                <div className="density-control-head">
                  <span>Traffic Flow Density</span>
                  <strong>{trafficDensityPct}%</strong>
                </div>
                <input
                  type="range"
                  min={20}
                  max={260}
                  step={10}
                  value={trafficDensityPct}
                  onChange={(event) => {
                    const next = clamp(Number(event.currentTarget.value) / 100, 0.2, 2.6);
                    setTrafficDensity(next);
                  }}
                />
                <small>{showTrafficLens ? "applied to road particles" : "enable traffic flow to apply"}</small>
              </div>
            </div>
          )}
        </div>

        <div className={`accordion ${intelAccordions.alerts ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleIntelAccordion("alerts")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="alert" /></span>Alerts</span>
            <small>
              {intelAccordions.alerts
                ? "collapse"
                : correlationAlerts.length === 0
                  ? "none"
                  : `${correlationAlerts.length} active · top ${(alertTopSeverity ?? "low").toUpperCase()}`}
            </small>
          </button>
          {intelAccordions.alerts && (
            <div className="accordion-body">
              {correlationAlerts.length === 0 && (
                <p className="muted">No active correlation alerts in current telemetry snapshot.</p>
              )}
              {correlationAlerts.map((alert) => (
                <button
                  key={alert.id}
                  type="button"
                  className={`alert-row ${alert.severity} ${selectedCorrelationAlertId === alert.id ? "selected" : ""}`}
                  onClick={() => {
                    handleSelect(alert.milKey, { clearFusionSelection: false, track: true });
                    setSelectedCorrelationAlertId(alert.id);
                    const linkedCaseId = `fusion:${alert.id}`;
                    const linkedCase = fusionCases.find((fusionCase) => fusionCase.id === linkedCaseId);
                    if (linkedCase) {
                      setSelectedFusionCaseId(linkedCaseId);
                      focusFusionArea(linkedCase);
                    } else {
                      setSelectedFusionCaseId(null);
                      globeRef.current?.focusObject(alert.milKey);
                    }
                  }}
                >
                  <strong>{alert.severity.toUpperCase()}</strong>
                  <span>{alert.message}</span>
                  <small>
                    {alert.milId} ↔ {alert.shipId} · {Math.round(alert.distanceKm)} km
                  </small>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className={`accordion ${intelAccordions.fusion ? "open" : ""}`}>
          <button type="button" className="accordion-head" onClick={() => toggleIntelAccordion("fusion")}>
            <span className="accordion-title"><span className="icon-badge"><UiIcon name="fusion" /></span>Fusion Cases</span>
            <small>
              {intelAccordions.fusion
                ? "collapse"
                : showFusionCases
                  ? `${fusionCases.length} active · top ${(fusionTopSeverity ?? "low").toUpperCase()}`
                  : "hidden"}
            </small>
          </button>
          {intelAccordions.fusion && (
            <div className="accordion-body">
              <button
                type="button"
                className={`layer-button ${showFusionCases ? "enabled" : "disabled"}`}
                onClick={() => setShowFusionCases((value) => !value)}
              >
                <span className="layer-main"><span className="layer-icon"><UiIcon name="fusion" /></span><span>Fusion Feed</span></span>
                <span>{showFusionCases ? "on" : "off"}</span>
                <small>multi-signal confidence scoring</small>
              </button>
              {!showFusionCases && <p className="muted">Fusion feed hidden.</p>}
              {showFusionCases && fusionCases.length === 0 && (
                <p className="muted">No active multi-signal fusion cases.</p>
              )}
              {showFusionCases && fusionCases.map((fusionCase) => (
                <button
                  key={fusionCase.id}
                  type="button"
                  className={`alert-row ${fusionCase.severity} ${selectedFusionCaseId === fusionCase.id ? "selected" : ""}`}
                  onClick={() => {
                    handleSelect(fusionCase.milKey, { clearFusionSelection: false, track: true });
                    setSelectedFusionCaseId(fusionCase.id);
                    const linkedAlert = correlationAlerts.find(
                      (alert) => alert.milKey === fusionCase.milKey && alert.shipKey === fusionCase.shipKey
                    );
                    setSelectedCorrelationAlertId(linkedAlert?.id ?? null);
                    focusFusionArea(fusionCase);
                  }}
                >
                  <strong>
                    {fusionCase.severity.toUpperCase()} · SCORE {fusionCase.score}
                  </strong>
                  <span>{fusionCase.message}</span>
                  <small>
                    {fusionCase.milId} ↔ {fusionCase.shipId} · {Math.round(fusionCase.distanceKm)} km
                  </small>
                </button>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
