import express from "express";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { authAdmin, db } from "./firebase.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendPath = path.resolve(__dirname, "../frontend");

const LOCATIONS = "ubicaciones_oddie";
const CONTROL = "pettracker_control";
const DEVICE_STATUS = "pettracker_device_status";
const DEVICE_ONLINE_MS = 25_000;

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(frontendPath));

// Autenticación Firebase exclusiva para las personas que usan la web.
async function verifyUser(req, res, next) {
  try {
    const authorization = req.get("authorization");
    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No has iniciado sesión." });
    }
    req.user = await authAdmin.verifyIdToken(authorization.slice(7));
    return next();
  } catch {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
}

// Autenticación independiente para la ESP32. No usa Firebase Auth ni Arduino API.
function verifyDevice(req, res, next) {
  const expectedSecret = process.env.DEVICE_SECRET;
  const receivedSecret = req.get("x-device-secret");
  if (!expectedSecret || typeof receivedSecret !== "string") {
    return res.status(401).json({ error: "Dispositivo no autorizado." });
  }
  const expected = Buffer.from(expectedSecret, "utf8");
  const received = Buffer.from(receivedSecret, "utf8");
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return res.status(401).json({ error: "Dispositivo no autorizado." });
  }
  return next();
}

function validCoordinates(lat, lng) {
  return typeof lat === "number" && Number.isFinite(lat) &&
    typeof lng === "number" && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

const controlRef = () => db.collection(CONTROL).doc("oddie");
const deviceStatusRef = () => db.collection(DEVICE_STATUS).doc("oddie");

async function saveTrackingCommand(value, source) {
  await controlRef().set({
    rastreoActivo: value,
    source,
    updatedAt: new Date()
  }, { merge: true });
}

// ESP32 consulta este endpoint cada pocos segundos. La consulta también actúa
// como heartbeat, incluso cuando el rastreo GPS está desactivado.
app.get("/api/device/oddie/tracking", verifyDevice, async (_req, res) => {
  try {
    await deviceStatusRef().set({ lastSeen: new Date() }, { merge: true });
    const snapshot = await controlRef().get();
    const data = snapshot.exists ? snapshot.data() : {};
    return res.json({
      rastreoActivo: typeof data.rastreoActivo === "boolean" ? data.rastreoActivo : null
    });
  } catch (error) {
    console.error("Error consultando orden de rastreo:", error);
    return res.status(500).json({ error: "No se pudo consultar el estado del rastreo." });
  }
});

// ESP32 informa cambios originados desde el Dashboard de Arduino Cloud.
app.post("/api/device/oddie/tracking-state", verifyDevice, async (req, res) => {
  try {
    const { rastreoActivo } = req.body ?? {};
    if (typeof rastreoActivo !== "boolean") {
      return res.status(400).json({ error: "rastreoActivo debe ser true o false." });
    }
    await saveTrackingCommand(rastreoActivo, "esp32_arduino_cloud");
    await deviceStatusRef().set({ lastSeen: new Date() }, { merge: true });
    return res.json({ success: true, rastreoActivo });
  } catch (error) {
    console.error("Error guardando estado de rastreo:", error);
    return res.status(500).json({ error: "No se pudo guardar el estado del rastreo." });
  }
});

// ESP32 -> backend -> Firestore. Solo se aceptan coordenadas GPS reales válidas.
app.post("/api/device/oddie/location", verifyDevice, async (req, res) => {
  try {
    const { lat, lng, estadoGps, satelites, rastreoActivo } = req.body ?? {};
    if (!validCoordinates(lat, lng)) {
      return res.status(400).json({ error: "Coordenadas GPS inválidas." });
    }
    if (typeof estadoGps !== "string" || estadoGps.length < 1 || estadoGps.length > 80) {
      return res.status(400).json({ error: "estadoGps debe contener entre 1 y 80 caracteres." });
    }
    if (!Number.isInteger(satelites) || satelites < 0 || satelites > 100) {
      return res.status(400).json({ error: "Cantidad de satélites inválida." });
    }
    if (rastreoActivo !== true) {
      return res.status(409).json({ error: "El rastreo está desactivado." });
    }

    // Evita guardar una ubicación que quedó en cola justo antes de recibir
    // una orden de desactivación desde la web o desde Arduino Cloud.
    const controlSnapshot = await controlRef().get();
    if (controlSnapshot.exists && controlSnapshot.data().rastreoActivo === false) {
      return res.status(409).json({ error: "El rastreo está desactivado en el sistema." });
    }

    const doc = await db.collection(LOCATIONS).add({
      lat, lng, estadoGps, satelites,
      rastreoActivo: true,
      source: "esp32",
      timestamp: new Date()
    });
    await deviceStatusRef().set({ lastSeen: new Date() }, { merge: true });
    return res.status(201).json({ success: true, id: doc.id });
  } catch (error) {
    console.error("Error guardando ubicación de la ESP32:", error);
    return res.status(500).json({ error: "No se pudo almacenar la ubicación." });
  }
});

// Datos para el panel web. No consulta la REST API de Arduino Cloud.
app.get("/api/oddie", verifyUser, async (_req, res) => {
  try {
    const [locationsSnapshot, controlSnapshot, statusSnapshot] = await Promise.all([
      db.collection(LOCATIONS).orderBy("timestamp", "desc").limit(100).get(),
      controlRef().get(),
      deviceStatusRef().get()
    ]);

    const gpsDoc = locationsSnapshot.docs.find((doc) => doc.data().source === "esp32");
    const gpsData = gpsDoc?.data() ?? null;
    const controlData = controlSnapshot.exists ? controlSnapshot.data() : {};
    const statusData = statusSnapshot.exists ? statusSnapshot.data() : {};
    const lastSeen = statusData.lastSeen;
    const lastSeenMs = lastSeen?.toMillis ? lastSeen.toMillis() : 0;
    const deviceConnected = lastSeenMs > 0 && Date.now() - lastSeenMs < DEVICE_ONLINE_MS;
    const timestamp = gpsData?.timestamp;
    const lastUpdate = timestamp?.toDate ? timestamp.toDate().toISOString() : null;

    const rastreoActivo = typeof controlData.rastreoActivo === "boolean"
      ? controlData.rastreoActivo
      : (typeof gpsData?.rastreoActivo === "boolean" ? gpsData.rastreoActivo : null);

    return res.json({
      mode: gpsData ? "real" : "waiting_for_gps",
      location: gpsData ? { lat: gpsData.lat, lng: gpsData.lng } : null,
      estadoGps: rastreoActivo === false ? "Rastreo detenido" : (gpsData?.estadoGps ?? "Esperando GPS"),
      satelites: gpsData?.satelites ?? 0,
      rastreoActivo,
      lastUpdate,
      deviceConnected
    });
  } catch (error) {
    console.error("Error consultando Oddie:", error);
    return res.status(500).json({ error: "No se pudo consultar la información de Oddie." });
  }
});

// La web guarda una orden en Firestore. La ESP32 la recoge en su siguiente sondeo.
app.put("/api/oddie/tracking", verifyUser, async (req, res) => {
  try {
    const { rastreoActivo } = req.body ?? {};
    if (typeof rastreoActivo !== "boolean") {
      return res.status(400).json({ error: "rastreoActivo debe ser true o false." });
    }
    await saveTrackingCommand(rastreoActivo, "web");
    return res.json({
      success: true,
      rastreoActivo,
      message: "Orden guardada. La ESP32 la recibirá en su siguiente consulta."
    });
  } catch (error) {
    console.error("Error guardando orden de rastreo:", error);
    return res.status(500).json({ error: "No se pudo guardar la orden de rastreo." });
  }
});

app.get("/api/oddie/history", verifyUser, async (_req, res) => {
  try {
    const snapshot = await db.collection(LOCATIONS)
      .orderBy("timestamp", "desc").limit(50).get();
    const history = snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        lat: data.lat,
        lng: data.lng,
        source: data.source ?? "legacy",
        estadoGps: data.estadoGps ?? null,
        satelites: data.satelites ?? null,
        timestamp: data.timestamp?.toDate ? data.timestamp.toDate().toISOString() : null
      };
    }).filter((item) => validCoordinates(item.lat, item.lng));
    return res.json({ success: true, history });
  } catch (error) {
    console.error("Error consultando historial:", error);
    return res.status(500).json({ error: "No se pudo consultar el historial." });
  }
});

// Se conserva la ruta autenticada anterior para no romper integraciones existentes.
app.post("/api/oddie/location", verifyUser, async (req, res) => {
  try {
    const { lat, lng } = req.body ?? {};
    if (!validCoordinates(lat, lng)) {
      return res.status(400).json({ error: "Las coordenadas no son válidas." });
    }
    await db.collection(LOCATIONS).add({ lat, lng, source: "manual", timestamp: new Date() });
    return res.status(201).json({ success: true, message: "Ubicación guardada." });
  } catch (error) {
    console.error("Error guardando ubicación manual:", error);
    return res.status(500).json({ error: "No se pudo guardar la ubicación." });
  }
});

app.get("/", (_req, res) => res.sendFile(path.join(frontendPath, "index.html")));

app.listen(PORT, () => {
  console.log("PetTracker iniciado sin Arduino Cloud REST API");
  console.log(`Puerto: ${PORT}`);
  console.log(`Frontend: ${frontendPath}`);
  console.log(`Firestore: ${LOCATIONS}, ${CONTROL}, ${DEVICE_STATUS}`);
});
