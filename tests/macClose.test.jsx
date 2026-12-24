// Closing the Mac app's window. Its page is told first and has to close the
// window itself, so it must always be listening and never hide a failed save.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { backupPayload, workspaceSignature } from '../src/lib/backupService.js';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';
import { reviveMacHandle } from '../src/lib/macFiles.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));

const WEEK = '2026-07-13';
const PATH = '/Users/h/OneDrive/TimeMaster.json';

// Tauri's window: once any page has listened for the close, the app leaves
// closing to the page for good, even after a reload has thrown that page away.
let disk, handlers, everListened, closed;
const requestClose = async () => {
  if (!everListened) closed = true;
  for (const handler of [...handlers]) {
    let prevented = false;
    await handler({ preventDefault: () => (prevented = true) });
    if (!prevented) closed = true;
  }
};
const closeWindow = () => act(requestClose);
beforeEach(() => {
  disk = new Map();
  handlers = new Set();
  everListened = false;
  closed = false;
  window.__TAURI__ = {
    dialog: {},
    fs: {
      writeTextFile: vi.fn(async (p, text) => void disk.set(p, text)),
      rename: async (from, to) => {
        disk.set(to, disk.get(from));
        disk.delete(from);
      },
      remove: async (p) => void disk.delete(p),
    },
    window: {
      getCurrentWindow: () => ({
        onCloseRequested: async (handler) => {
          everListened = true;
          handlers.add(handler);
          return () => handlers.delete(handler);
        },
        destroy: async () => void (closed = true),
        unminimize: async () => {},
        setFocus: async () => {},
      }),
    },
  };
});
afterEach(() => {
  cleanup();
  delete window.__TAURI__;
});

async function open({ attached = true } = {}) {
  const data = {
    schemaVersion: 3,
    projects: [
      {
        id: 'p1',
        name: 'Alpha',
        resourcedHours: 38,
        isBillable: true,
        tasks: [{ id: 'general', name: 'General' }],
        entries: {},
        archived: false,
      },
    ],
    settings: {
      visibleDays: [0, 1, 2, 3, 4],
      capacityByDay: [7.6, 7.6, 7.6, 7.6, 7.6, 0, 0],
      leaveWeeks: {},
      theme: 'system',
    },
  };
  const payload = backupPayload(data.projects, data.settings);
  loadSessionFromIdb.mockResolvedValue({
    fileHandle: attached ? reviveMacHandle({ macPath: PATH }) : null,
    weekKey: WEEK,
    data: payload,
    savedSignature: workspaceSignature(payload),
  });
  const view = render(<App />);
  await screen.findByTitle('Open file controls');
  return view;
}
const cell = ({ container }, day) =>
  container.querySelector(`input[data-entry="p1||${day}"]`);
// Types without leaving the box.
const startTyping = (view, day, value) => {
  act(() => cell(view, day).focus());
  fireEvent.change(cell(view, day), { target: { value: String(value) } });
};
const typeHours = async (view, day, value) => {
  startTyping(view, day, value);
  act(() => cell(view, day).blur());
  await act(async () => {});
};
// Holds the next write to the file until released.
const holdNextWrite = () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  window.__TAURI__.fs.writeTextFile.mockImplementationOnce(async (p, text) => {
    await held;
    disk.set(p, text);
  });
  return release;
};
const savedHours = () =>
  JSON.parse(disk.get(PATH)).projects[0].entries[WEEK];

test('closing straight after an edit writes it to the file first', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  await closeWindow();
  expect(closed).toBe(true);
  expect(savedHours()).toEqual({ 0: 2 });
});

test('the window still closes after the page reloads with an unsaved edit', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  expect(everListened).toBe(true);
  // A reload drops the page and its listeners without running any cleanup.
  handlers.clear();
  cleanup();
  await open();
  await closeWindow();
  expect(closed).toBe(true);
});

test('a last save that fails keeps the window open and says so', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  window.__TAURI__.fs.writeTextFile.mockRejectedValue(
    'failed to open file (os error 28)',
  );
  await closeWindow();
  expect(closed).toBe(false);
  expect(screen.getByText('Close without saving to the file?')).toBeTruthy();

  // Staying keeps everything; closing anyway is still possible.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(closed).toBe(false);
  await closeWindow();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close anyway' }));
  });
  expect(closed).toBe(true);
});

test('closing works again once the file can be saved', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  window.__TAURI__.fs.writeTextFile.mockRejectedValueOnce('busy');
  await closeWindow();
  expect(closed).toBe(false);
  await closeWindow();
  await waitFor(() => expect(closed).toBe(true));
  expect(savedHours()).toEqual({ 0: 2 });
});

test('hours still being typed are saved when the window closes', async () => {
  const view = await open();
  startTyping(view, 0, 2);
  await closeWindow();
  expect(closed).toBe(true);
  expect(savedHours()).toEqual({ 0: 2 });
});

test('a note still being typed is saved with its hours when the window closes', async () => {
  const view = await open();
  startTyping(view, 0, 2);
  const note = await screen.findByLabelText('Entry note');
  act(() => note.focus());
  fireEvent.change(note, { target: { value: 'Half-typed' } });
  await closeWindow();
  expect(closed).toBe(true);
  expect(savedHours()).toEqual({ 0: 2 });
  expect(JSON.parse(disk.get(PATH)).projects[0].notes.general[WEEK]).toEqual({
    0: 'Half-typed',
  });
});

test('with no file attached, the window waits for the app to keep what was being typed', async () => {
  const view = await open({ attached: false });
  startTyping(view, 0, 2);
  let kept;
  saveSessionToIdb.mockReturnValueOnce(
    new Promise((resolve) => (kept = resolve)),
  );
  const closingNow = requestClose();
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(
    saveSessionToIdb.mock.lastCall[0].data.projects[0].entries[WEEK],
  ).toEqual({ 0: 2 });
  expect(closed).toBe(false);
  kept();
  await act(() => closingNow);
  expect(closed).toBe(true);
});

test('an edit made while the last save runs is saved too', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  const release = holdNextWrite();
  const closingNow = requestClose();
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  await typeHours(view, 1, 3);
  release();
  await act(() => closingNow);
  expect(closed).toBe(true);
  expect(savedHours()).toEqual({ 0: 2, 1: 3 });
});

test('a slow save that works after the question appears closes the window', async () => {
  const view = await open();
  const release = holdNextWrite();
  await typeHours(view, 0, 2);
  // The autosave is under way, and stuck, when the window is closed.
  await waitFor(
    () => expect(window.__TAURI__.fs.writeTextFile).toHaveBeenCalled(),
    { timeout: 3000 },
  );
  await closeWindow();
  const question = 'Close without saving to the file?';
  expect(screen.getByText(question)).toBeTruthy();
  expect(closed).toBe(false);
  release();
  await waitFor(() => expect(closed).toBe(true), { timeout: 3000 });
  expect(screen.queryByText(question)).toBeNull();
  expect(savedHours()).toEqual({ 0: 2 });
}, 15000);

test('choosing to stay means a later save does not close the window', async () => {
  const view = await open();
  await typeHours(view, 0, 2);
  window.__TAURI__.fs.writeTextFile.mockRejectedValueOnce('busy');
  await closeWindow();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await typeHours(view, 1, 3);
  await waitFor(() => expect(disk.has(PATH)).toBe(true), { timeout: 3000 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(savedHours()).toEqual({ 0: 2, 1: 3 });
  expect(closed).toBe(false);
}, 15000);
