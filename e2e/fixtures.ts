/** Test-only values for the end-to-end run against a throwaway local server. */
export const E2E_PORT = 18_190;
export const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;
export const ADMIN = "admin";
/** Initial password from DDNS_INITIAL_ADMIN_PASSWORD; must be changed at the first sign-in. */
export const INITIAL_PASSWORD = "e2e-initial-password";
export const NEW_PASSWORD = "e2e correct horse battery";
/** At least 32 characters, only for this test server. */
export const APP_SECRET = "e2e-only-app-secret-0123456789abcdef";
