#include "arduino_secrets.h"       // Generado por Arduino Cloud; mantener local.
#include "thingProperties.h"       // Generado por Arduino Cloud; no reemplazar.
#include "pettracker_secrets.h"    // Secreto del dispositivo y certificado CA.

#include <TinyGPS++.h>
#include <cstring>
#include <cstdio>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

// ---------------- GPS NEO-6M ----------------
TinyGPSPlus gps;
HardwareSerial SerialGPS(1);

constexpr int GPS_RX_PIN = 16;   // TX del NEO-6M -> GPIO16 (RX ESP32)
constexpr int GPS_TX_PIN = 17;   // RX del NEO-6M -> GPIO17 (TX ESP32)
constexpr uint32_t GPS_BAUD = 9600;

// ---------------- PETTRACKER BACKEND ----------------
static const char* URL_LOCATION =
  "https://pettracker-ase5.onrender.com/api/device/oddie/location";
static const char* URL_TRACKING =
  "https://pettracker-ase5.onrender.com/api/device/oddie/tracking";
static const char* URL_TRACKING_STATE =
  "https://pettracker-ase5.onrender.com/api/device/oddie/tracking-state";

constexpr unsigned long GPS_SEND_INTERVAL_MS = 10000UL;
constexpr unsigned long GPS_MAX_AGE_MS = 5000UL;
constexpr unsigned long TRACKING_POLL_INTERVAL_MS = 5000UL;
unsigned long lastGpsSend = 0;

struct GPSData {
  double lat;
  double lng;
  int satelites;
  char estadoGps[80];
};

QueueHandle_t gpsQueue = nullptr;
// -1 = no hay orden pendiente; 0 = detener; 1 = activar.
volatile int remoteTrackingPending = -1;
volatile int trackingReportPending = -1;

void copyText(char* destination, size_t capacity, const char* source) {
  if (capacity == 0) return;
  strncpy(destination, source, capacity - 1);
  destination[capacity - 1] = '\0';
}

bool beginSecureRequest(HTTPClient& http, WiFiClientSecure& client, const char* url) {
  if (WiFi.status() != WL_CONNECTED) return false;
  client.setCACert(PETTRACKER_ROOT_CA);
  http.setTimeout(5000);
  return http.begin(client, url);
}

void postJson(const char* url, const char* jsonBody, const char* operationName) {
  WiFiClientSecure secureClient;
  HTTPClient http;
  if (!beginSecureRequest(http, secureClient, url)) {
    Serial.printf("PetTracker: no se pudo iniciar HTTPS (%s).\n", operationName);
    return;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-secret", PETTRACKER_DEVICE_SECRET);
  const int code = http.POST(reinterpret_cast<const uint8_t*>(jsonBody), strlen(jsonBody));
  if (code >= 200 && code < 300) {
    Serial.printf("PetTracker: %s enviado (HTTP %d).\n", operationName, code);
  } else {
    Serial.printf("PetTracker: error enviando %s (HTTP %d).\n", operationName, code);
    if (code > 0) Serial.println(http.getString());
  }
  http.end();
}

void sendLocation(const GPSData& data) {
  char body[300];
  const int length = snprintf(
    body, sizeof(body),
    "{\"lat\":%.8f,\"lng\":%.8f,\"estadoGps\":\"%s\",\"satelites\":%d,\"rastreoActivo\":true}",
    data.lat, data.lng, data.estadoGps, data.satelites
  );
  if (length <= 0 || length >= static_cast<int>(sizeof(body))) {
    Serial.println("PetTracker: no se pudo construir el JSON de ubicación.");
    return;
  }
  postJson(URL_LOCATION, body, "ubicación GPS");
}

void sendTrackingState(bool enabled) {
  char body[48];
  snprintf(body, sizeof(body), "{\"rastreoActivo\":%s}", enabled ? "true" : "false");
  postJson(URL_TRACKING_STATE, body, "estado del rastreo");
}

// Consulta la orden que se haya guardado desde la web.
// El backend devuelve true, false o null si todavía no existe una orden.
void pollTrackingCommand() {
  WiFiClientSecure secureClient;
  HTTPClient http;
  if (!beginSecureRequest(http, secureClient, URL_TRACKING)) return;

  http.addHeader("x-device-secret", PETTRACKER_DEVICE_SECRET);
  const int code = http.GET();
  if (code >= 200 && code < 300) {
    const String response = http.getString();
    if (response.indexOf("\"rastreoActivo\":true") >= 0) {
      remoteTrackingPending = 1;
    } else if (response.indexOf("\"rastreoActivo\":false") >= 0) {
      remoteTrackingPending = 0;
    }
  } else {
    Serial.printf("PetTracker: error consultando orden de rastreo (HTTP %d).\n", code);
  }
  http.end();
}

// Esta tarea realiza las comunicaciones HTTPS para no bloquear ArduinoCloud.update().
void communicationTask(void* parameter) {
  GPSData data;
  unsigned long lastTrackingPoll = 0;

  for (;;) {
    if (WiFi.status() == WL_CONNECTED) {
      if (millis() - lastTrackingPoll >= TRACKING_POLL_INTERVAL_MS) {
        lastTrackingPoll = millis();
        pollTrackingCommand();
      }

      const int report = trackingReportPending;
      if (report >= 0) {
        trackingReportPending = -1;
        sendTrackingState(report == 1);
      }
    }

    if (gpsQueue != nullptr &&
        xQueueReceive(gpsQueue, &data, pdMS_TO_TICKS(250)) == pdTRUE) {
      if (WiFi.status() == WL_CONNECTED) sendLocation(data);
      else Serial.println("PetTracker: Wi-Fi desconectado; ubicación pendiente descartada.");
    }
  }
}

void publishGpsData() {
  if (!rastreoActivo) {
    estadoGps = "Rastreo detenido";
    return;
  }

  const uint32_t satellites = gps.satellites.isValid() ? gps.satellites.value() : 0;
  satelites = static_cast<int>(satellites);

  if (gps.location.isValid() && gps.location.age() < GPS_MAX_AGE_MS) {
    const double latitude = gps.location.lat();
    const double longitude = gps.location.lng();

    // Conserva la publicación de ubicación en Arduino IoT Cloud.
    ubicacion = Location(latitude, longitude);
    estadoGps = "Posicion GPS valida";

    GPSData data{};
    data.lat = latitude;
    data.lng = longitude;
    data.satelites = satelites;
    copyText(data.estadoGps, sizeof(data.estadoGps), "Posicion GPS valida");

    if (gpsQueue != nullptr) xQueueOverwrite(gpsQueue, &data);

    Serial.printf("GPS válido: %.6f, %.6f | satélites: %d\n",
                  latitude, longitude, satelites);
  } else {
    estadoGps = gps.charsProcessed() < 10
      ? "Sin datos GPS: revisar TX del GPS a GPIO16"
      : "Buscando satelites";
    Serial.println(estadoGps);
  }
}

void setup() {
  Serial.begin(115200);
  delay(1000);
  SerialGPS.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  // Arduino Cloud administra la conexión Wi-Fi. No llamar WiFi.begin().
  initProperties();
  ArduinoCloud.begin(ArduinoIoTPreferredConnection);
  setDebugMessageLevel(2);
  ArduinoCloud.printDebugInfo();
  estadoGps = "Iniciando GPS";

  gpsQueue = xQueueCreate(1, sizeof(GPSData));
  if (gpsQueue == nullptr) {
    Serial.println("ERROR: no se pudo crear la cola GPS.");
    return;
  }

  const BaseType_t taskCreated = xTaskCreatePinnedToCore(
    communicationTask, "PetTrackerHTTPS", 8192, nullptr, 1, nullptr, 0
  );
  if (taskCreated != pdPASS) {
    Serial.println("ERROR: no se pudo iniciar la tarea HTTPS.");
  }
}

void loop() {
  // Mantener esta llamada frecuente para conservar la conexión Arduino Cloud.
  ArduinoCloud.update();

  while (SerialGPS.available() > 0) gps.encode(SerialGPS.read());

  // Aplicar en el hilo principal las órdenes recibidas desde el backend.
  const int remoteState = remoteTrackingPending;
  if (remoteState >= 0) {
    remoteTrackingPending = -1;
    const bool requestedState = (remoteState == 1);
    if (rastreoActivo != requestedState) {
      rastreoActivo = requestedState;
      estadoGps = rastreoActivo ? "Rastreo activado" : "Rastreo detenido";
      Serial.println(estadoGps);
      // Arduino Cloud sincroniza el nuevo valor de la variable READWRITE.
    }
  }

  if (millis() - lastGpsSend >= GPS_SEND_INTERVAL_MS) {
    lastGpsSend = millis();
    publishGpsData();
  }
}

// Callback generado por Arduino Cloud para la variable READWRITE rastreoActivo.
// También permite que el Dashboard de Arduino Cloud actualice el control web.
void onRastreoActivoChange() {
  estadoGps = rastreoActivo ? "Rastreo activado" : "Rastreo detenido";
  trackingReportPending = rastreoActivo ? 1 : 0;
  Serial.println(estadoGps);
}


// Callback requerido por thingProperties.h, generado por Arduino IoT Cloud.
// Se deja intencionalmente vacío: no se modifica ni se presupone la función
// de la variable pepadordereversi.
void onPepadordereversiChange() {
  // Sin implementación hasta conocer el propósito de esta variable.
}
