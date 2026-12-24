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
// with the OneDrive app closed the read stalls, then times out (macOS error
// 60).
const onlineOnlyText = (name) =>
  `${name} is stored online only and could not be downloaded. Open the OneDrive app (and sign in if asked), or in Finder right-click the file and choose Always Keep on This Device, then try again.`;

const outsideHomeText = (name) =>
  `TimeMaster can only save to files inside your home folder, and ${name} is outside it. Move or copy the file there, such as into Documents or OneDrive, then open it again.`;

// Tauri rejects with plain strings such as "failed to open file at path: …
// (os error 28)". Turns one into an Error that says what went wrong.
function fileError(error, path, action) {
  const reason = String(error?.message || error);
  const name = baseName(path);
  const reading = action === 'open';
  const code = Number(/os error (\d+)/i.exec(reason)?.[1]);
  let text = `${name} could not be ${reading ? 'opened' : 'saved'}: ${reason}`;
  if (reading && (code === 60 || /timed out/i.test(reason)))
    text = onlineOnlyText(name);
  else if (/forbidden path/i.test(reason)) text = outsideHomeText(name);
  else if (code === 28)
    text = `${name} could not be saved because there is no space left on the disk. Free up some space, then try again.`;
  else if (code === 2)
    text = reading
      ? `${name} could not be found. It may have been moved, renamed or deleted.`
      : `${name} could not be saved because its folder could not be found. It may have been moved, renamed or deleted. Put it back, or choose a new place from File.`;
  else if (code === 1 || code === 13)
    text = `TimeMaster is not allowed to ${action} ${name}. Check the file's permissions in Finder, and TimeMaster's access in System Settings under Privacy & Security.`;
  return new Error(text, { cause: error });
}

// The app may only write inside the home folder. A file picked elsewhere can
// be read but never saved back, so it is refused when it is picked.
async function insideHome(path) {
  const home = await window.__TAURI__.path?.homeDir().catch(() => null);
  if (home && !path.startsWith(`${home.replace(/\/$/, '')}/`))
    throw new Error(outsideHomeText(baseName(path)));
  return path;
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

// Quitting in the middle of a save leaves its temp file behind, so the app
// keeps a list of the ones it makes and removes any left over after a later
// good save to the same file. Only files on that list are ever removed.
const TEMP_KEY = 'timemaster.mac-temp-files';
// A save is given up on after 20 seconds, so by now nothing else (such as a
// second copy of the app) can still be using a temp file this old.
const TEMP_LEFT_MS = 60000;
const tempsInUse = new Set();

function changeTemps(change) {
  try {
    const temps = JSON.parse(localStorage.getItem(TEMP_KEY)) || {};
    change(temps);
    localStorage.setItem(TEMP_KEY, JSON.stringify(temps));
    return temps;
  } catch {
    return {}; // storage unavailable: leftovers stay until removed by hand
  }
}
const forgetTemp = (temp) => changeTemps((temps) => delete temps[temp]);

// Not waited for, so a stalled disk cannot hold up a save's result.
function removeTemp(temp) {
  window.__TAURI__.fs.remove(temp).then(
    () => forgetTemp(temp),
    (error) => {
      // Already gone. Anything else is tried again after a later save.
      if (/os error 2\b/i.test(String(error?.message || error)))
        forgetTemp(temp);
    },
  );
}

function removeLeftovers(path) {
  const temps = changeTemps(() => {});
  for (const [temp, made] of Object.entries(temps))
    if (
      made.path === path &&
      !tempsInUse.has(temp) &&
      Date.now() - made.at > TEMP_LEFT_MS
    )
      removeTemp(temp);
}

// Writes beside the file, then renames over it, so OneDrive (or a crash)
// never sees a half-written file and a failed write leaves the old one alone.
async function replaceFile(path, content, order, isAborted = () => false) {
  const { fs } = window.__TAURI__;
  const temp = `${path}.timemaster-saving-${uuid()}`;
  let landed = false;
  tempsInUse.add(temp);
  changeTemps((temps) => (temps[temp] = { path, at: Date.now() }));
  try {
    await fs.writeTextFile(temp, content);
    landed = await replaceInOrder(path, order, isAborted, () =>
      fs.rename(temp, path),
    );
  } finally {
    tempsInUse.delete(temp);
    if (landed) {
      forgetTemp(temp);
      removeLeftovers(path);
    } else removeTemp(temp);
  }
}

function makeHandle(path) {
  let onlineOnly = false;
  return {
    kind: 'file',
    name: baseName(path),
    macPath: path,
    async getFile() {
      const { fs } = window.__TAURI__;
      let text, info;
      try {
        [text, info] = await Promise.all([
          fs.readTextFile(path),
          fs.stat(path).then((found) => {
            // A size but no room taken on this Mac: not downloaded yet.
            onlineOnly = found.size > 0 && found.blocks === 0;
            return found;
          }),
        ]);
      } catch (error) {
        throw fileError(error, path, 'open');
      }
      const mtime = info.mtime ? new Date(info.mtime).getTime() : Date.now();
      return {
        name: baseName(path),
        lastModified: mtime,
        text: async () => text,
      };
    },
    // Why a read that never answered did not, when that is known.
    stalledReadError: () =>
      onlineOnly ? new Error(onlineOnlyText(baseName(path))) : null,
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
        async close() {
          if (aborted) return;
          await replaceFile(path, content, order, () => aborted).catch(
            (error) => {
              throw fileError(error, path, 'save');
            },
          );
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

// Writes straight into the file, putting back what it held if that fails.
async function overwriteFile(path, text) {
  const { fs } = window.__TAURI__;
  const before = await fs.readTextFile(path).catch(() => null);
  try {
    await fs.writeTextFile(path, text);
  } catch (error) {
    if (before !== null) await fs.writeTextFile(path, before).catch(() => {});
    throw error;
  }
}

// WebKit in the Mac app cancels every download, so a download becomes a
// Save dialog followed by a write. Resolves to false when cancelled.
export async function saveDownload(blob, name) {
  const { dialog } = window.__TAURI__;
  const extension = name.includes('.') ? name.split('.').pop() : '';
  const path = await dialog.save({
    defaultPath: name,
    filters: extension
      ? [{ name: extension.toUpperCase(), extensions: [extension] }]
      : undefined,
  });
  if (!path) return false;
  const text = await blob.text();
  try {
    await replaceFile(path, text, (saveCount += 1)).catch((error) => {
      // Some places, such as an external drive, allow only the exact file
      // that was picked, with nothing beside it.
      if (!/forbidden path|os error (1|13)\b/i.test(String(error))) throw error;
      return overwriteFile(path, text);
    });
  } catch (error) {
    throw fileError(error, path, 'save');
  }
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
    return [makeHandle(await insideHome(path))];
  };
  window.showSaveFilePicker = async ({ suggestedName } = {}) => {
    const path = await dialog.save({
      defaultPath: suggestedName || 'TimeMaster.json',
      filters: JSON_FILTER,
    });
    if (!path) throw abort();
    return makeHandle(await insideHome(path));
  };
}
