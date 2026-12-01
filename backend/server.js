import express from "express";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

import { authAdmin, db } from "./firebase.js";
import { getOddieData, setTracking } from "./arduino.js";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendPath = path.resolve(__dirname, "../frontend");
const LOCATIONS_COLLECTION = "ubicaciones_oddie";
const DEVICE_ONLINE_MS = 45_000;

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(frontendPath));

// Firebase Authentication: exclusivamente para usuarios de la web.
async function verifyUser(req, res, next) {
  try {
    const authorization = req.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No has iniciado sesión." });
    }

    const token = authorization.slice("Bearer ".length);
    req.user = await authAdmin.verifyIdToken(token);
    return next();
  } catch (error) {
    return res.status(401).json({ error: "Sesión inválida o expirada." });
  }
}

// Secreto compartido: exclusivamente para el dispositivo ESP32.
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
  return typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 &&
    lng >= -180 && lng <= 180;
}

// ESP32 -> backend -> Firestore. No requiere token de usuario Firebase.
app.post("/api/device/oddie/location", verifyDevice, async (req, res) => {
  try {
    const { lat, lng, estadoGps, satelites, rastreoActivo } = req.body ?? {};

    if (!validCoordinates(lat, lng)) {
      return res.status(400).json({ error: "Coordenadas GPS inválidas." });
    }
    if (typeof estadoGps !== "string" || estadoGps.length < 1 || estadoGps.length > 80) {
      return res.status(400).json({ error: "estadoGps debe ser un texto de 1 a 80 caracteres." });
    }
    if (!Number.isInteger(satelites) || satelites < 0 || satelites > 100) {
      return res.status(400).json({ error: "Cantidad de satélites inválida." });
    }
    if (rastreoActivo !== true) {
      return res.status(409).json({ error: "El rastreo está desactivado; no se guardó la ubicación." });
    }

    const doc = await db.collection(LOCATIONS_COLLECTION).add({
      lat,
      lng,
      estadoGps,
      satelites,
      rastreoActivo: true,
      source: "esp32",
      timestamp: new Date()
    });

    return res.status(201).json({
      success: true,
      id: doc.id,
      message: "Ubicación GPS almacenada."
    });
  } catch (error) {
    console.error("Error guardando ubicación de la ESP32:", error);
    return res.status(500).json({ error: "No se pudo almacenar la ubicación." });
  }
});

// Última posición real y estado de Arduino Cloud.
app.get("/api/oddie", verifyUser, async (req, res) => {
  try {
    const snapshot = await db.collection(LOCATIONS_COLLECTION)
      .orderBy("timestamp", "desc")
      .limit(100)
      .get();

    // Ignora las ubicaciones antiguas de demostración para la posición actual.
    const latestGpsDoc = snapshot.docs.find((doc) => doc.data().source === "esp32");
    const gpsData = latestGpsDoc?.data() ?? null;

    let cloudData = null;
    let cloudAvailable = false;
    try {
      cloudData = await getOddieData();
      cloudAvailable = true;
    } catch (error) {
      console.error("Arduino Cloud no disponible temporalmente:", error.message);
    }

    const timestamp = gpsData?.timestamp ?? null;
    const lastUpdate = timestamp?.toDate
      ? timestamp.toDate().toISOString()
      : timestamp instanceof Date
        ? timestamp.toISOString()
        : null;

    const deviceConnected = Boolean(
      timestamp && Date.now() - timestamp.toMillis() < DEVICE_ONLINE_MS
    );

    return res.json({
      mode: gpsData ? "real" : "waiting_for_gps",
      location: gpsData ? { lat: gpsData.lat, lng: gpsData.lng } : null,
      estadoGps: cloudData?.estadoGps ?? gpsData?.estadoGps ?? "Esperando GPS",
      satelites: cloudData?.satelites ?? gpsData?.satelites ?? 0,
      rastreoActivo: cloudAvailable
        ? cloudData.rastreoActivo
        : (gpsData?.rastreoActivo ?? false),
      lastUpdate,
      deviceConnected,
      arduinoCloudConnected: cloudAvailable
    });
  } catch (error) {
    console.error("Error consultando Oddie:", error);
    return res.status(500).json({ error: "No se pudo consultar la información de Oddie." });
  }
});

// Actualiza el interruptor real de Arduino Cloud; no una variable local del servidor.
app.put("/api/oddie/tracking", verifyUser, async (req, res) => {
  try {
    const { rastreoActivo } = req.body ?? {};
    if (typeof rastreoActivo !== "boolean") {
      return res.status(400).json({ error: "rastreoActivo debe ser true o false." });
    }

    await setTracking(rastreoActivo);
    return res.json({ success: true, rastreoActivo, message: "Cambio enviado a Arduino Cloud." });
  } catch (error) {
    console.error("Error actualizando rastreo en Arduino Cloud:", error);
    return res.status(502).json({ error: "No se pudo actualizar Arduino Cloud. Verifica las credenciales y el Thing ID." });
  }
});

// Historial: conserva registros antiguos, incluidos los de demostración.
app.get("/api/oddie/history", verifyUser, async (req, res) => {
  try {
    const snapshot = await db.collection(LOCATIONS_COLLECTION)
      .orderBy("timestamp", "desc")
      .limit(50)
      .get();

    const history = snapshot.docs.map((doc) => {
      const data = doc.data();
      const timestamp = data.timestamp;
      return {
        id: doc.id,
        lat: data.lat,
        lng: data.lng,
        source: data.source ?? "legacy",
        estadoGps: data.estadoGps ?? null,
        satelites: data.satelites ?? null,
        timestamp: timestamp?.toDate ? timestamp.toDate().toISOString() : null
      };
    }).filter((item) => validCoordinates(item.lat, item.lng));

    return res.json({ success: true, history });
  } catch (error) {
    console.error("Error consultando historial:", error);
    return res.status(500).json({ error: "No se pudo consultar el historial." });
  }
});

// Se conserva la ruta anterior para no romper clientes ya autenticados.
// Los registros que entren por esta ruta quedan identificados como manuales.
app.post("/api/oddie/location", verifyUser, async (req, res) => {
  try {
    const { lat, lng } = req.body ?? {};
    if (!validCoordinates(lat, lng)) {
      return res.status(400).json({ error: "Las coordenadas no son válidas." });
    }

    await db.collection(LOCATIONS_COLLECTION).add({
      lat, lng, source: "manual", timestamp: new Date()
    });
    return res.status(201).json({ success: true, message: "Ubicación guardada." });
  } catch (error) {
    console.error("Error guardando ubicación manual:", error);
    return res.status(500).json({ error: "No se pudo guardar la ubicación." });
  }
});

app.get("/", (req, res) => res.sendFile(path.join(frontendPath, "index.html")));

app.listen(PORT, () => {
  console.log("PetTracker iniciado");
  console.log(`Puerto: ${PORT}`);
  console.log(`Frontend: ${frontendPath}`);
  console.log("Ubicaciones reales: Firestore / ubicaciones_oddie (source=esp32)");
});
