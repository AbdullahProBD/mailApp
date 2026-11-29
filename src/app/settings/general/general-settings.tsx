"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { useTheme } from "@/components/theme/theme-provider";
import {
  LOCALE_OPTIONS,
  START_PAGES,
  type GeneralPreferences,
  type StartPage,
} from "@/lib/settings/preferences";
import { ACCENTS, DENSITIES, THEMES, THEME_STORAGE_KEY, type Accent } from "@/lib/theme/theme";
import { cn } from "@/lib/utils/cn";
import { updateGeneralSettingsAction } from "../actions";

const ACCENT_SWATCH: Record<Accent, string> = {
  indigo: "#4f46e5",
  blue: "#2563eb",
  emerald: "#059669",
  rose: "#e11d48",
  amber: "#d97706",
  violet: "#7c3aed",
  slate: "#475569",
};

const THEME_LABELS = { light: "Light", dark: "Dark", system: "System" } as const;
const DENSITY_LABELS = { comfortable: "Comfortable", compact: "Compact" } as const;
const START_PAGE_LABELS: Record<StartPage, string> = {
  inbox: "Inbox",
  starred: "Starred",
  last: "Last visited folder",
};

const selectClass =
  "mt-2 h-[var(--control-h-md)] w-full rounded-md border border-border bg-surface px-[var(--control-px)] text-sm text-foreground shadow-xs outline-none focus:border-accent focus:ring-2 focus:ring-[var(--accent-ring)]";

export function GeneralSettingsForm({ initial }: { initial: GeneralPreferences }) {
  const router = useRouter();
  const { settings, setTheme, setAccent, setDensity } = useTheme();
  const [startPage, setStartPage] = useState<StartPage>(initial.startPage);
  const [locale, setLocale] = useState(initial.locale);
  const [saved, setSaved] = useState(initial);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  // On a new device, adopt the account's saved appearance unless this browser
  // already has an explicit local choice (which must win to avoid a flash).
  useEffect(() => {
    try {
      if (localStorage.getItem(THEME_STORAGE_KEY) !== null) return;
    } catch {
      return;
    }
    setTheme(initial.theme);
    setAccent(initial.accent);
    setDensity(initial.density);
  }, [initial.theme, initial.accent, initial.density, setTheme, setAccent, setDensity]);

  function save() {
    setMessage("");
    const attempted: GeneralPreferences = {
      theme: settings.theme,
      accent: settings.accent,
      density: settings.density,
      startPage,
      locale,
    };
    startTransition(async () => {
      const result = await updateGeneralSettingsAction(attempted);
      if (!result.ok) {
        setTheme(saved.theme);
        setAccent(saved.accent);
        setDensity(saved.density);
        setStartPage(saved.startPage);
        setLocale(saved.locale);
        setMessage("Could not save these settings. The previous values were restored.");
        return;
      }
      setSaved(attempted);
      setMessage("General settings saved.");
      router.refresh();
    });
  }

  return (
    <form
      className="space-y-7 rounded-xl border border-border bg-surface p-6"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <div>
        <h2 className="text-lg font-semibold">Appearance</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Theme, accent and density apply immediately in this browser and are saved to your account.
        </p>
      </div>

      <fieldset>
        <legend className="text-sm font-medium">Theme</legend>
        <div className="mt-2 flex flex-wrap gap-4">
          {THEMES.map((theme) => (
            <label key={theme} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="theme"
                value={theme}
                checked={settings.theme === theme}
                onChange={() => {
                  setTheme(theme);
                }}
                className="size-4 accent-accent"
              />
              {THEME_LABELS[theme]}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-medium">Accent</legend>
        <div className="mt-2 flex flex-wrap gap-2">
          {ACCENTS.map((accent) => (
            <button
              key={accent}
              type="button"
              aria-label={accent}
              aria-pressed={settings.accent === accent}
              onClick={() => {
                setAccent(accent);
              }}
              className={cn(
                "size-8 rounded-full border-2 transition-transform focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ring)]",
                settings.accent === accent
                  ? "scale-110 border-foreground"
                  : "border-transparent hover:scale-105",
              )}
              style={{ backgroundColor: ACCENT_SWATCH[accent] }}
            />
          ))}
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-medium">Density</legend>
        <div className="mt-2 flex flex-wrap gap-4">
          {DENSITIES.map((density) => (
            <label key={density} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="density"
                value={density}
                checked={settings.density === density}
                onChange={() => {
                  setDensity(density);
                }}
                className="size-4 accent-accent"
              />
              {DENSITY_LABELS[density]}
            </label>
          ))}
        </div>
      </fieldset>

      <label className="block max-w-sm text-sm font-medium">
        Language
        <select
          className={selectClass}
          value={locale}
          onChange={(event) => {
            setLocale(event.target.value);
          }}
        >
          {LOCALE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label className="block max-w-sm text-sm font-medium">
        Start page
        <select
          className={selectClass}
          value={startPage}
          onChange={(event) => {
            setStartPage(event.target.value as StartPage);
          }}
        >
          {START_PAGES.map((page) => (
            <option key={page} value={page}>
              {START_PAGE_LABELS[page]}
            </option>
          ))}
        </select>
      </label>

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" loading={pending}>
          Save changes
        </Button>
        {message ? (
          <p role="status" className="text-sm text-muted-foreground">
            {message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
