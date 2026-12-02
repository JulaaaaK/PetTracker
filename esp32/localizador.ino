#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <TinyGPS++.h>

#include <cstring>
#include <cstdio>
#include <ctime>

#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

#include "arduino_secrets.h"
#include "thingProperties.h"
#include "pettracker_secrets.h"

// =====================================================
// 1. ESTRUCTURA GPS
// =====================================================

struct GPSData {
  double lat;
  double lng;
  int satelites;
  char estadoGps[80];
};

// =====================================================
// 2. OBJETOS Y CONFIGURACION
// =====================================================

TinyGPSPlus gps;
HardwareSerial SerialGPS(1);

constexpr int GPS_RX_PIN = 16;
constexpr int GPS_TX_PIN = 17;
constexpr uint32_t GPS_BAUD = 9600;

static const char* URL_LOCATION =
  "https://pettracker-ase5.onrender.com/api/device/oddie/location";

static const char* URL_TRACKING =
  "https://pettracker-ase5.onrender.com/api/device/oddie/tracking";

static const char* URL_TRACKING_STATE =
  "https://pettracker-ase5.onrender.com/api/device/oddie/tracking-state";

// =====================================================
// 3. INTERVALOS
// =====================================================

constexpr unsigned long GPS_SEND_INTERVAL_MS = 10000UL;
constexpr unsigned long GPS_MAX_AGE_MS = 5000UL;
constexpr unsigned long TRACKING_POLL_INTERVAL_MS = 5000UL;

unsigned long lastGpsSend = 0;

// =====================================================
// 4. VARIABLES GLOBALES
// =====================================================

QueueHandle_t gpsQueue = nullptr;

volatile int remoteTrackingPending = -1;
volatile int trackingReportPending = -1;

// =====================================================
// 5. UTILIDADES
// =====================================================

void copyText(char* destination, size_t capacity, const char* source) {
  if (capacity == 0) return;

  strncpy(destination, source, capacity - 1);
  destination[capacity - 1] = '\0';
}

void printSecureError(WiFiClientSecure& client) {
  char sslError[120] = {0};

  int sslCode = client.lastError(sslError, sizeof(sslError));

  Serial.printf("Codigo SSL: %d\n", sslCode);
  Serial.printf("Detalle SSL: %s\n", sslError);
}

// =====================================================
// 6. INICIALIZACION HTTPS
// =====================================================

bool beginSecureRequest(
  HTTPClient& http,
  WiFiClientSecure& client,
  const char* url
) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("ERROR: WiFi desconectado.");
    return false;
  }

  // Comprobar sincronizacion horaria.
  time_t now = time(nullptr);

  constexpr time_t MIN_VALID_TIMESTAMP = 1735689600;

  unsigned long startTime = millis();

  while (
    now < MIN_VALID_TIMESTAMP &&
    millis() - startTime < 10000UL
  ) {
    delay(250);
    now = time(nullptr);
  }

  if (now < MIN_VALID_TIMESTAMP) {
    Serial.println("ERROR: reloj sin sincronizacion NTP.");
    return false;
  }

  struct tm timeInfo;
  gmtime_r(&now, &timeInfo);

  Serial.printf(
    "Fecha UTC: %04d-%02d-%02d %02d:%02d:%02d\n",
    timeInfo.tm_year + 1900,
    timeInfo.tm_mon + 1,
    timeInfo.tm_mday,
    timeInfo.tm_hour,
    timeInfo.tm_min,
    timeInfo.tm_sec
  );

  // Certificado raiz individual.
  client.setCACert(PETTRACKER_ROOT_CA);

  http.setTimeout(20000);

  if (!http.begin(client, url)) {
    Serial.println("ERROR: HTTPClient no pudo inicializarse.");
    return false;
  }

  return true;
}

// =====================================================
// 7. ENVIO JSON AL BACKEND
// =====================================================

void postJson(
  const char* url,
  const char* jsonBody,
  const char* operationName
) {
  WiFiClientSecure secureClient;
  HTTPClient http;

  if (!beginSecureRequest(http, secureClient, url)) {
    Serial.printf(
      "PetTracker: no se pudo iniciar HTTPS (%s).\n",
      operationName
    );
    return;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-secret", PETTRACKER_DEVICE_SECRET);

  int code = http.POST(
    reinterpret_cast<uint8_t*>(
      const_cast<char*>(jsonBody)
    ),
    strlen(jsonBody)
  );

  if (code >= 200 && code < 300) {
    Serial.printf(
      "PetTracker: %s enviado (HTTP %d).\n",
      operationName,
      code
    );
  } else {
    Serial.printf(
      "PetTracker: error enviando %s (HTTP %d).\n",
      operationName,
      code
    );

    if (code > 0) {
      Serial.println(http.getString());
    } else {
      printSecureError(secureClient);
    }
  }

  http.end();
}

// =====================================================
// 8. ENVIO DE UBICACION GPS
// =====================================================

void sendLocation(const GPSData& data) {

  Serial.println("\n========== ENVIO DE UBICACION ==========");

  Serial.print("Latitud: ");
  Serial.println(data.lat, 8);

  Serial.print("Longitud: ");
  Serial.println(data.lng, 8);

  Serial.print("Estado GPS: ");
  Serial.println(data.estadoGps);

  Serial.print("Satelites: ");
  Serial.println(data.satelites);

  char body[300];

  int length = snprintf(
    body,
    sizeof(body),
    "{\"lat\":%.8f,\"lng\":%.8f,"
    "\"estadoGps\":\"%s\","
    "\"satelites\":%d,"
    "\"rastreoActivo\":true}",
    data.lat,
    data.lng,
    data.estadoGps,
    data.satelites
  );

  if (length <= 0 || length >= (int)sizeof(body)) {
    Serial.println("ERROR: JSON de ubicacion invalido.");
    return;
  }

  Serial.print("JSON enviado: ");
  Serial.println(body);

  postJson(URL_LOCATION, body, "ubicacion GPS");

  Serial.println("========================================");
}

// =====================================================
// 9. ENVIO DEL ESTADO DEL RASTREO
// =====================================================

void sendTrackingState(bool enabled) {
  char body[48];

  snprintf(
    body,
    sizeof(body),
    "{\"rastreoActivo\":%s}",
    enabled ? "true" : "false"
  );

  postJson(URL_TRACKING_STATE, body, "estado del rastreo");
}

// =====================================================
// 10. CONSULTA DE ORDEN DE RASTREO
// =====================================================

void pollTrackingCommand() {
  WiFiClientSecure secureClient;
  HTTPClient http;

  if (!beginSecureRequest(http, secureClient, URL_TRACKING)) {
    Serial.println("PetTracker: error iniciando HTTPS.");
    return;
  }

  http.addHeader("x-device-secret", PETTRACKER_DEVICE_SECRET);

  Serial.println("Consultando orden de rastreo...");

  int code = http.GET();

  if (code > 0) {
    Serial.printf("Respuesta HTTP: %d\n", code);

    String response = http.getString();

    if (response.indexOf("\"rastreoActivo\":true") >= 0) {
      remoteTrackingPending = 1;
      Serial.println("Orden recibida: ACTIVAR rastreo.");
    }
    else if (response.indexOf("\"rastreoActivo\":false") >= 0) {
      remoteTrackingPending = 0;
      Serial.println("Orden recibida: DETENER rastreo.");
    }
    else {
      Serial.println("No se encontro una orden valida.");
    }
  }
  else {
    Serial.printf(
      "Error HTTP: %d | %s\n",
      code,
      HTTPClient::errorToString(code).c_str()
    );

    printSecureError(secureClient);
  }

  http.end();
}

// =====================================================
// 11. TAREA DE COMUNICACION HTTPS
// =====================================================

void communicationTask(void* parameter) {
  GPSData data;

  unsigned long lastTrackingPoll = 0;

  for (;;) {

    if (WiFi.status() == WL_CONNECTED) {

      // Consultar orden de rastreo.
      if (
        millis() - lastTrackingPoll >=
        TRACKING_POLL_INTERVAL_MS
      ) {
        lastTrackingPoll = millis();
        pollTrackingCommand();
      }

      // Reportar cambios del rastreo.
      int report = trackingReportPending;

      if (report >= 0) {
        trackingReportPending = -1;
        sendTrackingState(report == 1);
      }
    }

    // Procesar ubicacion GPS pendiente.
    if (
      gpsQueue != nullptr &&
      xQueueReceive(
        gpsQueue,
        &data,
        pdMS_TO_TICKS(250)
      ) == pdTRUE
    ) {
      if (WiFi.status() == WL_CONNECTED) {
        sendLocation(data);
      } else {
        Serial.println("PetTracker: WiFi desconectado.");
      }
    }
  }
}

// =====================================================
// 12. PUBLICAR DATOS GPS
// =====================================================

void publishGpsData() {

  if (!rastreoActivo) {
    estadoGps = "Rastreo detenido";
    return;
  }

  // Obtener satelites.
  uint32_t satellites =
    gps.satellites.isValid()
      ? gps.satellites.value()
      : 0;

  satelites = (int)satellites;

  // Comprobar posicion GPS.
  if (
    gps.location.isValid() &&
    gps.location.age() < GPS_MAX_AGE_MS
  ) {
    double latitude = gps.location.lat();
    double longitude = gps.location.lng();

    // Publicar en Arduino IoT Cloud.
    ubicacion = Location(latitude, longitude);
    estadoGps = "Posicion GPS valida";

    // Preparar datos para el backend.
    GPSData data{};

    data.lat = latitude;
    data.lng = longitude;
    data.satelites = satelites;

    copyText(
      data.estadoGps,
      sizeof(data.estadoGps),
      "Posicion GPS valida"
    );

    // Enviar a la cola.
    if (gpsQueue != nullptr) {
      xQueueOverwrite(gpsQueue, &data);
    }

    Serial.printf(
      "GPS valido: %.6f, %.6f | satelites: %d\n",
      latitude,
      longitude,
      satelites
    );
  }
  else {
    estadoGps = gps.charsProcessed() < 10
      ? "Sin datos GPS: revisar TX del GPS a GPIO16"
      : "Buscando satelites";

    Serial.println(estadoGps);
  }
}

// =====================================================
// 13. SETUP
// =====================================================

void setup() {
  Serial.begin(115200);
  delay(1000);

  Serial.println("\nINICIANDO PETTRACKER");

  // Inicializar GPS.
  SerialGPS.begin(
    GPS_BAUD,
    SERIAL_8N1,
    GPS_RX_PIN,
    GPS_TX_PIN
  );

  Serial.println("GPS NEO-6M: inicializado.");

  // Inicializar Arduino IoT Cloud.
  initProperties();

  ArduinoCloud.begin(
    ArduinoIoTPreferredConnection
  );

  setDebugMessageLevel(2);
  ArduinoCloud.printDebugInfo();

  estadoGps = "Iniciando GPS";

  // Configurar sincronizacion NTP.
  configTime(
    0,
    0,
    "pool.ntp.org",
    "time.google.com",
    "time.nist.gov"
  );

  Serial.println("Sincronizacion NTP configurada.");

  // Crear cola GPS.
  gpsQueue = xQueueCreate(
    1,
    sizeof(GPSData)
  );

  if (gpsQueue == nullptr) {
    Serial.println("ERROR: no se pudo crear la cola GPS.");
    return;
  }

  // Crear tarea HTTPS.
  BaseType_t taskCreated = xTaskCreatePinnedToCore(
    communicationTask,
    "PetTrackerHTTPS",
    8192,
    nullptr,
    1,
    nullptr,
    0
  );

  if (taskCreated != pdPASS) {
    Serial.println("ERROR: no se pudo iniciar tarea HTTPS.");
  } else {
    Serial.println("Tarea HTTPS iniciada.");
  }

  Serial.println("PETTRACKER: inicializacion finalizada.");
}

// =====================================================
// 14. LOOP PRINCIPAL
// =====================================================

void loop() {

  // Actualizar Arduino IoT Cloud.
  ArduinoCloud.update();

  // Leer datos GPS.
  while (SerialGPS.available() > 0) {
    gps.encode(SerialGPS.read());
  }

  // Aplicar orden remota.
  int remoteState = remoteTrackingPending;

  if (remoteState >= 0) {
    remoteTrackingPending = -1;

    bool requestedState = (remoteState == 1);

    if (rastreoActivo != requestedState) {
      rastreoActivo = requestedState;

      estadoGps = rastreoActivo
        ? "Rastreo activado"
        : "Rastreo detenido";

      Serial.println(estadoGps);
    }
  }

  // Publicar GPS periodicamente.
  if (
    millis() - lastGpsSend >=
    GPS_SEND_INTERVAL_MS
  ) {
    lastGpsSend = millis();
    publishGpsData();
  }
}

// =====================================================
// 15. CALLBACK ARDUINO CLOUD
// =====================================================

void onRastreoActivoChange() {
  estadoGps = rastreoActivo
    ? "Rastreo activado"
    : "Rastreo detenido";

  trackingReportPending = rastreoActivo ? 1 : 0;

  Serial.println(estadoGps);
}

// =====================================================
// 16. CALLBACK PEPADOR DEREVERSI
// =====================================================

void onPepadordereversiChange() {
  // Sin implementacion por ahora.
}
