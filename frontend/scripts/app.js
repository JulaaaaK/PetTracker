import {
  auth,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut
} from "./firebase.js";

const loginView = document.getElementById("loginView");
const dashboardView = document.getElementById("dashboardView");
const loginForm = document.getElementById("loginForm");
const loginMessage = document.getElementById("loginMessage");
const logoutButton = document.getElementById("logoutButton");
const trackingSwitch = document.getElementById("trackingSwitch");
const historyList = document.getElementById("historyList");
const historyMessage = document.getElementById("historyMessage");
const refreshHistoryButton = document.getElementById("refreshHistoryButton");
const generalMessage = document.getElementById("generalMessage");
const alertList = document.getElementById("alertList");

let map;
let marker;
let satelliteLayer;
let streetLayer;
let showingSatellite = false;
let refreshInterval;
let historyInterval;
let firstRealPosition = true;
let gpsTestFailure = false;
let deviceTestFailure = false;

function initializeMap() {
  if (map) return;

  // Vista mundial neutral: no muestra las antiguas coordenadas demo como ubicación actual.
  map = L.map("map").setView([0, 0], 2);
  streetLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors"
  });
  satelliteLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "Tiles &copy; Esri" }
  );
  streetLayer.addTo(map);
}

document.getElementById("mapTypeButton").addEventListener("click", () => {
  if (!map) return;
  if (showingSatellite) {
    map.removeLayer(satelliteLayer);
    streetLayer.addTo(map);
    document.getElementById("mapTypeButton").textContent = "Ver satélite";
  } else {
    map.removeLayer(streetLayer);
    satelliteLayer.addTo(map);
    document.getElementById("mapTypeButton").textContent = "Ver mapa";
  }
  showingSatellite = !showingSatellite;
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginMessage.textContent = "Iniciando sesión...";
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    await signInWithEmailAndPassword(auth, email, password);
    loginMessage.textContent = "";
  } catch (error) {
    loginMessage.textContent = "No se pudo iniciar sesión. Revisa tus datos.";
    console.error(error);
  }
});

logoutButton.addEventListener("click", async () => {
  await signOut(auth);
});

onAuthStateChanged(auth, async (user) => {
  if (user) {
    loginView.classList.add("hidden");
    dashboardView.classList.remove("hidden");
    initializeMap();
    setTimeout(() => map.invalidateSize(), 200);

    await loadOddieData();
    await loadHistory();
    clearInterval(refreshInterval);
    clearInterval(historyInterval);
    refreshInterval = setInterval(loadOddieData, 10000);
    historyInterval = setInterval(loadHistory, 60000);
  } else {
    clearInterval(refreshInterval);
    clearInterval(historyInterval);
    dashboardView.classList.add("hidden");
    loginView.classList.remove("hidden");
  }
});

async function apiRequest(url, options = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error("No hay una sesión iniciada.");
  const token = await user.getIdToken();
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...options.headers
    }
  });

  const contentType = response.headers.get("content-type") || "";
  const data = contentType.includes("application/json")
    ? await response.json()
    : {};
  if (!response.ok) throw new Error(data.error || `Error HTTP ${response.status}`);
  return data;
}

function validCoordinates(location) {
  if (!location) return false;
  const lat = Number(location.lat);
  const lng = Number(location.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

async function loadOddieData() {
  try {
    const data = await apiRequest("/api/oddie");
    const estadoGps = data.estadoGps || "Sin información";
    const satelites = data.satelites ?? "--";
    const connected = data.deviceConnected === true;

    document.getElementById("gpsStatus").textContent = estadoGps;
    document.getElementById("satellites").textContent = satelites;
    document.getElementById("deviceStatus").textContent = connected
      ? "Dispositivo conectado"
      : "ESP32 desconectada o sin envío reciente";

    const gpsBadge = document.getElementById("gpsBadge");
    gpsBadge.textContent = connected ? "Conectado" : "Sin conexión";
    gpsBadge.className = connected ? "status online" : "status offline";

    document.getElementById("lastUpdate").textContent = data.lastUpdate
      ? new Date(data.lastUpdate).toLocaleString()
      : "Sin ubicación GPS real";
    document.getElementById("gpsStatusCard").textContent = estadoGps;
    document.getElementById("satellitesCard").textContent = satelites;
    document.getElementById("deviceStatusCard").textContent = connected
      ? "Conectado"
      : "Desconectado";

    // Si Arduino Cloud no respondió, no se sobrescribe el control con un falso.
    if (typeof data.rastreoActivo === "boolean") {
      trackingSwitch.checked = data.rastreoActivo;
    }

    if (validCoordinates(data.location)) {
      const position = [Number(data.location.lat), Number(data.location.lng)];
      if (!marker) {
        marker = L.marker(position).addTo(map).bindPopup("Oddie - última posición GPS recibida");
      } else {
        marker.setLatLng(position);
      }
      if (firstRealPosition) {
        map.setView(position, 16);
        firstRealPosition = false;
      }
      document.getElementById("locationMessage").textContent =
        `Última posición GPS: ${position[0].toFixed(6)}, ${position[1].toFixed(6)}`;
    } else {
      document.getElementById("locationMessage").textContent =
        "Todavía no se ha recibido una ubicación GPS real de la ESP32.";
    }

    generalMessage.textContent = data.arduinoCloudConnected
      ? ""
      : "Aviso: no se pudo consultar Arduino Cloud; se muestran los últimos datos guardados cuando existen.";
    renderAlerts(connected, estadoGps);
  } catch (error) {
    console.error("Error actualizando Oddie:", error);
    generalMessage.textContent = "No se pudieron actualizar los datos: " + error.message;
  }
}

async function loadHistory() {
  historyMessage.textContent = "Cargando historial...";
  historyList.innerHTML = "";
  try {
    const data = await apiRequest("/api/oddie/history");
    const history = data.history || [];
    if (history.length === 0) {
      historyMessage.textContent = "Todavía no hay ubicaciones guardadas.";
      return;
    }

    historyMessage.textContent = `Se encontraron ${history.length} registros.`;
    history.forEach((location) => {
      if (!validCoordinates(location)) return;
      const date = location.timestamp
        ? new Date(location.timestamp).toLocaleString()
        : "Fecha desconocida";
      const position = [Number(location.lat), Number(location.lng)];
      const item = document.createElement("article");
      item.className = "history-item";
      const details = document.createElement("div");
      const dateText = document.createElement("h3");
      dateText.textContent = date;
      const coordinates = document.createElement("p");
      coordinates.textContent = `Lat: ${position[0].toFixed(6)} | Lng: ${position[1].toFixed(6)}`;
      const source = document.createElement("small");
      source.textContent = location.source === "esp32"
        ? "Ubicación recibida desde la ESP32"
        : location.source === "demo"
          ? "Registro antiguo de demostración"
          : "Registro anterior/manual";
      details.append(dateText, coordinates, source);

      const button = document.createElement("button");
      button.textContent = "Ver en mapa";
      button.addEventListener("click", () => {
        map.setView(position, 17);
        if (marker) marker.setLatLng(position);
        else marker = L.marker(position).addTo(map);
        marker.bindPopup("Ubicación del historial").openPopup();
        document.getElementById("locationMessage").textContent =
          `Ubicación histórica: ${position[0].toFixed(6)}, ${position[1].toFixed(6)}`;
      });
      item.append(details, button);
      historyList.appendChild(item);
    });
  } catch (error) {
    console.error("Error cargando historial:", error);
    historyMessage.textContent = "No se pudo cargar el historial: " + error.message;
  }
}

refreshHistoryButton.addEventListener("click", loadHistory);

trackingSwitch.addEventListener("change", async () => {
  const desiredValue = trackingSwitch.checked;
  trackingSwitch.disabled = true;
  try {
    await apiRequest("/api/oddie/tracking", {
      method: "PUT",
      body: JSON.stringify({ rastreoActivo: desiredValue })
    });
    generalMessage.textContent = desiredValue
      ? "Solicitud de activación enviada a Arduino Cloud."
      : "Solicitud de desactivación enviada a Arduino Cloud.";
    // El estado confirmado se vuelve a leer del Thing.
    setTimeout(loadOddieData, 1500);
  } catch (error) {
    trackingSwitch.checked = !desiredValue;
    generalMessage.textContent = "No se pudo cambiar el rastreo: " + error.message;
  } finally {
    trackingSwitch.disabled = false;
  }
});

// Las alertas de prueba se mantienen, pero se distinguen de las alertas reales.
function renderAlerts(deviceConnected = false, gpsStatus = "Sin información") {
  alertList.innerHTML = "";
  const entries = [];

  if (!deviceConnected) {
    entries.push({ className: "alert-warning", title: "ESP32 sin comunicación reciente", text: "No se ha recibido una ubicación en los últimos 45 segundos." });
  }
  if (deviceConnected && !String(gpsStatus).toLowerCase().includes("valida")) {
    entries.push({ className: "alert-warning", title: "GPS sin posición válida", text: "La ESP32 está comunicándose, pero el GPS no informa una posición válida." });
  }
  if (gpsTestFailure) {
    entries.push({ className: "alert-warning", title: "Prueba: fallo GPS", text: "Alerta simulada manualmente; no representa una lectura del dispositivo." });
  }
  if (deviceTestFailure) {
    entries.push({ className: "alert-danger", title: "Prueba: desconexión", text: "Alerta simulada manualmente; no representa el estado real del dispositivo." });
  }
  if (entries.length === 0) {
    entries.push({ className: "alert-info", title: "Sin alertas detectadas", text: "La ESP32 está enviando datos y el GPS reporta una posición válida." });
  }

  entries.forEach((entry) => {
    const item = document.createElement("div");
    item.className = `alert-item ${entry.className}`;
    const icon = document.createElement("span");
    icon.textContent = entry.className === "alert-danger" ? "🔴" : entry.className === "alert-warning" ? "⚠️" : "ℹ️";
    const content = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = entry.title;
    const text = document.createElement("p");
    text.textContent = entry.text;
    content.append(title, text);
    item.append(icon, content);
    alertList.appendChild(item);
  });
}

document.getElementById("testGpsButton").addEventListener("click", () => {
  gpsTestFailure = true;
  renderAlerts(false, "Prueba");
});
document.getElementById("testDeviceButton").addEventListener("click", () => {
  deviceTestFailure = true;
  renderAlerts(false, "Prueba");
});
document.getElementById("resetAlertsButton").addEventListener("click", () => {
  gpsTestFailure = false;
  deviceTestFailure = false;
  loadOddieData();
});
