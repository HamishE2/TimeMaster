import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  installMacFilePickers,
  reviveMacHandle,
  storableHandle,
  waitForMacPlugins,
} from '../src/lib/macFiles.js';
import {
  FileUnresponsiveError,
  downloadBlob,
  readHandle,
  writeHandle,
} from '../src/lib/backupService.js';

// A fake Tauri: an in-memory disk plus scripted dialog answers.
let disk, answers, opened, nativeOpen;
beforeEach(() => {
  disk = new Map();
  answers = [];
  opened = [];
  nativeOpen = window.open;
  window.__TAURI__ = {
    opener: { openUrl: async (url) => void opened.push(url) },
    dialog: {
      open: async () => answers.shift() ?? null,
      save: async () => answers.shift() ?? null,
      message: async () => {},
    },
    fs: {
      readTextFile: async (p) => {
        if (!disk.has(p)) throw new Error(`missing ${p}`);
        return disk.get(p);
      },
      writeTextFile: async (p, text) => void disk.set(p, text),
      rename: async (from, to) => {
        disk.set(to, disk.get(from));
        disk.delete(from);
      },
      remove: async (p) => void disk.delete(p),
      stat: async () => ({ mtime: '2026-12-01T00:00:00Z' }),
    },
  };
  installMacFilePickers();
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete window.__TAURI__;
  delete window.showOpenFilePicker;
  delete window.showSaveFilePicker;
  window.open = nativeOpen;
});

const PATH = '/Users/h/OneDrive/TimeMaster.json';
const workspace = { schemaVersion: 3, projects: [], settings: {} };

test('the Mac app supplies the file pickers the browser build needs', () => {
  expect(typeof window.showOpenFilePicker).toBe('function');
  expect(typeof window.showSaveFilePicker).toBe('function');
});

test('saving writes the chosen file in place, with no temp file left over', async () => {
  answers.push(PATH);
  const handle = await window.showSaveFilePicker({ suggestedName: 'TimeMaster.json' });
  expect(handle.name).toBe('TimeMaster.json');
  await writeHandle(handle, workspace, { interactive: false });
  expect(JSON.parse(disk.get(PATH))).toEqual(workspace);
  expect([...disk.keys()]).toEqual([PATH]);
});

test('opening reads the file back through the shared read path', async () => {
  disk.set(PATH, JSON.stringify(workspace));
  answers.push(PATH);
  const [handle] = await window.showOpenFilePicker();
  const result = await readHandle(handle);
  expect(result.name).toBe('TimeMaster.json');
  expect(result.data.projects).toEqual([]);
});

test('a cancelled picker is an AbortError, like the browser', async () => {
  await expect(window.showOpenFilePicker()).rejects.toMatchObject({
    name: 'AbortError',
  });
});

test('a handle survives being stored and revived on the next launch', async () => {
  answers.push(PATH);
  const handle = await window.showSaveFilePicker();
  const stored = structuredClone(storableHandle(handle));
  const revived = reviveMacHandle(stored);
  await writeHandle(revived, workspace, { interactive: false });
  expect(JSON.parse(disk.get(PATH))).toEqual(workspace);
});

test('browser handles pass through untouched', () => {
  const browserHandle = { name: 'x.json' };
  expect(storableHandle(browserHandle)).toBe(browserHandle);
  delete window.__TAURI__;
  expect(reviveMacHandle(browserHandle)).toBe(browserHandle);
});

test('waits for the Tauri plugin globals, which arrive after __TAURI__', async () => {
  const { fs } = window.__TAURI__;
  delete window.__TAURI__.fs;
  setTimeout(() => (window.__TAURI__.fs = fs), 50);
  expect(await waitForMacPlugins(1000)).toBe(true);
});

test('downloads become a Save dialog and a direct write', async () => {
  answers.push('/Users/h/Downloads/backup.json');
  downloadBlob(new Blob(['{"a":1}']), 'backup.json');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(disk.get('/Users/h/Downloads/backup.json')).toBe('{"a":1}');
});

test('links open in the default browser', () => {
  window.open('https://example.com/project/1', '_blank');
  window.open('javascript:alert(1)');
  expect(opened).toEqual(['https://example.com/project/1']);
});

test('an online-only OneDrive file gets a plain explanation', async () => {
  window.__TAURI__.fs.readTextFile = async () => {
    throw new Error('failed to read file: Operation timed out (os error 60)');
  };
  answers.push(PATH);
  const [handle] = await window.showOpenFilePicker();
  await expect(readHandle(handle)).rejects.toThrow(/stored online only/);
});

// Makes the first call to a disk command stall until released, like a disk or
// a sync folder that stops answering. The call then finishes as it would have.
function stallFirst(command) {
  const { fs } = window.__TAURI__;
  const run = fs[command];
  let release, landed;
  const stalled = new Promise((resolve) => (release = resolve));
  const finished = new Promise((resolve) => (landed = resolve));
  let calls = 0;
  fs[command] = async (...args) => {
    calls += 1;
    if (calls > 1) return run(...args);
    await stalled;
    await run(...args);
    landed();
  };
  return async () => {
    release();
    await finished;
    // Let whatever follows the stalled call run too.
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
}
const themed = (theme) => ({ ...workspace, settings: { theme } });
const savedTheme = () => JSON.parse(disk.get(PATH)).settings.theme;
const quick = { interactive: false, timeoutMs: 20 };

test('a save that stalls and finishes late never replaces a newer one', async () => {
  const handle = reviveMacHandle({ macPath: PATH });
  const finishStalled = stallFirst('writeTextFile');
  await expect(
    writeHandle(handle, themed('older'), quick),
  ).rejects.toBeInstanceOf(FileUnresponsiveError);
  await writeHandle(handle, themed('newer'), quick);
  expect(savedTheme()).toBe('newer');
  await finishStalled();
  expect(savedTheme()).toBe('newer');
  expect([...disk.keys()]).toEqual([PATH]);
});

test('a save stalled on its last step is never overtaken, then undone', async () => {
  const handle = reviveMacHandle({ macPath: PATH });
  const finishStalled = stallFirst('rename');
  await expect(
    writeHandle(handle, themed('older'), quick),
  ).rejects.toBeInstanceOf(FileUnresponsiveError);
  // The older save may still land, so a newer one must not report success
  // until it can land after it.
  await expect(
    writeHandle(handle, themed('newer'), quick),
  ).rejects.toBeInstanceOf(FileUnresponsiveError);
  const newest = writeHandle(handle, themed('newest'), { interactive: false });
  await finishStalled();
  await newest;
  expect(savedTheme()).toBe('newest');
  expect([...disk.keys()]).toEqual([PATH]);
});

test('overlapping saves use separate temp files and the newest one wins', async () => {
  const temps = [];
  const { fs } = window.__TAURI__;
  const write = fs.writeTextFile;
  fs.writeTextFile = (p, text) => {
    temps.push(p);
    return write(p, text);
  };
  const finishStalled = stallFirst('writeTextFile');
  // Two handles for one file, as when it is picked again during a save.
  const older = writeHandle(reviveMacHandle({ macPath: PATH }), themed('older'));
  const newer = writeHandle(reviveMacHandle({ macPath: PATH }), themed('newer'));
  await newer;
  await finishStalled();
  await older;
  expect(savedTheme()).toBe('newer');
  expect(new Set(temps).size).toBe(2);
  expect([...disk.keys()]).toEqual([PATH]);
});

test('a save that fails reports it and leaves the file and folder as they were', async () => {
  disk.set(PATH, JSON.stringify(themed('before')));
  window.__TAURI__.fs.rename = async () => {
    throw new Error('disk full');
  };
  const handle = reviveMacHandle({ macPath: PATH });
  await expect(writeHandle(handle, themed('after'))).rejects.toThrow('disk full');
  expect(savedTheme()).toBe('before');
  expect([...disk.keys()]).toEqual([PATH]);
});

// Tauri rejects with plain strings, not Error objects.
const failure = (code, text) =>
  `failed to open file at path: ${PATH} with error: ${text} (os error ${code})`;
test.each([
  [failure(28, 'No space left on device'), /no space left/i],
  [failure(2, 'No such file or directory'), /because its folder could not be found/],
  [failure(13, 'Permission denied'), /not allowed to save/],
  [failure(1, 'Operation not permitted'), /not allowed to save/],
  [`forbidden path: ${PATH}`, /inside your home folder/],
  ['something new', /TimeMaster\.json could not be saved: something new/],
])('a failed save says what went wrong: %s', async (reason, expected) => {
  window.__TAURI__.fs.writeTextFile = () => Promise.reject(reason);
  const error = await writeHandle(reviveMacHandle({ macPath: PATH }), workspace, {
    interactive: false,
  }).catch((e) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).toMatch(expected);
});

test('a file that has gone says so when it is opened', async () => {
  window.__TAURI__.fs.readTextFile = () =>
    Promise.reject(failure(2, 'No such file or directory'));
  await expect(readHandle(reviveMacHandle({ macPath: PATH }))).rejects.toThrow(
    /TimeMaster\.json could not be found/,
  );
});

test('files outside the home folder are refused when picked, not at each save', async () => {
  window.__TAURI__.path = { homeDir: async () => '/Users/h' };
  const outside = '/Volumes/USB/TimeMaster.json';
  answers.push(outside, outside, '/Users/hannah/TimeMaster.json', PATH);
  await expect(window.showOpenFilePicker()).rejects.toThrow(/home folder/);
  await expect(window.showSaveFilePicker()).rejects.toThrow(/home folder/);
  await expect(window.showOpenFilePicker()).rejects.toThrow(/home folder/);
  const [handle] = await window.showOpenFilePicker();
  expect(handle.name).toBe('TimeMaster.json');
});

test('an online-only file that never downloads gives the real reason', async () => {
  // It has a size but takes up no room on this Mac.
  window.__TAURI__.fs.stat = async () => ({ mtime: null, size: 900, blocks: 0 });
  window.__TAURI__.fs.readTextFile = () => new Promise(() => {});
  await expect(
    readHandle(reviveMacHandle({ macPath: PATH }), 20),
  ).rejects.toThrow(/stored online only/);
});

test('a downloaded file that stops responding does not blame a browser', async () => {
  window.__TAURI__.fs.stat = async () => ({ mtime: null, size: 900, blocks: 8 });
  window.__TAURI__.fs.readTextFile = () => new Promise(() => {});
  const error = await readHandle(reviveMacHandle({ macPath: PATH }), 20).catch(
    (e) => e,
  );
  expect(error).toBeInstanceOf(FileUnresponsiveError);
  expect(error.message).not.toMatch(/browser|online only/);
});

// A write empties the file before filling it, so a full disk leaves nothing.
const BACKUP = '/Users/h/Documents/backup.json';
function fillDisk({ only = () => true } = {}) {
  const { fs } = window.__TAURI__;
  const write = fs.writeTextFile;
  let full = true;
  fs.writeTextFile = async (p, text) => {
    if (!full || !only(p)) return write(p, text);
    disk.set(p, '');
    full = false;
    throw failure(28, 'No space left on device');
  };
}
// Outside the home folder the app may write only the exact file picked.
function onlyAllow(path) {
  const { fs } = window.__TAURI__;
  const write = fs.writeTextFile;
  fs.writeTextFile = async (p, text) => {
    if (p !== path) throw `forbidden path: ${p}`;
    return write(p, text);
  };
}
const exportTo = (path) => {
  answers.push(path);
  return downloadBlob(new Blob(['new']), 'backup.json');
};

test('an export that fails keeps the backup it was replacing', async () => {
  disk.set(BACKUP, 'old');
  fillDisk();
  expect(await exportTo(BACKUP)).toBe(false);
  expect(Object.fromEntries(disk)).toEqual({ [BACKUP]: 'old' });
  expect(await exportTo(BACKUP)).toBe(true);
  expect(Object.fromEntries(disk)).toEqual({ [BACKUP]: 'new' });
});

test('an export outside the home folder still works, and keeps the old backup if it fails', async () => {
  const usb = '/Volumes/USB/backup.json';
  disk.set(usb, 'old');
  fillDisk();
  onlyAllow(usb);
  expect(await exportTo(usb)).toBe(false);
  expect(Object.fromEntries(disk)).toEqual({ [usb]: 'old' });
  expect(await exportTo(usb)).toBe(true);
  expect(Object.fromEntries(disk)).toEqual({ [usb]: 'new' });
});

// Starts a save that has written its temp file but never gets further.
async function saveThatNeverEnds() {
  const { fs } = window.__TAURI__;
  const write = fs.writeTextFile;
  fs.writeTextFile = async (p, text) => {
    await write(p, text);
    return new Promise(() => {});
  };
  writeHandle(reviveMacHandle({ macPath: PATH }), workspace).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  fs.writeTextFile = write;
}
const tempFiles = () => [...disk.keys()].filter((p) => p !== PATH);
const later = (minutes) => {
  const now = Date.now() + minutes * 60000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
};

test('copies left by quitting mid-save go after a later good save', async () => {
  const theirs = `${PATH}.timemaster-saving-notes`;
  disk.set(theirs, 'not made by the app');
  await saveThatNeverEnds();
  await saveThatNeverEnds();
  expect(tempFiles()).toHaveLength(3);
  // The next launch starts afresh.
  vi.resetModules();
  const nextLaunch = await import('../src/lib/macFiles.js');
  const save = async (path) => {
    const handle = nextLaunch.reviveMacHandle({ macPath: path });
    await writeHandle(handle, workspace, { interactive: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  // Too recent to be sure that nothing is still using them.
  await save(PATH);
  expect(tempFiles()).toHaveLength(3);
  later(5);
  // Saving another file leaves this one's alone.
  await save('/Users/h/Other.json');
  disk.delete('/Users/h/Other.json');
  expect(tempFiles()).toHaveLength(3);
  await save(PATH);
  expect(tempFiles()).toEqual([theirs]);
});

test('a temp file that a running save still uses is never cleaned up', async () => {
  await saveThatNeverEnds();
  later(5);
  await writeHandle(reviveMacHandle({ macPath: PATH }), workspace);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(tempFiles()).toHaveLength(1);
});
