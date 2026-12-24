// The File panel's copies in the Mac app, where a download is a Save dialog
// that can be cancelled or fail.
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
import { loadSessionFromIdb } from '../src/lib/idb.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));

let tauri;
beforeEach(async () => {
  tauri = {
    dialog: { save: vi.fn(), message: vi.fn(async () => {}) },
    fs: {
      writeTextFile: vi.fn(async () => {}),
      rename: async () => {},
      remove: async () => {},
    },
    window: {
      getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
    },
  };
  window.__TAURI__ = tauri;
  loadSessionFromIdb.mockResolvedValue({
    fileHandle: null,
    weekKey: '2026-07-13',
    data: { schemaVersion: 3, projects: [], settings: {} },
  });
  render(<App />);
  fireEvent.click(await screen.findByTitle('Open file controls'));
});
afterEach(() => {
  cleanup();
  delete window.__TAURI__;
});

const press = async (name) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
};
const BACKUP = 'Exported a backup copy.';
const CSV = 'Exported the complete timesheet as CSV.';

test.each([
  ['Download backup copy', BACKUP],
  ['Export timesheet CSV', CSV],
])('%s says it worked only once the file is written', async (name, text) => {
  // Cancelled: nothing was written, so nothing is announced.
  tauri.dialog.save.mockResolvedValue(null);
  await press(name);
  expect(tauri.dialog.save).toHaveBeenCalledTimes(1);
  expect(tauri.fs.writeTextFile).not.toHaveBeenCalled();
  expect(screen.queryByText(text)).toBeNull();

  // Failed: only the error dialog shows.
  tauri.dialog.save.mockResolvedValue('/Users/h/Downloads/copy');
  tauri.fs.writeTextFile.mockRejectedValueOnce(new Error('disk full'));
  await press(name);
  expect(tauri.dialog.message).toHaveBeenCalledTimes(1);
  expect(tauri.dialog.message.mock.calls[0][0]).toMatch(/could not be saved: disk full/);
  expect(screen.queryByText(text)).toBeNull();

  // Still writing: not yet. Written: now.
  let finish;
  tauri.fs.writeTextFile.mockReturnValueOnce(
    new Promise((resolve) => (finish = resolve)),
  );
  await press(name);
  expect(screen.queryByText(text)).toBeNull();
  finish();
  await waitFor(() => expect(screen.getByText(text)).toBeTruthy());

  // Cancelling the next one does not leave that message showing.
  tauri.dialog.save.mockResolvedValue(null);
  await press(name);
  expect(screen.queryByText(text)).toBeNull();
});
