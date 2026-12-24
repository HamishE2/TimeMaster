// Entry popover behaviour in the running app: Esc cancels everything done in
// the card, and Fill tops up the whole day even when the timesheet is filtered.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';
import { weekKeyFor } from '../src/lib/utils.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));
afterEach(cleanup);

const week = weekKeyFor(new Date());
const session = () => ({
  weekKey: week,
  data: {
    schemaVersion: 3,
    projects: [
      { id: 'a', name: 'Audit', resourcedHours: 8, entries: { [week]: { 0: 2 } } },
      { id: 'b', name: 'Build', resourcedHours: 8, entries: { [week]: { 0: 5 } } },
    ],
    settings: { visibleDays: [0, 1], capacityByDay: [7.6, 7.6], leaveWeeks: {} },
  },
});
const latest = () => saveSessionToIdb.mock.lastCall[0].data;
const cellFor = async (name) =>
  within(await screen.findByRole('table')).getByRole('textbox', { name });

test('Esc in the cell discards a note typed in the card', async () => {
  loadSessionFromIdb.mockResolvedValue(session());
  render(<App />);
  const cell = await cellFor('Audit, General, Monday');
  fireEvent.focus(cell);
  const note = await screen.findByRole('textbox', { name: 'Entry note' });
  fireEvent.change(note, { target: { value: 'draft I meant to cancel' } });
  fireEvent.keyDown(cell, { key: 'Escape' });
  await act(async () => {});
  expect(document.querySelector('.entry-popover')).toBeNull();
  expect(latest().projects[0].notes?.general).toBeUndefined();
});

test('Fill tops up the whole day, not only the projects a search shows', async () => {
  loadSessionFromIdb.mockResolvedValue(session());
  render(<App />);
  await screen.findByRole('table');
  fireEvent.change(screen.getByPlaceholderText('Find a project'), {
    target: { value: 'Audit' },
  });
  fireEvent.focus(await cellFor('Audit, General, Monday'));
  // 7.6 − (2 + 5) = 0.6h left on Monday across both projects.
  const fill = document.querySelector('.fill-pick');
  expect(fill.textContent).toBe('Fill +0.6');
  fireEvent.click(fill);
  await act(async () => {});
  const [audit, build] = latest().projects;
  expect(audit.entries[week][0] + build.entries[week][0]).toBeCloseTo(7.6, 9);
});

test('an entry on a costing that is over shows the Money card’s overage and still saves', async () => {
  const data = session().data;
  data.settings.hourlyRate = 100;
  data.projects[0] = {
    ...data.projects[0],
    budget: 10000,
    activities: [{ id: 'qrg', name: 'QRGs', amount: 500 }],
    entries: { [week]: { 0: 2, 1: 4 } },
    activityTags: { general: { [week]: { 0: 'qrg', 1: 'qrg' } } },
  };
  loadSessionFromIdb.mockResolvedValue({ weekKey: week, data });
  render(<App />);
  // 6h at $100 = $600 against a $500 costing: $100 over, the same as the card.
  fireEvent.focus(await cellFor('Audit, General, Monday'));
  const card = document.querySelector('.entry-popover');
  expect(card.querySelector('.costing-over').textContent).toBe(
    '$100 over this costing',
  );
  // It never blocks saving.
  const note = within(card).getByRole('textbox', { name: 'Entry note' });
  fireEvent.change(note, { target: { value: 'QRG edits' } });
  fireEvent.keyDown(note, { key: 'Enter' });
  await act(async () => {});
  expect(latest().projects[0].notes.general[week][0]).toBe('QRG edits');
});

// Opens Monday's card on an entry with a note and a manual costing pick, then
// clears the hours (which drops both from the entry).
const clearNotedHours = async () => {
  const data = session().data;
  data.projects[0] = {
    ...data.projects[0],
    activities: [{ id: 'qrg', name: 'QRGs', amount: 500 }],
    notes: { general: { [week]: { 0: 'Kick-off' } } },
    activityTags: { general: { [week]: { 0: 'qrg' } } },
  };
  loadSessionFromIdb.mockResolvedValue({ weekKey: week, data });
  render(<App />);
  const cell = await cellFor('Audit, General, Monday');
  fireEvent.focus(cell);
  fireEvent.blur(cell, { target: { value: '' } });
  await act(async () => {});
  expect(latest().projects[0].notes.general).toBeUndefined();
};
const quickPick = (label) =>
  fireEvent.click(
    [...document.querySelectorAll('.entry-popover-picks button')].find(
      (button) => button.textContent === label,
    ),
  );

test('clearing the hours and picking new ones keeps the note and its costing', async () => {
  await clearNotedHours();
  expect(screen.getByRole('textbox', { name: 'Entry note' }).value).toBe(
    'Kick-off',
  );
  quickPick('4');
  await act(async () => {});
  fireEvent.keyDown(await cellFor('Audit, General, Monday'), { key: 'Enter' });
  await act(async () => {});
  const [audit] = latest().projects;
  expect(audit.entries[week][0]).toBe(4);
  expect(audit.notes.general[week][0]).toBe('Kick-off');
  expect(audit.activityTags.general[week][0]).toBe('qrg');
});

test('hours typed back while the card is open keep the note after Tab', async () => {
  await clearNotedHours();
  const cell = await cellFor('Audit, General, Monday');
  act(() => cell.focus());
  cell.value = '3';
  fireEvent.keyDown(cell, { key: 'Tab' });
  await act(async () => {});
  const [audit] = latest().projects;
  expect(audit.entries[week][0]).toBe(3);
  expect(audit.notes.general[week][0]).toBe('Kick-off');
});

test('hours left cleared still take the note with them', async () => {
  await clearNotedHours();
  fireEvent.pointerDown(document.body);
  await act(async () => {});
  expect(document.querySelector('.entry-popover')).toBeNull();
  const [audit] = latest().projects;
  expect(audit.entries[week]).toBeUndefined();
  expect(audit.notes.general).toBeUndefined();
  expect(audit.activityTags.general).toBeUndefined();
});

test('a note emptied after the hours were cleared stays deleted', async () => {
  await clearNotedHours();
  fireEvent.change(screen.getByRole('textbox', { name: 'Entry note' }), {
    target: { value: '' },
  });
  quickPick('4');
  await act(async () => {});
  fireEvent.keyDown(await cellFor('Audit, General, Monday'), { key: 'Enter' });
  await act(async () => {});
  const [audit] = latest().projects;
  expect(audit.entries[week][0]).toBe(4);
  expect(audit.notes?.general).toBeUndefined();
  expect(audit.activityTags?.general).toBeUndefined();
});
