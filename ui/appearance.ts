export type ThemeChoice = "light" | "dark" | "system" | "linen";
export function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === "light" || value === "dark" || value === "system" || value === "linen";
}

