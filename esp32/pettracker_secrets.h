#pragma once

// Debe coincidir exactamente con DEVICE_SECRET configurado en Render.
// Genera un valor aleatorio largo y privado; no uses este marcador literal.
#define PETTRACKER_DEVICE_SECRET "REEMPLAZAR_POR_UN_SECRETO_ALEATORIO_LARGO"

// Pega el certificado CA raíz PEM que valide el certificado TLS del servidor.
// No uses setInsecure() ni pegues un certificado hoja no verificado.
static const char PETTRACKER_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
PEGAR_AQUI_EL_CERTIFICADO_CA_RAIZ_PEM_VERIFICADO
-----END CERTIFICATE-----
)EOF";

