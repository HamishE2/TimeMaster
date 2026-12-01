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

export const isMacApp = () =>
  typeof window !== 'undefined' && Boolean(window.__TAURI__?.fs);

const JSON_FILTER = [{ name: 'TimeMaster JSON', extensions: ['json'] }];

const baseName = (path) => path.split('/').pop();

function makeHandle(path) {
  return {
    kind: 'file',
    name: baseName(path),
    macPath: path,
    async getFile() {
      const { fs } = window.__TAURI__;
      const [text, info] = await Promise.all([
        fs.readTextFile(path),
        fs.stat(path),
      ]);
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
      return {
        async write(chunk) {
          content += chunk;
        },
        // Write beside the file, then rename over it, so OneDrive (or a
        // crash) never sees a half-written file.
        async close() {
          if (aborted) return;
          const { fs } = window.__TAURI__;
          const temp = `${path}.timemaster-saving`;
          await fs.writeTextFile(temp, content);
          await fs.rename(temp, path);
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

export function installMacFilePickers() {
  if (!isMacApp()) return;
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
