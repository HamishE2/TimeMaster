// Limits, finished projects and Fill remaining in the running app.
import {
  act,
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
// A real click: pressing the mouse moves focus first (which is what blurs a
// field), unless the page prevents it, and only then does the click land.
const FOCUSABLE = 'button, input, textarea, select';
const click = (element) => {
  if (fireEvent.mouseDown(element)) {
    const target = element.closest(FOCUSABLE);
    if (target) act(() => target.focus());
    else act(() => document.activeElement.blur());
  }
  fireEvent.mouseUp(element);
  fireEvent.click(element);
};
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
    await open([
      project({
        ...capped,
        resourcedHours: null,
        weeklyOverrides: { [NEXT]: 4 },
      }),
    ]);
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
    expect(weeklyPlan(latest()[0], NEXT)).toBe(4);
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

describe('choosing Set hours without giving any', () => {
  const blocked = (name) => {
    step('Check');
    finish(name);
    // Still open and pointing at Hours, with nothing saved as Unlimited.
    screen.getByRole('button', { name: 'Hours, needs fixing' });
    step('Hours');
    expect(
      screen
        .getByRole('radio', { name: /^Set hours/ })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/Hours must be/);
    type('Hours a week', '12');
    step('Check');
    finish(name);
    expect(latest()[0].resourcedHours).toBe(12);
  };

  test('does not save an edited project until hours are typed', async () => {
    await open([project({ resourcedHours: null })]);
    editProject();
    step('Hours');
    click(screen.getByRole('radio', { name: /^Set hours/ }));
    click(screen.getByRole('heading', { name: /How many hours/ }));
    blocked('Save changes');
  });

  test('does not create a new project until hours are typed', async () => {
    await open([]);
    press('New project');
    type('Project name', 'Rollout');
    step('Type');
    step('Hours');
    click(screen.getByRole('radio', { name: /^Unlimited/ }));
    click(screen.getByRole('radio', { name: /^Set hours/ }));
    for (const name of ['Phases', 'Budget', 'Costings']) step(name);
    blocked('Create project');
  });
});

describe('choosing Unlimited, then Set hours again', () => {
  const save = (name) => {
    step('Check');
    finish(name);
  };

  test('leaves a week’s own hours on that week', async () => {
    await open([project({ weeklyOverrides: { [WEEK]: 4, [NEXT]: 6 } })]);
    editProject();
    step('Hours');
    pick(/^Unlimited/);
    pick(/^Unlimited/);
    pick(/^Set hours/);
    expect(
      screen
        .getByRole('radio', { name: 'This week only' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    type('Hours a week', '5');
    save('Save changes');
    const [saved] = latest();
    expect(weeklyPlan(saved, WEEK)).toBe(5);
    expect(weeklyPlan(saved, NEXT)).toBe(6);
    expect(weeklyPlan(saved, '2026-07-27')).toBe(10);
  });

  test('changes nothing when the hours are left as they were', async () => {
    await open([project({ weeklyOverrides: { [WEEK]: 4, [NEXT]: 6 } })]);
    editProject();
    step('Hours');
    pick(/^Unlimited/);
    pick(/^Set hours/);
    save('Save changes');
    expect(latest()[0].resourcedHours).toBe(10);
    expect(latest()[0].weeklyOverrides).toEqual({ [WEEK]: 4, [NEXT]: 6 });
  });

  test('keeps the weeks picked for a new project', async () => {
    await open([]);
    press('New project');
    type('Project name', 'Rollout');
    step('Type');
    step('Hours');
    type('Hours a week', '8');
    pick('This week only');
    pick(/^Unlimited/);
    pick(/^Set hours/);
    for (const name of ['Phases', 'Budget', 'Costings']) step(name);
    save('Create project');
    expect(isVisible(latest()[0], WEEK)).toBe(true);
    expect(isVisible(latest()[0], NEXT)).toBe(false);
  });

  test('keeps weeks picked while a new project was Unlimited', async () => {
    await open([]);
    press('New project');
    type('Project name', 'Rollout');
    step('Type');
    step('Hours');
    pick(/^Unlimited/);
    pick('Next week onwards');
    pick(/^Set hours/);
    type('Hours a week', '8');
    for (const name of ['Phases', 'Budget', 'Costings']) step(name);
    save('Create project');
    expect(isVisible(latest()[0], WEEK)).toBe(false);
    expect(isVisible(latest()[0], NEXT)).toBe(true);
  });
});

describe('the Unlimited box in Manage projects', () => {
  const box = () => screen.getByRole('checkbox', { name: 'Unlimited' });
  const hours = () => screen.getByLabelText('Hours / week');

  test('unticks and takes a weekly limit', async () => {
    await open([project({ resourcedHours: null })]);
    openManage();
    fireEvent.click(box());
    expect(box().checked).toBe(false);
    expect(hours().disabled).toBe(false);
    fireEvent.change(hours(), { target: { value: '12' } });
    fireEvent.blur(hours());
    expect(latest()[0].resourcedHours).toBe(12);
    expect(box().checked).toBe(false);
    fireEvent.click(box());
    expect(latest()[0].resourcedHours).toBe(null);
    expect(box().checked).toBe(true);
  });

  test('takes the monthly limit off when ticked, not when renaming', async () => {
    const entries = { [WEEK]: { 0: 8, 1: 8, 2: 8 } };
    await open([
      project({ monthlyResourcedHours: 20, entries }),
      project({
        id: 'q',
        name: 'Rollout',
        resourcedHours: null,
        monthlyResourcedHours: 20,
        entries,
      }),
    ]);
    openManage();
    const status = (index) => projectMetrics(latest()[index], WEEK).status;
    const boxes = screen.getAllByRole('checkbox', { name: 'Unlimited' });
    fireEvent.click(boxes[0]);
    expect(status(0)).toBe('unlimited');
    // An earlier save left this one's limit hidden. Renaming leaves it alone;
    // choosing Unlimited again takes it off.
    const name = screen.getAllByLabelText('Project name')[1];
    fireEvent.change(name, { target: { value: 'Rollout 2' } });
    fireEvent.blur(name);
    expect(latest()[1].name).toBe('Rollout 2');
    expect(latest()[1].monthlyResourcedHours).toBe(20);
    fireEvent.click(boxes[1]);
    fireEvent.click(boxes[1]);
    expect(status(1)).toBe('unlimited');
  });

  test('shows what is saved after clicking away without giving hours', async () => {
    await open([project({ resourcedHours: null })]);
    openManage();
    click(box());
    expect(box().checked).toBe(false);
    // The hours box is ready to type in.
    expect(document.activeElement).toBe(hours());
    click(screen.getByRole('heading', { name: 'Manage projects' }));
    expect(latest()[0].resourcedHours).toBe(null);
    expect(box().checked).toBe(true);
    expect(hours().disabled).toBe(true);

    // The same when the next click is on another field or the box itself.
    click(box());
    click(screen.getByLabelText('Project name'));
    expect(box().checked).toBe(true);
    // From the name field, where leaving it saves the row as well.
    click(box());
    expect(box().checked).toBe(false);
    expect(document.activeElement).toBe(hours());
    click(box());
    expect(box().checked).toBe(true);
    expect(latest()[0].resourcedHours).toBe(null);

    // A name that is refused puts the whole row back.
    const name = screen.getByLabelText('Project name');
    click(name);
    fireEvent.change(name, { target: { value: '' } });
    click(box());
    expect(box().checked).toBe(true);
    click(name);
    fireEvent.change(name, { target: { value: 'Rollout' } });
    click(screen.getByRole('heading', { name: 'Manage projects' }));
    expect(latest()[0].name).toBe('Rollout');
    expect(box().checked).toBe(true);

    click(box());
    fireEvent.change(hours(), { target: { value: '12' } });
    click(screen.getByRole('heading', { name: 'Manage projects' }));
    expect(latest()[0].resourcedHours).toBe(12);
    expect(box().checked).toBe(false);
  });

  test('ticks itself again when no hours are given', async () => {
    await open([project({ resourcedHours: null })]);
    openManage();
    fireEvent.click(box());
    // Pressing the box must not leave the hours box first, or the box would
    // tick itself just before the click and be unticked again by it.
    expect(fireEvent.mouseDown(box())).toBe(false);
    fireEvent.blur(hours());
    expect(box().checked).toBe(true);
    expect(latest()[0].resourcedHours).toBe(null);
  });
});

test('the split box opens ready to save on 1:20', async () => {
  await open([
    project({
      activities: [
        { id: 'a', name: 'User guide', amount: 1000 },
        { id: 'b', name: 'Workshop', amount: 1000 },
      ],
      entries: { [WEEK]: { 0: 4 / 3 } },
      activityTags: { general: { [WEEK]: { 0: 'a' } } },
    }),
  ]);
  fireEvent.focus(table().getByRole('textbox', { name: /General, Monday/ }));
  press(/^Costing/);
  fireEvent.click(screen.getByRole('option', { name: /Split across/ }));
  expect(screen.getByLabelText('Row 1 hours').value).toBe('1.33');
  expect(screen.getByRole('button', { name: 'Save split' }).disabled).toBe(
    false,
  );
});

describe('finished one-time projects', () => {
  const oneTime = (extra) =>
    project({
      projectType: 'one-time',
      resourcedHours: null,
      durationWeeks: 4,
      durationDays: 0,
      weeklyOverrides: {
        '2026-06-29': 6,
        '2026-07-06': 6,
        [WEEK]: 6,
        [NEXT]: 6,
      },
      visibleOnwardsFrom: '2026-06-29',
      ...extra,
    });

  test('editing one that was removed early does not bring it back', async () => {
    await open([oneTime({ hiddenOnwardsFrom: WEEK })]);
    openManage();
    press('Edit details');
    type('Client', 'Contoso');
    step('Check');
    finish('Save changes');
    const [saved] = latest();
    expect(saved.client).toBe('Contoso');
    expect(isVisible(saved, '2026-07-06')).toBe(true);
    expect(isVisible(saved, WEEK)).toBe(false);
    expect(isVisible(saved, NEXT)).toBe(false);
  });

  test('adding a line shows one on that week and no other', async () => {
    await open([oneTime({ hiddenOnwardsFrom: '2026-07-27' })], '2026-08-17');
    press('Add line');
    step('Phase');
    pick(/^General/);
    finish('Add line');
    const [saved] = latest();
    const shown = ['2026-07-20', '2026-07-27', '2026-08-10', '2026-08-17'];
    expect(shown.map((week) => isVisible(saved, week))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(isVisible(saved, '2026-08-24')).toBe(false);
    expect(weeklyPlan(saved, NEXT)).toBe(6);
  });
});

test('a closed project that is reused takes lines from its own row', async () => {
  await open([
    project({
      status: 'closed',
      tasks: [GENERAL, { id: 'd', name: 'Discovery' }],
      hiddenOnwardsFrom: '2026-06-15',
    }),
  ]);
  press('New project');
  pick(/Reuse an existing/);
  pick(/Intranet/);
  for (const name of ['Type', 'Hours', 'Phases', 'Budget', 'Costings', 'Check'])
    step(name);
  finish('Create project');
  expect(latest()[0].status).toBe('active');
  fireEvent.click(table().getByRole('button', { name: 'add a task line' }));
  pick(/^Discovery/);
  finish('Add line');
  expect(latest()[0].taskRows[WEEK]).toEqual(['d']);
});

describe('Fill remaining', () => {
  const development = (extra) =>
    project({
      id: 'pd',
      name: 'Professional Development',
      resourcedHours: null,
      ...extra,
    });
  const button = () => screen.getByRole('button', { name: 'Fill remaining' });
  const FULL = { 0: 7.6, 1: 7.6, 2: 7.6, 3: 7.6, 4: 7.6 };
  const boxes = (line) =>
    table().getAllByRole('textbox', {
      name: new RegExp(`^Professional Development, ${line}, `),
    });

  test('brings a hidden project back for the week and fills it once', async () => {
    await open([
      project(),
      development({ hiddenWeeks: [WEEK, NEXT], entries: { [WEEK]: { 0: 2 } } }),
    ]);
    fireEvent.click(button());
    const saved = latest()[1];
    expect(saved.entries[WEEK]).toEqual(FULL);
    expect(isVisible(saved, WEEK)).toBe(true);
    expect(isVisible(saved, NEXT)).toBe(false);
    expect(boxes('General')).toHaveLength(5);
    expect(button().disabled).toBe(true);
    press('Undo');
    expect(latest()[1].entries[WEEK]).toEqual({ 0: 2 });
    expect(isVisible(latest()[1], WEEK)).toBe(false);
  });

  test('fills the only phase, where the hours have a box', async () => {
    await open([
      development({
        tasks: [GENERAL, { id: 'c', name: 'Courses' }],
        taskEntries: { c: { [WEEK]: { 0: 2 } } },
      }),
    ]);
    fireEvent.click(button());
    const [saved] = latest();
    expect(saved.taskEntries.c[WEEK]).toEqual(FULL);
    expect(saved.entries[WEEK]).toBe(undefined);
    expect(boxes('Courses')).toHaveLength(5);
  });

  test('asks which phase when more than one could take the hours', async () => {
    const phases = [
      { id: 'c', name: 'Courses' },
      { id: 'r', name: 'Reading' },
    ];
    await open([development({ tasks: [GENERAL, ...phases] })]);
    fireEvent.click(button());
    expect(screen.getByRole('status').textContent).toMatch(/has phases/);
    expect(latest()[0].entries).toEqual({});
    expect(latest()[0].taskEntries).toEqual({});
    cleanup();
    // One of them on the week's sheet settles it.
    await open([
      development({
        tasks: [GENERAL, ...phases],
        taskRows: { [WEEK]: ['r'] },
      }),
    ]);
    fireEvent.click(button());
    expect(latest()[0].taskEntries).toEqual({ r: { [WEEK]: FULL } });
  });
});
