/**
 * Terminal drawing pieces shared by the terminal apps (`@neusym/tui`, `@neusym/builder`): a screen
 * buffer, widgets, key decoding, a theme and display-width text helpers, and the terminal the apps
 * draw on (`TerminalIo`, with `processTerminal` over the streams an app passes in). See README.md.
 */
export * from './text.js';
export * from './screen.js';
export * from './theme.js';
export * from './widgets.js';
export * from './keys.js';
export * from './terminal.js';
