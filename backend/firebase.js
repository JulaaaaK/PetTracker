import "dotenv/config";

import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import fs from "node:fs";
import path from "node:path";

function loadServiceAccount() {
  // Opción recomendada en Render: guardar el JSON completo como variable secreta.
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (account.private_key) {
      account.private_key = account.private_key.replace(/\\n/g, "\n");
    }
    return account;
  }

  // Alternativa: archivo de credenciales local o Render Secret File.
  const configuredPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "./serviceAccountKey.json";
  const serviceAccountPath = path.resolve(process.cwd(), configuredPath);
  if (!fs.existsSync(serviceAccountPath)) {
    throw new Error(
      "Firebase Admin no está configurado. Define FIREBASE_SERVICE_ACCOUNT_JSON " +
      "o FIREBASE_SERVICE_ACCOUNT_PATH con un archivo secreto válido."
    );
  }

  const account = JSON.parse(fs.readFileSync(serviceAccountPath, "utf8"));
  if (account.private_key) account.private_key = account.private_key.replace(/\\n/g, "\n");
  return account;
}

const firebaseApp = getApps().length
  ? getApps()[0]
  : initializeApp({ credential: cert(loadServiceAccount()) });

const authAdmin = getAuth(firebaseApp);
const db = getFirestore(firebaseApp);

export { authAdmin, db };
