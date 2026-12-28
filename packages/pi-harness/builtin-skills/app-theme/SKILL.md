---
name: app-theme
description: Use when the user wants to change Kova's appearance theme — preset, light/dark, accent, contrast, radius, fonts, chat width, code theme — or create/apply a named theme (e.g. Christmas) with wallpaper. Load before theme_* tools. Not DESIGN.md themes.
---

# Kova app appearance themes

This skill controls **Kova's own appearance** (设置 → 外观): colors, light/dark
mode, accent, contrast, radius, typography, chat width, code themes, and the
window wallpaper. It does not control DESIGN.md design systems, design-mode
themes (`design_themes_*`), plugins, or the look of websites you build.

The tools are only in your table after this skill is loaded:

- `theme_get` — read the current appearance, the valid catalog, and saved themes.
- `theme_create` — validate a `kova-theme` v1 object and save it as a named theme.
- `theme_update` — modify an existing saved theme with a PARTIAL object (merge).
- `theme_apply` — apply a saved theme to the desktop window.
- `theme_delete` — delete a saved theme (does not change the current appearance).

## Core workflow

### Create a theme

1. Call `theme_get` first. Read the current appearance, the valid presets with
   their real light/dark `colors`, accents, fonts and ranges, and the saved
   theme names. Do not guess ids or preset palettes.
2. Design **both light and dark** palettes. A theme that only looks right in one
   mode is incomplete.
3. Build a full `kova-theme` v1 object (see the format below). Choose a base
   preset from `theme_get` using its real light/dark `colors` (background,
   foreground, surface, accent) — do not pick by name alone. Then override only
   the roles that need changing: `background`/`foreground` for the page, and
   `surface` (shell/sidebar/popover), `card` (content card), `codeSurface`
   (code blocks) when the design needs depth. Use `accentCustom` or a per-mode
   `accent` override for the signature color.
4. Call `theme_create` with a short user-visible `name` and the `file` object.
   Validation happens here. If it returns a schema error, fix the named field and
   retry — never bypass validation or write CSS.
5. Call `theme_apply` with the same name when the user asked to use the theme.
   Report the applied palette and any contrast warnings.
6. If the user only asked to save it, stop after `theme_create`.

Example intent: "帮我做一个圣诞主题" → design a light snow/pine/holly palette
and a dark midnight-pine palette, save it as `圣诞主题`, then apply it.

### Switch to an existing theme

1. `theme_get` → find the saved theme by name (case-insensitive).
2. `theme_apply` with that name. Do not redesign an existing theme just to
   switch to it. The theme contains both light and dark palettes; pass
   `mode: "light" | "dark" | "system"` only when the user also wants to switch
   the current light/dark setting. Omitting `mode` keeps their current choice.
3. If no saved theme matches, say what is available and offer to create one.

### Change or remove

- **Preferred**: to adjust a saved theme, call `theme_update` with the same
  `name` and only the fields you want to change — sections and override keys
  you provide are merged into the saved theme, omitted fields keep their
  values, `null` clears an override key, `wallpaper`/`decorations` accept
  `null` to remove. Example: `{ name: "圣诞主题", file: { theme: { overrides:
  { light: { surface: "#efe7d8" } } } } }` changes only the light surface.
- Recreating with `theme_create` + `overwrite: true` also works (full
  replacement), but only after the user agrees; omitting `wallpaper` keeps the
  theme's existing wallpaper, `wallpaper: null` removes it.
- To delete, call `theme_delete` only when the user explicitly asks. Deleting a
  theme never changes the current appearance.
- Do not create near-duplicate themes without saying so.

## Theme file format (kova-theme v1)

The canonical schema lives at
`apps/desktop/public/schemas/kova-theme-1.json`; validation is enforced by the
app when `theme_create` runs. The shape is:

```json
{
  "$schema": "https://raw.githubusercontent.com/xqb0407/kova/main/apps/desktop/public/schemas/kova-theme-1.json",
  "format": "kova-theme",
  "version": 1,
  "theme": {
    "preset": "kova",
    "overrides": {
      "light": {
        "background": "#f6f3ea",
        "foreground": "#1f3a2d",
        "surface": "#e8e4d8",
        "card": "#fffdf7",
        "codeSurface": "#eee9dc"
      },
      "dark": {
        "background": "#0d1712",
        "foreground": "#e9f0ea",
        "surface": "#132019",
        "card": "#101b15",
        "codeSurface": "#0a120d"
      }
    },
    "accent": "default",
    "accentCustom": "#b8322a",
    "contrast": 55,
    "radius": 8
  },
  "typography": {
    "uiFont": "default",
    "uiFontSize": "md",
    "codeFont": "theme",
    "codeFontSize": 12
  },
  "layout": { "chatWidth": 52.5 },
  "code": { "themeLight": "default", "themeDark": "vscode" }
}
```

Rules that matter:

- `theme.preset` is the base palette id. Read valid ids from `theme_get`.
- `theme.overrides.light/dark` accept these optional `#RRGGBB` roles:
  - `background` / `foreground`: page background and body text.
  - `surface`: shell, sidebar, popover and dialog surface.
  - `card`: the main chat/content card surface.
  - `codeSurface`: code block and monospace surface.
  - `accent`: per-mode accent override (light and dark can differ).
  Omitted fields follow the preset. Prefer overriding a preset’s weak spot
  instead of replacing every role.
- `accentCustom` wins over the named `accent`; a per-mode `overrides.*.accent`
  wins over both. Set `accentCustom` to `null` to go back to a named accent.
- `contrast` is 0–100 (50 = default); `radius` is 0–24 px or null.
- `uiFont`, `uiFontSize`, `codeFont`, `codeFontSize`, `chatWidth`,
  `themeLight`, `themeDark` must use the values returned by `theme_get`.
- `name` is not inside `file` for `theme_create`; pass it as the tool's `name`
  parameter. The tool writes it into the saved file.
- `decorations` carries the ambient particle layer (see the Decorations
  section); `null` removes it, omitting it keeps the user's current setting.

## Wallpaper

A theme can carry a wallpaper. The wallpaper config supports `enabled`,
`opacity` (0–100), `blur` (0–40), `dim` (0–80), `mode` (`both`/`light`/`dark`)
and `targets` (`chat`/`sidebar`/`pages`).

Readability defaults that usually look good: `opacity` 70–100, `dim` 20–50,
`blur` 0–12. Do not combine a very low opacity with a high dim (for example
30% opacity + 55% dim) — that produces a muddy wash over the whole window.
If the user says text is hard to read, fix the foreground/background contrast
and the wallpaper opacity/dim first, not only the font.

`mode` is a design decision left to you: `"both"` fits most themes, but a
single mode is perfectly fine when the design calls for it (for example a
night-sky wallpaper only in dark mode). Single-mode wallpapers are invisible
in the other mode — when applying such a theme, tell the user the wallpaper
only shows in that mode so they don't think it disappeared.

Three ways to handle it:

1. **Keep the user's current wallpaper** — omit `wallpaper` from the theme.
   Applying the theme only changes colors/typography/layout.
2. **Attach a local image** — pass `wallpaperImagePath` to `theme_create`. It
   accepts a workspace-relative or absolute path to a png/jpeg/webp image
   (sandbox read rules apply). The app reads, validates, resizes it to at most
   2560px and stores a compressed webp with the theme. If the user generated an
   image with `imagegen`, pass the saved path it reported. Do not pass remote
   URLs.
3. **Save the current wallpaper into the theme** — pass
   `useCurrentWallpaper: true`. Use this when the user says "把现在这套样子存成
   主题".

Other rules:

- Switching presets or applying a theme never clears the user's uploaded
  wallpaper unless the theme explicitly carries `wallpaper: null`. Wallpapers
  are local user data, not part of presets — if the user asks why a wallpaper
  is "still configured" after switching themes, explain it is kept by design
  and can be removed with 移除壁纸.
- `wallpaper` with config but no image updates opacity/blur/dim/targets and
  keeps the current image.
- `wallpaper: null` removes the wallpaper. Use it only when the user explicitly
  asks to remove it.
- If `wallpaperImagePath` is used and the theme has no `wallpaper` object, the
  tool fills in defaults (enabled, opacity 100, blur 0, dim 20, both modes, all
  targets). You can still pass a `wallpaper` object to control the look.
- A theme's saved wallpaper image is stored with the theme. If the theme library
  is full, `theme_create` returns a quota error — offer to save the theme
  without the image or delete older themes.

## Decorations

A theme can carry an ambient particle layer (`decorations`). The config
supports `enabled`, `scene` (`snow`/`petals`/`lantern`/`fireflies`),
`intensity` (0–100), `motion` (`off`/`subtle`/`full`) and `targets`
(`chat`/`sidebar`/`pages`; omitted = chat only).

Guidance:

- Use decorations to reinforce the mood (Christmas → snow, Spring Festival →
  petals or lanterns, summer nights → fireflies), not as a substitute for a
  good palette.
- Keep `intensity` 30–70; above ~80 the particles get noisy over text.
- Prefer `motion: "subtle"`; use `"off"` when the user prefers calm or the
  system asks for reduced motion.
- `decorations: null` removes the current decorations; omit the field to keep
  whatever the user already has.
- Decorations render inside the chat card (and other selected areas) above the
  wallpaper and below the text; they are pointer-transparent.

## Design guidance

- Respect the user's explicit colors and mood; do not silently "improve" them.
- **Do not make a washed-out single-color theme.** Use a preset with a real
  surface palette as a base, then give the page, shell/sidebar and content card
  distinct but close values. A holiday theme is not "one beige background plus
  one red accent".
- Keep body text readable: light and dark foreground/background must stay above
  4.5:1 — `theme_create` rejects anything lower. Prefer `contrast` 50–65 unless
  the user asks for something extreme; check the returned warnings for
  surface/card roles.
- Use the accent for buttons/links/selection, not as a large background.
- One signature accent is usually enough. For a holiday theme, use a restrained
  palette rather than saturating every surface.
- Prefer familiar system/theme fonts over exotic ones; the app only renders the
  fonts returned by `theme_get`. For the UI font, `default` (follow the theme
  preset) or `system` (OS UI font) is almost always the right answer. Do not
  pick calligraphic faces (`wenkai`, `kai`) for the UI body — they look thin
  and hard to read at UI sizes; use them only when the user explicitly asks
  for a calligraphic/heritage look, and say so.
- Name themes by what they are, e.g. `圣诞主题`, `Paper 暖阳`, `深海`.
- After applying, report the theme name and the main colors. Ask the user to
  look at the window; do not claim a visual result you cannot see.

A workable Christmas direction:

- Light: snow `#f6f3ea`, deep pine `#1f3a2d`, holly red `#b8322a`;
  surface a slightly deeper snow `#e8e4d8`, card warm white `#fffdf7`.
- Dark: midnight pine `#0d1712`, soft snow `#e9f0ea`, warm red `#e05a4f`;
  surface `#132019`, card `#101b15`.
- Radius 8, contrast 55, default sans UI font, VS Code dark code theme.
- Optional: a snowy wallpaper supplied by the user or generated with
  `imagegen`, attached through `wallpaperImagePath`; use opacity 80–100,
  dim 25–40, blur 0–10.

## Boundaries

- No arbitrary CSS, HTML, scripts or network URLs. Only the whitelisted theme
  fields accepted by the schema.
- This changes the desktop window. The remote web client has its own
  localStorage and appearance; say so if the user is on the web client.
- Page decorations are supported — see the Decorations section below.
- Do not use `browser_*` or `computer_*` to click through 设置 → 外观 as a
  workaround. Use the theme tools.
- If a tool says a theme or the desktop theme surface is unavailable, explain
  that and stop; do not fake success.
