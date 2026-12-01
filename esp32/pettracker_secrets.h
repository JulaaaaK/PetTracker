#pragma once

// Debe ser exactamente el mismo valor configurado como DEVICE_SECRET en Render.
// Usa un secreto aleatorio largo. No subas este archivo a GitHub.
#define PETTRACKER_DEVICE_SECRET "REEMPLAZAR_POR_UN_SECRETO_ALEATORIO_LARGO"

// Pega aquí el certificado CA raíz PEM que valida la cadena TLS del dominio
// pettracker-ase5.onrender.com. No pegues el certificado hoja del servidor.
// El certificado debe incluir las líneas BEGIN CERTIFICATE y END CERTIFICATE.
static const char PETTRACKER_ROOT_CA[] PROGMEM = R"EOF(
REEMPLAZAR_POR_CERTIFICADO_CA_RAIZ_PEM_VERIFICADO
)EOF";
