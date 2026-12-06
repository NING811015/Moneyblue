/**
 * Firebase configuration template.
 * Fill in your Firebase Web App credentials before enabling Phase 2B-4 cloud sync.
 * Keep this file as empty strings while running in local-first offline mode.
 */
export const firebaseConfig = {
  apiKey: "",
  authDomain: "",
  databaseURL: "",
  projectId: "",
  storageBucket: "",
  messagingSenderId: "",
  appId: "",
};

/**
 * Returns true only when minimum required Firebase Realtime Database fields are configured.
 * @returns {boolean}
 */
export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
      firebaseConfig.databaseURL &&
      firebaseConfig.projectId
  );
}
