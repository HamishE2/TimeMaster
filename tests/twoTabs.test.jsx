// Two TimeMaster tabs sharing one browser copy, and one attached file. Each
// "tab" is an App of its own over the same in-memory store.
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { backupPayload, workspaceSignature } from '../src/lib/backupService.js';
import { isNewerSession } from '../src/lib/session.js';

// Follows the contract of lib/idb.js, whose own test covers the real store.
const store = vi.hoisted(() => ({ session: null, writes: 0 }));
vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(async () => store.session),
  saveSessionToIdb: vi.fn(async (record, { known = null } = {}) => {
    if (known && isNewerSession(store.session, known)) return { stale: true };
    store.session = record;
    store.writes += 1;
    return { stale: false };
  }),
}));
vi.setConfig({ testTimeout: 20000 });

const WEEK = '2026-07-13';
const NEXT = '2026-07-20';
const workspace = () => ({
  projects: [
    {
      id: 'p1',
      name: 'Alpha',
      resourcedHours: 38,
      tasks: [{ id: 'general', name: 'General' }],
      entries: {},
    },
  ],
  settings: { visibleDays: [0, 1, 2, 3, 4], leaveWeeks: {}, theme: 'light' },
});
const payload = () => backupPayload(workspace().projects, workspace().settings);
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const openTab = async () => {
  const { writes } = store;
  const { container } = render(<App />);
  // Ready once it shows the sheet and has stored what it loaded.
  await waitFor(() => {
    expect(container.querySelector('table')).toBeTruthy();
    expect(store.writes).toBeGreaterThan(writes);
  });
  await settle();
  const cell = (day) =>
    container.querySelector(`input[data-entry="p1||${day}"]`);
  return {
    container,
    view: within(container),
    hours: (day) => cell(day).value,
    log: (day, value) => {
      fireEvent.focus(cell(day));
      fireEvent.change(cell(day), { target: { value: String(value) } });
      fireEvent.blur(cell(day));
    },
    week: () =>
      container.querySelector(
        'input[aria-label="Choose a date to view its week"]',
      ).value,
    status: () =>
      container.querySelector('[title="Open file controls"] span').textContent,
    toast: () => container.querySelector('.toast')?.textContent || '',
  };
};
const storedHours = () => store.session.data.projects[0].entries[WEEK];
const withoutMessages = () => vi.stubGlobal('BroadcastChannel', undefined);

beforeEach(() => {
  store.writes = 0;
  store.session = { fileHandle: null, weekKey: WEEK, data: payload() };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.showSaveFilePicker;
  delete window.showOpenFilePicker;
});

test('hours logged in one tab show in the other, which can then add to them', async () => {
  const first = await openTab(),
    second = await openTab();
  first.log(0, 3);
  await waitFor(() => expect(second.hours(0)).toBe('3'));
  second.log(1, 2);
  await waitFor(() => expect(first.hours(1)).toBe('2'));
  expect(storedHours()).toEqual({ 0: 3, 1: 2 });
  expect(first.toast() + second.toast()).toBe('');
  // The tabs settle instead of answering each other for ever.
  await settle(100);
  const { writes } = store;
  await settle(200);
  expect(store.writes).toBe(writes);
});

test('changing week in an older tab never puts its old copy back', async () => {
  withoutMessages();
  const first = await openTab(),
    second = await openTab();
  first.log(0, 3);
  await waitFor(() => expect(storedHours()).toEqual({ 0: 3 }));
  expect(second.hours(0)).toBe('');
  fireEvent.click(second.view.getByRole('button', { name: 'Next week' }));
  await settle(150);
  expect(storedHours()).toEqual({ 0: 3 });
  // It keeps its own week and now holds the newer hours.
  expect(second.week()).toBe(NEXT);
  expect(second.toast()).toBe('');
  fireEvent.click(second.view.getByRole('button', { name: 'Previous week' }));
  await waitFor(() => expect(second.hours(0)).toBe('3'));
  expect(storedHours()).toEqual({ 0: 3 });
});

test('an edit in an older tab is refused with a message, not swapped for newer work', async () => {
  withoutMessages();
  const first = await openTab(),
    second = await openTab();
  first.log(0, 3);
  await waitFor(() => expect(storedHours()).toEqual({ 0: 3 }));
  second.log(1, 2);
  await waitFor(() => expect(second.hours(0)).toBe('3'));
  expect(second.toast()).toMatch(/changed in another tab.*make it again/);
  expect(storedHours()).toEqual({ 0: 3 });
  second.log(1, 2);
  await waitFor(() => expect(storedHours()).toEqual({ 0: 3, 1: 2 }));
});

test('undo in one tab cannot reach back past the other tab’s work', async () => {
  const first = await openTab(),
    second = await openTab();
  second.log(4, 1);
  await waitFor(() => expect(first.hours(4)).toBe('1'));
  first.log(0, 3);
  await waitFor(() => expect(second.hours(0)).toBe('3'));
  expect(second.view.getByRole('button', { name: 'Undo' }).disabled).toBe(true);
  fireEvent.click(first.view.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(second.hours(0)).toBe(''));
  expect(storedHours()).toEqual({ 4: 1 });
});

test('a form filled from the older copy closes instead of saving over newer work', async () => {
  const first = await openTab(),
    second = await openTab();
  fireEvent.click(second.view.getByRole('button', { name: 'Settings' }));
  expect(second.container.querySelector('.modal')).toBeTruthy();
  first.log(0, 3);
  await waitFor(() =>
    expect(second.toast()).toMatch(/form that was open here was closed/),
  );
  expect(second.hours(0)).toBe('3');
  expect(second.container.querySelector('.modal')).toBeNull();
});

test('a new project being typed stays open when the other tab saves', async () => {
  const first = await openTab(),
    second = await openTab();
  fireEvent.click(second.view.getByRole('button', { name: 'New project' }));
  const name = () => second.view.getByLabelText('Project name');
  fireEvent.change(name(), { target: { value: 'Rollout' } });
  first.log(0, 3);
  await waitFor(() => expect(second.hours(0)).toBe('3'));
  await settle(100);
  expect(name().value).toBe('Rollout');
  expect(second.toast()).toBe('');
  const step = (label) =>
    fireEvent.click(
      second.view.getByRole('button', { name: new RegExp(`^${label}, `) }),
    );
  step('Type');
  step('Hours');
  fireEvent.change(second.view.getByLabelText('Hours a week'), {
    target: { value: '5' },
  });
  for (const label of ['Phases', 'Budget', 'Costings', 'Check']) step(label);
  fireEvent.click(
    within(second.container.querySelector('.cfg-form')).getByRole('button', {
      name: 'Create project',
    }),
  );
  // Saving it keeps the other tab's hours.
  await waitFor(() => expect(store.session.data.projects).toHaveLength(2));
  expect(storedHours()).toEqual({ 0: 3 });
});

test('a new project that reuses a saved one still closes', async () => {
  const data = workspace(),
    finished = { hiddenOnwardsFrom: '2026-06-15' };
  data.projects.push({ ...data.projects[0], id: 'p2', name: 'Beta', ...finished });
  store.session.data = backupPayload(data.projects, data.settings);
  const first = await openTab(),
    second = await openTab();
  fireEvent.click(second.view.getByRole('button', { name: 'New project' }));
  fireEvent.click(second.view.getByRole('radio', { name: /Reuse an existing/ }));
  fireEvent.click(second.view.getByRole('radio', { name: /Beta/ }));
  first.log(0, 3);
  await waitFor(() =>
    expect(second.toast()).toMatch(/form that was open here was closed/),
  );
  expect(second.container.querySelector('.cfg-form')).toBeNull();
});

test('a copy stored before this version still opens and saves in both tabs', async () => {
  expect(store.session.revision).toBeUndefined();
  const only = await openTab();
  expect(store.session.revision).toBeTruthy();
  only.log(0, 1);
  await waitFor(() => expect(storedHours()).toEqual({ 0: 1 }));
});

// One attached file, shared by both tabs. `delay` slows each write down.
function sharedHandle() {
  const state = { text: JSON.stringify(payload()), writes: [], delay: 0 };
  return {
    name: 'TimeMaster.json',
    state,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    getFile: async () => ({
      name: 'TimeMaster.json',
      lastModified: 1,
      text: async () => state.text,
    }),
    createWritable: async () => {
      let pending = '';
      return {
        write: async (text) => {
          pending = text;
        },
        close: async () => {
          const wait = state.delay;
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
          state.text = pending;
          state.writes.push(JSON.parse(pending).projects[0].entries[WEEK]);
        },
        abort: async () => {},
      };
    },
  };
}
const attach = () => {
  window.showOpenFilePicker = vi.fn();
  window.showSaveFilePicker = vi.fn();
  const handle = sharedHandle();
  store.session = {
    ...store.session,
    fileHandle: handle,
    savedSignature: workspaceSignature(payload()),
  };
  return handle;
};
// The browser's cross-tab lock, which jsdom lacks.
const withLocks = () => {
  let last = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_, task) => {
        const run = last.then(task);
        last = run.catch(() => {});
        return run;
      },
    },
  });
};
afterEach(() => delete navigator.locks);

test('two tabs on one file save every hour once, in order', async () => {
  withLocks();
  const handle = attach(),
    first = await openTab(),
    second = await openTab();
  first.log(0, 3);
  await waitFor(() => expect(second.status()).toMatch(/^Saved /), {
    timeout: 3000,
  });
  expect(second.hours(0)).toBe('3');
  expect(handle.state.writes).toEqual([{ 0: 3 }]);
  // The first tab's save is slow; the second tab edits meanwhile.
  handle.state.delay = 600;
  first.log(1, 1);
  await waitFor(() => expect(second.hours(1)).toBe('1'));
  await settle(850);
  handle.state.delay = 0;
  second.log(2, 2);
  await waitFor(
    () => expect(handle.state.writes.at(-1)).toEqual({ 0: 3, 1: 1, 2: 2 }),
    { timeout: 4000 },
  );
  await settle(300);
  expect(first.status()).toMatch(/^Saved /);
  expect(second.status()).toMatch(/^Saved /);
  expect(handle.state.writes.at(-1)).toEqual({ 0: 3, 1: 1, 2: 2 });
});

test('an older tab does not save its old copy over the shared file', async () => {
  withoutMessages();
  const handle = attach(),
    first = await openTab(),
    second = await openTab();
  first.log(0, 3);
  await waitFor(() => expect(handle.state.writes).toEqual([{ 0: 3 }]), {
    timeout: 3000,
  });
  second.log(1, 2);
  await settle(1200);
  expect(JSON.parse(handle.state.text).projects[0].entries[WEEK]).toEqual({
    0: 3,
  });
  expect(second.toast()).toMatch(/changed in another tab/);
  second.log(1, 2);
  await waitFor(
    () => expect(handle.state.writes.at(-1)).toEqual({ 0: 3, 1: 2 }),
    { timeout: 3000 },
  );
});

test('a file attached in one tab is attached in the other', async () => {
  const first = await openTab(),
    second = await openTab(),
    handle = sharedHandle();
  window.showOpenFilePicker = vi.fn();
  window.showSaveFilePicker = vi.fn(async () => handle);
  fireEvent.click(first.view.getByTitle('Open file controls'));
  await act(async () => {
    fireEvent.click(
      first.view.getByRole('button', { name: /Create new TimeMaster/ }),
    );
  });
  await waitFor(() => expect(second.status()).toMatch(/^Saved /));
  fireEvent.click(second.view.getByRole('button', { name: 'Next week' }));
  await waitFor(() => expect(store.session.weekKey).toBe(NEXT));
  expect(store.session.fileHandle).toBe(handle);
});

// Access to the file has lapsed and another computer has logged 7h on Friday.
// Getting access back in one tab gives it to the other tab too, whose own save
// of the older copy is due 5 seconds after the edit.
const steps = async (ms) => {
  for (const end = Date.now() + ms; Date.now() < end; )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
      // Messages between tabs travel outside the fake clock.
      await new Promise((resolve) => globalThis.setImmediate(resolve));
    });
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fileHours = (handle) =>
  JSON.parse(handle.state.text).projects[0].entries[WEEK] ?? {};
const lapsedTabs = async ({ answer = 'granted', prompt, read }) => {
  withLocks();
  const handle = attach(),
    theirs = workspace();
  theirs.projects[0].entries = { [WEEK]: { 4: 7 } };
  handle.state.text = JSON.stringify(
    backupPayload(theirs.projects, theirs.settings),
  );
  let permission = 'prompt';
  handle.isSameEntry = async (other) => other === handle;
  handle.queryPermission = async () => permission;
  handle.requestPermission = async () => {
    await wait(prompt);
    permission = answer;
    return permission;
  };
  const getFile = handle.getFile;
  handle.getFile = async () => {
    if (permission !== 'granted')
      throw new DOMException('Not allowed.', 'NotAllowedError');
    await wait(read);
    return getFile();
  };
  const first = await openTab(),
    second = await openTab();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  first.log(0, 1);
  await steps(1000);
  fireEvent.click(first.view.getByTitle('Open file controls'));
  const press = (name) =>
    fireEvent.click(first.view.getAllByRole('button', { name }).at(-1));
  return { handle, first, second, press };
};
afterEach(() => vi.useRealTimers());
// When access comes back, in milliseconds after the edit, and how long the file
// then takes to read.
const TIMINGS = [
  [2000, 20],
  [4000, 1500],
  [4900, 20],
  [4900, 300],
  [5000, 20],
  [5100, 20],
  [5100, 800],
  [8000, 20],
];

for (const [at, read] of TIMINGS) {
  test(`access back after ${at} ms, read in ${read} ms: Save now asks before any tab saves`, async () => {
    const { handle, first, second, press } = await lapsedTabs({
      prompt: at - 1000,
      read,
    });
    press('Save now');
    await steps(13000);
    expect(first.container.textContent).toContain(
      'Replace newer changes in the file?',
    );
    expect(second.container.textContent).not.toContain('Replace newer changes');
    expect(fileHours(handle)).toEqual({ 4: 7 });
    expect(handle.state.writes).toEqual([]);
    // Editing in the other tab does not get round the question either.
    second.log(1, 2);
    await steps(7000);
    expect(handle.state.writes).toEqual([]);
    expect(second.status()).toBe('Save needs attention');
    press('Replace the file');
    await steps(3000);
    expect(fileHours(handle)).toEqual({ 0: 1, 1: 2 });
    expect(first.status()).toMatch(/^Saved /);
    expect(second.status()).toMatch(/^Saved /);
  });

  test(`access back after ${at} ms, read in ${read} ms: Refresh shows what the file still holds`, async () => {
    const { handle, first, second, press } = await lapsedTabs({
      prompt: at - 1000,
      read,
    });
    press('Refresh from file');
    press('Refresh and discard');
    await steps(13000);
    expect(handle.state.writes).toEqual([]);
    for (const tab of [first, second]) {
      expect([tab.hours(0), tab.hours(4)]).toEqual(['', '7']);
      expect(tab.status()).toMatch(/^Saved /);
    }
    second.log(1, 2);
    await steps(2000);
    expect(fileHours(handle)).toEqual({ 1: 2, 4: 7 });
  });
}

for (const button of ['Save now', 'Refresh from file'])
  test(`${button}: an access question answered after the app gave up still holds saving back`, async () => {
    const { handle, second, press } = await lapsedTabs({
      prompt: 65000,
      read: 20,
    });
    press(button);
    if (button !== 'Save now') press('Refresh and discard');
    await steps(70000);
    second.log(1, 2);
    await steps(7000);
    expect(handle.state.writes).toEqual([]);
    expect(second.status()).toBe('Save needs attention');
  });
