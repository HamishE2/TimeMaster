// Mac app (Tauri) file access.
//
// Safari and WKWebView have no File System Access API, so inside the Mac app
// this module provides window.showOpenFilePicker / showSaveFilePicker backed
// by Tauri's dialog and fs plugins. The handles behave like the browser's
// FileSystemFileHandle as far as backupService.js uses them (name, getFile,
// createWritable, queryPermission), so the save logic in App.jsx is shared.
//
// A handle is stored in IndexedDB as plain data ({ kind, name, macPath }), and
// reviveMacHandle turns it back into a working handle on the next launch.
import { uuid } from './utils.js';

export const isMacApp = () =>
  typeof window !== 'undefined' && Boolean(window.__TAURI__?.fs);

const JSON_FILTER = [{ name: 'TimeMaster JSON', extensions: ['json'] }];

const baseName = (path) => path.split('/').pop();

// An online-only OneDrive file can only be read once OneDrive downloads it;
// with the OneDrive app closed the read times out (macOS error 60).
function onlineOnlyError(error, path) {
  const message = String(error?.message || error);
  if (!/os error 60|timed out/i.test(message)) return error;
  return new Error(
    `${baseName(path)} is stored online only and could not be downloaded. Open the OneDrive app (and sign in if asked), or in Finder right-click the file and choose Always Keep on This Device, then try again.`,
  );
}

// A stalled disk call cannot be cancelled: it can still finish long after the
// app has reported the save as failed and written a newer one. So each save
// has its own temp file, and files are replaced one at a time, in the order
// the saves began. A save that was given up on, or that a newer one has
// already replaced, is dropped. While a replace is stuck, later saves to that
// file wait (and time out) rather than report success it could then undo.
let saveCount = 0;
const replacing = new Map(); // path -> the last replace queued, settled or not
const newestSaved = new Map(); // path -> order of the newest save in the file

function replaceInOrder(path, order, isAborted, replace) {
  const run = (replacing.get(path) ?? Promise.resolve()).then(async () => {
    if (isAborted() || order < (newestSaved.get(path) ?? 0)) return false;
    await replace();
    newestSaved.set(path, order);
    return true;
  });
  replacing.set(
    path,
    run.catch(() => {}),
  );
  return run;
}

function makeHandle(path) {
  return {
    kind: 'file',
    name: baseName(path),
    macPath: path,
    async getFile() {
      const { fs } = window.__TAURI__;
      let text, info;
      try {
        [text, info] = await Promise.all([fs.readTextFile(path), fs.stat(path)]);
      } catch (error) {
        throw onlineOnlyError(error, path);
      }
      const mtime = info.mtime ? new Date(info.mtime).getTime() : Date.now();
      return {
        name: baseName(path),
        lastModified: mtime,
        text: async () => text,
      };
    },
    // The app can always reach a file the person picked.
    async queryPermission() {
      return 'granted';
    },
    async requestPermission() {
      return 'granted';
    },
    async createWritable() {
      let content = '';
      let aborted = false;
      const order = (saveCount += 1);
      return {
        async write(chunk) {
          content += chunk;
        },
        // Write beside the file, then rename over it, so OneDrive (or a
        // crash) never sees a half-written file.
        async close() {
          if (aborted) return;
          const { fs } = window.__TAURI__;
          const temp = `${path}.timemaster-saving-${uuid()}`;
          let landed = false;
          try {
            await fs.writeTextFile(temp, content);
            landed = await replaceInOrder(
              path,
              order,
              () => aborted,
              () => fs.rename(temp, path),
            );
          } finally {
            // Not waited for, so a stalled disk cannot hold up the result.
            if (!landed) fs.remove(temp).catch(() => {});
          }
        },
        async abort() {
          aborted = true;
        },
      };
    },
  };
}

export const reviveMacHandle = (stored) =>
  isMacApp() && stored && typeof stored.macPath === 'string'
    ? makeHandle(stored.macPath)
    : stored;

// Plain data for IndexedDB (functions cannot be stored).
export const storableHandle = (handle) =>
  handle && typeof handle.macPath === 'string'
    ? { kind: 'file', name: handle.name, macPath: handle.macPath }
    : handle;

const abort = () => new DOMException('No file was chosen.', 'AbortError');

// Tauri adds the plugin globals (fs, dialog, opener) a moment after
// window.__TAURI__ itself, so wait for them before deciding anything.
export async function waitForMacPlugins(timeoutMs = 3000) {
  const ready = () =>
    window.__TAURI__?.fs && window.__TAURI__?.dialog && window.__TAURI__?.opener;
  const start = Date.now();
  while (!ready() && Date.now() - start < timeoutMs)
    await new Promise((resolve) => setTimeout(resolve, 20));
  return Boolean(ready());
}

// WebKit in the Mac app cancels every download, so a download becomes a
// Save dialog followed by a direct write. Resolves to false when cancelled.
export async function saveDownload(blob, name) {
  const { dialog, fs } = window.__TAURI__;
  const extension = name.includes('.') ? name.split('.').pop() : '';
  const path = await dialog.save({
    defaultPath: name,
    filters: extension
      ? [{ name: extension.toUpperCase(), extensions: [extension] }]
      : undefined,
  });
  if (!path) return false;
  await fs.writeTextFile(path, await blob.text());
  return true;
}

// The Mac app has no browser tabs: links open in the default browser.
function installMacLinks() {
  const { opener } = window.__TAURI__;
  window.open = (url) => {
    const href = new URL(String(url), window.location.href).href;
    if (/^(https?|mailto):/i.test(href))
      opener.openUrl(href).catch((error) => console.error(error));
    return null;
  };
}

export function installMacFilePickers() {
  if (!isMacApp()) return;
  installMacLinks();
  const { dialog } = window.__TAURI__;
  window.showOpenFilePicker = async () => {
    const path = await dialog.open({
      multiple: false,
      directory: false,
      filters: JSON_FILTER,
    });
    if (!path) throw abort();
    return [makeHandle(path)];
  };
  window.showSaveFilePicker = async ({ suggestedName } = {}) => {
    const path = await dialog.save({
      defaultPath: suggestedName || 'TimeMaster.json',
      filters: JSON_FILTER,
    });
    if (!path) throw abort();
    return makeHandle(path);
  };
}
