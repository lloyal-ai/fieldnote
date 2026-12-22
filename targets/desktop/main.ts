/**
 * The desktop target — your harness in a native window. Electron's main
 * process is a thin host over `@lloyal-labs/desktop`: it forks THIS project's
 * own cli bin as the engine (with `RR_BRIDGE=1`, so the cli boot mounts the
 * `ipc` binding instead of the terminal view), serves the content plane on the
 * `attachment://` scheme, and owns the window.
 */
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { join } from "node:path";
import { cannotRun, createEngine, createWindow, placeHarness, prepareMicrophone, registerContentScheme, serveContentScheme, serveEngine, CHANNELS } from "@lloyal-labs/desktop";
import type { HarnessPlacement } from "@lloyal-labs/desktop";
import type { Engine } from "@lloyal-labs/desktop";
import { reduce, initialState, type AppState } from "../../src/ui/state.js";
import type { WorkflowEvent, Command } from "../../src/protocol.js";
import { APP } from "../../src/ui/presentation.js";
import { color } from "../../src/ui/theme.js";

// Before app ready, or it is ignored silently.
registerContentScheme();

let win: BrowserWindow | null = null;
let engine: Engine<Command, AppState> | null = null;
let screenBorder: BrowserWindow[] = [];

/** An ambient glowing border on every display while the person shares their screen. */
function showScreenBorder(): void {
  if (screenBorder.length > 0) return;
  const accent = color.ember;
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
    .border {
      position: fixed; inset: 5px; border-radius: 16px; pointer-events: none;
      border: 2px solid ${accent};
      box-shadow: inset 0 0 0 1px rgba(255,255,255,.18), inset 0 0 28px rgba(221,107,74,.42), 0 0 28px rgba(221,107,74,.32);
      animation: breathe 3.2s ease-in-out infinite;
    }
    @keyframes breathe {
      0%, 100% { opacity: .72; box-shadow: inset 0 0 0 1px rgba(255,255,255,.14), inset 0 0 22px rgba(221,107,74,.32), 0 0 22px rgba(221,107,74,.24); }
      50% { opacity: 1; box-shadow: inset 0 0 0 1px rgba(255,255,255,.22), inset 0 0 36px rgba(221,107,74,.58), 0 0 36px rgba(221,107,74,.44); }
    }
    @media (prefers-reduced-motion: reduce) { .border { animation: none; opacity: .9; } }
  </style></head><body><div class="border"></div></body></html>`;
  for (const display of screen.getAllDisplays()) {
    const overlay = new BrowserWindow({
      x: display.bounds.x, y: display.bounds.y,
      width: display.bounds.width, height: display.bounds.height,
      transparent: true, frame: false, resizable: false, movable: false, hasShadow: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false,
      webPreferences: { sandbox: true },
    });
    overlay.setIgnoreMouseEvents(true, { forward: false });
    overlay.setAlwaysOnTop(true, "screen-saver");
    overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    overlay.setContentProtection(true);
    overlay.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(
      () => { if (!overlay.isDestroyed()) overlay.showInactive(); },
      () => undefined,
    );
    screenBorder.push(overlay);
  }
}

function hideScreenBorder(): void {
  const overlays = screenBorder;
  screenBorder = [];
  for (const overlay of overlays) if (!overlay.isDestroyed()) overlay.destroy();
}

/** Send to the renderer only if the window is still alive (a destroyed window's `send` throws). */
function safeSend(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createTheEngine(place: HarnessPlacement): Engine<Command, AppState> {
  // The engine is THIS project's compiled cli boot; the package forks it, sets the bridge flag and pipes its output.
  // It runs where the app's own files are and works where this installation's work lives — the same place in a
  // project, two places once installed, because a bundle is read-only.
  return createEngine<WorkflowEvent, Command, AppState>({
    bin: join(place.appPath, "bin", "run.js"),
    cwd: place.cwd,
    projectRoot: place.dataRoot,
    initialState,
    reduce,
    // A harness that dictates asks for the microphone as its config arrives, before the models load.
    forward: (frame) => { safeSend(CHANNELS.event, frame); prepareMicrophone(frame.ev, () => win?.webContents ?? null); },
    log: (stream, text) => (stream === "stderr" ? console.error : console.log)(`[engine] ${text}`),
  });
}

app.whenReady().then(() => {
  const place = placeHarness();
  engine = createTheEngine(place);
  serveContentScheme(place.dataRoot, (bytes, signal) => engine!.ingest(bytes, signal));
  const open = (): void => {
    win = createWindow({
      // electron-vite names the preload bundle after its entry and emits ESM as .mjs.
      preload: join(__dirname, "../preload/preload.mjs"),
      page: join(__dirname, "../renderer/index.html"),
      title: APP.name,
      media: true,
      window: { backgroundColor: color.ground },
    });
    win.on("closed", () => { win = null; hideScreenBorder(); });
  };
  open();
  serveEngine(engine, safeSend);
  ipcMain.on("fieldnote:screen-sharing", (_event, on: unknown) => {
    if (on === true) showScreenBorder();
    else hideScreenBorder();
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) open();
  });
  // Nothing above this line can be recovered from, and an installed app has no terminal to say so in.
}).catch(cannotRun);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("quit", () => { hideScreenBorder(); engine?.kill(); });
