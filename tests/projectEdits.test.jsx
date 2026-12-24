// Editing and reusing projects in the running app: a save changes only what
// the person changed, and never drops plans or logged time quietly.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';
import { isVisible, monthlyPlan, weeklyPlan } from '../src/lib/utils.js';

vi.mock('../src/lib/idb.js', () => ({
  loadSessionFromIdb: vi.fn(),
  saveSessionToIdb: vi.fn().mockResolvedValue(undefined),
}));
afterEach(cleanup);

const WEEK = '2026-07-13';
const NEXT = '2026-07-20';
const GENERAL = { id: 'general', name: 'General' };
const project = (extra = {}) => ({
  id: 'p',
  name: 'Intranet',
  resourcedHours: 10,
  tasks: [GENERAL],
  entries: {},
  ...extra,
});
const open = async (projects, weekKey = WEEK) => {
  loadSessionFromIdb.mockResolvedValue({
    weekKey,
    data: {
      schemaVersion: 3,
      projects,
      settings: { visibleDays: [0, 1, 2, 3, 4], leaveWeeks: {} },
    },
  });
  render(<App />);
  await screen.findByTitle('Open file controls');
};
const latest = () => saveSessionToIdb.mock.lastCall[0].data.projects;
const step = (name) =>
  fireEvent.click(
    screen.getByRole('button', { name: new RegExp(`^${name}, `) }),
  );
const editProject = () =>
  fireEvent.click(
    within(screen.getByRole('table')).getByRole('button', { name: 'Intranet' }),
  );
const type = (label, value) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
// Presses the dialog's own finish button (an empty week has one too).
const finish = (name) =>
  fireEvent.click(
    within(document.querySelector('.cfg-form')).getByRole('button', { name }),
  );
const reuse = (name) => {
  fireEvent.click(screen.getByRole('button', { name: 'New project' }));
  fireEvent.click(screen.getByRole('radio', { name: /Reuse an existing/ }));
  fireEvent.click(screen.getByRole('radio', { name: new RegExp(name) }));
};

test('changing only the client keeps the plans set for other weeks', async () => {
  await open([project({ weeklyOverrides: { [NEXT]: 4 } })]);
  editProject();
  type('Client', 'Contoso');
  step('Check');
  const review = within(document.querySelector('.cfg-review'));
  expect(review.getByText('Hours').nextSibling.textContent).toBe('10h a week');
  finish('Save changes');
  const [saved] = latest();
  expect(saved.client).toBe('Contoso');
  expect(weeklyPlan(saved, WEEK)).toBe(10);
  expect(weeklyPlan(saved, NEXT)).toBe(4);
});

test('changing only the monthly or only the weekly hours keeps the other plans', async () => {
  const planned = project({
    monthlyResourcedHours: 40,
    weeklyOverrides: { [NEXT]: 4 },
    monthlyOverrides: { [NEXT]: 20 },
  });
  await open([planned]);
  editProject();
  step('Hours');
  type('Monthly hours', '30');
  step('Check');
  const review = within(document.querySelector('.cfg-review'));
  expect(review.getByText('Hours').nextSibling.textContent).toBe('10h a week');
  finish('Save changes');
  expect(weeklyPlan(latest()[0], WEEK)).toBe(10);
  expect(weeklyPlan(latest()[0], NEXT)).toBe(4);
  expect(monthlyPlan(latest()[0], NEXT)).toBe(30);
  cleanup();
  await open([planned]);
  editProject();
  step('Hours');
  type('Hours a week', '12');
  step('Check');
  finish('Save changes');
  expect(weeklyPlan(latest()[0], NEXT)).toBe(12);
  expect(monthlyPlan(latest()[0], WEEK)).toBe(40);
  expect(monthlyPlan(latest()[0], NEXT)).toBe(20);
});

test('choosing Entire project still makes every week the same', async () => {
  await open([project({ weeklyOverrides: { [NEXT]: 4 } })]);
  editProject();
  step('Hours');
  fireEvent.click(screen.getByRole('radio', { name: 'Entire project' }));
  step('Check');
  finish('Save changes');
  expect(weeklyPlan(latest()[0], NEXT)).toBe(10);
});

test('editing a one-time project in its short last week keeps the full weeks', async () => {
  const oneTime = project({
    projectType: 'one-time',
    resourcedHours: null,
    durationWeeks: 1,
    durationDays: 2,
    remainderLimit: 5,
    weeklyOverrides: { [WEEK]: 20, [NEXT]: 5 },
    visibleOnwardsFrom: WEEK,
    hiddenOnwardsFrom: '2026-07-27',
  });
  await open([oneTime], NEXT);
  editProject();
  type('Client', 'Contoso');
  step('Hours');
  // The editor shows the full-week hours, not this short week's.
  expect(screen.getByLabelText('Hours a week').value).toBe('20');
  expect(screen.getByLabelText('Hours for the last 2 days').value).toBe('5');
  step('Check');
  finish('Save changes');
  expect(latest()[0].weeklyOverrides).toEqual({ [WEEK]: 20, [NEXT]: 5 });
  // Changing only the last part week leaves the full weeks alone too.
  editProject();
  step('Hours');
  type('Hours for the last 2 days', '8');
  step('Check');
  finish('Save changes');
  expect(latest()[0].weeklyOverrides).toEqual({ [WEEK]: 20, [NEXT]: 8 });
});

test('a finished one-time project reused for a week hides again after it', async () => {
  await open([
    project({
      projectType: 'one-time',
      resourcedHours: null,
      durationWeeks: 2,
      durationDays: 0,
      weeklyOverrides: { '2026-06-01': 6, '2026-06-08': 6 },
      visibleOnwardsFrom: '2026-06-01',
      hiddenOnwardsFrom: '2026-06-15',
    }),
  ]);
  reuse('Intranet');
  step('Type');
  fireEvent.click(screen.getByRole('radio', { name: '1 week' }));
  step('Hours');
  fireEvent.click(screen.getByRole('radio', { name: /Set hours/ }));
  type('Hours a week', '20');
  for (const name of ['Phases', 'Budget', 'Costings', 'Check']) step(name);
  finish('Create project');
  const [saved] = latest();
  expect(weeklyPlan(saved, WEEK)).toBe(20);
  expect(isVisible(saved, WEEK)).toBe(true);
  expect(isVisible(saved, NEXT)).toBe(false);
  expect(isVisible(saved, '2026-08-24')).toBe(false);
});

test('unticking a phase with logged time asks first when reusing a project', async () => {
  await open([
    project({
      tasks: [GENERAL, { id: 'd', name: 'Discovery' }],
      taskEntries: { d: { '2026-06-01': { 0: 3 } } },
      hiddenOnwardsFrom: '2026-06-15',
    }),
  ]);
  reuse('Intranet');
  step('Phases');
  const phase = () => screen.getByRole('checkbox', { name: /Discovery/ });
  expect(phase().textContent).toContain('3h logged');
  fireEvent.click(phase());
  expect(screen.getByRole('note').textContent).toMatch(
    /Removing Discovery also removes its 3h of logged time/,
  );
  expect(phase().getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
  for (const name of ['Type', 'Hours', 'Budget', 'Costings', 'Check'])
    step(name);
  finish('Create project');
  expect(latest()[0].taskEntries).toEqual({ d: { '2026-06-01': { 0: 3 } } });
  expect(isVisible(latest()[0], '2026-06-01')).toBe(true);
});

test('leaving an untouched hours box on a phone changes nothing', async () => {
  const value = 4 / 3;
  await open([
    project({ entries: { [WEEK]: { 0: value } } }),
    project({
      id: 'q',
      name: 'Rollout',
      tasks: [GENERAL, { id: 'd', name: 'Discovery' }],
      taskEntries: { d: { [WEEK]: { 0: value } } },
    }),
  ]);
  const leave = async (name) => {
    const box = document
      .querySelector('.mobile-cards, .mobile-days')
      .querySelector(`input[aria-label="${name}"]`);
    expect(box.value).toMatch(/^(1\.33)?$/);
    fireEvent.focus(box);
    fireEvent.blur(box);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Undo' }).disabled).toBe(true);
  };
  await leave('Intranet, General, Monday');
  await leave('Intranet, General, Tuesday');
  await leave('Rollout, Discovery, Monday');
  fireEvent.click(screen.getByRole('button', { name: 'By day' }));
  fireEvent.click(screen.getByRole('button', { name: /^Mon / }));
  await leave('Monday, Intranet, General');
  await leave('Monday, Rollout, Discovery');
  expect(latest()[0].entries[WEEK][0]).toBe(value);
  expect(latest()[1].taskEntries.d[WEEK][0]).toBe(value);
});
