import os from "node:os";
import path from "node:path";

// Shared by managed Chrome recovery and the direct-file control-state guard.
export const DEFAULT_MANAGED_BROWSER_PROFILE = path.join(os.homedir(), "Library", "Application Support", "KoraReach", "ChromeProfile");
export const MANAGED_BROWSER_ENDPOINT_NAME = ".kora-managed-endpoint.json";
