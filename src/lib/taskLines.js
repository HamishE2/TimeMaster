import { isGeneralTask, phasesOf } from './tasks.js';

export function taskEntrySources(project) {
  const validIds = new Set(
    (project.tasks || [])
      .filter(
        (task) =>
          !isGeneralTask(
            typeof task.name === 'string'
              ? task
              : { id: task.id, name: String(task.name || '') },
          ),
      )
      .map((task) => task.id),
  );
  return Object.entries(project.taskEntries || {})
    .filter(([taskId]) => validIds.has(taskId))
    .map(([, entries]) => entries);
}

export const taskHoursForDay = (project, week, day) =>
  taskEntrySources(project).reduce(
    (sum, entries) => sum + Number(entries?.[week]?.[day] || 0),
    0,
  );

// Task lines on the week, in the project's phase order (user-arrangeable).
export const taskLinesFor = (project, week) =>
  phasesOf(project).filter(
    (task) =>
      (project.taskRows?.[week] || []).includes(task.id) ||
      Object.values(project.taskEntries?.[task.id]?.[week] || {}).some(
        (value) => Number(value) > 0,
      ),
  );

// The phase that hours for the whole project go to: the only one on the week,
// or the project's only one. null when the person has to say which.
export const onlyPhaseFor = (project, week) => {
  const lines = taskLinesFor(project, week),
    phases = phasesOf(project);
  return lines.length === 1 ? lines[0] : phases.length === 1 ? phases[0] : null;
};

export const addablePhasesFor = (project, week) => {
  const onSheet = new Set(taskLinesFor(project, week).map((task) => task.id));
  return phasesOf(project)
    .filter((task) => !onSheet.has(task.id))
    .sort((a, b) => a.name.localeCompare(b.name));
};
