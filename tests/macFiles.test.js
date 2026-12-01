import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  installMacFilePickers,
  reviveMacHandle,
  storableHandle,
} from '../src/lib/macFiles.js';
import { readHandle, writeHandle } from '../src/lib/backupService.js';

// A fake Tauri: an in-memory disk plus scripted dialog answers.
let disk, answers;
beforeEach(() => {
  disk = new Map();
  answers = [];
  window.__TAURI__ = {
    dialog: {
      open: async () => answers.shift() ?? null,
      save: async () => answers.shift() ?? null,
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
