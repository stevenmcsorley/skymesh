import { useEffect, useMemo, useRef, useState } from "react";
import type { CameraSite } from "../types";

type TrafficLensProps = {
  apiKey: string;
  visible: boolean;
  showTraffic: boolean;
  showWeather: boolean;
  center: { lat: number; lon: number; label: string; radiusKm: number } | null;
  markerLabel?: string | null;
  cameraSites: CameraSite[];
  selectedCameraId: string | null;
  onSelectCamera?: (cameraId: string) => void;
  onClose?: () => void;
};

type TrafficLensStatus = "idle" | "loading" | "ready" | "error";
type WeatherStatus = "idle" | "loading" | "ready" | "error";

type NearbyCamera = CameraSite & {
  distanceKm: number;
};

type WeatherSnapshot = {
  current: {
    time: string;
    temperature: number | null;
    windSpeed: number | null;
    windDirection: number | null;
    cloudCover: number | null;
    precipitation: number | null;
    weatherCode: number | null;
  };
  hourly: Array<{
    time: string;
    temperature: number | null;
    precipitationProbability: number | null;
  }>;
};

declare global {
  interface Window {
    google?: any;
    __skymeshGoogleMapsLoader?: Promise<any>;
  }
}

function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const chord = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 6371 * 2 * Math.atan2(Math.sqrt(chord), Math.sqrt(1 - chord));
}

function weatherCodeLabel(code: number | null): string {
  if (code === null) return "Unknown";
  if (code === 0) return "Clear";
  if (code === 1 || code === 2) return "Partly Cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Fog";
  if ([51, 53, 55, 56, 57].includes(code)) return "Drizzle";
  if ([61, 63, 65, 66, 67].includes(code)) return "Rain";
  if ([71, 73, 75, 77].includes(code)) return "Snow";
  if ([80, 81, 82].includes(code)) return "Showers";
  if ([85, 86].includes(code)) return "Snow Showers";
  if (code === 95) return "Thunderstorm";
  if (code === 96 || code === 99) return "Severe Storm";
  return "Mixed";
}

function formatLocalHour(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function radiusToZoom(radiusKm: number): number {
  if (radiusKm <= 2) return 16;
  if (radiusKm <= 5) return 15;
  if (radiusKm <= 10) return 14;
  if (radiusKm <= 25) return 12;
  if (radiusKm <= 50) return 11;
  if (radiusKm <= 90) return 10;
  if (radiusKm <= 180) return 9;
  if (radiusKm <= 420) return 8;
  return 7;
}

function loadGoogleMaps(apiKey: string): Promise<any> {
  if (!apiKey) {
    return Promise.reject(new Error("Missing Google Maps API key"));
  }
  if (window.google?.maps) {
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

export function TrafficLens({
  apiKey,
  visible,
  showTraffic,
  showWeather,
  center,
  markerLabel,
  cameraSites,
  selectedCameraId,
  onSelectCamera,
  onClose,
}: TrafficLensProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const trafficLayerRef = useRef<any>(null);
  const markerRef = useRef<any>(null);
  const cameraMarkersRef = useRef<any[]>([]);
  const [status, setStatus] = useState<TrafficLensStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [weatherStatus, setWeatherStatus] = useState<WeatherStatus>("idle");
  const [weatherError, setWeatherError] = useState<string | null>(null);
  const [weatherSnapshot, setWeatherSnapshot] = useState<WeatherSnapshot | null>(null);

  const lensLabel = useMemo(() => center?.label ?? "City Traffic", [center]);

  const nearbyCameras = useMemo<NearbyCamera[]>(() => {
    if (!center) {
      return [];
    }

    const withDistance = cameraSites
      .map((camera) => ({
        ...camera,
        distanceKm: haversineKm(center.lat, center.lon, camera.lat, camera.lon),
      }))
      .sort((a, b) => a.distanceKm - b.distanceKm);

    const inRadius = withDistance.filter((camera) => camera.distanceKm <= 45);
    return (inRadius.length > 0 ? inRadius : withDistance).slice(0, 6);
  }, [cameraSites, center]);

  useEffect(() => {
    if (!visible || !showTraffic || !center || !containerRef.current) {
      if (!showTraffic) {
        setStatus("idle");
      }
      return;
    }

    let cancelled = false;
    setStatus("loading");
    setError(null);

    void loadGoogleMaps(apiKey)
      .then((maps) => {
        if (cancelled || !containerRef.current) {
          return;
        }

        const zoom = radiusToZoom(center.radiusKm);
        if (!mapRef.current) {
          mapRef.current = new maps.Map(containerRef.current, {
            center: { lat: center.lat, lng: center.lon },
            zoom,
            disableDefaultUI: true,
            gestureHandling: "greedy",
            keyboardShortcuts: false,
            clickableIcons: false,
            mapTypeId: "hybrid",
            backgroundColor: "#081017",
            tilt: 0,
          });
          trafficLayerRef.current = new maps.TrafficLayer();
          trafficLayerRef.current.setMap(mapRef.current);
        } else {
          mapRef.current.setCenter({ lat: center.lat, lng: center.lon });
          mapRef.current.setZoom(zoom);
        }

        if (!markerRef.current) {
          markerRef.current = new maps.Marker({
            map: mapRef.current,
            position: { lat: center.lat, lng: center.lon },
            title: markerLabel ?? lensLabel,
            zIndex: 120,
            icon: {
              path: maps.SymbolPath.CIRCLE,
              scale: 6,
              fillColor: "#45d8ff",
              fillOpacity: 0.95,
              strokeColor: "#09131c",
              strokeWeight: 2,
            },
          });
        } else {
          markerRef.current.setPosition({ lat: center.lat, lng: center.lon });
          markerRef.current.setTitle(markerLabel ?? lensLabel);
        }

        setStatus("ready");
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        setStatus("error");
        setError(err instanceof Error ? err.message : "Traffic layer unavailable");
      });

    return () => {
      cancelled = true;
    };
  }, [apiKey, center, lensLabel, markerLabel, showTraffic, visible]);

  useEffect(() => {
    const maps = window.google?.maps;
    if (!visible || !showTraffic || !center || !maps || !mapRef.current) {
      return;
    }

    for (const marker of cameraMarkersRef.current) {
      marker.setMap(null);
    }
    cameraMarkersRef.current = [];

    for (const camera of nearbyCameras) {
      const isSelected = camera.id === selectedCameraId;
      const marker = new maps.Marker({
        map: mapRef.current,
        position: { lat: camera.lat, lng: camera.lon },
        title: camera.title,
        zIndex: isSelected ? 110 : 70,
        icon: {
          path: maps.SymbolPath.CIRCLE,
          scale: isSelected ? 5.5 : 4,
          fillColor: isSelected ? "#79f0ff" : "#ffb15d",
          fillOpacity: isSelected ? 0.96 : 0.84,
          strokeColor: isSelected ? "#04242d" : "#2a1607",
          strokeWeight: 1.6,
        },
      });
      marker.addListener("click", () => {
        onSelectCamera?.(camera.id);
      });
      cameraMarkersRef.current.push(marker);
    }

    return () => {
      for (const marker of cameraMarkersRef.current) {
        marker.setMap(null);
      }
      cameraMarkersRef.current = [];
    };
  }, [center, nearbyCameras, onSelectCamera, selectedCameraId, showTraffic, visible]);

  useEffect(() => {
    if (!trafficLayerRef.current) {
      return;
    }
    trafficLayerRef.current.setMap(visible && showTraffic ? mapRef.current : null);
  }, [showTraffic, visible]);

  useEffect(() => {
    if (!visible || !showWeather || !center) {
      if (!showWeather) {
        setWeatherStatus("idle");
      }
      return;
    }

    const controller = new AbortController();
    setWeatherStatus("loading");
    setWeatherError(null);

    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.searchParams.set("latitude", center.lat.toFixed(4));
    url.searchParams.set("longitude", center.lon.toFixed(4));
    url.searchParams.set(
      "current",
      "temperature_2m,precipitation,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m"
    );
    url.searchParams.set("hourly", "temperature_2m,precipitation_probability");
    url.searchParams.set("forecast_days", "1");
    url.searchParams.set("timezone", "auto");

    void fetch(url.toString(), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Weather request failed (${response.status})`);
        }
        return response.json() as Promise<Record<string, any>>;
      })
      .then((payload) => {
        const hourlyTimes = Array.isArray(payload.hourly?.time) ? payload.hourly.time : [];
        const next: WeatherSnapshot = {
          current: {
            time: String(payload.current?.time ?? ""),
            temperature: typeof payload.current?.temperature_2m === "number" ? payload.current.temperature_2m : null,
            windSpeed: typeof payload.current?.wind_speed_10m === "number" ? payload.current.wind_speed_10m : null,
            windDirection:
              typeof payload.current?.wind_direction_10m === "number" ? payload.current.wind_direction_10m : null,
            cloudCover: typeof payload.current?.cloud_cover === "number" ? payload.current.cloud_cover : null,
            precipitation:
              typeof payload.current?.precipitation === "number" ? payload.current.precipitation : null,
            weatherCode: typeof payload.current?.weather_code === "number" ? payload.current.weather_code : null,
          },
          hourly: hourlyTimes.slice(0, 6).map((time: unknown, index: number) => ({
            time: String(time),
            temperature:
              typeof payload.hourly?.temperature_2m?.[index] === "number" ? payload.hourly.temperature_2m[index] : null,
            precipitationProbability:
              typeof payload.hourly?.precipitation_probability?.[index] === "number"
                ? payload.hourly.precipitation_probability[index]
                : null,
          })),
        };
        setWeatherSnapshot(next);
        setWeatherStatus("ready");
      })
      .catch((fetchError: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setWeatherStatus("error");
        setWeatherError(fetchError instanceof Error ? fetchError.message : "Weather feed unavailable");
      });

    return () => controller.abort();
  }, [center, showWeather, visible]);

  if (!visible || !center) {
    return null;
  }

  const weatherSummary = weatherSnapshot
    ? {
        condition: weatherCodeLabel(weatherSnapshot.current.weatherCode),
        temperature:
          weatherSnapshot.current.temperature === null ? "-" : `${Math.round(weatherSnapshot.current.temperature)}°C`,
        wind:
          weatherSnapshot.current.windSpeed === null
            ? "-"
            : `${Math.round(weatherSnapshot.current.windSpeed)} km/h${
                weatherSnapshot.current.windDirection === null ? "" : ` / ${Math.round(weatherSnapshot.current.windDirection)}°`
              }`,
        cloud:
          weatherSnapshot.current.cloudCover === null ? "-" : `${Math.round(weatherSnapshot.current.cloudCover)}%`,
        precipitation:
          weatherSnapshot.current.precipitation === null ? "-" : `${weatherSnapshot.current.precipitation.toFixed(1)} mm`,
      }
    : null;

  return (
    <div className={`traffic-lens-shell ${showTraffic ? "with-traffic" : "without-traffic"}`} aria-hidden="true">
      <div className="traffic-lens-head">
        <div>
          <span>Context</span>
          <strong>{lensLabel}</strong>
        </div>
        <button type="button" className="traffic-lens-close" onClick={onClose}>
          Close
        </button>
      </div>

      {showTraffic && (
        <>
          <div ref={containerRef} className="traffic-lens-map" />
          {nearbyCameras.length > 0 && (
            <div className="traffic-lens-cameras">
              <div className="traffic-lens-cameras-head">
                <span>Nearby CCTV</span>
                <strong>{nearbyCameras.length}</strong>
              </div>
              <div className="traffic-lens-cameras-list">
                {nearbyCameras.map((camera) => (
                  <button
                    key={camera.id}
                    type="button"
                    className={`traffic-lens-camera-button ${camera.id === selectedCameraId ? "selected" : ""}`}
                    onClick={() => onSelectCamera?.(camera.id)}
                  >
                    <span>{camera.title}</span>
                    <small>{camera.distanceKm < 1 ? "<1 km" : `${camera.distanceKm.toFixed(1)} km`}</small>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="traffic-lens-foot">
            {status === "ready" && <small>Google TrafficLayer live</small>}
            {status === "loading" && <small>Loading traffic</small>}
            {status === "error" && <small>{error ?? "Traffic unavailable"}</small>}
          </div>
        </>
      )}

      {showWeather && (
        <div className="traffic-lens-weather">
          <div className="traffic-lens-weather-head">
            <span>Weather</span>
            <strong>{markerLabel ?? lensLabel}</strong>
          </div>
          {weatherStatus === "loading" && <p className="traffic-lens-weather-status">Loading live weather...</p>}
          {weatherStatus === "error" && (
            <p className="traffic-lens-weather-status traffic-lens-weather-status-error">{weatherError ?? "Unavailable"}</p>
          )}
          {weatherStatus === "ready" && weatherSummary && weatherSnapshot && (
            <>
              <div className="traffic-lens-weather-grid">
                <div>
                  <span>Condition</span>
                  <strong>{weatherSummary.condition}</strong>
                </div>
                <div>
                  <span>Temp</span>
                  <strong>{weatherSummary.temperature}</strong>
                </div>
                <div>
                  <span>Wind</span>
                  <strong>{weatherSummary.wind}</strong>
                </div>
                <div>
                  <span>Cloud</span>
                  <strong>{weatherSummary.cloud}</strong>
                </div>
                <div>
                  <span>Precip</span>
                  <strong>{weatherSummary.precipitation}</strong>
                </div>
                <div>
                  <span>Observed</span>
                  <strong>{formatLocalHour(weatherSnapshot.current.time)}</strong>
                </div>
              </div>
              <div className="traffic-lens-weather-hourly">
                {weatherSnapshot.hourly.map((entry) => (
                  <div key={entry.time}>
                    <strong>{formatLocalHour(entry.time)}</strong>
                    <span>{entry.temperature === null ? "-" : `${Math.round(entry.temperature)}°`}</span>
                    <small>
                      {entry.precipitationProbability === null ? "-" : `${Math.round(entry.precipitationProbability)}% rain`}
                    </small>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
