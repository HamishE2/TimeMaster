import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  installMacFilePickers,
  reviveMacHandle,
  storableHandle,
  waitForMacPlugins,
} from '../src/lib/macFiles.js';
import {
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
      stat: async () => ({ mtime: '2026-12-01T00:00:00Z' }),
    },
  };
  installMacFilePickers();
});
afterEach(() => {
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
