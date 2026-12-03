# @neusym/lib-tui-primitives

Terminal drawing pieces with no I/O of their own, shared by the terminal apps: the operator TUI (`@neusym/tui`) and the environment builder (`@neusym/builder`).

This package is a placeholder. Its index exports nothing yet. These modules of `apps/tui/src` move here:

| Module | What it holds |
|---|---|
| `screen.ts` | the cell buffer, styles, colour depth, and the escape codes that draw a frame |
| `widgets.ts` | boxes, panels, meters, buttons, input lines, dialogs and list rows |
| `keys.ts` | decoding raw terminal input into keys |
| `theme.ts` | colours and named styles |
| `text.ts` | display width, truncation and padding of text with wide characters |

Once they are here, `@neusym/builder` imports them from this package instead of from `@neusym/tui`, so it no longer depends on `@neusym/server` and its contracts through the TUI.

## Rules

This is a `libs/*` package (see [ARCHITECTURE.md](../../ARCHITECTURE.md)). It does no I/O: it imports no `node:` module, loads no code at runtime and reads no clock or randomness. The code that owns a real terminal (`processTerminal`, which takes `process.stdin` and `process.stdout`) stays in the app that runs it.
