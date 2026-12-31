import { useEffect, useState } from "react";

const themeKey = "mapping-duck-theme";
export type Theme = "light" | "dark";

function readTheme(): Theme {
  try {
    return localStorage.getItem(themeKey) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** The light/dark theme, shared by the sign-in page and the app shell. */
export function useTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(themeKey, theme);
    } catch {
      // Keep the theme for this visit when storage is unavailable.
    }
  }, [theme]);
  const toggle = () => setTheme(theme === "dark" ? "light" : "dark");
  return { theme, toggle };
}
