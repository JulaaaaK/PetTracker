const BASE_URL = "https://api2.arduino.cc/iot";

let cachedToken = null;
let tokenExpiresAt = 0;
let cachedOddieData = null;
let cachedOddieAt = 0;
const CLOUD_CACHE_MS = 4000;

function requireArduinoCredentials() {
  const { ARDUINO_CLIENT_ID, ARDUINO_CLIENT_SECRET, ARDUINO_THING_ID } = process.env;
  if (!ARDUINO_CLIENT_ID || !ARDUINO_CLIENT_SECRET || !ARDUINO_THING_ID) {
    throw new Error("Faltan ARDUINO_CLIENT_ID, ARDUINO_CLIENT_SECRET o ARDUINO_THING_ID.");
  }
  return { ARDUINO_CLIENT_ID, ARDUINO_CLIENT_SECRET, ARDUINO_THING_ID };
}

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;

  const { ARDUINO_CLIENT_ID, ARDUINO_CLIENT_SECRET } = requireArduinoCredentials();
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: ARDUINO_CLIENT_ID,
    client_secret: ARDUINO_CLIENT_SECRET,
    audience: "https://api2.arduino.cc/iot"
  });

  const response = await fetch(`${BASE_URL}/v1/clients/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Autenticación Arduino Cloud (${response.status}): ${detail}`);
  }

  const data = await response.json();
  if (!data.access_token) throw new Error("Arduino Cloud no devolvió access_token.");

  cachedToken = data.access_token;
  // La documentación actual indica tokens de 300 s; renovamos con margen.
  tokenExpiresAt = Date.now() + Math.max(30, (Number(data.expires_in) || 300) - 45) * 1000;
  return cachedToken;
}

async function arduinoRequest(endpoint, options = {}) {
  const token = await getToken();
  const response = await fetch(`${BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...options.headers
    },
    signal: options.signal ?? AbortSignal.timeout(10000)
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Arduino Cloud API (${response.status}): ${detail}`);
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

function extractProperties(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.properties)) return payload.properties;
  return [];
}

function readPropertyValue(property) {
  if (!property) return null;
  const last = property.last_value;
  if (last && typeof last === "object" && Object.hasOwn(last, "value")) {
    return last.value;
  }
  return last ?? property.value ?? null;
}

function findProperty(properties, variableName) {
  return properties.find((item) =>
    item.variable_name === variableName || item.name === variableName
  ) ?? null;
}

export async function getOddieData({ force = false } = {}) {
  if (!force && cachedOddieData && Date.now() - cachedOddieAt < CLOUD_CACHE_MS) {
    return cachedOddieData;
  }

  const { ARDUINO_THING_ID } = requireArduinoCredentials();
  const payload = await arduinoRequest(
    `/v2/things/${encodeURIComponent(ARDUINO_THING_ID)}/properties`
  );
  const properties = extractProperties(payload);

  const locationProperty = findProperty(properties, "ubicacion");
  const gpsProperty = findProperty(properties, "estadoGps");
  const satellitesProperty = findProperty(properties, "satelites");
  const trackingProperty = findProperty(properties, "rastreoActivo");

  const locationValue = readPropertyValue(locationProperty);
  let location = null;
  if (locationValue && typeof locationValue === "object") {
    const lat = Number(locationValue.lat ?? locationValue.latitude);
    const lng = Number(locationValue.lng ?? locationValue.lon ?? locationValue.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng) &&
        lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      location = { lat, lng };
    }
  }

  const satelliteValue = readPropertyValue(satellitesProperty);
  const trackingValue = readPropertyValue(trackingProperty);
  cachedOddieData = {
    location,
    estadoGps: readPropertyValue(gpsProperty),
    satelites: satelliteValue == null ? null : Number(satelliteValue),
    rastreoActivo: typeof trackingValue === "boolean" ? trackingValue : null,
    updatedAt: locationProperty?.last_value?.updated_at ?? null
  };
  cachedOddieAt = Date.now();
  return cachedOddieData;
}

export async function setTracking(value) {
  if (typeof value !== "boolean") throw new TypeError("rastreoActivo debe ser boolean.");

  const { ARDUINO_THING_ID } = requireArduinoCredentials();
  const payload = await arduinoRequest(
    `/v2/things/${encodeURIComponent(ARDUINO_THING_ID)}/properties`
  );
  const properties = extractProperties(payload);
  const tracking = findProperty(properties, "rastreoActivo");

  if (!tracking?.id) {
    throw new Error("No se encontró la propiedad rastreoActivo en el Thing configurado.");
  }

  const result = await arduinoRequest(
    `/v2/things/${encodeURIComponent(ARDUINO_THING_ID)}/properties/${encodeURIComponent(tracking.id)}`,
    { method: "PUT", body: JSON.stringify({ value }) }
  );

  cachedOddieData = null;
  cachedOddieAt = 0;
  return result;
}
