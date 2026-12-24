// Limits, finished projects and Fill remaining in the running app.
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import App from '../src/App.jsx';
import { loadSessionFromIdb, saveSessionToIdb } from '../src/lib/idb.js';
import { isVisible, projectMetrics, weeklyPlan } from '../src/lib/utils.js';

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
const table = () => within(screen.getByRole('table'));
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const pick = (name) => fireEvent.click(screen.getByRole('radio', { name }));
const step = (name) => press(new RegExp(`^${name}, `));
const type = (label, value) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
// Presses the dialog's own finish button (an empty week has one too).
const finish = (name) =>
  fireEvent.click(
    within(document.querySelector('.cfg-form')).getByRole('button', { name }),
  );
const editProject = () =>
  fireEvent.click(table().getByRole('button', { name: 'Intranet' }));
const openManage = () =>
  fireEvent.click(screen.getAllByRole('button', { name: 'Projects' })[0]);

describe('choosing Unlimited', () => {
  const capped = {
    monthlyResourcedHours: 20,
    entries: { [WEEK]: { 0: 8, 1: 8, 2: 8 } },
  };

  test('takes the monthly limit off with the weekly one', async () => {
    await open([project(capped)]);
    editProject();
    step('Hours');
    pick(/^Unlimited/);
    step('Check');
    finish('Save changes');
    const [saved] = latest();
    expect(saved.monthlyResourcedHours).toBe(null);
    expect(projectMetrics(saved, WEEK).status).toBe('unlimited');
  });

  test('clears a monthly limit an earlier save left hidden', async () => {
    await open([project({ ...capped, resourcedHours: null })]);
    editProject();
    type('Client', 'Contoso');
    step('Check');
    finish('Save changes');
    // An edit elsewhere changes no limit.
    expect(latest()[0].monthlyResourcedHours).toBe(20);
    editProject();
    step('Hours');
    pick(/^Unlimited/);
    step('Check');
    finish('Save changes');
    expect(projectMetrics(latest()[0], WEEK).status).toBe('unlimited');
  });

  test('keeps the typed monthly hours if the choice is changed back', async () => {
    await open([project(capped)]);
    editProject();
    step('Hours');
    pick(/^Unlimited/);
    pick(/^Set hours/);
    expect(screen.getByLabelText('Monthly hours').value).toBe('20');
    step('Check');
    finish('Save changes');
    expect(latest()[0].monthlyResourcedHours).toBe(20);
  });
});
