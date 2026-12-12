/**
 * Experimental COPPERLINE_FORCE_SEQUENCE controls.
 * Held-out Harbor runs must never enable this path.
 */

/** Held-out / Harbor eval must never enable experimental force_sequence. */
export function isForceSequenceAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COPPERLINE_EVAL_MODE === "heldout") return false;
  if (env.COPPERLINE_ALLOW_FORCE_SEQUENCE === "0") return false;
  return true;
}
