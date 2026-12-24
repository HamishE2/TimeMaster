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
import { loadSessionFromIdb } from '../src/lib/idb.js';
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
const closeWindow = () =>
  act(async () => {
    if (!everListened) closed = true;
    for (const handler of [...handlers]) {
      let prevented = false;
      await handler({ preventDefault: () => (prevented = true) });
      if (!prevented) closed = true;
    }
  });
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

async function open() {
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
    fileHandle: reviveMacHandle({ macPath: PATH }),
    weekKey: WEEK,
    data: payload,
    savedSignature: workspaceSignature(payload),
  });
  const view = render(<App />);
  await screen.findByTitle('Open file controls');
  return view;
}
const typeHours = async ({ container }, day, value) => {
  const input = container.querySelector(`input[data-entry="p1||${day}"]`);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: String(value) } });
  fireEvent.blur(input);
  await act(async () => {});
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
