// Typing hours across a row whose usage group or filter match changes as it is
// saved: the row stays put, so the next box keeps focus and what is typed.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));
beforeEach(() => localStorage.clear());
afterEach(cleanup);

const WEEK = '2026-07-13';
const open = async () => {
  loadSessionFromIdb.mockResolvedValue({
    weekKey: WEEK,
    data: {
      schemaVersion: 3,
      projects: [
        { id: 'a', name: 'Audit', resourcedHours: 3, entries: {} },
        { id: 'b', name: 'Build', resourcedHours: 8, entries: {} },
      ],
      settings: { visibleDays: [0, 1, 2], leaveWeeks: {} },
    },
  });
  render(<App />);
  return screen.findByRole('table');
};
const box = (name) =>
  within(screen.getByRole('table')).getByRole('textbox', { name });
const typeThenTab = async (value) => {
  const field = document.activeElement;
  expect(field.dataset.entry).toBeTruthy();
  field.value = value;
  fireEvent.keyDown(field, { key: 'Tab' });
  await act(async () => {});
};
const entries = () =>
  saveSessionToIdb.mock.lastCall[0].data.projects[0].entries[WEEK];
const groups = (table) =>
  [...table.querySelectorAll('.timesheet-group-row th')].map(
    (th) => th.firstChild.textContent,
  );
const leaveTable = async () => {
  await act(async () => screen.getByPlaceholderText('Find a project').focus());
};

test('hours typed quickly all land when the row changes usage group', async () => {
  const table = await open();
  fireEvent.change(screen.getByLabelText('Categorise timesheet'), {
    target: { value: 'usage' },
  });
  expect(groups(table)).toEqual(['Allowance left']);
  await act(async () => box('Audit, General, Monday').focus());
  await typeThenTab('3');
  await typeThenTab('2');
  await typeThenTab('1');
  expect(entries()).toEqual({ 0: 3, 1: 2, 2: 1 });
  expect(document.activeElement).toBe(box('Build, General, Monday'));
  // The rows regroup once the typing is over.
  expect(groups(table)).toEqual(['Allowance left']);
  await leaveTable();
  expect(groups(table)).toEqual(['Over allocation', 'Allowance left']);
});

test('hours typed quickly all land when the row leaves the filter', async () => {
  await open();
  fireEvent.change(screen.getByLabelText('Filter projects'), {
    target: { value: 'unlogged' },
  });
  await act(async () => box('Audit, General, Monday').focus());
  await typeThenTab('3');
  await typeThenTab('2');
  expect(entries()).toEqual({ 0: 3, 1: 2 });
  expect(screen.getByText('2 of 2 projects')).toBeTruthy();
  await leaveTable();
  expect(screen.getByText('1 of 2 projects')).toBeTruthy();
  expect(
    within(screen.getByRole('table')).queryByRole('textbox', {
      name: 'Audit, General, Monday',
    }),
  ).toBeNull();
});

test('a row shown only for its hours stays while they are typed again', async () => {
  loadSessionFromIdb.mockResolvedValue({
    weekKey: WEEK,
    data: {
      schemaVersion: 3,
      projects: [
        {
          id: 'a',
          name: 'Audit',
          entries: { [WEEK]: { 0: 2 } },
          visibleOnwardsFrom: '2026-07-20',
        },
      ],
      settings: { visibleDays: [0, 1, 2], leaveWeeks: {} },
    },
  });
  render(<App />);
  await screen.findByRole('table');
  await act(async () => box('Audit, General, Monday').focus());
  await typeThenTab('');
  await typeThenTab('5');
  expect(entries()).toEqual({ 1: 5 });
  await leaveTable();
  expect(box('Audit, General, Tuesday').value).toBe('5');
});
