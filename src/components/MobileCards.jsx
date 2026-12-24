import {
  DAY_NAMES,
  DAY_SHORT,
  EPSILON,
  fmt,
  hoursTextChanged,
} from '../lib/utils.js';
import { categoriseProjects } from '../lib/projectGrouping.js';
import { hasPhases } from '../lib/tasks.js';
import { projectSummary } from '../lib/projectSummary.js';
import FrontloadButton from './FrontloadButton.jsx';
import FrontloadWarning from './FrontloadWarning.jsx';
import { taskLinesFor } from '../lib/taskLines.js';

export default function MobileCards({
  projects,
  category,
  // Set while hours are being typed, so rows stay put.
  heldGroups = null,
  week,
  days,
  leave,
  leaveWeeks,
  onEntry,
  onTaskEntry,
  onAddLine,
  onRemoveTaskLine,
  onEdit,
  onFrontload,
}) {
  const groups =
    heldGroups || categoriseProjects(projects, category, week, leaveWeeks);
  return (
    <div className="mobile-cards">
      {groups.map((group) => (
        <section className="mobile-category" key={group.key}>
          {category !== 'none' && (
            <h3>
              {group.label}
              <span>{group.projects.length}</span>
            </h3>
          )}
          {group.projects.map((p) => {
            const {
              metrics: m,
              status,
              statusLabel,
              remainingLabel,
              sourceNote,
              sourceNoteTitle,
            } = projectSummary(p, week, leaveWeeks);
            const taskLines = taskLinesFor(p, week),
              hasTasks = hasPhases(p);
            return (
              <article key={p.id}>
                {p.client && category !== 'client' && (
                  <div className="project-client">{p.client}</div>
                )}
                <header>
                  <div className="mobile-project-title">
                    <button onClick={() => onEdit(p)}>{p.name}</button>
                    <FrontloadWarning metrics={m} />
                    <FrontloadButton
                      project={p}
                      week={week}
                      onOpen={() => onFrontload(p)}
                    />
                  </div>
                  <span className={m.status}>{remainingLabel}</span>
                </header>
                {m.weeklyAllowance != null && (
                  <section
                    className={`phone-meter ${m.logged > m.weeklyAllowance + EPSILON ? 'over' : ''}`}
                  >
                    <small>
                      <span>Weekly</span>
                      <b>
                        {fmt(m.logged)} / {fmt(m.weeklyAllowance)}h
                      </b>
                    </small>
                    <meter
                      aria-label="Weekly allocation used"
                      min={0}
                      max={Math.max(m.logged, m.weeklyAllowance, 0.01)}
                      value={m.logged}
                    />
                  </section>
                )}
                {(status !== 'active' || p.isBillable === false) && (
                  <div className="mobile-project-meta">
                    {status !== 'active' && (
                      <span className={`project-status-badge status-${status}`}>
                        {statusLabel}
                      </span>
                    )}
                    {p.isBillable === false && (
                      <span className="billability-badge">Non-billable</span>
                    )}
                  </div>
                )}
                {!hasTasks && (
                  <div>
                    {days.map((d) => (
                      <label key={d}>
                        {DAY_SHORT[d]}
                        <input
                          aria-label={`${p.name}, General, ${DAY_NAMES[d]}`}
                          disabled={leave.includes(d)}
                          key={`${p.id}-mobile-${week}-${d}-${p.entries?.[week]?.[d] ?? ''}`}
                          defaultValue={
                            p.entries?.[week]?.[d] == null
                              ? ''
                              : fmt(p.entries[week][d])
                          }
                          onBlur={(e) => {
                            const text = e.target.value;
                            if (hoursTextChanged(text, p.entries?.[week]?.[d]))
                              onEntry(p.id, week, d, text);
                          }}
                          placeholder={leave.includes(d) ? 'Leave' : '—'}
                        />
                      </label>
                    ))}
                  </div>
                )}
                {taskLines.map((task) => (
                  <section className="mobile-task-block" key={task.id}>
                    <strong>
                      {task.name}
                      <button
                        onClick={() => onRemoveTaskLine(p.id, task.id)}
                        aria-label={`Remove ${task.name} line`}
                      >
                        ×
                      </button>
                    </strong>
                    <div>
                      {days.map((day) => {
                        const value = p.taskEntries?.[task.id]?.[week]?.[day];
                        return (
                          <label key={day}>
                            {DAY_SHORT[day]}
                            <input
                              aria-label={`${p.name}, ${task.name}, ${DAY_NAMES[day]}`}
                              disabled={leave.includes(day)}
                              key={`${p.id}-${task.id}-mobile-${week}-${day}-${value ?? ''}`}
                              defaultValue={value == null ? '' : fmt(value)}
                              onBlur={(event) => {
                                const text = event.target.value;
                                if (hoursTextChanged(text, value))
                                  onTaskEntry(p.id, task.id, week, day, text);
                              }}
                              placeholder={leave.includes(day) ? 'Leave' : '—'}
                            />
                          </label>
                        );
                      })}
                    </div>
                  </section>
                ))}
                <footer>
                  {/* The weekly meter already shows logged / allowance. */}
                  {m.weeklyAllowance == null && (
                    <>
                      {fmt(m.logged)}h logged ·{' '}
                      {m.plan == null
                        ? 'Unlimited plan'
                        : `${fmt(m.plan)}h planned`}
                    </>
                  )}
                  {sourceNote && (
                    <span
                      className="frontload-source-note"
                      title={sourceNoteTitle}
                    >
                      {m.weeklyAllowance == null ? ` · ${sourceNote}` : sourceNote}
                    </span>
                  )}
                  {hasTasks && (
                    <button
                      className="mobile-add-line"
                      onClick={() => onAddLine(p)}
                    >
                      Add task line
                    </button>
                  )}
                </footer>
              </article>
            );
          })}
        </section>
      ))}
    </div>
  );
}
