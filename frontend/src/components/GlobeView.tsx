import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import type {
  CameraSite,
  CorrelationAlert,
  DisasterEvent,
  GnssInterferenceSnapshot,
  MapStyle,
  TelemetryObject,
  TelemetryType,
} from "../types";

export interface GlobeHandle {
  upsertObject: (obj: TelemetryObject) => void;
  setLayerVisibility: (layer: TelemetryType, visible: boolean) => void;
  focusObject: (key: string) => void;
  focusArea: (lat: number, lon: number, altitudeMeters?: number) => void;
}

type SelectionIntent = {
  focus?: boolean;
  track?: boolean;
};

interface GlobeProps {
  onSelect: (objectKey: string | null, options?: SelectionIntent) => void;
  onDisasterSelect?: (disasterId: string | null) => void;
  onCameraSelect?: (cameraId: string | null) => void;
  onSelectionAnchorChange?: (anchor: { x: number; y: number; visible: boolean }) => void;
  onSelectionTelemetryChange?: (obj: TelemetryObject | null) => void;
  onTrackingBreak?: () => void;
  trackedKey: string | null;
  selectedKey: string | null;
  selectedDisasterId?: string | null;
  selectedCameraId?: string | null;
  layerVisibility: Record<TelemetryType, boolean>;
  showMilitaryAircraft: boolean;
  showCivilAircraft: boolean;
  showLabels: boolean;
  showAircraftTracks: boolean;
  showSatelliteOrbits: boolean;
  showSatelliteCoverage: boolean;
  showSatelliteCoverageBeams: boolean;
  showAirspaceLayer: boolean;
  showWeatherLayer: boolean;
  showRfHeatmap: boolean;
  showDisasterLayer: boolean;
  showCorrelationLayer: boolean;
  showCameraLayer: boolean;
  showTrafficFlow: boolean;
  satelliteDensity: number;
  aircraftDensity: number;
  shipDensity: number;
  satelliteCoverageDensity: number;
  satelliteCoverageScale: number;
  trafficDensity: number;
  disasterEvents: DisasterEvent[];
  gnssSnapshot: GnssInterferenceSnapshot;
  cameraSites: CameraSite[];
  cameraFocusCenter?: { lat: number; lon: number; radiusKm: number } | null;
  correlationAlerts: CorrelationAlert[];
  mapStyle: MapStyle;
}

declare global {
  interface Window {
    google?: any;
    __skymeshGoogleMapsLoader?: Promise<any>;
  }
}

type GooglePosition = {
  lat: number;
  lng: number;
  altitude?: number;
};

type MarkerRecord = {
  key: string;
  type: TelemetryType;
  telemetry: TelemetryObject;
  marker: any;
  root: HTMLElement;
  pin: any;
  trailPath: GooglePosition[];
  trailLine: any | null;
};

type CameraMarkerRecord = {
  id: string;
  marker: any;
  root: HTMLElement;
  pin: any;
};

type DisasterMarkerRecord = {
  id: string;
  marker: any;
  root: HTMLElement;
  pin: any;
};

type TrafficRoad = {
  id: string;
  highway: string;
  path: GooglePosition[];
  cumulativeMeters: number[];
  lengthMeters: number;
  speedMps: number;
  trafficWeight: number;
};

type TrafficParticle = {
  marker: any;
  roadIndex: number;
  progress: number;
  direction: 1 | -1;
  laneOffsetMeters: number;
  speedMps: number;
  altitude: number;
  trailLine: any | null;
  trailPath: GooglePosition[];
};

type OverlayGroup = "airspace" | "rf" | "disaster" | "camera" | "correlation" | "traffic" | "satCoverage";
type GlyphSpec = { text?: string; src?: string };

type FirZone = {
  id: string;
  name: string;
  points: Array<[number, number]>;
};

type TfrZone = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radiusKm: number;
};

const GOOGLE_MAPS_API_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined)?.trim() ?? "";
const MAX_AIRCRAFT_TRAIL_POINTS = 28;
const MIN_TRAIL_STEP_METERS = 1_200;
const ORBIT_SAMPLE_POINTS = 220;
const SCENE_UPDATE_MS = 45;
const SATELLITE_COVERAGE_REFRESH_MS = 2400;
const MAX_SATELLITE_COVERAGE_FOOTPRINTS = 96;
const TRAFFIC_REFRESH_MS = 150_000;
const TRAFFIC_MAX_ROADS = 420;
const TRAFFIC_MAX_PARTICLES = 2600;
const TRAFFIC_MIN_PARTICLES = 140;
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

const FIR_ZONES: FirZone[] = [
  { id: "na", name: "North Atlantic FIR", points: [[-75, 45], [-20, 45], [-20, 62], [-75, 62], [-75, 45]] },
  { id: "eur", name: "Europe FIR", points: [[-15, 35], [35, 35], [35, 62], [-15, 62], [-15, 35]] },
  { id: "mea", name: "Middle East FIR", points: [[30, 15], [65, 15], [65, 40], [30, 40], [30, 15]] },
  { id: "ind", name: "India FIR", points: [[65, 5], [95, 5], [95, 33], [65, 33], [65, 5]] },
  { id: "se_asia", name: "SE Asia FIR", points: [[95, -10], [130, -10], [130, 25], [95, 25], [95, -10]] },
  { id: "east_asia", name: "East Asia FIR", points: [[120, 20], [160, 20], [160, 52], [120, 52], [120, 20]] },
  { id: "us", name: "CONUS FIR", points: [[-127, 24], [-66, 24], [-66, 50], [-127, 50], [-127, 24]] },
  { id: "south_atlantic", name: "South Atlantic FIR", points: [[-60, -45], [15, -45], [15, 5], [-60, 5], [-60, -45]] },
];

const TFR_ZONES: TfrZone[] = [
  { id: "dc", name: "Washington DC TFR", lat: 38.9, lon: -77.04, radiusKm: 55 },
  { id: "nyc", name: "NYC Special Security", lat: 40.71, lon: -74.0, radiusKm: 38 },
  { id: "la", name: "Los Angeles Metro TFR", lat: 34.05, lon: -118.24, radiusKm: 42 },
  { id: "london", name: "London Event TFR", lat: 51.5, lon: -0.12, radiusKm: 35 },
];

function loadGoogleMaps(apiKey: string): Promise<any> {
  if (!apiKey) {
    return Promise.reject(new Error("Missing Google Maps API key"));
  }
  if (window.google?.maps?.importLibrary) {
    return Promise.resolve(window.google.maps);
  }
  if (window.__skymeshGoogleMapsLoader) {
    return window.__skymeshGoogleMapsLoader;
  }

  window.__skymeshGoogleMapsLoader = new Promise((resolve, reject) => {
    const callbackName = `__skymeshMapsReady_${Date.now()}`;
    const callbackWindow = window as unknown as Record<string, unknown>;
    callbackWindow[callbackName] = () => {
      delete callbackWindow[callbackName];
      resolve(window.google?.maps);
    };

    const script = document.createElement("script");
    script.async = true;
    script.defer = true;
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=beta&loading=async&callback=${callbackName}`;
    script.onerror = () => {
      delete callbackWindow[callbackName];
      reject(new Error("Failed to load Google Maps JavaScript API"));
    };
    document.head.appendChild(script);
  });

  return window.__skymeshGoogleMapsLoader;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrapLon(lon: number): number {
  let next = lon;
  while (next > 180) next -= 360;
  while (next < -180) next += 360;
  return next;
}

function normalizedTimestampSeconds(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return Math.floor(Date.now() / 1000);
  }
  if (timestamp > 10_000_000_000) {
    return timestamp / 1000;
  }
  return timestamp;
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

function moveWithHeading(lat: number, lon: number, headingDeg: number, distanceMeters: number) {
  const heading = (headingDeg * Math.PI) / 180;
  const dLat = (distanceMeters * Math.cos(heading)) / 111_320;
  const lat2 = clamp(lat + dLat, -89.9, 89.9);
  const lonScale = Math.max(0.1, Math.cos((lat2 * Math.PI) / 180));
  const dLon = (distanceMeters * Math.sin(heading)) / (111_320 * lonScale);
  return { lat: lat2, lon: wrapLon(lon + dLon) };
}

function predictedTelemetry(obj: TelemetryObject, nowSec: number): GooglePosition {
  const sourceTs = normalizedTimestampSeconds(obj.timestamp);
  const rawAge = Math.max(0, nowSec - sourceTs);
  if (rawAge <= 0 || obj.velocity <= 0) {
    return { lat: obj.lat, lng: obj.lon, altitude: obj.altitude };
  }

  const fullRateWindowSeconds = obj.type === "satellite" ? 90 : obj.type === "aircraft" ? 900 : 3600;
  const tailRate = obj.type === "satellite" ? 0.12 : obj.type === "aircraft" ? 0.2 : 0.1;
  const maxProjectionSeconds = obj.type === "satellite" ? 3600 : obj.type === "aircraft" ? 21600 : 86400;
  let projectedAge = rawAge;
  if (rawAge > fullRateWindowSeconds) {
    projectedAge = fullRateWindowSeconds + (rawAge - fullRateWindowSeconds) * tailRate;
  }
  projectedAge = Math.min(projectedAge, maxProjectionSeconds);

  const moved = moveWithHeading(obj.lat, obj.lon, obj.heading, obj.velocity * projectedAge);
  return { lat: moved.lat, lng: moved.lon, altitude: obj.altitude };
}

function isMilitaryAircraft(obj: TelemetryObject): boolean {
  return obj.type === "aircraft" && Boolean(obj.meta.military);
}

function telemetryVisible(
  obj: TelemetryObject,
  visibility: Record<TelemetryType, boolean>,
  showMilitaryAircraft: boolean,
  showCivilAircraft: boolean
): boolean {
  if (!visibility[obj.type]) {
    return false;
  }
  if (obj.type === "aircraft") {
    const military = isMilitaryAircraft(obj);
    if (military && !showMilitaryAircraft) {
      return false;
    }
    if (!military && !showCivilAircraft) {
      return false;
    }
  }
  return true;
}

function displayName(obj: TelemetryObject): string {
  if (obj.type === "satellite") {
    const value = String(obj.meta.name ?? "").trim();
    if (value) return value;
  }
  if (obj.type === "aircraft") {
    const value = String(obj.meta.callsign ?? "").trim();
    if (value) return value;
  }
  if (obj.type === "ship") {
    const value = String(obj.meta.name ?? "").trim();
    if (value) return value;
  }
  return obj.id;
}

function markerColor(obj: TelemetryObject): string {
  if (isMilitaryAircraft(obj)) {
    return "#ff5a5a";
  }
  if (obj.type === "satellite") {
    return "#52e0ff";
  }
  if (obj.type === "ship") {
    return "#53f08b";
  }
  return "#f8b84a";
}

function disasterColor(category: DisasterEvent["category"]): string {
  if (category === "wildfire") return "#ff7f2a";
  if (category === "earthquake") return "#ff4a4a";
  if (category === "volcano") return "#ff2f67";
  if (category === "cyclone") return "#4bc2ff";
  if (category === "flood") return "#4a8bff";
  return "#9cd9ff";
}

function correlationColor(severity: CorrelationAlert["severity"]): string {
  if (severity === "high") return "#ff5d5d";
  if (severity === "medium") return "#ffc067";
  return "#f2da84";
}

function svgGlyph(svg: string): string {
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

function lineGlyph(path: string, stroke = "#07131c", extra = ""): string {
  return svgGlyph(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${path}</svg>`
  );
}

function telemetryGlyph(obj: TelemetryObject): GlyphSpec {
  if (obj.type === "satellite") {
    return {
      src: lineGlyph(
        `<rect x="9" y="8" width="6" height="8" rx="1"/><rect x="3" y="8" width="4" height="8" rx="1"/><rect x="17" y="8" width="4" height="8" rx="1"/><path d="M7 12h2M15 12h2M12 5v3M12 16v3"/>`
      ),
    };
  }
  if (obj.type === "ship") {
    return {
      src: lineGlyph(
        `<path d="M4 13h16l-1.8 4L12 20l-6.2-3L4 13z"/><path d="M8 13V8h8v5"/><path d="M11 8V5h2v3"/>`
      ),
    };
  }
  if (isMilitaryAircraft(obj)) {
    return {
      src: lineGlyph(
        `<path d="M12 3l3.7 6 4.3 1.1-3.2 1.8 1.7 5-2.5-.8-3.9-3.2-3.9 3.2-2.5.8 1.7-5-3.2-1.8L8.3 9 12 3z"/>`
      ),
    };
  }
  return {
    src: lineGlyph(
      `<path d="M12 3l2.4 6.1 5.2 2.2-1 2-5.1-1 .8 5.1-2.3.9-2-4.8-2 4.8-2.3-.9.8-5.1-5.1 1-1-2 5.2-2.2L12 3z"/>`
    ),
  };
}

function cameraGlyph(kind: CameraSite["kind"]): GlyphSpec {
  if (kind === "traffic") {
    return {
      src: lineGlyph(
        `<rect x="4" y="7" width="12" height="8" rx="2"/><circle cx="10" cy="11" r="2.2"/><path d="M16 9l4-2v8l-4-2z"/><path d="M7 18h6"/>`
      ),
    };
  }
  return {
    src: lineGlyph(
      `<rect x="4" y="8" width="12" height="8" rx="2"/><circle cx="10" cy="12" r="2.4"/><path d="M16 10l4-2v8l-4-2z"/>`
    ),
  };
}

function rfGlyph(kind: "jamming" | "spoofing"): GlyphSpec {
  if (kind === "jamming") {
    return {
      src: lineGlyph(`<path d="M12 5v14M8 9l-3 3 3 3M16 9l3 3-3 3"/>`),
    };
  }
  return {
    src: lineGlyph(`<path d="M6 7c2 2 4 3 6 3s4-1 6-3M6 17c2-2 4-3 6-3s4 1 6 3"/><path d="M5 5l14 14"/>`),
  };
}

function disasterGlyph(category: DisasterEvent["category"]): GlyphSpec {
  if (category === "wildfire") {
    return { src: lineGlyph(`<path d="M12 4c2.2 2 3.4 4.2 3.4 6.1a3.4 3.4 0 0 1-6.8 0c0-1.4.6-2.7 1.6-3.8.4 1.7 1.1 2.9 1.8 3.7.7-1.3 1-2.7 1-4z"/>`) };
  }
  if (category === "earthquake") {
    return { src: lineGlyph(`<path d="M4 13h4l2-5 3 8 2-4h5"/>`) };
  }
  if (category === "volcano") {
    return { src: lineGlyph(`<path d="M6 18l4-8 2 3 2-5 4 10H6z"/><path d="M12 4v3M10 6h4"/>`) };
  }
  if (category === "cyclone" || category === "storm") {
    return { src: lineGlyph(`<path d="M8 7a5 5 0 1 1 8 5c0 2.2-1.8 4-4 4-1.7 0-3-1.3-3-3 0-1.4 1.1-2.5 2.5-2.5 1 0 1.8.8 1.8 1.8"/>`) };
  }
  if (category === "flood") {
    return { src: lineGlyph(`<path d="M4 10c1.5 0 1.5 2 3 2s1.5-2 3-2 1.5 2 3 2 1.5-2 3-2 1.5 2 3 2M4 15c1.5 0 1.5 2 3 2s1.5-2 3-2 1.5 2 3 2 1.5-2 3-2 1.5 2 3 2"/>`) };
  }
  return { text: "!" };
}

function createPin(
  markerLib: any,
  options: {
    background: string;
    borderColor: string;
    glyphColor?: string;
    glyphText?: string;
    glyphSrc?: string;
    scale?: number;
  }
) {
  const init: Record<string, unknown> = {
    background: options.background,
    borderColor: options.borderColor,
    glyphColor: options.glyphColor ?? "#07131c",
    scale: options.scale ?? 0.72,
  };
  if (options.glyphSrc) {
    init.glyphSrc = options.glyphSrc;
  } else if (options.glyphText) {
    init.glyphText = options.glyphText;
  }
  return new markerLib.PinElement(init);
}

function applyPinGlyph(pin: any, glyph: GlyphSpec) {
  if (glyph.src) {
    pin.glyphSrc = glyph.src;
    try {
      pin.glyphText = undefined;
    } catch {
      // ignore custom-element property incompatibilities
    }
    return;
  }
  if (glyph.text) {
    pin.glyphText = glyph.text;
    try {
      pin.glyphSrc = undefined;
    } catch {
      // ignore custom-element property incompatibilities
    }
  }
}

function vectorCross(a: number[], b: number[]): number[] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vectorScale(a: number[], scalar: number): number[] {
  return [a[0] * scalar, a[1] * scalar, a[2] * scalar];
}

function vectorAdd(a: number[], b: number[]): number[] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vectorNormalize(a: number[]): number[] {
  const length = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / length, a[1] / length, a[2] / length];
}

function estimateSatelliteOrbit(obj: TelemetryObject): GooglePosition[] {
  const lat = (obj.lat * Math.PI) / 180;
  const lon = (obj.lon * Math.PI) / 180;
  const heading = (obj.heading * Math.PI) / 180;

  const r = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
  const east = [-Math.sin(lon), Math.cos(lon), 0];
  const north = [-Math.sin(lat) * Math.cos(lon), -Math.sin(lat) * Math.sin(lon), Math.cos(lat)];
  const velocityDir = vectorNormalize(vectorAdd(vectorScale(east, Math.sin(heading)), vectorScale(north, Math.cos(heading))));
  const planeNormal = vectorNormalize(vectorCross(r, velocityDir));
  const tangent = vectorNormalize(vectorCross(planeNormal, r));

  const output: GooglePosition[] = [];
  for (let i = 0; i <= ORBIT_SAMPLE_POINTS; i += 1) {
    const theta = (i / ORBIT_SAMPLE_POINTS) * Math.PI * 2;
    const point = vectorNormalize(vectorAdd(vectorScale(r, Math.cos(theta)), vectorScale(tangent, Math.sin(theta))));
    const pointLat = (Math.asin(point[2]) * 180) / Math.PI;
    const pointLon = (Math.atan2(point[1], point[0]) * 180) / Math.PI;
    output.push({ lat: pointLat, lng: pointLon, altitude: obj.altitude });
  }
  return output;
}

function circleCoordinates(lat: number, lon: number, radiusKm: number, steps = 64): GooglePosition[] {
  const output: GooglePosition[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const bearing = (i / steps) * Math.PI * 2;
    const northMeters = Math.cos(bearing) * radiusKm * 1000;
    const eastMeters = Math.sin(bearing) * radiusKm * 1000;
    const nextLat = lat + northMeters / 111_320;
    const nextLon = wrapLon(lon + eastMeters / (111_320 * Math.max(0.1, Math.cos((nextLat * Math.PI) / 180))));
    output.push({ lat: nextLat, lng: nextLon, altitude: 0 });
  }
  return output;
}

function lerp(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

function normalizeRoadPath(points: GooglePosition[]): GooglePosition[] {
  if (points.length <= 2) {
    return points;
  }
  const step = Math.max(1, Math.ceil(points.length / 30));
  const output: GooglePosition[] = [points[0]];
  for (let index = step; index < points.length - 1; index += step) {
    output.push(points[index]);
  }
  output.push(points[points.length - 1]);
  return output;
}

function roadSpeedMps(highway: string): number {
  if (highway === "motorway") return 26;
  if (highway === "trunk") return 22;
  if (highway === "primary") return 18;
  if (highway === "secondary") return 14;
  if (highway === "tertiary") return 11;
  if (highway === "residential") return 9;
  if (highway === "service") return 7;
  if (highway === "living_street") return 6;
  return 8;
}

function roadTrafficWeight(highway: string): number {
  if (highway === "motorway") return 1.9;
  if (highway === "trunk") return 1.7;
  if (highway === "primary") return 1.45;
  if (highway === "secondary") return 1.25;
  if (highway === "tertiary") return 1.05;
  if (highway === "residential") return 0.82;
  if (highway === "service") return 0.68;
  if (highway === "living_street") return 0.56;
  return 0.74;
}

function roadLengths(path: GooglePosition[]): { cumulativeMeters: number[]; lengthMeters: number } {
  const cumulativeMeters = [0];
  let total = 0;
  for (let index = 1; index < path.length; index += 1) {
    const segmentMeters = haversineKm(path[index - 1].lat, path[index - 1].lng, path[index].lat, path[index].lng) * 1000;
    total += segmentMeters;
    cumulativeMeters.push(total);
  }
  return { cumulativeMeters, lengthMeters: total };
}

function roadPointAt(
  road: TrafficRoad,
  progress: number,
  altitude: number,
  laneOffsetMeters = 0,
  direction: 1 | -1 = 1
): GooglePosition {
  const wrapped = ((progress % 1) + 1) % 1;
  const targetMeters = wrapped * road.lengthMeters;
  const cumulative = road.cumulativeMeters;
  let segmentIndex = 1;
  while (segmentIndex < cumulative.length && cumulative[segmentIndex] < targetMeters) {
    segmentIndex += 1;
  }
  segmentIndex = Math.min(segmentIndex, road.path.length - 1);
  const previousMeters = cumulative[segmentIndex - 1] ?? 0;
  const nextMeters = cumulative[segmentIndex] ?? previousMeters;
  const span = Math.max(0.1, nextMeters - previousMeters);
  const localT = clamp((targetMeters - previousMeters) / span, 0, 1);
  const start = road.path[segmentIndex - 1];
  const end = road.path[segmentIndex];
  const baseLat = lerp(start.lat, end.lat, localT);
  const baseLng = lerp(start.lng, end.lng, localT);

  if (laneOffsetMeters === 0) {
    return {
      lat: baseLat,
      lng: baseLng,
      altitude,
    };
  }

  const latRef = ((start.lat + end.lat) * 0.5 * Math.PI) / 180;
  const metersPerLon = 111_320 * Math.max(0.2, Math.cos(latRef));
  const eastMeters = (end.lng - start.lng) * metersPerLon;
  const northMeters = (end.lat - start.lat) * 111_320;
  const lengthMeters = Math.max(1, Math.hypot(eastMeters, northMeters));
  const unitEast = eastMeters / lengthMeters;
  const unitNorth = northMeters / lengthMeters;

  const side = direction === 1 ? 1 : -1;
  const offsetEast = -unitNorth * laneOffsetMeters * side;
  const offsetNorth = unitEast * laneOffsetMeters * side;
  const offsetLat = offsetNorth / 111_320;
  const offsetLng = offsetEast / metersPerLon;
  return {
    lat: baseLat + offsetLat,
    lng: wrapLon(baseLng + offsetLng),
    altitude,
  };
}

function fallbackRoadGrid(lat: number, lon: number, radiusKm: number): TrafficRoad[] {
  const roads: TrafficRoad[] = [];
  const spokeCount = 9;
  const innerMeters = Math.max(400, radiusKm * 220);
  const outerMeters = Math.max(1600, radiusKm * 940);

  for (let index = 0; index < spokeCount; index += 1) {
    const heading = (360 / spokeCount) * index;
    const back = moveWithHeading(lat, lon, heading + 180, innerMeters);
    const front = moveWithHeading(lat, lon, heading, outerMeters);
    const path: GooglePosition[] = [];
    for (let sample = 0; sample <= 16; sample += 1) {
      const t = sample / 16;
      path.push({
        lat: lerp(back.lat, front.lat, t),
        lng: wrapLon(lerp(back.lon, front.lon, t)),
        altitude: 0,
      });
    }
    const normalized = normalizeRoadPath(path);
    const lengths = roadLengths(normalized);
    roads.push({
      id: `fallback-spoke-${index}`,
      highway: "secondary",
      path: normalized,
      cumulativeMeters: lengths.cumulativeMeters,
      lengthMeters: lengths.lengthMeters,
      speedMps: 12,
      trafficWeight: 1,
    });
  }
  return roads;
}

function parseOverpassRoads(payload: Record<string, any>): TrafficRoad[] {
  const elements = Array.isArray(payload.elements) ? payload.elements : [];
  const roads: TrafficRoad[] = [];

  for (const element of elements) {
    if (element?.type !== "way") {
      continue;
    }
    const geometry = Array.isArray(element.geometry) ? element.geometry : null;
    if (!geometry || geometry.length < 2) {
      continue;
    }
    const rawPath: GooglePosition[] = [];
    for (const point of geometry) {
      if (typeof point?.lat !== "number" || typeof point?.lon !== "number") {
        continue;
      }
      rawPath.push({ lat: point.lat, lng: point.lon, altitude: 0 });
    }
    if (rawPath.length < 2) {
      continue;
    }
    const path = normalizeRoadPath(rawPath);
    const lengths = roadLengths(path);
    if (lengths.lengthMeters < 120) {
      continue;
    }
    const highway = String(element.tags?.highway ?? "residential");
    roads.push({
      id: String(element.id ?? roads.length),
      highway,
      path,
      cumulativeMeters: lengths.cumulativeMeters,
      lengthMeters: lengths.lengthMeters,
      speedMps: roadSpeedMps(highway),
      trafficWeight: roadTrafficWeight(highway),
    });
  }

  roads.sort((a, b) => b.lengthMeters - a.lengthMeters);
  return roads.slice(0, TRAFFIC_MAX_ROADS);
}

async function fetchTrafficRoads(lat: number, lon: number, radiusKm: number, signal: AbortSignal): Promise<TrafficRoad[]> {
  const radiusMeters = Math.round(clamp(radiusKm * 1000, 1800, 9000));
  const query = `
[out:json][timeout:25];
(
  way["highway"~"motorway|trunk|primary|secondary|tertiary|residential|unclassified|service|living_street"](around:${radiusMeters},${lat},${lon});
);
out geom;
  `.trim();
  let lastError: unknown = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const body = `data=${encodeURIComponent(query)}`;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body,
        signal,
      });
      if (!response.ok) {
        throw new Error(`Overpass responded ${response.status}`);
      }
      const payload = (await response.json()) as Record<string, any>;
      const roads = parseOverpassRoads(payload);
      if (roads.length > 0) {
        return roads;
      }
      lastError = new Error("No traffic roads returned");
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      lastError = error;
    }
  }

  if (lastError instanceof Error) {
    throw lastError;
  }
  throw new Error("Traffic roads unavailable");
}

function objectRange(obj: TelemetryObject): number {
  if (obj.type === "satellite") {
    return Math.max(380_000, obj.altitude * 1.8);
  }
  if (obj.type === "ship") {
    return 55_000;
  }
  return Math.max(6_000, Math.min(30_000, obj.altitude + 6_000));
}

function objectTilt(obj: TelemetryObject): number {
  if (obj.type === "satellite") {
    return 42;
  }
  if (obj.type === "ship") {
    return 54;
  }
  return 58;
}

function numericMetaValue(obj: TelemetryObject, key: string): number | null {
  const raw = obj.meta[key];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function satelliteCoverageRadiusKm(obj: TelemetryObject, scale: number): number {
  const explicitRadius = numericMetaValue(obj, "coverage_km")
    ?? numericMetaValue(obj, "coverage_radius_km");
  if (explicitRadius && explicitRadius > 0) {
    return clamp(explicitRadius * scale, 80, 3600);
  }

  const swath = numericMetaValue(obj, "swath_km");
  if (swath && swath > 0) {
    return clamp((swath * 0.5) * scale, 80, 2600);
  }

  const altitudeKm = Math.max(10, obj.altitude / 1000);
  const earthKm = 6371;
  const horizonKm = earthKm * Math.acos(earthKm / (earthKm + altitudeKm));
  return clamp((horizonKm * 0.45) * scale, 120, 3200);
}

function areaCamera(range: number, lat: number, lon: number) {
  return {
    center: { lat, lng: lon, altitude: 0 },
    range: Math.max(800, range),
    tilt: range < 5_000 ? 68 : range < 60_000 ? 58 : range < 400_000 ? 50 : 20,
    heading: 0,
  };
}

function safeRemove(element: any) {
  try {
    element?.remove?.();
  } catch {
    // ignore DOM removal failures
  }
}

function setMarkerLabel(marker: any, label: string | null | undefined) {
  const value = typeof label === "string" ? label.trim() : "";
  if (value) {
    marker.label = value;
    return;
  }
  try {
    marker.removeAttribute?.("label");
  } catch {
    // ignore custom-element attribute removal issues
  }
}

function stableHash01(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) & 0xffffffff) / 0xffffffff;
}

export const GlobeView = forwardRef<GlobeHandle, GlobeProps>(function GlobeView(
  {
    onSelect,
    onDisasterSelect,
    onCameraSelect,
    onSelectionAnchorChange,
    onSelectionTelemetryChange,
    onTrackingBreak,
    trackedKey,
    selectedKey,
    selectedDisasterId,
    selectedCameraId,
    layerVisibility,
    showMilitaryAircraft,
    showCivilAircraft,
    showLabels,
    showAircraftTracks,
    showSatelliteOrbits,
    showSatelliteCoverage,
    showSatelliteCoverageBeams,
    showAirspaceLayer,
    showWeatherLayer,
    showRfHeatmap,
    showDisasterLayer,
    showCorrelationLayer,
    showCameraLayer,
    showTrafficFlow,
    satelliteDensity,
    aircraftDensity,
    shipDensity,
    satelliteCoverageDensity,
    satelliteCoverageScale,
    trafficDensity,
    disasterEvents,
    gnssSnapshot,
    cameraSites,
    cameraFocusCenter,
    correlationAlerts,
    mapStyle,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const libsRef = useRef<any>(null);
  const allTelemetryRef = useRef<Map<string, TelemetryObject>>(new Map());
  const telemetryMarkersRef = useRef<Map<string, MarkerRecord>>(new Map());
  const cameraMarkersRef = useRef<Map<string, CameraMarkerRecord>>(new Map());
  const disasterMarkersRef = useRef<Map<string, DisasterMarkerRecord>>(new Map());
  const overlayGroupsRef = useRef<Record<OverlayGroup, any[]>>({
    airspace: [],
    rf: [],
    disaster: [],
    camera: [],
    correlation: [],
    traffic: [],
    satCoverage: [],
  });
  const selectedOrbitRef = useRef<any | null>(null);
  const trackedKeyRef = useRef<string | null>(trackedKey);
  const selectedKeyRef = useRef<string | null>(selectedKey);
  const selectedDisasterIdRef = useRef<string | null>(selectedDisasterId ?? null);
  const selectedCameraIdRef = useRef<string | null>(selectedCameraId ?? null);
  const hoveredKeyRef = useRef<string | null>(null);
  const lastSceneUpdateRef = useRef<number>(0);
  const cameraTransitionUntilRef = useRef<number>(0);
  const lastSelectionEmitRef = useRef<string | null>(null);

  const layerVisibilityRef = useRef(layerVisibility);
  const showMilitaryRef = useRef(showMilitaryAircraft);
  const showCivilRef = useRef(showCivilAircraft);
  const showLabelsRef = useRef(showLabels);
  const showAircraftTracksRef = useRef(showAircraftTracks);
  const showSatelliteOrbitsRef = useRef(showSatelliteOrbits);
  const showSatelliteCoverageRef = useRef(showSatelliteCoverage);
  const showSatelliteCoverageBeamsRef = useRef(showSatelliteCoverageBeams);
  const showAirspaceRef = useRef(showAirspaceLayer);
  const showWeatherRef = useRef(showWeatherLayer);
  const showRfRef = useRef(showRfHeatmap);
  const showDisasterRef = useRef(showDisasterLayer);
  const showCorrelationRef = useRef(showCorrelationLayer);
  const showCameraRef = useRef(showCameraLayer);
  const showTrafficFlowRef = useRef(showTrafficFlow);
  const satelliteDensityRef = useRef(clamp(satelliteDensity, 0.08, 1));
  const aircraftDensityRef = useRef(clamp(aircraftDensity, 0.08, 1));
  const shipDensityRef = useRef(clamp(shipDensity, 0.08, 1));
  const satelliteCoverageDensityRef = useRef(clamp(satelliteCoverageDensity, 0.3, 2.2));
  const satelliteCoverageScaleRef = useRef(clamp(satelliteCoverageScale, 0.5, 1.8));
  const trafficDensityRef = useRef(clamp(trafficDensity, 0.2, 2.6));
  const disasterEventsRef = useRef(disasterEvents);
  const gnssSnapshotRef = useRef(gnssSnapshot);
  const cameraSitesRef = useRef(cameraSites);
  const cameraFocusCenterRef = useRef(cameraFocusCenter ?? null);
  const correlationAlertsRef = useRef(correlationAlerts);
  const trafficRoadsRef = useRef<TrafficRoad[]>([]);
  const trafficParticlesRef = useRef<TrafficParticle[]>([]);
  const trafficFetchSeqRef = useRef(0);
  const trafficFetchAbortRef = useRef<AbortController | null>(null);
  const trafficRoadCacheRef = useRef<Map<string, { timestampMs: number; roads: TrafficRoad[] }>>(new Map());
  const lastCoverageRefreshRef = useRef(0);

  const onSelectRef = useRef(onSelect);
  const onDisasterSelectRef = useRef(onDisasterSelect);
  const onCameraSelectRef = useRef(onCameraSelect);
  const onSelectionAnchorChangeRef = useRef(onSelectionAnchorChange);
  const onSelectionTelemetryChangeRef = useRef(onSelectionTelemetryChange);
  const onTrackingBreakRef = useRef(onTrackingBreak);

  function getSelectedAnchorElement(): HTMLElement | null {
    if (selectedKeyRef.current) {
      return telemetryMarkersRef.current.get(selectedKeyRef.current)?.root ?? null;
    }
    if (selectedDisasterIdRef.current) {
      return disasterMarkersRef.current.get(selectedDisasterIdRef.current)?.root ?? null;
    }
    if (selectedCameraIdRef.current) {
      return cameraMarkersRef.current.get(selectedCameraIdRef.current)?.root ?? null;
    }
    return null;
  }

  function emitSelectionAnchor() {
    const callback = onSelectionAnchorChangeRef.current;
    if (!callback) {
      return;
    }
    const anchorElement = getSelectedAnchorElement();
    if (!anchorElement) {
      callback({ x: 0, y: 0, visible: false });
      return;
    }
    const rect = anchorElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      callback({ x: 0, y: 0, visible: false });
      return;
    }
    callback({
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      visible: true,
    });
  }

  function emitSelectedTelemetry() {
    const callback = onSelectionTelemetryChangeRef.current;
    if (!callback) {
      return;
    }
    const key = selectedKeyRef.current;
    if (!key) {
      if (lastSelectionEmitRef.current !== "") {
        lastSelectionEmitRef.current = "";
        callback(null);
      }
      return;
    }
    const record = telemetryMarkersRef.current.get(key);
    if (!record) {
      callback(null);
      return;
    }
    lastSelectionEmitRef.current = key;
    callback(record.telemetry);
  }

  function clearOverlayGroup(group: OverlayGroup) {
    for (const item of overlayGroupsRef.current[group]) {
      safeRemove(item);
    }
    overlayGroupsRef.current[group] = [];
  }

  function appendOverlay(group: OverlayGroup, element: any) {
    if (!mapRef.current) {
      return;
    }
    mapRef.current.append(element);
    overlayGroupsRef.current[group].push(element);
  }

  function densityVisible(obj: TelemetryObject, key: string): boolean {
    if (selectedKeyRef.current === key || trackedKeyRef.current === key) {
      return true;
    }
    if (obj.type === "satellite") {
      return stableHash01(key) <= satelliteDensityRef.current;
    }
    if (obj.type === "aircraft") {
      return stableHash01(key) <= aircraftDensityRef.current;
    }
    if (obj.type === "ship") {
      return stableHash01(key) <= shipDensityRef.current;
    }
    return false;
  }

  function refreshMarkerAppearance(record: MarkerRecord) {
    const visible = telemetryVisible(record.telemetry, layerVisibilityRef.current, showMilitaryRef.current, showCivilRef.current)
      && densityVisible(record.telemetry, record.key);
    record.marker.style.display = visible ? "" : "none";
    const isSelected = selectedKeyRef.current === record.key;
    const isTracked = trackedKeyRef.current === record.key;
    const isHovered = hoveredKeyRef.current === record.key;
    const showLabel = visible && (showLabelsRef.current || isSelected || isTracked || isHovered);
    setMarkerLabel(record.marker, showLabel ? displayName(record.telemetry) : null);
    record.marker.title = displayName(record.telemetry);
    record.marker.sizePreserved = true;
    record.pin.background = markerColor(record.telemetry);
    record.pin.borderColor = isSelected || isTracked ? "#e7fbff" : "#07131c";
    applyPinGlyph(record.pin, telemetryGlyph(record.telemetry));
    record.pin.scale = isSelected || isTracked ? 0.82 : isHovered ? 0.7 : 0.58;
    if (record.trailLine) {
      record.trailLine.style.display = visible && showAircraftTracksRef.current && record.telemetry.type === "aircraft" ? "" : "none";
    }
  }

  function shouldMaterialize(obj: TelemetryObject, key: string) {
    if (selectedKeyRef.current === key || trackedKeyRef.current === key) {
      return true;
    }
    return telemetryVisible(obj, layerVisibilityRef.current, showMilitaryRef.current, showCivilRef.current)
      && densityVisible(obj, key);
  }

  function materializeVisibleTelemetry() {
    for (const [key, obj] of allTelemetryRef.current.entries()) {
      if (!telemetryMarkersRef.current.has(key) && shouldMaterialize(obj, key)) {
        createTelemetryMarker(obj, key);
      }
    }
    for (const [key, record] of Array.from(telemetryMarkersRef.current.entries())) {
      if (selectedKeyRef.current === key || trackedKeyRef.current === key) {
        continue;
      }
      if (!shouldMaterialize(record.telemetry, key)) {
        safeRemove(record.trailLine);
        safeRemove(record.marker);
        telemetryMarkersRef.current.delete(key);
      }
    }
    if (showSatelliteCoverageRef.current) {
      rebuildSatelliteCoverageLayer();
    }
  }

  function updateTrail(record: MarkerRecord, nextPosition: GooglePosition) {
    if (record.telemetry.type !== "aircraft") {
      return;
    }
    const last = record.trailPath[record.trailPath.length - 1];
    if (!last || haversineKm(last.lat, last.lng, nextPosition.lat, nextPosition.lng) * 1000 >= MIN_TRAIL_STEP_METERS) {
      record.trailPath.push(nextPosition);
      if (record.trailPath.length > MAX_AIRCRAFT_TRAIL_POINTS) {
        record.trailPath.shift();
      }
    }

    if (!libsRef.current?.maps3d || !mapRef.current) {
      return;
    }
    if (record.trailPath.length < 2 || !showAircraftTracksRef.current) {
      if (record.trailLine) {
        safeRemove(record.trailLine);
        record.trailLine = null;
      }
      return;
    }

    const color = markerColor(record.telemetry);
    if (!record.trailLine) {
      record.trailLine = new libsRef.current.maps3d.Polyline3DElement({
        path: [...record.trailPath],
        strokeColor: color,
        strokeWidth: isMilitaryAircraft(record.telemetry) ? 3 : 2,
        altitudeMode: "ABSOLUTE",
        drawsOccludedSegments: false,
      });
      mapRef.current.append(record.trailLine);
    } else {
      record.trailLine.path = [...record.trailPath];
      record.trailLine.strokeColor = color;
      record.trailLine.strokeWidth = isMilitaryAircraft(record.telemetry) ? 3 : 2;
    }
    record.trailLine.style.display = telemetryVisible(record.telemetry, layerVisibilityRef.current, showMilitaryRef.current, showCivilRef.current) ? "" : "none";
  }

  function refreshSelectedOrbit() {
    if (!libsRef.current?.maps3d || !mapRef.current) {
      return;
    }
    const selectedOrbitKey = trackedKeyRef.current ?? selectedKeyRef.current;
    if (!selectedOrbitKey || !showSatelliteOrbitsRef.current) {
      safeRemove(selectedOrbitRef.current);
      selectedOrbitRef.current = null;
      return;
    }
    const record = telemetryMarkersRef.current.get(selectedOrbitKey);
    if (!record || record.telemetry.type !== "satellite") {
      safeRemove(selectedOrbitRef.current);
      selectedOrbitRef.current = null;
      return;
    }
    const coordinates = estimateSatelliteOrbit(record.telemetry);
    if (!selectedOrbitRef.current) {
      selectedOrbitRef.current = new libsRef.current.maps3d.Polyline3DElement({
        path: coordinates,
        strokeColor: markerColor(record.telemetry),
        strokeWidth: 2,
        altitudeMode: "ABSOLUTE",
        drawsOccludedSegments: false,
      });
      mapRef.current.append(selectedOrbitRef.current);
      return;
    }
    selectedOrbitRef.current.path = coordinates;
    selectedOrbitRef.current.strokeColor = markerColor(record.telemetry);
    selectedOrbitRef.current.style.display = "";
  }

  function rebuildSatelliteCoverageLayer() {
    clearOverlayGroup("satCoverage");
    if (!showSatelliteCoverageRef.current || !layerVisibilityRef.current.satellite || !libsRef.current?.maps3d || !mapRef.current) {
      return;
    }

    const nowSec = Date.now() / 1000;
    const mapCenter = mapRef.current?.center ?? null;
    const centerLat = typeof mapCenter?.lat === "number" ? mapCenter.lat : 0;
    const centerLon = typeof mapCenter?.lng === "number" ? mapCenter.lng : 0;
    const range = Number(mapRef.current?.range ?? 900_000);
    const cameraAreaRadiusKm = clamp(range / 2300, 60, 4200);
    const includeGlobal = range >= 7_000_000;

    const localCandidates: Array<{
      record: MarkerRecord;
      projected: GooglePosition;
      radiusKm: number;
      score: number;
      isFocused: boolean;
    }> = [];
    const globalCandidates: Array<{
      record: MarkerRecord;
      projected: GooglePosition;
      radiusKm: number;
      score: number;
      isFocused: boolean;
    }> = [];
    for (const record of telemetryMarkersRef.current.values()) {
      if (record.telemetry.type !== "satellite" || record.marker.style.display === "none") {
        continue;
      }
      const isFocused = record.key === selectedKeyRef.current || record.key === trackedKeyRef.current;
      const projected = predictedTelemetry(record.telemetry, nowSec);
      const radiusKm = satelliteCoverageRadiusKm(record.telemetry, satelliteCoverageScaleRef.current);
      const distanceKm = haversineKm(centerLat, centerLon, projected.lat, projected.lng);
      const intersectsCamera = distanceKm <= (cameraAreaRadiusKm + radiusKm);
      const score = isFocused ? -10_000 : distanceKm - (radiusKm * 0.35);
      const candidate = { record, projected, radiusKm, score, isFocused };
      if (intersectsCamera || isFocused) {
        localCandidates.push(candidate);
      } else {
        globalCandidates.push(candidate);
      }
    }

    localCandidates.sort((a, b) => a.score - b.score);
    globalCandidates.sort((a, b) => a.score - b.score);

    const maxFootprints = Math.round(
      clamp(
        (16 + (satelliteDensityRef.current * 72)) * satelliteCoverageDensityRef.current,
        10,
        MAX_SATELLITE_COVERAGE_FOOTPRINTS
      )
    );

    const candidates = [...localCandidates];
    if (candidates.length < maxFootprints && globalCandidates.length > 0) {
      const additional = includeGlobal
        ? maxFootprints - candidates.length
        : Math.max(8, Math.round(16 * satelliteCoverageDensityRef.current));
      candidates.push(...globalCandidates.slice(0, Math.min(additional, maxFootprints - candidates.length)));
    }

    let drawn = 0;
    let beamsDrawn = 0;
    const beamCap = Math.round(clamp(18 * satelliteCoverageDensityRef.current, 8, 36));
    for (const candidate of candidates) {
      if (drawn >= maxFootprints) {
        break;
      }
      const { record, isFocused, projected, radiusKm } = candidate;
      const satellitePoint = {
        lat: projected.lat,
        lng: projected.lng,
        altitude: Math.max(500, record.telemetry.altitude),
      };
      const ringPath = circleCoordinates(projected.lat, projected.lng, radiusKm, isFocused ? 44 : 26);
      const footprint = new libsRef.current.maps3d.Polygon3DElement({
        path: ringPath,
        fillColor: isFocused ? "rgba(82,224,255,0.22)" : "rgba(82,224,255,0.12)",
        strokeColor: isFocused ? "rgba(191,247,255,0.98)" : "rgba(113,212,240,0.76)",
        strokeWidth: isFocused ? 2 : 1,
        altitudeMode: "CLAMP_TO_GROUND",
      });
      appendOverlay("satCoverage", footprint);

      const ringLine = new libsRef.current.maps3d.Polyline3DElement({
        path: ringPath.map((point) => ({ lat: point.lat, lng: point.lng, altitude: 120 })),
        strokeColor: isFocused ? "rgba(184,246,255,0.95)" : "rgba(124,224,247,0.62)",
        strokeWidth: isFocused ? 2.2 : 1.2,
        altitudeMode: "ABSOLUTE",
        drawsOccludedSegments: true,
      });
      appendOverlay("satCoverage", ringLine);

      if (showSatelliteCoverageBeamsRef.current && (isFocused || beamsDrawn < beamCap)) {
        const downlink = new libsRef.current.maps3d.Polyline3DElement({
          path: [satellitePoint, { lat: projected.lat, lng: projected.lng, altitude: 0 }],
          strokeColor: isFocused ? "rgba(183,247,255,0.98)" : "rgba(128,226,246,0.72)",
          strokeWidth: isFocused ? 2.6 : 1.8,
          altitudeMode: "ABSOLUTE",
          drawsOccludedSegments: true,
        });
        appendOverlay("satCoverage", downlink);
        beamsDrawn += 1;

        if (isFocused) {
          const spokes = [0, 6, 12, 18]
            .map((index) => ringPath[index])
            .filter((point): point is GooglePosition => Boolean(point))
            .map((point) => new libsRef.current.maps3d.Polyline3DElement({
              path: [
                satellitePoint,
                { lat: point.lat, lng: point.lng, altitude: 0 },
              ],
              strokeColor: "rgba(167,239,255,0.82)",
              strokeWidth: 1.9,
              altitudeMode: "ABSOLUTE",
              drawsOccludedSegments: true,
            }));
          for (const spoke of spokes) {
            appendOverlay("satCoverage", spoke);
          }
        }
      }
      drawn += 1;
    }
  }

  function createTelemetryMarker(obj: TelemetryObject, key: string) {
    const libs = libsRef.current;
    if (!libs?.maps3d || !libs?.marker || !mapRef.current) {
      return;
    }
    const nextPosition = predictedTelemetry(obj, Date.now() / 1000);
    const pin = createPin(libs.marker, {
      background: markerColor(obj),
      borderColor: "#07131c",
      glyphColor: "#07131c",
      ...telemetryGlyph(obj),
      scale: 0.58,
    });
    const marker = new libs.maps3d.Marker3DInteractiveElement({
      position: nextPosition,
      altitudeMode: "ABSOLUTE",
      drawsWhenOccluded: false,
      sizePreserved: true,
    });
    marker.append(pin);
    marker.addEventListener("gmp-click", (event: Event) => {
      event.stopPropagation();
      onSelectRef.current(key, { focus: true, track: true });
    });
    marker.addEventListener("mouseenter", () => {
      hoveredKeyRef.current = key;
      const record = telemetryMarkersRef.current.get(key);
      if (record) {
        refreshMarkerAppearance(record);
      }
      emitSelectionAnchor();
    });
    marker.addEventListener("mouseleave", () => {
      if (hoveredKeyRef.current === key) {
        hoveredKeyRef.current = null;
      }
      const record = telemetryMarkersRef.current.get(key);
      if (record) {
        refreshMarkerAppearance(record);
      }
      emitSelectionAnchor();
    });
    mapRef.current.append(marker);

    const record: MarkerRecord = {
      key,
      type: obj.type,
      telemetry: obj,
      marker,
      root: marker,
      pin,
      trailPath: obj.type === "aircraft" ? [nextPosition] : [],
      trailLine: null,
    };
    telemetryMarkersRef.current.set(key, record);
    refreshMarkerAppearance(record);
    updateTrail(record, nextPosition);
  }

  function rebuildAirspaceLayer() {
    clearOverlayGroup("airspace");
    if (!showAirspaceRef.current || !libsRef.current?.maps3d) {
      return;
    }
    for (const zone of FIR_ZONES) {
      const polygon = new libsRef.current.maps3d.Polygon3DElement({
        path: zone.points.map(([lon, lat]) => ({ lat, lng: lon, altitude: 0 })),
        fillColor: "rgba(76,166,255,0.10)",
        strokeColor: "rgba(94,194,255,0.62)",
        strokeWidth: 1,
        altitudeMode: "CLAMP_TO_GROUND",
      });
      appendOverlay("airspace", polygon);
    }
    for (const zone of TFR_ZONES) {
      const ring = new libsRef.current.maps3d.Polygon3DElement({
        path: circleCoordinates(zone.lat, zone.lon, zone.radiusKm),
        fillColor: "rgba(255,86,86,0.15)",
        strokeColor: "rgba(255,112,112,0.78)",
        strokeWidth: 1,
        altitudeMode: "CLAMP_TO_GROUND",
      });
      appendOverlay("airspace", ring);
    }
  }

  function rebuildRfLayer() {
    clearOverlayGroup("rf");
    if (!showRfRef.current || !libsRef.current?.maps3d) {
      return;
    }
    for (const cell of gnssSnapshotRef.current.cells.slice(0, 900)) {
      const polygon = new libsRef.current.maps3d.Polygon3DElement({
        path: cell.boundary.map(([lon, lat]) => ({ lat, lng: lon, altitude: 0 })),
        fillColor: cell.kind === "jamming" ? "rgba(255,79,79,0.25)" : "rgba(255,143,79,0.24)",
        strokeColor: cell.kind === "jamming" ? "rgba(255,111,97,0.8)" : "rgba(255,177,93,0.8)",
        strokeWidth: 1,
        altitudeMode: "CLAMP_TO_GROUND",
      });
      appendOverlay("rf", polygon);
    }
    for (const event of gnssSnapshotRef.current.events.slice(0, 120)) {
      if (!libsRef.current?.marker) {
        break;
      }
      const marker = new libsRef.current.maps3d.Marker3DInteractiveElement({
        position: { lat: event.lat, lng: event.lon, altitude: 0 },
        altitudeMode: "CLAMP_TO_GROUND",
        drawsWhenOccluded: false,
        sizePreserved: true,
      });
      const color = event.kind === "jamming" ? "#ff6f61" : "#ffb15d";
      const pin = createPin(libsRef.current.marker, {
        background: color,
        borderColor: "#2a1208",
        glyphColor: "#1b0904",
        ...rfGlyph(event.kind),
        scale: 0.66,
      });
      setMarkerLabel(marker, `${event.kind.toUpperCase()} ${event.affectedFlights}`);
      marker.append(pin);
      appendOverlay("rf", marker);
    }
  }

  function rebuildDisasterLayer() {
    clearOverlayGroup("disaster");
    disasterMarkersRef.current.clear();
    if (!showDisasterRef.current || !libsRef.current?.maps3d) {
      return;
    }
    for (const event of disasterEventsRef.current.slice(0, 400)) {
      if (!libsRef.current?.marker) {
        break;
      }
      const marker = new libsRef.current.maps3d.Marker3DInteractiveElement({
        position: { lat: event.lat, lng: event.lon, altitude: 0 },
        altitudeMode: "CLAMP_TO_GROUND",
        drawsWhenOccluded: false,
        sizePreserved: true,
      });
      const pin = createPin(libsRef.current.marker, {
        background: disasterColor(event.category),
        borderColor: "#2a0909",
        glyphColor: "#1a0904",
        ...disasterGlyph(event.category),
        scale: 0.64,
      });
      setMarkerLabel(marker, event.title);
      marker.title = event.title;
      marker.append(pin);
      marker.addEventListener("gmp-click", (domEvent: Event) => {
        domEvent.stopPropagation();
        onDisasterSelectRef.current?.(event.id);
      });
      appendOverlay("disaster", marker);
      disasterMarkersRef.current.set(event.id, { id: event.id, marker, root: marker, pin });
    }
  }

  function rebuildCameraLayer() {
    clearOverlayGroup("camera");
    cameraMarkersRef.current.clear();
    if (!showCameraRef.current || !libsRef.current?.maps3d) {
      return;
    }
    const focus = cameraFocusCenterRef.current;
    if (!focus) {
      return;
    }
    let count = 0;
    for (const camera of cameraSitesRef.current) {
      const distanceKm = haversineKm(focus.lat, focus.lon, camera.lat, camera.lon);
      if (distanceKm > focus.radiusKm) {
        continue;
      }
      if (count >= 140) {
        break;
      }
      if (!libsRef.current?.marker) {
        break;
      }
      const marker = new libsRef.current.maps3d.Marker3DInteractiveElement({
        position: { lat: camera.lat, lng: camera.lon, altitude: 0 },
        altitudeMode: "CLAMP_TO_GROUND",
        drawsWhenOccluded: false,
        sizePreserved: true,
      });
      const color = camera.status.toLowerCase() === "offline" || camera.status.toLowerCase() === "down"
        ? "#77889a"
        : camera.kind === "traffic"
          ? "#ffcb6f"
          : "#8be0ff";
      const pin = createPin(libsRef.current.marker, {
        background: color,
        borderColor: selectedCameraIdRef.current === camera.id ? "#e7fbff" : "#0a1722",
        glyphColor: "#08131c",
        ...cameraGlyph(camera.kind),
        scale: selectedCameraIdRef.current === camera.id ? 0.74 : 0.56,
      });
      setMarkerLabel(marker, selectedCameraIdRef.current === camera.id ? camera.title : null);
      marker.title = camera.title;
      marker.append(pin);
      marker.addEventListener("gmp-click", (domEvent: Event) => {
        domEvent.stopPropagation();
        onCameraSelectRef.current?.(camera.id);
      });
      appendOverlay("camera", marker);
      cameraMarkersRef.current.set(camera.id, { id: camera.id, marker, root: marker, pin });
      count += 1;
    }
  }

  function clearTrafficFlowLayer() {
    clearOverlayGroup("traffic");
    trafficParticlesRef.current = [];
    trafficRoadsRef.current = [];
  }

  function buildTrafficParticles(roads: TrafficRoad[]) {
    clearOverlayGroup("traffic");
    trafficParticlesRef.current = [];
    trafficRoadsRef.current = roads;
    if (!showTrafficFlowRef.current || !libsRef.current?.maps3d || !libsRef.current?.marker || !mapRef.current) {
      return;
    }
    if (roads.length === 0) {
      return;
    }

    const mapCenter = mapRef.current?.center ?? null;
    const centerLat = typeof mapCenter?.lat === "number" ? mapCenter.lat : 0;
    const centerLon = typeof mapCenter?.lng === "number" ? mapCenter.lng : 0;
    const weightedMeters = roads.reduce((sum, road) => sum + road.lengthMeters * road.trafficWeight, 0);
    const range = Number(mapRef.current?.range ?? 140_000);
    const focusBoost = clamp(260_000 / Math.max(26_000, range), 0.9, 2.5);
    const networkBoost = clamp(roads.length / 140, 0.82, 2);
    const densityScale = clamp(trafficDensityRef.current, 0.2, 2.6);
    const particleCount = Math.round(
      clamp((weightedMeters / 650) * focusBoost * networkBoost * densityScale, TRAFFIC_MIN_PARTICLES, TRAFFIC_MAX_PARTICLES)
    );
    const weightedRoads = roads.map((road, index) => {
      const mid = road.path[Math.floor(road.path.length / 2)];
      const centerBias = 1 / (1 + haversineKm(centerLat, centerLon, mid.lat, mid.lng) * 0.38);
      const weight = road.lengthMeters * road.trafficWeight * (0.4 + centerBias);
      return { index, weight };
    });
    const weightTotal = weightedRoads.reduce((sum, value) => sum + value.weight, 0);
    if (weightTotal <= 0) {
      return;
    }

    const allocations: number[] = roads.map(() => 0);
    let assigned = 0;
    for (const item of weightedRoads) {
      const share = item.weight / weightTotal;
      const count = Math.floor(share * particleCount);
      allocations[item.index] = count;
      assigned += count;
    }
    weightedRoads.sort((a, b) => b.weight - a.weight);
    let remainder = Math.max(0, particleCount - assigned);
    let remainderIndex = 0;
    while (remainder > 0 && weightedRoads.length > 0) {
      const roadIndex = weightedRoads[remainderIndex % weightedRoads.length].index;
      allocations[roadIndex] += 1;
      remainder -= 1;
      remainderIndex += 1;
    }

    let particleIndex = 0;
    for (let roadIndex = 0; roadIndex < roads.length; roadIndex += 1) {
      const road = roads[roadIndex];
      const roadParticles = allocations[roadIndex] ?? 0;
      if (!road || road.lengthMeters < 5 || roadParticles <= 0) {
        continue;
      }
      for (let localIndex = 0; localIndex < roadParticles; localIndex += 1) {
        const progress = ((localIndex + Math.random() * 0.8) / roadParticles) % 1;
        const direction: 1 | -1 = (particleIndex + roadIndex) % 2 === 0 ? 1 : -1;
        const laneOffsetMeters = 1.6 + (localIndex % 3) * 0.75 + Math.random() * 0.45;
        const altitude = 4 + Math.random() * 6;
        const speedBase = road.speedMps * (0.68 + Math.random() * 0.64);
        const markerScale = 0.54 + Math.random() * 0.22;
        const withTrail = particleIndex < Math.round(particleCount * 0.4);
        particleIndex += 1;

        const marker = new libsRef.current.maps3d.Marker3DInteractiveElement({
          position: roadPointAt(road, progress, altitude, laneOffsetMeters, direction),
          altitudeMode: "ABSOLUTE",
          drawsWhenOccluded: true,
          sizePreserved: true,
        });
        const pin = createPin(libsRef.current.marker, {
          background: "#fff3cc",
          borderColor: "#ffd670",
          glyphColor: "#13212b",
          glyphText: ".",
          scale: markerScale,
        });
        marker.append(pin);
        appendOverlay("traffic", marker);

        let trailLine: any | null = null;
        const seed = roadPointAt(road, progress, altitude, laneOffsetMeters, direction);
        const trailPath: GooglePosition[] = [seed];
        if (withTrail && libsRef.current?.maps3d) {
          trailLine = new libsRef.current.maps3d.Polyline3DElement({
            path: trailPath,
            strokeColor: "rgba(255,236,184,0.76)",
            strokeWidth: 1.8,
            altitudeMode: "ABSOLUTE",
            drawsOccludedSegments: true,
          });
          appendOverlay("traffic", trailLine);
        }
        trafficParticlesRef.current.push({
          marker,
          roadIndex,
          progress,
          direction,
          laneOffsetMeters,
          speedMps: speedBase,
          altitude,
          trailLine,
          trailPath,
        });
      }
    }
  }

  function trafficFocusKey(lat: number, lon: number, radiusKm: number): string {
    return `${lat.toFixed(2)}:${lon.toFixed(2)}:${radiusKm.toFixed(1)}`;
  }

  async function rebuildTrafficFlowLayer(forceRefresh = false) {
    if (!showTrafficFlowRef.current || !libsRef.current?.maps3d || !libsRef.current?.marker || !mapRef.current) {
      clearTrafficFlowLayer();
      trafficFetchAbortRef.current?.abort();
      trafficFetchAbortRef.current = null;
      return;
    }
    const mapCenter = mapRef.current?.center ?? null;
    const focus = cameraFocusCenterRef.current;
    const queryLat = typeof mapCenter?.lat === "number" ? mapCenter.lat : (focus?.lat ?? NaN);
    const queryLon = typeof mapCenter?.lng === "number" ? mapCenter.lng : (focus?.lon ?? NaN);
    if (!Number.isFinite(queryLat) || !Number.isFinite(queryLon)) {
      clearTrafficFlowLayer();
      return;
    }

    const range = Number(mapRef.current?.range ?? 120_000);
    const baseRadiusKm = clamp(range / 22_000, 2.4, 14);
    const focusRadiusKm = focus ? clamp(focus.radiusKm * 0.22, 3, 14) : baseRadiusKm;
    const trafficRadiusKm = clamp(Math.max(baseRadiusKm, focusRadiusKm), 2.4, 14);
    const cacheKey = trafficFocusKey(queryLat, queryLon, trafficRadiusKm);
    const cached = trafficRoadCacheRef.current.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.timestampMs <= TRAFFIC_REFRESH_MS) {
      buildTrafficParticles(cached.roads);
      return;
    }

    trafficFetchSeqRef.current += 1;
    const fetchSeq = trafficFetchSeqRef.current;
    trafficFetchAbortRef.current?.abort();
    const controller = new AbortController();
    trafficFetchAbortRef.current = controller;

    try {
      const liveRoads = await fetchTrafficRoads(queryLat, queryLon, trafficRadiusKm, controller.signal);
      if (controller.signal.aborted || fetchSeq !== trafficFetchSeqRef.current) {
        return;
      }
      trafficRoadCacheRef.current.set(cacheKey, {
        timestampMs: Date.now(),
        roads: liveRoads,
      });
      buildTrafficParticles(liveRoads);
    } catch (error) {
      if (controller.signal.aborted) {
        return;
      }
      if (cached) {
        buildTrafficParticles(cached.roads);
        return;
      }
      const fallback = fallbackRoadGrid(queryLat, queryLon, trafficRadiusKm);
      buildTrafficParticles(fallback);
      if (fallback.length === 0) {
        clearTrafficFlowLayer();
      }
      console.warn("Traffic flow overlay fallback active", error);
    } finally {
      if (trafficFetchAbortRef.current === controller) {
        trafficFetchAbortRef.current = null;
      }
    }
  }

  function updateTrafficFlow(deltaSeconds: number) {
    if (!showTrafficFlowRef.current || trafficParticlesRef.current.length === 0 || trafficRoadsRef.current.length === 0) {
      return;
    }
    const delta = clamp(deltaSeconds, 0, 0.22);
    for (const particle of trafficParticlesRef.current) {
      const road = trafficRoadsRef.current[particle.roadIndex];
      if (!road || road.lengthMeters <= 1) {
        continue;
      }
      particle.progress = (particle.progress + ((particle.speedMps * particle.direction) * delta) / road.lengthMeters) % 1;
      const nextPosition = roadPointAt(
        road,
        particle.progress,
        particle.altitude,
        particle.laneOffsetMeters,
        particle.direction
      );
      particle.marker.position = nextPosition;
      if (particle.trailLine) {
        particle.trailPath.push(nextPosition);
        while (particle.trailPath.length > 5) {
          particle.trailPath.shift();
        }
        particle.trailLine.path = [...particle.trailPath];
      }
    }
  }

  function rebuildCorrelationLayer() {
    clearOverlayGroup("correlation");
    if (!showCorrelationRef.current || !libsRef.current?.maps3d) {
      return;
    }
    for (const alert of correlationAlertsRef.current.slice(0, 48)) {
      const mil = telemetryMarkersRef.current.get(alert.milKey)?.telemetry;
      const ship = telemetryMarkersRef.current.get(alert.shipKey)?.telemetry;
      if (!mil || !ship) {
        continue;
      }
      const line = new libsRef.current.maps3d.Polyline3DElement({
        path: [predictedTelemetry(mil, Date.now() / 1000), predictedTelemetry(ship, Date.now() / 1000)],
        strokeColor: correlationColor(alert.severity),
        strokeWidth: alert.severity === "high" ? 3 : 2,
        altitudeMode: "ABSOLUTE",
        drawsOccludedSegments: false,
      });
      appendOverlay("correlation", line);
    }
  }

  function setCameraState(next: { center: GooglePosition; range: number; tilt: number; heading: number }, animate = false) {
    const map = mapRef.current;
    if (!map) {
      return;
    }
    if (animate && typeof map.flyCameraTo === "function") {
      cameraTransitionUntilRef.current = Date.now() + 1200;
      map.flyCameraTo({
        endCamera: {
          center: next.center,
          range: next.range,
          tilt: next.tilt,
          heading: next.heading,
        },
        durationMillis: 1100,
      });
      return;
    }
    map.center = next.center;
    map.range = next.range;
    map.tilt = next.tilt;
    map.heading = next.heading;
  }

  function focusObjectInternal(key: string, animate: boolean) {
    let record = telemetryMarkersRef.current.get(key);
    if (!record) {
      const obj = allTelemetryRef.current.get(key);
      if (obj) {
        createTelemetryMarker(obj, key);
        record = telemetryMarkersRef.current.get(key);
      }
    }
    if (!record) {
      return;
    }
    const position = predictedTelemetry(record.telemetry, Date.now() / 1000);
    setCameraState({
      center: { lat: position.lat, lng: position.lng, altitude: 0 },
      range: objectRange(record.telemetry),
      tilt: objectTilt(record.telemetry),
      heading: record.telemetry.heading,
    }, animate);
  }

  function focusAreaInternal(lat: number, lon: number, altitudeMeters: number, animate: boolean) {
    setCameraState(areaCamera(altitudeMeters, lat, lon), animate);
  }

  useImperativeHandle(ref, () => ({
    upsertObject(obj: TelemetryObject) {
      const key = `${obj.type}:${obj.id}`;
      allTelemetryRef.current.set(key, obj);
      const nextPosition = predictedTelemetry(obj, Date.now() / 1000);
      const existing = telemetryMarkersRef.current.get(key);
      if (!existing) {
        if (shouldMaterialize(obj, key)) {
          createTelemetryMarker(obj, key);
        }
        refreshSelectedOrbit();
        rebuildCorrelationLayer();
        emitSelectionAnchor();
        emitSelectedTelemetry();
        return;
      }
      existing.telemetry = obj;
      existing.marker.position = nextPosition;
      refreshMarkerAppearance(existing);
      updateTrail(existing, nextPosition);
      if (selectedKeyRef.current === key) {
        emitSelectedTelemetry();
      }
      if (key === selectedKeyRef.current || key === trackedKeyRef.current) {
        refreshSelectedOrbit();
      }
    },

    setLayerVisibility(layer: TelemetryType, visible: boolean) {
      layerVisibilityRef.current = { ...layerVisibilityRef.current, [layer]: visible };
      for (const record of telemetryMarkersRef.current.values()) {
        if (record.type === layer) {
          refreshMarkerAppearance(record);
        }
      }
      refreshSelectedOrbit();
      emitSelectionAnchor();
    },

    focusObject(key: string) {
      focusObjectInternal(key, true);
    },

    focusArea(lat: number, lon: number, altitudeMeters = 380_000) {
      focusAreaInternal(lat, lon, altitudeMeters, true);
    },
  }), []);

  useEffect(() => {
    let cancelled = false;

    const initialize = async () => {
      if (!containerRef.current) {
        return;
      }
      const maps = await loadGoogleMaps(GOOGLE_MAPS_API_KEY);
      const [maps3d, marker] = await Promise.all([
        maps.importLibrary("maps3d"),
        maps.importLibrary("marker"),
      ]);
      if (cancelled || !containerRef.current) {
        return;
      }
      libsRef.current = { maps3d, marker };
      const map = new maps3d.Map3DElement({
        center: { lat: 20, lng: 0, altitude: 0 },
        range: 18_000_000,
        tilt: 10,
        heading: 0,
        mode: maps3d.MapMode?.SATELLITE ?? "SATELLITE",
        gestureHandling: maps3d.GestureHandling?.GREEDY ?? "GREEDY",
      });
      map.style.width = "100%";
      map.style.height = "100%";
      containerRef.current.innerHTML = "";
      containerRef.current.append(map);
      mapRef.current = map;

      map.addEventListener("gmp-click", (event: Event) => {
        if (event.target === map) {
          onSelectRef.current(null);
          onDisasterSelectRef.current?.(null);
          onCameraSelectRef.current?.(null);
        }
      });

      const breakTracking = () => {
        if (!trackedKeyRef.current) {
          return;
        }
        onTrackingBreakRef.current?.();
      };
      map.addEventListener("wheel", breakTracking, { passive: true });
      map.addEventListener("pointerdown", breakTracking);

      rebuildAirspaceLayer();
      rebuildRfLayer();
      rebuildDisasterLayer();
      rebuildCameraLayer();
      rebuildCorrelationLayer();
      void rebuildTrafficFlowLayer();
      rebuildSatelliteCoverageLayer();
      emitSelectionAnchor();
      emitSelectedTelemetry();
    };

    void initialize().catch((error) => {
      console.error("Failed to initialize GoogleGlobeView", error);
    });

    return () => {
      cancelled = true;
      safeRemove(selectedOrbitRef.current);
      selectedOrbitRef.current = null;
      allTelemetryRef.current.clear();
      for (const record of telemetryMarkersRef.current.values()) {
        safeRemove(record.trailLine);
        safeRemove(record.marker);
      }
      telemetryMarkersRef.current.clear();
      clearOverlayGroup("airspace");
      clearOverlayGroup("rf");
      clearOverlayGroup("disaster");
      clearOverlayGroup("camera");
      clearOverlayGroup("correlation");
      clearOverlayGroup("traffic");
      clearOverlayGroup("satCoverage");
      trafficParticlesRef.current = [];
      trafficRoadsRef.current = [];
      trafficFetchAbortRef.current?.abort();
      trafficFetchAbortRef.current = null;
      if (containerRef.current) {
        containerRef.current.innerHTML = "";
      }
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    trackedKeyRef.current = trackedKey;
    materializeVisibleTelemetry();
    refreshSelectedOrbit();
    rebuildSatelliteCoverageLayer();
  }, [trackedKey]);

  useEffect(() => {
    selectedKeyRef.current = selectedKey;
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
    refreshSelectedOrbit();
    rebuildSatelliteCoverageLayer();
    emitSelectionAnchor();
    emitSelectedTelemetry();
  }, [selectedKey]);

  useEffect(() => {
    selectedDisasterIdRef.current = selectedDisasterId ?? null;
    emitSelectionAnchor();
  }, [selectedDisasterId]);

  useEffect(() => {
    selectedCameraIdRef.current = selectedCameraId ?? null;
    for (const marker of cameraMarkersRef.current.values()) {
      const isSelected = marker.id === selectedCameraIdRef.current;
      marker.pin.borderColor = isSelected ? "#e7fbff" : "#0a1722";
      marker.pin.scale = isSelected ? 0.74 : 0.56;
      setMarkerLabel(marker.marker, isSelected ? marker.marker.title : null);
    }
    emitSelectionAnchor();
  }, [selectedCameraId]);

  useEffect(() => {
    onSelectRef.current = onSelect;
  }, [onSelect]);

  useEffect(() => {
    onDisasterSelectRef.current = onDisasterSelect;
  }, [onDisasterSelect]);

  useEffect(() => {
    onCameraSelectRef.current = onCameraSelect;
  }, [onCameraSelect]);

  useEffect(() => {
    onSelectionAnchorChangeRef.current = onSelectionAnchorChange;
  }, [onSelectionAnchorChange]);

  useEffect(() => {
    onSelectionTelemetryChangeRef.current = onSelectionTelemetryChange;
  }, [onSelectionTelemetryChange]);

  useEffect(() => {
    onTrackingBreakRef.current = onTrackingBreak;
  }, [onTrackingBreak]);

  useEffect(() => {
    layerVisibilityRef.current = layerVisibility;
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
    rebuildSatelliteCoverageLayer();
  }, [layerVisibility]);

  useEffect(() => {
    showMilitaryRef.current = showMilitaryAircraft;
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
  }, [showMilitaryAircraft]);

  useEffect(() => {
    showCivilRef.current = showCivilAircraft;
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
  }, [showCivilAircraft]);

  useEffect(() => {
    satelliteDensityRef.current = clamp(satelliteDensity, 0.08, 1);
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
    rebuildSatelliteCoverageLayer();
  }, [satelliteDensity]);

  useEffect(() => {
    aircraftDensityRef.current = clamp(aircraftDensity, 0.08, 1);
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
  }, [aircraftDensity]);

  useEffect(() => {
    shipDensityRef.current = clamp(shipDensity, 0.08, 1);
    materializeVisibleTelemetry();
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
  }, [shipDensity]);

  useEffect(() => {
    trafficDensityRef.current = clamp(trafficDensity, 0.2, 2.6);
    if (showTrafficFlowRef.current) {
      void rebuildTrafficFlowLayer(true);
    }
  }, [trafficDensity]);

  useEffect(() => {
    showLabelsRef.current = showLabels;
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
    }
  }, [showLabels]);

  useEffect(() => {
    showAircraftTracksRef.current = showAircraftTracks;
    for (const record of telemetryMarkersRef.current.values()) {
      refreshMarkerAppearance(record);
      if (!showAircraftTracks && record.trailLine) {
        record.trailLine.style.display = "none";
      }
    }
  }, [showAircraftTracks]);

  useEffect(() => {
    showSatelliteOrbitsRef.current = showSatelliteOrbits;
    refreshSelectedOrbit();
  }, [showSatelliteOrbits]);

  useEffect(() => {
    showSatelliteCoverageRef.current = showSatelliteCoverage;
    rebuildSatelliteCoverageLayer();
  }, [showSatelliteCoverage]);

  useEffect(() => {
    showSatelliteCoverageBeamsRef.current = showSatelliteCoverageBeams;
    if (showSatelliteCoverageRef.current) {
      rebuildSatelliteCoverageLayer();
    }
  }, [showSatelliteCoverageBeams]);

  useEffect(() => {
    satelliteCoverageDensityRef.current = clamp(satelliteCoverageDensity, 0.3, 2.2);
    if (showSatelliteCoverageRef.current) {
      rebuildSatelliteCoverageLayer();
    }
  }, [satelliteCoverageDensity]);

  useEffect(() => {
    satelliteCoverageScaleRef.current = clamp(satelliteCoverageScale, 0.5, 1.8);
    if (showSatelliteCoverageRef.current) {
      rebuildSatelliteCoverageLayer();
    }
  }, [satelliteCoverageScale]);

  useEffect(() => {
    showAirspaceRef.current = showAirspaceLayer;
    rebuildAirspaceLayer();
  }, [showAirspaceLayer]);

  useEffect(() => {
    showWeatherRef.current = showWeatherLayer;
  }, [showWeatherLayer]);

  useEffect(() => {
    showRfRef.current = showRfHeatmap;
    rebuildRfLayer();
  }, [showRfHeatmap]);

  useEffect(() => {
    showDisasterRef.current = showDisasterLayer;
    rebuildDisasterLayer();
  }, [showDisasterLayer]);

  useEffect(() => {
    showCorrelationRef.current = showCorrelationLayer;
    rebuildCorrelationLayer();
  }, [showCorrelationLayer]);

  useEffect(() => {
    showCameraRef.current = showCameraLayer;
    rebuildCameraLayer();
  }, [showCameraLayer]);

  useEffect(() => {
    showTrafficFlowRef.current = showTrafficFlow;
    void rebuildTrafficFlowLayer();
  }, [showTrafficFlow]);

  useEffect(() => {
    disasterEventsRef.current = disasterEvents;
    rebuildDisasterLayer();
  }, [disasterEvents]);

  useEffect(() => {
    gnssSnapshotRef.current = gnssSnapshot;
    rebuildRfLayer();
  }, [gnssSnapshot]);

  useEffect(() => {
    cameraSitesRef.current = cameraSites;
    rebuildCameraLayer();
  }, [cameraSites]);

  useEffect(() => {
    cameraFocusCenterRef.current = cameraFocusCenter ?? null;
    rebuildCameraLayer();
    void rebuildTrafficFlowLayer();
  }, [cameraFocusCenter]);

  useEffect(() => {
    correlationAlertsRef.current = correlationAlerts;
    rebuildCorrelationLayer();
  }, [correlationAlerts]);

  useEffect(() => {
    if (!showTrafficFlow) {
      return;
    }
    const intervalId = window.setInterval(() => {
      void rebuildTrafficFlowLayer(false);
    }, 6000);
    return () => window.clearInterval(intervalId);
  }, [showTrafficFlow, cameraFocusCenter]);

  useEffect(() => {
    if (mapRef.current && mapStyle === "google_3d") {
      mapRef.current.mode = libsRef.current?.maps3d?.MapMode?.SATELLITE ?? "SATELLITE";
    }
  }, [mapStyle]);

  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const now = performance.now();
      if (now - lastSceneUpdateRef.current >= SCENE_UPDATE_MS) {
        const deltaSeconds = lastSceneUpdateRef.current > 0
          ? (now - lastSceneUpdateRef.current) / 1000
          : SCENE_UPDATE_MS / 1000;
        lastSceneUpdateRef.current = now;
        updateTrafficFlow(deltaSeconds);
        if (showSatelliteCoverageRef.current && now - lastCoverageRefreshRef.current >= SATELLITE_COVERAGE_REFRESH_MS) {
          rebuildSatelliteCoverageLayer();
          lastCoverageRefreshRef.current = now;
        }
        if (trackedKeyRef.current && Date.now() >= cameraTransitionUntilRef.current) {
          const record = telemetryMarkersRef.current.get(trackedKeyRef.current);
          if (record) {
            const position = predictedTelemetry(record.telemetry, Date.now() / 1000);
            setCameraState({
              center: { lat: position.lat, lng: position.lng, altitude: 0 },
              range: objectRange(record.telemetry),
              tilt: objectTilt(record.telemetry),
              heading: record.telemetry.heading,
            }, false);
          }
        }
        emitSelectionAnchor();
        emitSelectedTelemetry();
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, []);

  return <div ref={containerRef} className="globe-canvas map-google_3d" />;
});
