// Adversarial tests for the attached-file save state machine in App.
// Each test drives App through an interleaving that used to (or could) leave
// the status stuck on "Saving…" or drop an edit, using in-memory file handles
// whose writes can be held, failed, or landed late.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';
import {
  FileUnresponsiveError,
  backupPayload,
  workspaceSignature,
  writeHandle,
} from '../src/lib/backupService.js';
import { createProjectRecord } from '../src/lib/projectOperations.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));

// These drive real 800ms autosave timers; leave headroom on slow runners.
vi.setConfig({ testTimeout: 20000 });

const WEEK = '2026-07-13';

const baseWorkspace = () => ({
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
});

// An in-memory FileSystemFileHandle whose writes can be held open, failed,
// or made to land after reporting a failure.
function controlledHandle(name, workspace = baseWorkspace()) {
  const state = {
    text: JSON.stringify(backupPayload(workspace.projects, workspace.settings)),
    lastModified: 1000,
    permission: 'granted',
    grant: 'granted',
    writes: 0,
    hold: false,
    held: [],
    fail: null,
  };
  const land = (text) => {
    state.text = text;
    state.lastModified += 1;
    state.writes += 1;
  };
  const handle = {
    name,
    kind: 'file',
    state,
    queryPermission: vi.fn(async () => state.permission),
    requestPermission: vi.fn(async () => {
      state.permission = state.grant;
      return state.permission;
    }),
    getFile: async () => {
      const text = state.text,
        lastModified = state.lastModified;
      return { name, lastModified, size: text.length, text: async () => text };
    },
    createWritable: async () => {
      let pending = '';
      return {
        write: async (value) => {
          pending = value;
        },
        close: async () => {
          if (state.hold) await new Promise((resolve) => state.held.push(resolve));
          const fail = state.fail;
          if (fail) {
            state.fail = null;
            if (fail.landNow) land(pending);
            // A late landing: the caller is told it failed, but the write
            // still reaches the file when the test releases it.
            if (fail.landLater) fail.landLater.push(() => land(pending));
            throw fail.error;
          }
          land(pending);
        },
        abort: async () => {},
      };
    },
  };
  return handle;
}

const fileData = (handle) => JSON.parse(handle.state.text);
const statusText = () =>
  screen.getByTitle('Open file controls').querySelector('span').textContent;
const cell = (container, day, project = 'p1') =>
  container.querySelector(`input[data-entry="${project}||${day}"]`);
const typeHours = (container, day, value, project = 'p1') => {
  const input = cell(container, day, project);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: String(value) } });
  fireEvent.blur(input);
};
const releaseHeld = (handle) => {
  handle.state.hold = false;
  handle.state.held.splice(0).forEach((resolve) => resolve());
};
const openFilePanel = () =>
  fireEvent.click(screen.getByTitle('Open file controls'));
const closeFilePanel = () => {
  const close = screen.queryByRole('button', { name: /close/i });
  if (close) fireEvent.click(close);
};
const savedStatus = async (timeout = 4000) =>
  waitFor(() => expect(statusText()).toMatch(/^Saved /), { timeout });

// Restores a session attached to `handle` whose file already holds `workspace`.
async function renderAttached(handle, workspace = baseWorkspace()) {
  const payload = backupPayload(workspace.projects, workspace.settings);
  const file = await handle.getFile();
  loadSessionFromIdb.mockResolvedValue({
    fileHandle: handle,
    weekKey: WEEK,
    data: payload,
    fileRevision: {
      name: handle.name,
      lastModified: file.lastModified,
      size: file.size,
      // Matches backupService's FNV-1a revision hash of the file text.
      contentHash: fnv(await file.text()),
    },
    savedSignature: workspaceSignature(payload),
  });
  const view = render(<App />);
  await screen.findByTitle('Open file controls');
  return view;
}

function fnv(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

let pickers;
beforeEach(() => {
  pickers = { save: [], open: [] };
  window.showSaveFilePicker = vi.fn(async () => pickers.save.shift());
  window.showOpenFilePicker = vi.fn(async () => [pickers.open.shift()]);
  saveSessionToIdb.mockReset();
  saveSessionToIdb.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  delete window.showSaveFilePicker;
  delete window.showOpenFilePicker;
});

test('a file restored from the browser copy is not dirty just because migration filled defaults', async () => {
  // Projects created in the app have no `archived` field until migration adds
  // archived: false, so the restored workspace's signature used to differ from
  // the saved one and every reload rewrote the file (or, without permission,
  // showed "Save paused" although nothing had changed).
  const project = createProjectRecord(
    {
      name: 'Fresh',
      hours: 10,
      isBillable: true,
      monthly: null,
      historical: 0,
      client: '',
      code: '',
      status: 'active',
      color: '#7aa600',
    },
    'project',
    WEEK,
    'fresh',
    '2026-07-01T00:00:00.000Z',
  );
  const workspace = { ...baseWorkspace(), projects: [project] };
  expect('archived' in project).toBe(false);
  const handle = controlledHandle('TimeMaster.json', workspace);
  handle.state.permission = 'prompt';
  await renderAttached(handle, workspace);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(statusText()).toMatch(/^Saved /);
  expect(handle.state.writes).toBe(0);
});

test('autosave during a manual save: both edits land and the status settles', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  handle.state.hold = true;
  typeHours(container, 0, 1);
  await waitFor(() => expect(statusText()).toBe('Saving…'), { timeout: 3000 });
  typeHours(container, 1, 2);
  openFilePanel();
  fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
  // Let the debounced autosave fire too while the first write is held.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(statusText()).toBe('Saving…');
  releaseHeld(handle);
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 1, 1: 2 });
});

test('Save As while an autosave is writing attaches the new file and keeps every edit', async () => {
  const first = controlledHandle('First.json');
  const second = controlledHandle('Second.json', { projects: [], settings: {} });
  const { container } = await renderAttached(first);
  first.state.hold = true;
  typeHours(container, 0, 3);
  await waitFor(() => expect(statusText()).toBe('Saving…'), { timeout: 3000 });
  pickers.save.push(second);
  openFilePanel();
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /Create new TimeMaster.json/ }),
    );
  });
  await waitFor(() => expect(second.state.writes).toBe(1));
  expect(fileData(second).projects[0].entries[WEEK]).toEqual({ 0: 3 });
  releaseHeld(first);
  await savedStatus();
  expect(screen.getByTitle('Open file controls').textContent).toContain(
    'Second.json',
  );
  closeFilePanel();
  typeHours(container, 1, 4);
  await waitFor(() => expect(second.state.writes).toBe(2), { timeout: 3000 });
  await savedStatus();
  expect(fileData(second).projects[0].entries[WEEK]).toEqual({ 0: 3, 1: 4 });
  // The old file only ever received the write that was in flight.
  expect(first.state.writes).toBe(1);
});

test('opening a different file mid-save shows that file and later edits go to it', async () => {
  const first = controlledHandle('First.json');
  const other = baseWorkspace();
  other.projects[0].entries = { [WEEK]: { 4: 6 } };
  const second = controlledHandle('Second.json', other);
  const { container } = await renderAttached(first);
  first.state.hold = true;
  typeHours(container, 0, 5);
  await waitFor(() => expect(statusText()).toBe('Saving…'), { timeout: 3000 });
  pickers.open.push(second);
  openFilePanel();
  fireEvent.click(screen.getByRole('button', { name: /Choose existing JSON/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Replace workspace' }));
  });
  await waitFor(() =>
    expect(screen.getByTitle('Open file controls').textContent).toContain(
      'Second.json',
    ),
  );
  releaseHeld(first);
  await savedStatus();
  // The first file still got the edit that was being written to it.
  expect(fileData(first).projects[0].entries[WEEK]).toEqual({ 0: 5 });
  expect(cell(container, 4).value).toBe('6');
  typeHours(container, 2, 1.5);
  await waitFor(() => expect(second.state.writes).toBe(1), { timeout: 3000 });
  await savedStatus();
  expect(fileData(second).projects[0].entries[WEEK]).toEqual({ 2: 1.5, 4: 6 });
  expect(first.state.writes).toBe(1);
});

test('a revoked permission pauses autosave, keeps edits, and Save now writes the latest', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  typeHours(container, 0, 2);
  await savedStatus();
  handle.state.permission = 'prompt';
  typeHours(container, 1, 3);
  await waitFor(
    () => expect(statusText()).toBe('Save paused · allow access'),
    { timeout: 3000 },
  );
  typeHours(container, 2, 4);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(statusText()).toBe('Save paused · allow access');
  expect(handle.state.writes).toBe(1);
  // The person refuses first, then allows.
  handle.state.grant = 'denied';
  openFilePanel();
  fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
  await waitFor(() => expect(statusText()).toBe('Save needs attention'));
  handle.state.grant = 'granted';
  fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({
    0: 2,
    1: 3,
    2: 4,
  });
});

test('hiding the tab writes pending edits straight away', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  typeHours(container, 0, 7.6);
  const original = Object.getOwnPropertyDescriptor(
    Document.prototype,
    'visibilityState',
  );
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'hidden',
  });
  try {
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // Well inside the 800ms autosave delay.
    await waitFor(() => expect(handle.state.writes).toBe(1), { timeout: 300 });
  } finally {
    delete document.visibilityState;
    if (original)
      Object.defineProperty(Document.prototype, 'visibilityState', original);
  }
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 7.6 });
});

test('a write that timed out but landed is recognised as ours on the next save', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  handle.state.fail = {
    error: new FileUnresponsiveError(handle.name),
    landNow: true,
  };
  typeHours(container, 0, 1);
  await waitFor(() => expect(statusText()).toBe('Save needs attention'), {
    timeout: 3000,
  });
  typeHours(container, 1, 2);
  await savedStatus();
  expect(statusText()).not.toBe('Save blocked · file changed');
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 1, 1: 2 });
});

test('a write the browser never finishes does not block later saves', async () => {
  // A stuck write used to hold back every later save to the file, even
  // through a reattached handle, until the tab was reloaded.
  const handle = controlledHandle('TimeMaster.json');
  const one = baseWorkspace();
  one.projects[0].entries = { [WEEK]: { 0: 1 } };
  const two = baseWorkspace();
  two.projects[0].entries = { [WEEK]: { 0: 1, 1: 2 } };
  handle.state.hold = true;
  await expect(
    writeHandle(handle, backupPayload(one.projects, one.settings), {
      timeoutMs: 30,
    }),
  ).rejects.toBeInstanceOf(FileUnresponsiveError);
  handle.state.hold = false;
  await writeHandle(handle, backupPayload(two.projects, two.settings), {
    timeoutMs: 30,
  });
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 1, 1: 2 });
});

test('quota failures in the file and the browser copy settle as errors', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  saveSessionToIdb.mockRejectedValue(
    new DOMException('Quota exceeded', 'QuotaExceededError'),
  );
  handle.state.fail = {
    error: new DOMException('Quota exceeded', 'QuotaExceededError'),
  };
  typeHours(container, 0, 1);
  await waitFor(() => expect(statusText()).toBe('Save needs attention'), {
    timeout: 3000,
  });
  expect(
    screen.getAllByText(/could not be saved|Quota exceeded/).length,
  ).toBeGreaterThan(0);
  // Space is freed: the next edit saves both.
  saveSessionToIdb.mockResolvedValue(undefined);
  typeHours(container, 1, 2);
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 1, 1: 2 });
});

test('a very large workspace saves, settles, and round-trips', async () => {
  const workspace = baseWorkspace();
  const weeks = Array.from({ length: 104 }, (_, i) => {
    const d = new Date(2025, 0, 6 + i * 7, 12);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  for (let i = 0; i < 120; i += 1)
    workspace.projects.push({
      id: `bulk-${i}`,
      name: `Bulk ${i}`,
      resourcedHours: 1,
      archived: true,
      tasks: [{ id: 'general', name: 'General' }],
      entries: Object.fromEntries(
        weeks.map((week) => [week, { 0: 1.25, 1: 0.5, 2: 2, 3: 0.75, 4: 1 }]),
      ),
      notes: {
        general: Object.fromEntries(weeks.map((week) => [week, { 0: `n ${i}` }])),
      },
    });
  const handle = controlledHandle('Big.json', workspace);
  expect(handle.state.text.length).toBeGreaterThan(1_000_000);
  const { container } = await renderAttached(handle, workspace);
  typeHours(container, 0, 3);
  await savedStatus(15000);
  const saved = fileData(handle);
  expect(saved.projects).toHaveLength(121);
  expect(saved.projects[0].entries[WEEK]).toEqual({ 0: 3 });
  expect(saved.projects[120].notes.general[weeks[103]]).toEqual({ 0: 'n 119' });
}, 30000);

test('closing the tab with unsaved changes asks first', async () => {
  const handle = controlledHandle('TimeMaster.json');
  handle.state.hold = true;
  const { container } = await renderAttached(handle);
  typeHours(container, 0, 1);
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  releaseHeld(handle);
  await savedStatus();
  // The status is drawn a moment before the warning is taken off the page.
  await waitFor(() => {
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

test('a save that starts before React has applied the previous save is not mistaken for an outside change', async () => {
  // The visibility flush (or a debounce timer) can run between a save
  // finishing and React re-rendering, so it still holds the old revision. The
  // file then holds the write that just finished, which is ours.
  const handle = controlledHandle('TimeMaster.json');
  const { container } = await renderAttached(handle);
  handle.state.hold = true;
  typeHours(container, 0, 1);
  await waitFor(() => expect(statusText()).toBe('Saving…'), { timeout: 3000 });
  typeHours(container, 1, 2);
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'hidden',
  });
  try {
    releaseHeld(handle);
    // Let the first save finish (microtasks only), then hide the tab before
    // React has had a task to commit the result.
    for (let i = 0; i < 200; i += 1) await Promise.resolve();
    expect(handle.state.writes).toBe(1);
    document.dispatchEvent(new Event('visibilitychange'));
  } finally {
    delete document.visibilityState;
  }
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 1, 1: 2 });
});

describe('the file was changed on another computer while access had lapsed', () => {
  // This computer last saved 2h; the file has since gained 6h elsewhere.
  const lapsed = async () => {
    const ours = baseWorkspace(),
      theirs = baseWorkspace();
    ours.projects[0].entries = { [WEEK]: { 0: 2 } };
    theirs.projects[0].entries = { [WEEK]: { 0: 2, 3: 6 } };
    const handle = controlledHandle('TimeMaster.json', theirs);
    handle.state.permission = 'prompt';
    const { container } = await renderAttached(handle, ours);
    typeHours(container, 1, 3);
    await waitFor(
      () => expect(statusText()).toBe('Save paused · allow access'),
      { timeout: 3000 },
    );
    return { handle, container };
  };
  const saveNow = async () => {
    if (!screen.queryByRole('button', { name: 'Save now' })) openFilePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
    await screen.findByText('Replace newer changes in the file?');
  };
  const press = (name) =>
    act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name }).at(-1));
    });
  const theirHours = { 0: 2, 3: 6 };

  test('Save now asks, and Cancel keeps both sides', async () => {
    const { handle, container } = await lapsed();
    await saveNow();
    expect(inFile(handle)).toEqual(theirHours);
    await press('Cancel');
    // Access is allowed now, so only the unanswered question holds saving back.
    typeHours(container, 2, 4);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(inFile(handle)).toEqual(theirHours);
    expect(statusText()).toBe('Save needs attention');
    expect(inApp(container)).toEqual({ 0: 2, 1: 3, 2: 4 });
    // Asking again gives the same answer.
    await saveNow();
    expect(inFile(handle)).toEqual(theirHours);
  });

  test('a later visit still does not save over it', async () => {
    const { handle } = await lapsed();
    await saveNow();
    await press('Cancel');
    const session = saveSessionToIdb.mock.lastCall[0];
    cleanup();
    loadSessionFromIdb.mockResolvedValue(session);
    const { container } = render(<App />);
    await screen.findByTitle('Open file controls');
    typeHours(container, 2, 4);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(inFile(handle)).toEqual(theirHours);
    expect(statusText()).toBe('Save needs attention');
  });

  test('Replace the file saves this copy, and saving carries on', async () => {
    const { handle, container } = await lapsed();
    await saveNow();
    await press('Replace the file');
    await savedStatus();
    expect(inFile(handle)).toEqual({ 0: 2, 1: 3 });
    typeHours(container, 2, 4);
    await waitFor(
      () => expect(inFile(handle)).toEqual({ 0: 2, 1: 3, 2: 4 }),
      { timeout: 3000 },
    );
  });

  test('a file that changed again asks again', async () => {
    const { handle } = await lapsed();
    await saveNow();
    const newest = baseWorkspace();
    newest.projects[0].entries = { [WEEK]: { 4: 7 } };
    handle.state.text = JSON.stringify(
      backupPayload(newest.projects, newest.settings),
    );
    await press('Replace the file');
    await screen.findByText('Replace newer changes in the file?');
    expect(inFile(handle)).toEqual({ 4: 7 });
  });

  test('Refresh from file takes the newer hours and saves to it again', async () => {
    const { handle, container } = await lapsed();
    await saveNow();
    await press('Cancel');
    await press('Refresh from file');
    await press('Refresh and discard');
    await waitFor(() => expect(inApp(container)).toEqual(theirHours));
    typeHours(container, 1, 1);
    await savedStatus();
    await waitFor(
      () => expect(inFile(handle)).toEqual({ ...theirHours, 1: 1 }),
      { timeout: 3000 },
    );
  });
});

test('Refresh from file asks for access after the browser was reopened', async () => {
  // Reopening the browser forgets the permission, and reading then throws.
  const newer = baseWorkspace();
  newer.projects[0].entries = { [WEEK]: { 0: 6 } };
  const handle = controlledHandle('TimeMaster.json', newer);
  handle.state.permission = 'prompt';
  const read = handle.getFile;
  handle.getFile = async () => {
    if (handle.state.permission !== 'granted')
      throw new DOMException(
        'The request is not allowed by the user agent or the platform in the current context.',
        'NotAllowedError',
      );
    return read();
  };
  const older = backupPayload(
    baseWorkspace().projects,
    baseWorkspace().settings,
  );
  loadSessionFromIdb.mockResolvedValue({
    fileHandle: handle,
    weekKey: WEEK,
    data: older,
    savedSignature: workspaceSignature(older),
  });
  const { container } = render(<App />);
  await screen.findByTitle('Open file controls');
  const refresh = async () => {
    if (!screen.queryByRole('button', { name: 'Refresh from file' }))
      openFilePanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh from file' }));
    });
  };
  // Refused: it says what to do, keeps the workspace and writes nothing.
  handle.state.grant = 'denied';
  await refresh();
  expect(screen.getByRole('status').textContent).toMatch(
    /needs your permission to open TimeMaster\.json\. Choose Refresh from file again/,
  );
  expect(cell(container, 0).value).toBe('');
  handle.state.permission = 'prompt';
  handle.state.grant = 'granted';
  await refresh();
  await waitFor(() => expect(cell(container, 0).value).toBe('6'));
  expect(screen.getByRole('status').textContent).toContain(
    'Refreshed from TimeMaster.json.',
  );
  expect(handle.state.writes).toBe(0);
  // The same prompt covers saving, so the next edit reaches the file.
  typeHours(container, 1, 2);
  await savedStatus();
  expect(fileData(handle).projects[0].entries[WEEK]).toEqual({ 0: 6, 1: 2 });
});

test('the first edit after opening a file saves to it', async () => {
  // A picked file can be read straight away but not written.
  loadSessionFromIdb.mockResolvedValue(null);
  const handle = controlledHandle('TimeMaster.json');
  handle.state.permission = 'prompt';
  const { container } = render(<App />);
  await screen.findByTitle('Open file controls');
  pickers.open.push(handle);
  openFilePanel();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Choose existing JSON/ }));
  });
  await waitFor(() => expect(statusText()).toMatch(/^Saved /));
  expect(handle.requestPermission).toHaveBeenCalledTimes(1);
  const week = saveSessionToIdb.mock.lastCall[0].weekKey;
  typeHours(container, 0, 1);
  await waitFor(() => expect(handle.state.writes).toBe(1), { timeout: 3000 });
  await savedStatus();
  expect(fileData(handle).projects[0].entries[week]).toEqual({ 0: 1 });
});

test('a file opened without permission to save says so and Save now allows it', async () => {
  loadSessionFromIdb.mockResolvedValue(null);
  const handle = controlledHandle('TimeMaster.json');
  handle.state.permission = 'prompt';
  handle.state.grant = 'denied';
  const { container } = render(<App />);
  await screen.findByTitle('Open file controls');
  pickers.open.push(handle);
  openFilePanel();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Choose existing JSON/ }));
  });
  await waitFor(() => expect(statusText()).toBe('Save paused · allow access'));
  const toast = [...document.querySelectorAll('.toast')].at(-1).textContent;
  expect(toast).toMatch(/Opened TimeMaster\.json\..*Choose Save now/);
  expect(toast).not.toMatch(/Edits will save back/);
  expect(cell(container, 0)).toBeTruthy();
  handle.state.grant = 'granted';
  if (!screen.queryByRole('button', { name: 'Save now' })) openFilePanel();
  fireEvent.click(screen.getByRole('button', { name: 'Save now' }));
  await savedStatus();
  expect(handle.state.writes).toBe(1);
});

// Attached, with one edit already saved, so there is something to undo to.
const savedOnce = async (handle) => {
  const { container } = await renderAttached(handle);
  typeHours(container, 0, 1);
  await savedStatus();
  return container;
};
const inApp = (container) =>
  Object.fromEntries(
    [0, 1, 2, 3, 4]
      .map((day) => [day, Number(cell(container, day).value)])
      .filter(([, hours]) => hours),
  );
const inFile = (handle) => fileData(handle).projects[0].entries[WEEK] ?? {};

for (const [how, button, confirm] of [
  ['refreshing from', 'Refresh from file', 'Refresh and discard'],
  ['reopening', /Choose existing JSON/, 'Replace workspace'],
])
  test(`${how} the file during a save shows what the file ends up holding`, async () => {
    const handle = controlledHandle('TimeMaster.json');
    const container = await savedOnce(handle);
    handle.state.hold = true;
    typeHours(container, 1, 2);
    await waitFor(() => expect(statusText()).toBe('Saving…'), { timeout: 3000 });
    pickers.open.push(handle);
    openFilePanel();
    fireEvent.click(screen.getByRole('button', { name: button }));
    fireEvent.click(screen.getByRole('button', { name: confirm }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseHeld(handle);
    await waitFor(() =>
      expect(screen.getByText(/^(Refreshed from|Opened) /)).toBeTruthy(),
    );
    await savedStatus();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // The save that was already writing landed, so the app shows it too.
    expect(inFile(handle)).toEqual({ 0: 1, 1: 2 });
    expect(inApp(container)).toEqual(inFile(handle));
    expect(statusText()).toMatch(/^Saved /);
  });

test('an edit waiting to be saved cannot follow a refresh into the file', async () => {
  const handle = controlledHandle('TimeMaster.json');
  const container = await savedOnce(handle);
  // The file is slow to read, longer than the autosave delay.
  const read = handle.getFile;
  handle.getFile = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return read();
  };
  typeHours(container, 1, 2);
  openFilePanel();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh from file' }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh and discard' }));
  await waitFor(() => expect(inApp(container)).toEqual({ 0: 1 }), {
    timeout: 4000,
  });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(inFile(handle)).toEqual({ 0: 1 });
  expect(statusText()).toMatch(/^Saved /);
});

// A save the app gives up on (after 20 seconds) that reaches the file later.
describe('a very slow save that lands after the app reported a problem', () => {
  const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
  let handle, container;
  beforeEach(async () => {
    handle = controlledHandle('TimeMaster.json');
    container = await savedOnce(handle);
    vi.useFakeTimers();
    handle.state.hold = true;
    typeHours(container, 1, 2);
    await pass(1000);
    expect(statusText()).toBe('Saving…');
    await pass(21000);
    expect(statusText()).toBe('Save needs attention');
    expect(inFile(handle)).toEqual({ 0: 1 });
  });
  afterEach(() => vi.useRealTimers());
  const undo = () => fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
  const settledAs = async (hours) => {
    await pass(1000);
    await pass(1000);
    expect(inApp(container)).toEqual(hours);
    expect(inFile(handle)).toEqual(hours);
    expect(statusText()).toMatch(/^Saved /);
  };

  test('says Saved once it lands', async () => {
    releaseHeld(handle);
    await settledAs({ 0: 1, 1: 2 });
  });
  test('undoing afterwards writes the undone hours', async () => {
    releaseHeld(handle);
    await pass(100);
    undo();
    await settledAs({ 0: 1 });
  });
  test('undoing before it lands is written again after it', async () => {
    undo();
    await pass(1000);
    releaseHeld(handle);
    await settledAs({ 0: 1 });
  });
  test('refreshing before it lands does not leave the discarded edit in the file', async () => {
    openFilePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh from file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh and discard' }));
    await pass(100);
    expect(inApp(container)).toEqual({ 0: 1 });
    releaseHeld(handle);
    await settledAs({ 0: 1 });
  });
  test('an edit saved before it lands is saved again after it', async () => {
    const stuck = handle.state.held.splice(0);
    handle.state.hold = false;
    typeHours(container, 2, 3);
    await settledAs({ 0: 1, 1: 2, 2: 3 });
    stuck.forEach((resolve) => resolve());
    await settledAs({ 0: 1, 1: 2, 2: 3 });
  });
});
