/**
 * Server-side feature flags for deferred features (PRODUCT-V1 §2). Read at
 * request time from the web server's env, default off, and set to the same
 * value as the API's FEATURE_TEAM / FEATURE_PROMPT_LIBRARY (the API refuses
 * the routes on its own; these only decide what the UI shows).
 */
function on(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

export function teamFeatureEnabled(): boolean {
  return on(process.env.FEATURE_TEAM);
}

export function promptLibraryEnabled(): boolean {
  return on(process.env.FEATURE_PROMPT_LIBRARY);
}
