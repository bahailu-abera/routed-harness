import { resolve } from "node:path";

/**
 * Resolve the Copperline configuration directory.
 *
 * Precedence:
 * 1. Explicitly supplied configuration directory
 * 2. COPPERLINE_CONFIG_DIR environment variable
 * 3. process.cwd()/config
 */
export function resolveConfigDir(explicit?: string | null): string {
  if (explicit != null && String(explicit).trim() !== "") {
    return resolve(String(explicit));
  }
  const fromEnv = process.env.COPPERLINE_CONFIG_DIR;
  if (fromEnv != null && String(fromEnv).trim() !== "") {
    return resolve(String(fromEnv));
  }
  return resolve(process.cwd(), "config");
}
