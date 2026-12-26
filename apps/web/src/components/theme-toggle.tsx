"use client";

import { useEffect, useState } from "react";

export type ShipQueueTheme = "light" | "dark";

const THEME_STORAGE_KEY = "sq_theme";

function applyDocumentTheme(next: ShipQueueTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = next;
  root.style.colorScheme = next;
}

export function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const [theme, setTheme] = useState<ShipQueueTheme>("light");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    const initial: ShipQueueTheme =
      stored === "dark" || document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    setTheme(initial);
    applyDocumentTheme(initial);
  }, []);

  function handleToggle() {
    const next: ShipQueueTheme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyDocumentTheme(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted browser contexts
      }
    }
  }

  const isDark = theme === "dark";

  return (
    <button
      type="button"
      data-theme-toggle="true"
      aria-pressed={isDark}
      aria-label={isDark ? "Включить светлую тему" : "Включить ночной режим"}
      title={isDark ? "Светлая тема" : "Ночной режим"}
      onClick={handleToggle}
      className={`inline-flex items-center gap-2 rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] font-medium text-[#5C5773] transition-colors hover:border-[#7D30EF] hover:text-[#171522] ${
        compact ? "px-3 py-1.5 text-xs" : "min-h-[44px] px-3.5 py-2 text-sm"
      }`}
    >
      {isDark ? (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="shrink-0"
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2" />
          <path d="M12 20v2" />
          <path d="m4.93 4.93 1.41 1.41" />
          <path d="m17.66 17.66 1.41 1.41" />
          <path d="M2 12h2" />
          <path d="M20 12h2" />
          <path d="m6.34 17.66-1.41 1.41" />
          <path d="m19.07 4.93-1.41 1.41" />
        </svg>
      ) : (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="shrink-0"
        >
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      )}
      <span>{isDark ? "Светлая" : "Ночной режим"}</span>
    </button>
  );
}
