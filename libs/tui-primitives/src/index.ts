/**
 * Terminal drawing pieces shared by the terminal apps (`@neusym/tui`, `@neusym/builder`): a screen
 * buffer, widgets, key decoding, a theme and display-width text helpers. Empty for now: the pieces
 * still live in apps/tui/src (screen.ts, widgets.ts, keys.ts, theme.ts, text.ts) and move here
 * whole, so `@neusym/builder` can draw without depending on `@neusym/tui` and, through it, on
 * `@neusym/server`. See README.md.
 */
export {};
