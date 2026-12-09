import type { GlobalThemeOverrides } from "naive-ui";
import type { Palette } from "@/stores/uiStore";

// Naive UI overrides so the component library eats the same Feishu tokens.
// Light + dark variants. Primary color differs (dark lifts for contrast).

export const accentPalettes = {
  forest: {
    light: ["#e7f5ee", "#cfecdf", "#a3d8bd", "#67b897", "#187456", "#125f47", "#104d39"],
    dark: ["#182e26", "#203d31", "#2f5545", "#9adabe", "#6ac79e", "#357b5c", "#2c644c"],
  },
  plum: {
    light: ["#f8edf9", "#eedaf1", "#dfb8e4", "#bc86c7", "#884997", "#743d83", "#60306d"],
    dark: ["#302135", "#402c48", "#563860", "#e5b1ed", "#cd91d8", "#875593", "#6d4277"],
  },
} as const;

const fontFamily =
  '"PingFang SC", "Microsoft YaHei", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

const base: GlobalThemeOverrides = {
  common: {
    borderRadius: "6px",
    borderRadiusSmall: "4px",
    fontFamily,
    fontWeightStrong: "500",
  },
  Button: { fontWeight: "500" },
  Card: { borderRadius: "8px" },
};

export const lightThemeOverrides: GlobalThemeOverrides = {
  ...base,
  common: {
    ...base.common,
    primaryColor: "#3370ff",
    primaryColorHover: "#2b5fe0",
    primaryColorPressed: "#1f47b3",
    primaryColorSuppl: "#3370ff",
    successColor: "#00b88a",
    successColorHover: "#00a67e",
    successColorPressed: "#008f6c",
    warningColor: "#ffa600",
    warningColorHover: "#e59500",
    warningColorPressed: "#cc8400",
    errorColor: "#f54a45",
    errorColorHover: "#db3f3a",
    errorColorPressed: "#c23530",
    infoColor: "#3370ff",
  },
};

export function themeForPalette(dark: boolean, palette: Palette): GlobalThemeOverrides {
  const base = dark ? darkThemeOverrides : lightThemeOverrides;
  if (palette === "blue") return base;
  const colors = accentPalettes[palette][dark ? "dark" : "light"];
  return {
    ...base,
    common: {
      ...base.common,
      primaryColor: colors[4],
      primaryColorHover: dark ? colors[3] : colors[5],
      primaryColorPressed: colors[6],
      primaryColorSuppl: colors[4],
    },
  };
}

export const darkThemeOverrides: GlobalThemeOverrides = {
  ...base,
  common: {
    ...base.common,
    primaryColor: "#5b8bff",
    primaryColorHover: "#4a7dff",
    primaryColorPressed: "#3a6bff",
    primaryColorSuppl: "#5b8bff",
    successColor: "#1ecda0",
    warningColor: "#ffb840",
    errorColor: "#f56a66",
    infoColor: "#5b8bff",
  },
};
