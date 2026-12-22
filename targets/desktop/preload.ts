/**
 * The preload — `window.harness` for the renderer, the same bridge shape the
 * web target backs with `createBridge`, over Electron's contextBridge.
 */
import { contextBridge, ipcRenderer } from "electron";
import { preloadBridge } from "@lloyal-labs/desktop/preload";

preloadBridge();

contextBridge.exposeInMainWorld("fieldnote", {
  screenSharing: (on: boolean): void => { ipcRenderer.send("fieldnote:screen-sharing", on === true); },
});
