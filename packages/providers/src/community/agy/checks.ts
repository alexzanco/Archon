/** Checks on AGY's output that decide whether a finished run is trustworthy. */

/**
 * Throw only when AGY fell back to a default model and never recovered.
 *
 * AGY logs `Model ID <id> not in local config, defaulting to ...` during
 * bootstrap, before it authenticates: the jailed HOME has no cached model list
 * yet, so the first resolution attempt necessarily misses. It then calls
 * `fetchAvailableModels` and resolves the pin for real, roughly two seconds
 * later. Treating the bootstrap line alone as proof of a downgrade failed run
 * 670d7c62 after the CLI had already produced a correct result, on a run where
 * the model *was* honoured:
 *
 *   21:58:04.417  Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA
 *   21:58:04.938  Auth mode is unspecified, skipping fetchAvailableModels
 *   21:58:06.423  Resolving model gemini-3.6-flash-medium
 *   21:58:06.423  Propagating selected model override: label="Gemini 3.6 Flash (Medium)"
 *
 * A genuine downgrade shows the fallback with no later resolution of that id.
 */
export function assertModelPinHonoured(model: string, transcriptLog: string): void {
  if (!transcriptLog.includes('not in local config, defaulting to')) return;
  if (transcriptLog.includes(`Resolving model ${model}`)) return;
  throw new Error(`AGY did not honour requested model ${model}; the model pin was not honoured.`);
}

export function isAgyAuthFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes('not logged in') ||
    normalized.includes('not logged into antigravity') ||
    normalized.includes('authentication required') ||
    normalized.includes('authentication interrupted') ||
    normalized.includes('please sign in') ||
    normalized.includes('sign in to antigravity') ||
    normalized.includes('google sign-in')
  );
}

export function formatAgyAuthError(): string {
  return (
    'AGY is not logged in. Run `agy` once in a terminal and complete Google Sign-In, ' +
    'then verify the login with `agy models`. Archon does not perform AGY OAuth or token delivery.'
  );
}
