export type TelemetryType = "satellite" | "aircraft" | "ship";
export type MapStyle = "standard" | "dark" | "night" | "astral_red" | "blender_nasa" | "google_3d";
export type GnssInterferenceKind = "jamming" | "spoofing";

export interface TelemetryObject {
  id: string;
  type: TelemetryType;
  lat: number;
  lon: number;
  altitude: number;
  velocity: number;
  heading: number;
  timestamp: number;
  meta: Record<string, unknown>;
}

export interface LayerStatus {
  status: string;
  mode: string;
  last_update: number | null;
  count: number;
  error: string | null;
}

export interface TelemetryEnvelope {
  channel: string;
  data: unknown;
}

export type DisasterCategory = "wildfire" | "earthquake" | "volcano" | "cyclone" | "flood" | "storm";

export interface DisasterEvent {
  id: string;
  category: DisasterCategory;
  title: string;
  lat: number;
  lon: number;
  timestamp: number;
  severity: number;
  source: string;
  meta: Record<string, unknown>;
}

export interface CameraSite {
  id: string;
  title: string;
  lat: number;
  lon: number;
  timestamp: number;
  source: string;
  status: string;
  kind: "traffic" | "webcam";
  streamUrl: string | null;
  previewUrl: string | null;
  meta: Record<string, unknown>;
}

export interface GnssInterferenceEvent {
  id: string;
  kind: GnssInterferenceKind;
  date: string;
  lat: number;
  lon: number;
  startTime: number | null;
  endTime: number | null;
  affectedFlights: number;
  imageUrl: string | null;
  videoUrl: string | null;
  source: string;
  meta: Record<string, unknown>;
}

export interface GnssInterferenceCell {
  id: string;
  kind: GnssInterferenceKind;
  h3Index: string;
  severity: number;
  affectedFlights: number;
  seenAircraft: number;
  timestamp: number | null;
  boundary: Array<[number, number]>;
}

export interface GnssInterferenceSnapshot {
  date: string | null;
  events: GnssInterferenceEvent[];
  cells: GnssInterferenceCell[];
  status: Record<string, unknown>;
}

export type AlertSeverity = "low" | "medium" | "high";

export interface CorrelationAlert {
  id: string;
  type: "mil_ship_proximity" | "mil_ship_comms_loss";
  severity: AlertSeverity;
  message: string;
  distanceKm: number;
  timestamp: number;
  milKey: string;
  shipKey: string;
  milId: string;
  shipId: string;
  milAgeSec: number;
  shipAgeSec: number;
}

export interface FusionDisasterContext {
  id: string;
  category: string;
  title: string;
  distanceKm: number;
  source: string;
}

export interface FusionSatelliteContext {
  id: string;
  distanceKm: number;
}

export interface FusionCase {
  id: string;
  timestamp: number;
  severity: AlertSeverity;
  score: number;
  confidence: number;
  title: string;
  message: string;
  signals: string[];
  milKey: string;
  shipKey: string;
  milId: string;
  shipId: string;
  distanceKm: number;
  disaster: FusionDisasterContext | null;
  satellites: FusionSatelliteContext[];
  explain: FusionExplain;
}

export interface FusionScoreComponent {
  key: string;
  label: string;
  points: number;
  detail: string;
}

export interface FusionSourceSignal {
  role: string;
  source: string;
  reliability: number;
}

export interface FusionExplain {
  baseConfidence: number;
  rawConfidence: number;
  normalizedConfidence: number;
  reliabilityAdjustment: number;
  stalenessPenalty: number;
  components: FusionScoreComponent[];
  sourceSignals: FusionSourceSignal[];
  thresholds: Record<string, number>;
}
