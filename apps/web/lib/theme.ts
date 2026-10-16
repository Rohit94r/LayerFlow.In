export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "lf-theme";

/** Apply theme to <html>. Light = class "light"; dark = no light class. */
export function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("light", theme === "light");
}

export function readStoredTheme(): Theme | null {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore
  }
  return null;
}

export function resolveInitialTheme(): Theme {
  const stored = readStoredTheme();
  if (stored) return stored;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function persistTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore
  }
}

export const THEME_EVENT = "lf:theme-toggle";

/** Emitted so every mounted ThemeToggle stays in sync. */
export function emitThemeToggle(): void {
  window.dispatchEvent(new CustomEvent(THEME_EVENT));
}

/**
 * Inline bootstrap script — runs before paint, so the first frame already has
 * the right theme. Respects an explicit choice first, then the OS preference.
 *
 * This used to force `dark` on every page and overwrite the stored value, which
 * made light mode unreachable and left every public marketing page rendering in
 * the dark dashboard palette. Public pages are now theme-immune (`.landing`
 * remaps the palette), so honouring the preference here is safe.
 */
export const THEME_BOOTSTRAP_SCRIPT = `(function(){try{var s=localStorage.getItem('${THEME_STORAGE_KEY}');var t=(s==='light'||s==='dark')?s:(window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.classList.toggle('light',t==='light');}catch(e){}})();`;
