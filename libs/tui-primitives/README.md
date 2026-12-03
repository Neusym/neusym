# @neusym/lib-tui-primitives

Terminal drawing pieces with no I/O of their own, shared by the terminal apps: the operator TUI (`@neusym/tui`) and the environment builder (`@neusym/builder`).

A screen is a grid of styled cells, drawn into a fresh grid on every change and diffed against the last frame, so only changed cells are written. Nothing here reads a clock, a file or `process`: an app passes in what it needs (the environment for the color depth, the streams for the terminal).

| Module | What it holds |
|---|---|
| `text.ts` | Display width of text with wide and combining characters, truncation, padding, wrapping, sanitizing control and escape characters, durations |
| `screen.ts` | The cell buffer (`Screen`), styles, rectangles, color depth (`detectColorDepth`, `rgbTo256`), and the escape codes that draw a frame (`renderDiff`, `ENTER_TERMINAL`, `LEAVE_TERMINAL`, cursor) |
| `theme.ts` | Colors, named styles and status glyphs |
| `widgets.ts` | Boxes, panels, meters, history bars, switches, buttons, big digits, input lines, dialogs and list rows |
| `keys.ts` | Decoding raw terminal input into keys: escape sequences, modifiers, bracketed paste, mouse wheel, split reads |
| `terminal.ts` | `TerminalIo`, the terminal as an app sees it (bytes in, bytes out, a size), and `processTerminal(stdin, stdout)` over the two streams the app passes in |

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It does no I/O: it imports no `node:` module, loads no code at runtime and reads no clock or randomness. `processTerminal` only calls methods of the streams it is handed (`process.stdin` and `process.stdout` in the apps); the app owns them, and tests hand in fakes.
