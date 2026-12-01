#include "arduino_secrets.h"       // Archivo generado por Arduino Cloud: conservar.
#include "thingProperties.h"       // Archivo generado por Arduino Cloud: conservar.
#include "pettracker_secrets.h"    // Secreto del dispositivo y CA raíz HTTPS.

#include <TinyGPS++.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>

// ---------------- GPS NEO-6M ----------------
TinyGPSPlus gps;
HardwareSerial SerialGPS(1);

const int GPS_RX_PIN = 16;  // Conectar TX del GPS a GPIO16 (RX ESP32).
const int GPS_TX_PIN = 17;  // Conectar RX del GPS a GPIO17 (TX ESP32).
const uint32_t GPS_BAUD = 9600;

// ---------------- PETTRACKER ----------------
static const char* PETTRACKER_URL =
  "https://pettracker-ase5.onrender.com/api/device/oddie/location";

const unsigned long INTERVALO_ENVIO_MS = 10000UL;
const unsigned long EDAD_MAXIMA_GPS_MS = 5000UL;
unsigned long ultimoEnvio = 0;

// La cola separa la tarea de HTTPS del loop que mantiene Arduino Cloud.
struct GPSData {
  double lat;
  double lng;
  uint8_t satelites;
  bool rastreoActivo;
  char estadoGps[80];
};

QueueHandle_t gpsQueue = nullptr;

// ---------------- UTILIDADES ----------------
void copiarEstado(char* destino, size_t capacidad, const char* origen) {
  if (capacidad == 0) return;
  strncpy(destino, origen, capacidad - 1);
  destino[capacidad - 1] = '\0';
}

void enviarUbicacionAlServidor(void* parameter) {
  GPSData datos;

  for (;;) {
  if (xQueueReceive(gpsQueue, &datos, portMAX_DELAY) != pdTRUE) {
    continue;
  }

  // La conexión Wi-Fi la administra Arduino IoT Cloud mediante
  // ArduinoIoTPreferredConnection. No iniciar una segunda conexión Wi-Fi.
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("PetTracker: Wi-Fi no conectado; ubicación queda sin enviar.");
    continue;
  }

  WiFiClientSecure secureClient;
  secureClient.setCACert(PETTRACKER_ROOT_CA);

  HTTPClient http;
  http.setTimeout(5000);

  if (!http.begin(secureClient, PETTRACKER_URL)) {
    Serial.println("PetTracker: no se pudo iniciar HTTPS.");
    continue;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-secret", PETTRACKER_DEVICE_SECRET);

  // estadoGps se establece internamente con textos constantes, no con texto externo.
  char body[320];
  const int written = snprintf(
    body,
    sizeof(body),
    "{\"lat\":%.8f,\"lng\":%.8f,\"estadoGps\":\"%s\",\"satelites\":%u,\"rastreoActivo\":%s}",
    datos.lat,
    datos.lng,
    datos.estadoGps,
    static_cast<unsigned int>(datos.satelites),
    datos.rastreoActivo ? "true" : "false"
  );

  if (written <= 0 || written >= static_cast<int>(sizeof(body))) {
    Serial.println("PetTracker: no se pudo construir el JSON.");
    http.end();
    continue;
  }

  const int responseCode = http.POST(reinterpret_cast<uint8_t*>(body), written);

  if (responseCode >= 200 && responseCode < 300) {
    Serial.printf("PetTracker: ubicación enviada. HTTP %d\n", responseCode);
  } else {
    Serial.printf("PetTracker: error HTTP %d\n", responseCode);
    if (responseCode > 0) {
      Serial.println(http.getString());
    }
  }

  http.end();
  }
}

void publicarDatosGPS() {
  // Mantiene la variable de estado visible en Arduino Cloud.
  if (!rastreoActivo) {
    estadoGps = "Rastreo detenido";
    return;
  }

  const uint32_t satelitesLeidos = gps.satellites.isValid()
    ? gps.satellites.value()
    : 0;
  const uint8_t cantidadSatelites = satelitesLeidos > 255UL
    ? 255
    : static_cast<uint8_t>(satelitesLeidos);
  satelites = cantidadSatelites;

  if (gps.location.isValid() && gps.location.age() < EDAD_MAXIMA_GPS_MS) {
    const double lat = gps.location.lat();
    const double lng = gps.location.lng();

    // Actualización original de Arduino IoT Cloud: se conserva.
    ubicacion = Location(lat, lng);
    estadoGps = "Posicion GPS valida";

    GPSData datos{};
    datos.lat = lat;
    datos.lng = lng;
    datos.satelites = cantidadSatelites;
    datos.rastreoActivo = true;
    copiarEstado(datos.estadoGps, sizeof(datos.estadoGps), "Posicion GPS valida");

    if (gpsQueue != nullptr) {
      // Si hay una solicitud pendiente, la reemplaza por la posición más reciente.
      xQueueOverwrite(gpsQueue, &datos);
    }

    Serial.printf("GPS válido: %.6f, %.6f | satélites: %u\n",
                  lat, lng, static_cast<unsigned int>(cantidadSatelites));
  } else {
    if (gps.charsProcessed() < 10) {
      estadoGps = "Sin datos GPS: revisar TX del GPS a GPIO16";
    } else {
      estadoGps = "Buscando satelites";
    }
    // No se envían coordenadas inválidas ni la última posición antigua.
    Serial.println(estadoGps);
  }
}

void setup() {
  Serial.begin(115200);
  delay(1000);

  SerialGPS.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  // Inicialización original de Arduino IoT Cloud: se conserva.
  initProperties();
  ArduinoCloud.begin(ArduinoIoTPreferredConnection);
  setDebugMessageLevel(2);
  ArduinoCloud.printDebugInfo();

  estadoGps = "Iniciando GPS";

  gpsQueue = xQueueCreate(1, sizeof(GPSData));
  if (gpsQueue == nullptr) {
    Serial.println("ERROR: no se pudo crear la cola GPS.");
  } else {
    const BaseType_t taskCreated = xTaskCreatePinnedToCore(
      enviarUbicacionAlServidor,
      "PetTrackerHTTPS",
      8192,
      nullptr,
      1,
      nullptr,
      0
    );

    if (taskCreated != pdPASS) {
      Serial.println("ERROR: no se pudo crear la tarea HTTPS.");
    }
  }
}

void loop() {
  // Debe ejecutarse continuamente para mantener MQTT/Arduino Cloud.
  ArduinoCloud.update();

  // Leer y procesar todo el flujo NMEA sin bloquear el loop.
  while (SerialGPS.available() > 0) {
    gps.encode(SerialGPS.read());
  }

  if (millis() - ultimoEnvio >= INTERVALO_ENVIO_MS) {
    ultimoEnvio = millis();
    publicarDatosGPS();
  }
}

// Callback generado para la variable READWRITE rastreoActivo.
void onRastreoActivoChange() {
  estadoGps = rastreoActivo ? "Rastreo activado" : "Rastreo detenido";
  Serial.println(estadoGps);
}
