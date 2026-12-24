import Commands from './components/Commands.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DAY_NAMES,
  DEFAULT_CAPACITY,
  DEFAULT_VISIBLE_DAYS,
  EPSILON,
  SCHEMA_VERSION,
  fmt,
  frontloadAmount,
  frontloadLimit,
  isVisible,
  parseHours,
  shiftWeek,
  uuid,
  weekKeyFor,
  weekLabel,
} from './lib/utils.js';
import {
  FILE_PERMISSION_CODE,
  FileChangedError,
  FilePermissionError,
  allowRefresh,
  askForAccess,
  backupPayload,
  checkUnchanged,
  chooseNewBackupHandle,
  downloadBackup,
  openBackup,
  readHandle,
  supportsFileSystemAccess,
  workspaceSignature,
  writeHandle,
} from './lib/backupService.js';
import { loadSessionFromIdb, saveSessionToIdb } from './lib/idb.js';
import {
  isNewerSession,
  oneAtATime,
  openTabChannel,
  restoreSession,
  sameFile,
} from './lib/session.js';
import ProjectModal from './components/ProjectModal.jsx';
import ImportModal from './components/ImportModal.jsx';
import ManageProjectsModal from './components/ManageProjectsModal.jsx';
import ConfirmDeleteModal from './components/ConfirmDeleteModal.jsx';
import {
  createProjectRecord,
  fillProjectResourcingRecord,
  hideProjectRecord,
  setFrontloadRecord,
  showProjectRecord,
  moveProjectRecord,
  placeProjectRecord,
  placeTaskRecord,
  setEntryRecord,
  setTaskEntryRecord,
  toggleLeaveRecord,
  editProjectRecord,
  addPhaseLineRecord,
  manageProjectRecord,
  pinTaskLineRecord,
  removeTaskLineRecord,
  restoreProjectRecord,
  validateManagedProject,
} from './lib/projectOperations.js';
import { downloadTimesheetCsv } from './lib/csvExport.js';
import {
  matchingProjects,
  timesheetTotals,
  fillRemainingRecord,
} from './lib/timesheet.js';
import { hasPhases } from './lib/tasks.js';
import { onlyPhaseFor } from './lib/taskLines.js';
import { importProjects } from './lib/projectImport.js';
import { categoriseProjects, holdGroups } from './lib/projectGrouping.js';
import CapacityModal from './components/CapacityModal.jsx';
import ConfirmAction from './components/ConfirmAction.jsx';
import CounterRail from './components/CounterRail.jsx';
import Empty from './components/Empty.jsx';
import FilePanel from './components/FilePanel.jsx';
import FrontloadModal from './components/FrontloadModal.jsx';
import Insights from './components/Insights.jsx';
import MobileCards from './components/MobileCards.jsx';
import MobileDays from './components/MobileDays.jsx';
import Overview from './components/Overview.jsx';
import ProjectLineModal from './components/ProjectLineModal.jsx';
import Settings from './components/Settings.jsx';
import TimesheetTable from './components/TimesheetTable.jsx';
import useHistory from './lib/useHistory.js';
import EntryNoteModal from './components/EntryNoteModal.jsx';
import Financials from './components/Financials.jsx';
import ActivityPicker from './components/ActivityPicker.jsx';
import { LevelsContext } from './components/levelsContext.js';
import { setActivityTagRecord } from './lib/entryNotes.js';
import {
  applyProjectFinance,
  costingOverages,
  removeHistoricalUsageRecord,
  setHistoricalUsageRecord,
  hourlyRateOf,
  hoursPerDay,
  BUDGET_FOCUS,
  PROJECTWORKS_FOCUS,
  levelOf,
  rateLevelsOf,
} from './lib/budget.js';
import { entryNote, saveEntryNoteRecord } from './lib/entryNotes.js';

const empty = {
  schemaVersion: SCHEMA_VERSION,
  projects: [],
  settings: {
    visibleDays: DEFAULT_VISIBLE_DAYS,
    leaveWeeks: {},
    capacityByDay: DEFAULT_CAPACITY,
    theme: 'light',
  },
};

const isHoursField = (node) =>
  !!node?.closest?.(
    'tbody [data-entry], .entry-popover, .mobile-cards label, .mobile-day-projects label',
  );
const icon = (d) => (
  <svg aria-hidden="true" viewBox="0 0 24 24">
    <path d={d} />
  </svg>
);

export default function App() {
  const { data, setData, resetData, undo, redo, checkpoint, canUndo, canRedo } =
    useHistory(empty);
  const [ready, setReady] = useState(false),
    [week, setWeek] = useState(weekKeyFor(new Date())),
    [panel, setPanel] = useState(null),
    [edit, setEdit] = useState(null),
    [reusing, setReusing] = useState(false),
    [focusPhase, setFocusPhase] = useState(null),
    [returnToManage, setReturnToManage] = useState(false),
    [removeTarget, setRemoveTarget] = useState(null),
    [confirm, setConfirm] = useState(null),
    [noteTarget, setNoteTarget] = useState(null),
    [lineTarget, setLineTarget] = useState(null),
    [frontloadTarget, setFrontloadTarget] = useState(null),
    [capacityDetails, setCapacityDetails] = useState(false),
    [query, setQuery] = useState(''),
    [showSheetTools, setShowSheetTools] = useState(false),
    [filter, setFilter] = useState('all'),
    [category, setCategory] = useState(() => {
      try {
        return localStorage.getItem('timemaster.grouping') || 'none';
      } catch {
        return 'none';
      }
    }),
    [notice, setNotice] = useState(null),
    [file, setFile] = useState(null),
    [mobileView, setMobileView] = useState('projects'),
    // Timesheet (time) or Financials (money); a view preference per browser.
    [view, setView] = useState(() => {
      try {
        return localStorage.getItem('timemaster.view') === 'financials'
          ? 'financials'
          : 'timesheet';
      } catch {
        return 'timesheet';
      }
    }),
    [settingsFocus, setSettingsFocus] = useState(null);
  const [fileName, setFileName] = useState(null),
    [fileStatus, setFileStatus] = useState('local'),
    [lastSavedAt, setLastSavedAt] = useState(null),
    [savedFileSignature, setSavedFileSignature] = useState(''),
    // The attached file holds, or may hold, changes made elsewhere that nobody
    // has agreed to replace. Kept with the browser copy, so no visit or tab
    // saves over them.
    [fileChanged, setFileChanged] = useState(false);
  // Ctrl/Cmd Z undoes, Ctrl Shift Z or Ctrl Y redoes. Text fields keep their
  // own native undo so typing corrections are not hijacked.
  useEffect(() => {
    const onKey = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target;
      if (target.closest?.('input, textarea, select, [contenteditable="true"]'))
        return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);
  // Remember the timesheet grouping between visits (a view preference, so it
  // lives in this browser rather than the workspace file).
  useEffect(() => {
    try {
      localStorage.setItem('timemaster.grouping', category);
    } catch {
      /* storage unavailable: grouping just resets next visit */
    }
  }, [category]);
  useEffect(() => {
    try {
      localStorage.setItem('timemaster.view', view);
    } catch {
      /* storage unavailable: the view resets next visit */
    }
  }, [view]);
  const autoSaveTimer = useRef(),
    saveInFlight = useRef(false),
    saveBlocked = useRef(false),
    // A save requested while another was writing; retried when that ends.
    saveQueued = useRef(false),
    // Bumped whenever a different file is attached, so a save still writing
    // to the previous file cannot overwrite the new file's saved state.
    fileGeneration = useRef(0),
    sessionUnreadable = useRef(false),
    // The name of a file whose link the browser lost, kept in the browser
    // copy so the next visit still asks for that file again.
    lostFileName = useRef(null),
    lastSaved = useRef(null),
    // The browser copy's revision here, and the ones this tab has shown or
    // written (see lib/session.js).
    revision = useRef(null),
    known = useRef([]),
    // What this tab last stored in the browser copy, to skip needless writes.
    stored = useRef({}),
    // Opening a file replaces the browser copy, whatever another tab saved.
    replaceStored = useRef(false),
    // The workspace as another tab left it: that tab saves it to the file.
    fromOtherTab = useRef(null),
    syncTurn = useRef(0),
    // Bumped whenever a stored copy is shown, so a save still waiting its turn
    // cannot write what was here before it.
    copiesShown = useRef(0),
    shown = useRef({ file: null, week, form: false }),
    latestSignature = useRef(workspaceSignature(empty));
  const saveLatest = useRef(null);
  const [saveRetry, setSaveRetry] = useState(0);
  const [held, setHeld] = useState(null);

  // Shows a stored session, at the start or when another tab saved a newer one.
  const applySession = useCallback(
    (session, handle = session?.fileHandle || null) => {
      const next = restoreSession(session, empty),
        lost = next.lost && !handle;
      if (session?.revision) {
        revision.current = session.revision;
        known.current = [...known.current, session.revision].slice(-50);
      }
      copiesShown.current += 1;
      if (next.signature !== latestSignature.current) resetData(next.data);
      latestSignature.current = next.signature;
      const changed = Boolean(handle && session?.fileChanged);
      saveBlocked.current = changed;
      setFileChanged(changed);
      setSavedFileSignature(next.saved);
      setFile(handle);
      lostFileName.current = lost ? next.attachedName : null;
      setFileName(handle || lost ? next.attachedName : null);
      setLastSavedAt(next.savedAt);
      setFileStatus(
        handle
          ? changed
            ? 'error'
            : next.saved === next.signature
              ? 'saved'
              : 'dirty'
          : lost
            ? 'error'
            : 'local',
      );
      stored.current = {
        signature: next.signature,
        saved: next.saved,
        name: handle?.name ?? lostFileName.current,
        generation: fileGeneration.current,
        fileChanged: changed,
        week: null,
      };
      return { ...next, lost };
    },
    [resetData],
  );
  useEffect(() => {
    loadSessionFromIdb()
      .then((session) => {
        const { lost, attachedName } = applySession(session);
        if (lost)
          setNotice({
            type: 'error',
            text: `Your work is saved in this browser. To keep saving to ${attachedName}, choose Reattach and save in File and pick it again.`,
          });
        if (/^\d{4}-\d{2}-\d{2}$/.test(session?.weekKey || ''))
          setWeek(session.weekKey);
        setReady(true);
      })
      .catch(() => {
        // Keep whatever is stored: writing the blank workspace back would
        // replace the browser copy before anyone could recover it.
        sessionUnreadable.current = true;
        setNotice({
          type: 'error',
          text: 'The workspace saved in this browser could not be opened, so it is being kept as it is. Open your TimeMaster file from File, or import a backup copy. Until then, changes here are not saved in this browser.',
        });
        setReady(true);
      });
  }, [applySession]);
  // Shows the newer copy another tab saved, keeping this tab's own week.
  const showNewerSession = useCallback(async () => {
    const turn = (syncTurn.current += 1);
    if (sessionUnreadable.current) return;
    const session = await loadSessionFromIdb().catch(() => null);
    if (!session?.data || !isNewerSession(session, known.current)) return;
    const current = shown.current.file,
      // Keep a working link to the same file, also when the other tab could
      // not store its own.
      same = session.fileHandle
        ? await sameFile(current, session.fileHandle)
        : Boolean(current) && current.name === session.attachedName;
    // A later call has read a copy at least as new.
    if (turn !== syncTurn.current) return;
    if (!same) fileGeneration.current += 1;
    const before = latestSignature.current;
    applySession(session, same ? current : session.fileHandle || null);
    stored.current.week = shown.current.week;
    if (before === latestSignature.current) return;
    fromOtherTab.current = latestSignature.current;
    setHeld(null);
    // These forms were filled from the older copy; saving one would put its
    // old phases or settings back over the newer ones.
    if (shown.current.form) {
      setPanel(null);
      setEdit(null);
      setFocusPhase(null);
      setReturnToManage(false);
      setNotice({
        type: 'error',
        text: 'This workspace was changed in another tab, so its newer copy is shown here now. The form that was open here was closed without saving.',
      });
    }
  }, [applySession]);
  const tabs = useRef(null);
  useEffect(() => {
    if (!ready) return;
    const channel = openTabChannel(showNewerSession),
      // A tab the browser froze in the background catches up when shown.
      onShow = () => {
        if (document.visibilityState === 'visible') showNewerSession();
      };
    tabs.current = channel;
    document.addEventListener('visibilitychange', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onShow);
      channel.close();
      tabs.current = null;
    };
  }, [ready, showNewerSession]);
  useEffect(() => {
    shown.current = {
      file,
      week,
      // A new project typed from blank holds nothing older, so it can stay open.
      form:
        panel === 'settings' ||
        (panel === 'project' && (Boolean(edit) || reusing)),
    };
  }, [file, week, panel, edit, reusing]);
  const currentSignature = useMemo(() => workspaceSignature(data), [data]);
  useEffect(() => {
    latestSignature.current = currentSignature;
  }, [currentSignature]);
  const dirty = Boolean(file && currentSignature !== savedFileSignature),
    hasLocalOnlyWork = !file && data.projects.length > 0,
    needsDiscardProtection = dirty || hasLocalOnlyWork;

  const days = data.settings.visibleDays || DEFAULT_VISIBLE_DAYS;
  const leave = useMemo(
    () => data.settings.leaveWeeks?.[week] || [],
    [data.settings.leaveWeeks, week],
  );
  const visible = useMemo(
    () => data.projects.filter((p) => isVisible(p, week)),
    [data.projects, week],
  );
  // The row layout to keep while hours are being typed (see holdGroups). It
  // only applies to the week, filter and grouping it was taken from. A row
  // shown only for its hours stays while they are cleared and typed again.
  const layoutKey = [week, query, filter, category].join('|');
  const heldGroups = useMemo(
    () =>
      held?.layoutKey === layoutKey
        ? holdGroups(held.groups, data.projects)
        : null,
    [held, layoutKey, data.projects],
  );
  const matching = useMemo(() => {
    if (!heldGroups)
      return matchingProjects(
        visible,
        query,
        filter,
        week,
        data.settings.leaveWeeks,
      );
    const kept = new Set(heldGroups.flatMap((group) => group.projects));
    return data.projects.filter((project) => kept.has(project));
  }, [
    heldGroups,
    data.projects,
    visible,
    query,
    filter,
    week,
    data.settings.leaveWeeks,
  ]);
  const holdRows = () =>
    setHeld({
      layoutKey,
      groups:
        heldGroups ||
        categoriseProjects(matching, category, week, data.settings.leaveWeeks),
    });

  const totals = useMemo(
    () => timesheetTotals(visible, week, data.settings, leave),
    [visible, week, data.settings, leave],
  );

  const closeNote = useCallback(() => setNoteTarget(null), []);
  const noteProject =
    noteTarget &&
    data.projects.find((project) => project.id === noteTarget.projectId);
  const setEntry = (projectId, targetWeek, day, value) => {
    const wk = typeof targetWeek === 'string' ? targetWeek : week,
      idx = typeof targetWeek === 'string' ? day : targetWeek,
      raw = typeof targetWeek === 'string' ? value : day;
    const parsed = typeof raw === 'number' ? { value: raw } : parseHours(raw);
    if (parsed.error) {
      setNotice({ type: 'error', text: parsed.error });
      return;
    }
    const previous = data.projects.find((p) => p.id === projectId)?.entries?.[
      wk
    ]?.[idx];
    setData((d) => ({
      ...d,
      projects: d.projects.map((p) => {
        if (p.id !== projectId) return p;
        return setEntryRecord(p, wk, idx, parsed.value);
      }),
    }));
    if (
      typeof raw !== 'number' &&
      parsed.value != null &&
      parsed.value !== previous
    )
      setNoteTarget({ projectId, taskId: null, week: wk, day: idx });
  };
  const saveEntryNote = ({ projectId, taskId, week: wk, day }, text, tag) =>
    setData((d) => {
      const project = d.projects.find((p) => p.id === projectId),
        next =
          project && saveEntryNoteRecord(project, taskId, wk, day, text, tag);
      return next === project
        ? d
        : {
            ...d,
            projects: d.projects.map((p) => (p === project ? next : p)),
          };
    });
  // An explicit "which activity is this?" choice; null returns to matching.
  const tagEntryActivity = ({ projectId, taskId, week: wk, day }, activityId) =>
    setData((d) => ({
      ...d,
      projects: d.projects.map((p) =>
        p.id === projectId
          ? setActivityTagRecord(p, taskId, wk, day, activityId)
          : p,
      ),
    }));
  const updateProjectById = (projectId, change) =>
    setData((d) => ({
      ...d,
      projects: d.projects.map((p) => (p.id === projectId ? change(p) : p)),
    }));
  // "Add Projectworks link…": the project editor at Details, link focused.
  const addProjectworksLink = (project) => {
    if (!project) return;
    setFocusPhase(PROJECTWORKS_FOCUS);
    setEdit(project);
    setPanel('project');
  };
  const saveHistoricalUsage = (projectId, record) => {
    updateProjectById(projectId, (p) => setHistoricalUsageRecord(p, record));
    setNotice({ type: 'success', text: 'Historical usage saved.' });
  };
  const removeHistoricalUsage = (projectId, recordId) => {
    updateProjectById(projectId, (p) =>
      removeHistoricalUsageRecord(p, recordId),
    );
    setNotice({
      type: 'success',
      text: 'Historical usage removed. Undo with Ctrl+Z.',
    });
  };
  const openSettings = (focus = null) => {
    setSettingsFocus(focus);
    setPanel('settings');
  };
  const setTaskEntry = (projectId, taskId, targetWeek, day, value) => {
    const parsed = typeof value === 'number' ? { value } : parseHours(value);
    if (parsed.error) {
      setNotice({ type: 'error', text: parsed.error });
      return;
    }
    const previous = data.projects.find((p) => p.id === projectId)
      ?.taskEntries?.[taskId]?.[targetWeek]?.[day];
    setData((d) => ({
      ...d,
      projects: d.projects.map((project) => {
        if (project.id !== projectId) return project;
        return setTaskEntryRecord(
          project,
          taskId,
          targetWeek,
          day,
          parsed.value,
        );
      }),
    }));
    if (
      typeof value !== 'number' &&
      parsed.value != null &&
      parsed.value !== previous
    )
      setNoteTarget({ projectId, taskId, week: targetWeek, day });
  };
  const pinTaskLine = (projectId, taskId, targetWeek = week) =>
    setData((d) => ({
      ...d,
      projects: d.projects.map((project) =>
        project.id === projectId
          ? pinTaskLineRecord(project, taskId, targetWeek)
          : project,
      ),
    }));
  const removeTaskLine = (projectId, taskId) => {
    const project = data.projects.find((item) => item.id === projectId),
      task = project?.tasks?.find((item) => item.id === taskId),
      hasTime = Object.values(
        project?.taskEntries?.[taskId]?.[week] || {},
      ).some((value) => Number(value) > 0),
      action = () =>
        setData((d) => ({
          ...d,
          projects: d.projects.map((item) =>
            item.id === projectId
              ? removeTaskLineRecord(item, taskId, week)
              : item,
          ),
        }));
    if (hasTime)
      setConfirm({
        title: 'Remove timesheet line?',
        text: `${task?.name || 'This task'} has logged time this week. Removing the line will also remove those hours.`,
        confirmLabel: 'Remove line and time',
        danger: true,
        action,
      });
    else action();
  };
  const applyLeave = (day) => setData((d) => toggleLeaveRecord(d, week, day));
  const toggleLeave = (day) => {
    const hasTime = visible.some(
        (p) =>
          Number(p.entries?.[week]?.[day] || 0) > 0 ||
          Object.values(p.taskEntries || {}).some(
            (entries) => Number(entries?.[week]?.[day] || 0) > 0,
          ),
      ),
      isLeave = leave.includes(day);
    setConfirm(
      isLeave
        ? {
            title: `Remove ${DAY_NAMES[day]} leave?`,
            text: 'This will return the day to the working-week totals. Logged time is unchanged.',
            confirmLabel: 'Remove leave',
            action: () => applyLeave(day),
          }
        : {
            title: `Mark ${DAY_NAMES[day]} as leave?`,
            text: hasTime
              ? 'This day already contains time. The entries will be kept for your records but excluded from working totals while the day is marked as leave.'
              : 'This day will be excluded from working capacity and timesheet totals.',
            confirmLabel: hasTime
              ? 'Keep time and mark leave'
              : 'Mark as leave',
            action: () => applyLeave(day),
          },
    );
  };
  const move = (id, direction) =>
    setData((d) => moveProjectRecord(d, id, direction));
  const place = (id, targetId, after) =>
    setData((d) => placeProjectRecord(d, id, targetId, after));
  const placeTask = (projectId, taskId, targetId, after) =>
    setData((d) => placeTaskRecord(d, projectId, taskId, targetId, after));
  const showProjectForWeek = (id, targetWeek) =>
    setData((d) => ({
      ...d,
      projects: d.projects.map((project) =>
        project.id !== id ? project : showProjectRecord(project, targetWeek),
      ),
    }));
  const saveFrontload = (projectId, targetWeek, amount) => {
    const project = data.projects.find((item) => item.id === projectId),
      existing = frontloadAmount(project || {}, targetWeek),
      limit = frontloadLimit(project || {}, targetWeek),
      rounded = Math.round(Number(amount) * 100) / 100,
      maximum = Math.max(existing, limit ?? 0);
    if (
      !project ||
      !Number.isFinite(rounded) ||
      rounded < 0 ||
      rounded > maximum + EPSILON
    ) {
      setNotice({
        type: 'error',
        text: `Frontloading must be between 0 and ${fmt(maximum)} hours.`,
      });
      return false;
    }
    setData((current) => ({
      ...current,
      projects: current.projects.map((item) => {
        if (item.id !== projectId) return item;
        return setFrontloadRecord(item, targetWeek, rounded);
      }),
    }));
    return true;
  };

  const saveProject = (
    name,
    hours,
    isBillable,
    scope = 'project',
    monthly = null,
    historical = 0,
    client = '',
    code = '',
    status = 'active',
    color = '#7aa600',
    selectedExistingId = null,
    tasks = null,
    projectType = 'standard',
    durationWeeks = 0,
    durationDays = 0,
    remainderLimit = null,
    finance = null,
    keepPlans = null,
  ) => {
    const fields = {
      name,
      hours,
      isBillable,
      monthly,
      historical,
      client,
      code,
      status,
      color,
      tasks,
      projectType,
      durationWeeks,
      durationDays,
      remainderLimit,
      keepPlans,
    };
    const normal = name.trim().toLowerCase(),
      duplicate = data.projects.find(
        (p) =>
          p.id !== edit?.id &&
          p.id !== selectedExistingId &&
          p.name.trim().toLowerCase() === normal,
      );
    if (duplicate) {
      setNotice({
        type: 'error',
        text: `“${duplicate.name}” already exists. Restore or edit it from Projects.`,
      });
      return false;
    }
    setData((d) => {
      if (!edit && selectedExistingId)
        return {
          ...d,
          projects: d.projects.map((p) =>
            p.id === selectedExistingId
              ? applyProjectFinance(
                  restoreProjectRecord(p, fields, scope, week),
                  finance,
                )
              : p,
          ),
        };
      if (!edit)
        return {
          ...d,
          projects: [
            ...d.projects,
            applyProjectFinance(
              createProjectRecord(fields, scope, week),
              finance,
            ),
          ],
        };
      return {
        ...d,
        projects: d.projects.map((p) =>
          p.id === edit.id
            ? applyProjectFinance(
                editProjectRecord(p, fields, scope, week),
                finance,
              )
            : p,
        ),
      };
    });
    setFocusPhase(null);
    setEdit(null);
    setPanel(returnToManage ? 'manage' : null);
    setReturnToManage(false);
    return true;
  };
  const manageUpdate = (id, name, hours, unlimitedChosen) => {
    const result = validateManagedProject(data.projects, id, name, hours);
    if (result.error) {
      setNotice({ type: 'error', text: result.error });
      return false;
    }
    setData((d) => ({
      ...d,
      projects: d.projects.map((p) =>
        p.id === id
          ? manageProjectRecord(p, result.name, result.hours, unlimitedChosen)
          : p,
      ),
    }));
    return true;
  };
  const deletePermanent = (id) => {
    const project = data.projects.find((item) => item.id === id);
    if (!project) return;
    setConfirm({
      title: 'Delete project permanently?',
      text: `“${project.name}” and all of its logged history will be removed. This cannot be undone.`,
      confirmLabel: 'Delete project',
      danger: true,
      action: () =>
        setData((d) => ({
          ...d,
          projects: d.projects.filter((item) => item.id !== id),
        })),
    });
  };
  const hide = (id, from, only = false) =>
    setData((d) => ({
      ...d,
      projects: d.projects.map((p) =>
        p.id === id ? hideProjectRecord(p, from, only) : p,
      ),
    }));
  const importData = (result, items) => {
    setData((d) => importProjects(d, result, items, week));
    if (result.weekKey) setWeek(result.weekKey);
    setNotice({
      type: 'success',
      text: `Imported ${items.length} project${items.length === 1 ? '' : 's'} into ${result.weekKey || 'the workspace'}.`,
    });
  };
  const fillDevelopment = () => {
    const pd = data.projects.find(
      (p) => p.name.trim().toLowerCase() === 'professional development',
    );
    if (!pd) {
      setNotice({
        type: 'error',
        text: 'Create a project named Professional Development before using Fill remaining.',
      });
      return;
    }
    if (totals.remaining <= 0) return;
    if (hasPhases(pd) && !onlyPhaseFor(pd, week)) {
      setNotice({
        type: 'error',
        text: `${pd.name} has phases. Add one of them to this week before using Fill remaining.`,
      });
      return;
    }
    updateProjectById(pd.id, (project) =>
      fillRemainingRecord(project, week, days, leave, visible, data.settings),
    );
    setNotice({
      type: 'success',
      text: 'Filled available working capacity with Professional Development.',
    });
  };
  const fillCapacityWithDevelopment = () => {
    const pd = data.projects.find(
        (p) => p.name.trim().toLowerCase() === 'professional development',
      ),
      amount = totals.resourcingCapacity;
    if (!pd) {
      setNotice({
        type: 'error',
        text: 'Create a project named Professional Development before filling capacity.',
      });
      return false;
    }
    if (amount <= EPSILON) return false;
    setData((current) => ({
      ...current,
      projects: current.projects.map((project) =>
        project.id !== pd.id
          ? project
          : fillProjectResourcingRecord(project, week, amount),
      ),
    }));
    setNotice({
      type: 'success',
      text: `Allocated ${fmt(amount)}h of capacity to Professional Development.`,
    });
    return true;
  };
  const addSample = () => {
    const specs = [
      {
        name: 'Contoso M365 Adoption',
        client: 'Contoso',
        code: 'PRJ-1042',
        color: '#078579',
        hours: 12,
        entries: { 0: 2, 3: 1 },
        tasks: [
          { id: 'general', name: 'General' },
          { id: 'training', name: 'Training' },
          { id: 'champions', name: 'Champions network' },
          { id: 'comms', name: 'Comms and launch' },
        ],
        phases: { training: { 0: 2, 1: 3 }, champions: { 3: 2 } },
      },
      {
        name: 'Northwind Teams Governance',
        client: 'Northwind',
        code: 'PRJ-1088',
        color: '#2177a8',
        hours: 5,
        entries: { 0: 2, 1: 2, 3: 2 },
      },
      {
        name: 'Contoso Intranet Refresh',
        client: 'Contoso',
        code: 'PRJ-1120',
        color: '#7957bc',
        hours: 10,
        monthly: 40,
        historical: 18,
        tasks: [
          { id: 'general', name: 'General' },
          { id: 'discovery', name: 'Discovery' },
          { id: 'build', name: 'Build' },
          { id: 'uat', name: 'UAT' },
          { id: 'launch', name: 'Launch' },
        ],
        phases: { discovery: { 0: 1.5, 1: 1 }, build: { 3: 1.5 } },
      },
      {
        name: 'Fabrikam Copilot Pilot',
        client: 'Fabrikam',
        code: 'PRJ-1104',
        isBillable: false,
        color: '#b64e82',
        hours: 3,
        entries: { 1: 1.5 },
        tasks: [
          { id: 'general', name: 'General' },
          { id: 'readiness', name: 'Readiness assessment' },
          { id: 'pilot', name: 'Pilot group' },
        ],
        phases: { readiness: { 3: 1.5 } },
      },
      {
        name: 'Presales',
        client: 'Internal',
        code: 'PS-01',
        color: '#a4780f',
        hours: 4,
        isBillable: false,
      },
      {
        name: 'Professional Development',
        client: 'Internal',
        code: 'PD',
        color: '#60707e',
        hours: null,
        isBillable: false,
      },
    ];
    const sample = specs.map(({ entries, phases, ...fields }) => {
      const project = createProjectRecord(
        {
          monthly: null,
          historical: 0,
          isBillable: true,
          status: 'active',
          ...fields,
        },
        'onwards',
        week,
      );
      if (entries) project.entries[week] = entries;
      for (const [task, hours] of Object.entries(phases || {}))
        project.taskEntries[task] = { [week]: hours };
      return project;
    });
    checkpoint();
    setData((d) => ({ ...d, projects: [...d.projects, ...sample] }));
    checkpoint();
    setNotice({ type: 'success', text: 'Sample workspace added.' });
  };
  const attachLoadedFile = useCallback(
    (result) => {
      // Opened for reading only: saving waits for Save now, which can ask.
      const paused = Boolean(result.handle) && !result.canSave;
      const signature = workspaceSignature(result.data);
      // Nothing still waiting to be saved belongs to this workspace.
      clearTimeout(autoSaveTimer.current);
      fileGeneration.current += 1;
      lostFileName.current = null;
      setSavedFileSignature(signature);
      latestSignature.current = signature;
      saveBlocked.current = paused;
      setFileChanged(false);
      sessionUnreadable.current = false;
      replaceStored.current = true;
      resetData(result.data);
      setFile(result.handle);
      setFileName(result.name);
      setLastSavedAt(
        result.lastModified ? new Date(result.lastModified) : new Date(),
      );
      setFileStatus(paused ? 'permission' : result.handle ? 'saved' : 'local');
      return paused ? ` ${new FilePermissionError(result.name).message}` : '';
    },
    [resetData],
  );
  // A save given up on landed after all, over whatever the file held by then.
  // Saying so makes anything newer here count as unsaved, so it saves again.
  const landedLate = useCallback(async (handle, signature, landedAt) => {
    if (!(await sameFile(shown.current.file, handle))) return;
    setSavedFileSignature(signature);
    setLastSavedAt(landedAt);
  }, []);
  // Stops every tab saving to the file until a person decides. Runs while this
  // tab holds the file's turn: the next tab finds the stop in the browser copy.
  const holdSaves = useCallback(async () => {
    saveBlocked.current = true;
    setFileChanged(true);
    for (let stale = true; stale; ) {
      const session = await loadSessionFromIdb().catch(() => null);
      if (!session || session.fileChanged) return;
      const next = uuid();
      // Another tab's newer work stays unknown here until it is shown.
      if (!isNewerSession(session, known.current))
        known.current = [...known.current, next].slice(-50);
      const result = await saveSessionToIdb(
        { ...session, fileChanged: true, revision: next },
        { known: [session.revision] },
      ).catch(() => null);
      stale = Boolean(result?.stale);
    }
  }, []);
  // Reads or replaces a file. When it is the attached one, that waits for a
  // save still writing to it, which would otherwise land afterwards.
  const betweenSaves = async (handle, task) => {
    const attached = await sameFile(file, handle);
    return attached ? oneAtATime(() => task(true)) : task(false);
  };
  // Asks for access and reads the file in one turn, and stores what it read
  // before the turn ends. Access counts for every tab at once, so a tab with
  // an older copy could otherwise save it over the file in between.
  const loadHandle = (handle, allow) =>
    betweenSaves(handle, async (attached) => {
      let access, result;
      try {
        access = await allow(handle);
        result = { ...(await readHandle(handle)), canSave: access.canSave };
      } catch (error) {
        if (attached && (access ?? error)?.regained) await holdSaves();
        throw error;
      }
      if (attached) {
        const next = uuid();
        known.current = [...known.current, next].slice(-50);
        // Showing it below stores it again, and reports a failure.
        await saveSessionToIdb({
          fileHandle: handle,
          attachedName: result.name,
          weekKey: shown.current.week,
          data: backupPayload(result.data.projects, result.data.settings),
          savedSignature: workspaceSignature(result.data),
          lastSavedAt: result.lastModified ?? null,
          revision: next,
          fileChanged: false,
        }).catch(() => {});
      }
      return { name: result.name, paused: attachLoadedFile(result) };
    });
  const doOpenFile = async () => {
    try {
      const picked = await openBackup();
      if (picked.handle) {
        // Picking a file only lets the page read it. Ask to save to it now,
        // while the browser still counts this as a click: autosave cannot ask.
        const { name, paused } = await loadHandle(picked.handle, askForAccess);
        setNotice({
          type: 'success',
          text: `Opened ${name}.${paused || ' Edits will save back to this file.'}`,
        });
        return;
      }
      attachLoadedFile(picked);
      setNotice({
        type: 'success',
        text: `Imported ${picked.name}. Direct saving requires Chrome or Edge.`,
      });
    } catch (error) {
      if (error?.name !== 'AbortError')
        setNotice({
          type: 'error',
          text: error?.message || 'That TimeMaster file could not be opened.',
        });
    }
  };
  const openFile = () => {
    if (needsDiscardProtection) {
      setConfirm({
        title: 'Open another file?',
        text: 'This will replace the workspace currently shown. Save now or export a backup copy first if you need to keep these changes.',
        confirmLabel: 'Replace workspace',
        danger: true,
        action: doOpenFile,
      });
      return;
    }
    doOpenFile();
  };
  const saveAs = async () => {
    if (!supportsFileSystemAccess()) {
      downloadBackup(
        backupPayload(data.projects, data.settings),
        'TimeMaster.json',
      );
      setNotice({
        type: 'success',
        text: 'Downloaded TimeMaster.json. Direct saving requires a recent Chrome or Edge browser on HTTPS.',
      });
      return;
    }
    try {
      const handle = await chooseNewBackupHandle(fileName || undefined),
        payload = backupPayload(data.projects, data.settings),
        signature = workspaceSignature(payload),
        savedAt = await betweenSaves(handle, () =>
          writeHandle(handle, payload, {
            onLate: (landedAt) => landedLate(handle, signature, landedAt),
          }),
        );
      fileGeneration.current += 1;
      lostFileName.current = null;
      setSavedFileSignature(signature);
      saveBlocked.current = false;
      setFileChanged(false);
      setFile(handle);
      setFileName(handle.name);
      setLastSavedAt(savedAt);
      setFileStatus(latestSignature.current === signature ? 'saved' : 'dirty');
      setNotice({
        type: 'success',
        text: `Saved and attached ${handle.name}.`,
      });
    } catch (error) {
      if (error?.name !== 'AbortError')
        setNotice({
          type: 'error',
          text: error?.message || 'The TimeMaster file could not be created.',
        });
    }
  };
  const saveAttachedFile = useCallback(
    // `replacing` is the changed file content the person agreed to replace.
    async ({ notify = false, replacing = null } = {}) => {
      if (!file) {
        if (notify) setPanel('file');
        return false;
      }
      if (saveInFlight.current) {
        saveQueued.current = true;
        return false;
      }
      saveInFlight.current = true;
      saveQueued.current = false;
      setFileStatus('saving');
      const generation = fileGeneration.current,
        copy = copiesShown.current,
        payload = backupPayload(data.projects, data.settings),
        signature = workspaceSignature(payload);
      try {
        const savedAt = await oneAtATime(async () => {
          // The file was refreshed or replaced while this save waited.
          if (generation !== fileGeneration.current) return null;
          // Another tab may have saved newer work than this one holds.
          const session = await loadSessionFromIdb().catch(() => null);
          if (
            isNewerSession(session, known.current) ||
            copy !== copiesShown.current
          )
            return null;
          return writeHandle(file, payload, {
            // Only a click may raise the browser's permission prompt.
            interactive: notify,
            onLate: (landedAt) => landedLate(file, signature, landedAt),
            // While saving was paused, the file may have been changed on
            // another computer. Never replace that without asking.
            beforeWrite: async (asked) => {
              if (!asked && !saveBlocked.current) return;
              try {
                await checkUnchanged(
                  file,
                  [savedFileSignature, signature, replacing].filter(Boolean),
                );
              } catch (error) {
                await holdSaves();
                throw error;
              }
            },
            onUnanswered: holdSaves,
          });
        });
        // Another file was attached while this one was writing.
        if (generation !== fileGeneration.current) return false;
        if (!savedAt) {
          // Already shown while this waited: its own status stands.
          if (copy !== copiesShown.current) return false;
          setFileStatus('dirty');
          await showNewerSession();
          return false;
        }
        setSavedFileSignature(signature);
        saveBlocked.current = false;
        setFileChanged(false);
        setLastSavedAt(savedAt);
        setFileStatus(
          latestSignature.current === signature ? 'saved' : 'dirty',
        );
        if (notify) setNotice({ type: 'success', text: `Saved ${file.name}.` });
        return true;
      } catch (error) {
        if (generation !== fileGeneration.current) return false;
        if (error?.code === FILE_PERMISSION_CODE) {
          // Autosave cannot ask for permission; wait for Save now.
          saveBlocked.current = true;
          setFileStatus('permission');
          setNotice({ type: 'error', text: error.message });
        } else if (error instanceof FileChangedError) {
          setFileStatus('error');
          await showNewerSession();
          // The tab whose Save now found it asks; any other just waits.
          if (!notify) return false;
          setConfirm({
            title: 'Replace newer changes in the file?',
            text: `${error.message} Saving now replaces those changes with the workspace shown here. To use the file’s changes instead, choose Cancel, then Refresh from file.`,
            confirmLabel: 'Replace the file',
            danger: true,
            action: () =>
              saveLatest.current({ notify: true, replacing: error.signature }),
          });
        } else {
          setFileStatus('error');
          setNotice({
            type: 'error',
            text:
              error?.message ||
              'The workspace could not be saved. Export a backup copy from File.',
          });
        }
        return false;
      } finally {
        saveInFlight.current = false;
        // Edits made while this save was writing still need writing, even
        // when this save failed or was for a file no longer attached.
        if (saveQueued.current) {
          saveQueued.current = false;
          setSaveRetry((count) => count + 1);
        }
      }
    },
    [data, file, holdSaves, landedLate, savedFileSignature, showNewerSession],
  );
  useEffect(() => {
    saveLatest.current = saveAttachedFile;
  }, [saveAttachedFile]);
  const doRefreshFile = async () => {
    if (!file) return;
    try {
      const { name, paused } = await loadHandle(file, allowRefresh);
      setNotice({
        type: 'success',
        text: `Refreshed from ${name}.${paused}`,
      });
    } catch (error) {
      setNotice({
        type: 'error',
        text: error?.message || 'The attached file could not be refreshed.',
      });
    }
  };
  const refreshFile = () => {
    if (!file) return;
    if (dirty) {
      setConfirm({
        title: 'Replace unsaved changes?',
        text: `Refreshing from ${file.name} will discard the unsaved changes in this tab.`,
        confirmLabel: 'Refresh and discard',
        danger: true,
        action: doRefreshFile,
      });
      return;
    }
    doRefreshFile();
  };

  useEffect(() => {
    lastSaved.current = lastSavedAt;
  }, [lastSavedAt]);
  useEffect(() => {
    if (!ready) return;
    const payload = backupPayload(data.projects, data.settings),
      signature = workspaceSignature(payload);
    // An unreadable browser copy is never overwritten by autosave, even
    // after edits: a transient IndexedDB failure must not replace real work.
    // Opening or importing a file lifts the guard.
    const next = {
        signature,
        saved: savedFileSignature,
        name: file ? file.name : lostFileName.current,
        generation: fileGeneration.current,
        fileChanged,
        week,
      },
      previous = stored.current,
      changed =
        !revision.current ||
        ['signature', 'saved', 'name', 'generation', 'fileChanged'].some(
          (part) => next[part] !== previous[part],
        );
    if (
      !sessionUnreadable.current &&
      (changed || next.week !== previous.week)
    ) {
      const edited = signature !== previous.signature,
        replace = replaceStored.current;
      stored.current = next;
      // A different week on screen is not a new version of the workspace.
      if (changed) {
        revision.current = uuid();
        known.current = [...known.current, revision.current].slice(-50);
      }
      // If the browser cannot store the file handle, the workspace is still
      // stored and this tab keeps saving through the handle it has; the next
      // visit asks for the file again.
      saveSessionToIdb(
        {
          fileHandle: file,
          attachedName: next.name,
          weekKey: week,
          data: payload,
          savedSignature: savedFileSignature,
          lastSavedAt: lastSaved.current?.getTime() ?? null,
          revision: revision.current,
          fileChanged,
        },
        { known: replace ? null : known.current },
      )
        .then((result) => {
          if (result?.stale) {
            showNewerSession();
            if (edited)
              setNotice({
                type: 'error',
                text: 'This workspace was changed in another tab, so its newer copy is shown here now. Your last change in this tab was not saved. Please make it again.',
              });
            return;
          }
          if (replace) replaceStored.current = false;
          if (changed) tabs.current?.announce();
        })
        .catch(() =>
          setNotice({
            type: 'error',
            text: 'The browser copy could not be saved. Export a backup copy from File.',
          }),
        );
    }
    clearTimeout(autoSaveTimer.current);
    if (file && signature !== savedFileSignature && !saveBlocked.current) {
      setFileStatus((current) => (current === 'saving' ? current : 'dirty'));
      autoSaveTimer.current = setTimeout(
        () => saveAttachedFile(),
        // The tab that made the change saves it; this one only steps in if
        // that tab was closed first.
        signature === fromOtherTab.current ? 5000 : 800,
      );
    } else if (
      file &&
      signature === savedFileSignature &&
      !saveInFlight.current
    ) {
      // Edits undone back to the saved state leave nothing to save, so an
      // "Unsaved changes" or failed-save status must not linger.
      setFileStatus((current) =>
        current === 'dirty' || (current === 'error' && !fileChanged)
          ? 'saved'
          : current,
      );
    }
    return () => {
      clearTimeout(autoSaveTimer.current);
    };
  }, [
    data,
    file,
    fileChanged,
    ready,
    saveAttachedFile,
    savedFileSignature,
    saveRetry,
    showNewerSession,
    week,
  ]);
  // Write pending edits straight away when the tab is hidden (switching
  // away, minimising or closing), rather than waiting for the autosave delay
  // that background tabs may throttle or never reach.
  useEffect(() => {
    if (!dirty) return;
    const flush = () => {
      if (document.visibilityState !== 'hidden' || saveBlocked.current) return;
      clearTimeout(autoSaveTimer.current);
      saveAttachedFile();
    };
    document.addEventListener('visibilitychange', flush);
    return () => document.removeEventListener('visibilitychange', flush);
  }, [dirty, saveAttachedFile]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const saveStatusText =
    fileStatus === 'saving'
      ? 'Saving…'
      : fileStatus === 'dirty'
        ? 'Unsaved changes'
        : fileStatus === 'permission'
            ? 'Save paused · allow access'
            : fileStatus === 'error'
              ? 'Save needs attention'
              : fileStatus === 'saved' && lastSavedAt
                ? `Saved ${lastSavedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
                : file
                  ? 'Attached'
                  : fileName
                    ? 'Imported copy · browser only'
                    : 'Stored in this browser';

  if (!ready) return <div className="loading">Opening workspace…</div>;
  return (
    // Rate levels for the costing pickers' "Costed at" labels.
    <LevelsContext.Provider value={rateLevelsOf(data.settings)}>
    <div className="app" data-theme={data.settings.theme}>
      <header className="topbar">
        <a className="brand" href="#workspace">
          <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
            <circle
              cx="12"
              cy="12"
              r="10"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.3"
            />
            <path
              d="M12 3v9h9"
              fill="#ffd23f"
              stroke="currentColor"
              strokeWidth="2"
            />
          </svg>
          <b className="brand-name">
            Time <span>Master</span>
          </b>
        </a>
        <nav className="view-switch" aria-label="View">
          {[
            ['timesheet', 'Time'],
            ['financials', 'Money'],
          ].map(([value, label]) => (
            <button
              key={value}
              aria-current={view === value ? 'page' : undefined}
              onClick={() => setView(value)}
            >
              {label}
            </button>
          ))}
        </nav>
        <button
          className={`file-status file-status-${fileStatus === 'permission' ? 'error' : fileStatus}`}
          onClick={() => setPanel('file')}
          title="Open file controls"
        >
          <strong>{fileName || 'Local workspace'}</strong>
          <span>{saveStatusText}</span>
        </button>
        <nav className="top-actions">
          <Commands
            projects={data.projects}
            onProject={(project, phaseId = null) => {
              setFocusPhase(phaseId);
              setEdit(project);
              setPanel('project');
            }}
            sections={[
              [
                'Timesheet actions',
                [
                  ['Add line', () => setLineTarget(true)],
                  [
                    'Export timesheet CSV',
                    () => downloadTimesheetCsv(data.projects),
                  ],
                  ['Capacity breakdown', () => setCapacityDetails(true)],
                  ['Previous week', () => setWeek(shiftWeek(week, -1))],
                  ['Next week', () => setWeek(shiftWeek(week, 1))],
                  ['Today', () => setWeek(weekKeyFor(new Date()))],
                ],
              ],
              [
                'Other actions',
                [
                  [
                    'New project',
                    () => {
                      setEdit(null);
                      setPanel('project');
                    },
                  ],
                  ['Manage projects', () => setPanel('manage')],
                  ['Import', () => setPanel('import')],
                  ['File', () => setPanel('file')],
                  ...(file && dirty
                    ? [['Save now', () => saveAttachedFile({ notify: true })]]
                    : []),
                ],
              ],
              [
                'Views',
                [
                  ['Timesheet', () => setView('timesheet')],
                  ['Financials', () => setView('financials')],
                ],
              ],
              [
                'Application settings',
                [
                  ['Workspace settings', () => setPanel('settings')],
                  ['Hourly rate', () => openSettings('rate')],
                ],
              ],
            ]}
          />
          <button onClick={() => setPanel('file')}>File</button>
          <button onClick={() => setPanel('import')}>Import</button>
          <button onClick={() => setPanel('manage')}>Projects</button>
          <button onClick={() => setPanel('settings')}>Settings</button>
          <button
            className="primary new-project"
            aria-label="New project"
            onClick={() => {
              setEdit(null);
              setPanel('project');
            }}
          >
            <span className="btn-label">New project</span>
          </button>
        </nav>
      </header>
      <main id="workspace">
        <section className="week-head">
          <nav className="history-nav" aria-label="History">
            <button
              onClick={undo}
              disabled={!canUndo}
              aria-label="Undo"
              title="Undo (Ctrl Z)"
            >
              {icon('M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11')}
            </button>
            <button
              onClick={redo}
              disabled={!canRedo}
              aria-label="Redo"
              title="Redo (Ctrl Shift Z)"
            >
              {icon('m15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13')}
            </button>
          </nav>
          <div>
            <h1>{weekLabel(week, days)}</h1>
          </div>
          <div className="week-nav">
            <button
              onClick={() => setWeek(shiftWeek(week, -1))}
              aria-label="Previous week"
            >
              {icon('M15 18l-6-6 6-6')}
            </button>
            <label className="week-picker">
              <span aria-hidden="true">
                {week === weekKeyFor(new Date())
                  ? 'Today · ' +
                    new Date().toLocaleDateString('en-AU', {
                      weekday: 'short',
                      day: 'numeric',
                    })
                  : 'Choose date'}
              </span>
              <input
                type="date"
                aria-label="Choose a date to view its week"
                value={week}
                onClick={(event) => event.currentTarget.showPicker?.()}
                onChange={(event) => {
                  if (event.target.value)
                    setWeek(
                      weekKeyFor(new Date(event.target.value + 'T12:00:00')),
                    );
                }}
              />
            </label>
            <button
              onClick={() => setWeek(shiftWeek(week, 1))}
              aria-label="Next week"
            >
              {icon('M9 18l6-6-6-6')}
            </button>
          </div>
        </section>
        {view === 'financials' ? (
          <Financials
            projects={data.projects}
            settings={data.settings}
            week={week}
            days={days}
            onOpenSettings={openSettings}
            onEditProject={(project, focus = BUDGET_FOCUS) => {
              if (!project) return;
              setFocusPhase(focus);
              setEdit(project);
              setPanel('project');
            }}
            onNewProject={() => {
              setEdit(null);
              setPanel('project');
            }}
            onTag={tagEntryActivity}
            onSaveHistory={saveHistoricalUsage}
            onAddLink={addProjectworksLink}
            onRemoveHistory={removeHistoricalUsage}
          />
        ) : (
          <section
            className={`workspace ${mobileView === 'days' ? 'day-mode' : ''}`}
          >
            <div className="phone-week-summary">
              <b>{fmt(totals.logged)}h logged</b> ·{' '}
              {fmt(Math.abs(totals.remaining))}h{' '}
              {totals.remaining < 0 ? 'over' : 'free'}{' '}
              <button onClick={() => setCapacityDetails(true)}>
                Capacity ↗
              </button>
            </div>
            <div className="week-readouts">
              <Overview totals={totals} week={week} settings={data.settings} />
              <CounterRail
                totals={totals}
                projects={visible}
                onFill={fillDevelopment}
                onCapacity={() => setCapacityDetails(true)}
              />
            </div>
            <div
              className="sheet"
              onFocus={(event) => {
                if (isHoursField(event.target) && !heldGroups) holdRows();
              }}
              onBlur={(event) => {
                // Rows move once focus is in no hours box or its note card.
                if (!isHoursField(event.relatedTarget)) setHeld(null);
              }}
            >
              <div className="mobile-switch">
                <button
                  className={mobileView === 'projects' ? 'selected' : ''}
                  onClick={() => setMobileView('projects')}
                >
                  By project
                </button>
                <button
                  className={mobileView === 'days' ? 'selected' : ''}
                  onClick={() => setMobileView('days')}
                >
                  By day
                </button>
              </div>

              <div
                className={`sheet-toolbar ${showSheetTools ? 'tools-open' : ''}`}
              >
                <div>
                  <h2>Timesheet</h2>
                  <span>
                    {matching.length} of {visible.length} projects
                  </span>
                </div>
                <button
                  className="sheet-tools-toggle"
                  aria-expanded={showSheetTools}
                  onClick={() => setShowSheetTools(!showSheetTools)}
                >
                  Filters
                  {(query || filter !== 'all' || category !== 'none') && ' •'}
                  <svg
                    className="chevron"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                <div className="sheet-tools">
                  <div className="sheet-tools-inner">
                    <label className="search">
                      <span className="sr-only">Search projects</span>
                      {icon(
                        'M21 21l-4.35-4.35m2.35-5.15a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0z',
                      )}
                      <input
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Find a project"
                      />
                    </label>
                    <select
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      aria-label="Filter projects"
                    >
                      <option value="all">All projects</option>
                      <option value="logged">Logged</option>
                      <option value="unlogged">Not logged</option>
                      <option value="under">Allowance left</option>
                      <option value="at">At allocation</option>
                      <option value="over">Over allocation</option>
                      <option value="unlimited">Unlimited</option>
                      <option value="billable">Billable</option>
                      <option value="nonbillable">Non-billable</option>
                    </select>
                    <label className="timesheet-grouping">
                      <span className="sr-only">Group</span>
                      <select
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                        aria-label="Categorise timesheet"
                      >
                        <option value="none">No grouping</option>
                        <option value="status">Status</option>
                        <option value="client">Client</option>
                        <option value="billability">
                          Billable / non-billable
                        </option>
                        <option value="usage">Usage</option>
                      </select>
                    </label>
                    {(query || filter !== 'all') && (
                      <button
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
                <button className="primary" onClick={() => setLineTarget(true)}>
                  Add line
                </button>
              </div>
              {visible.length === 0 && !matching.length ? (
                <Empty
                  projects={data.projects}
                  onNew={() => setPanel('project')}
                  onManage={() => setPanel('manage')}
                  onSample={addSample}
                />
              ) : (
                <>
                  <TimesheetTable
                    capacityByDay={data.settings.capacityByDay}
                    projects={matching}
                    allProjects={visible}
                    category={category}
                    heldGroups={heldGroups}
                    week={week}
                    days={days}
                    leave={leave}
                    leaveWeeks={data.settings.leaveWeeks}
                    totals={totals}
                    onEntry={setEntry}
                    onTaskEntry={setTaskEntry}
                    onSaveNote={(projectId, taskId, wk, day, text, tag) =>
                      saveEntryNote(
                        { projectId, taskId, week: wk, day },
                        text,
                        tag,
                      )
                    }
                    onUndo={undo}
                    onCheckpoint={checkpoint}
                    onRestoreTag={(projectId, taskId, wk, day, tag) =>
                      tagEntryActivity(
                        { projectId, taskId, week: wk, day },
                        tag,
                      )
                    }
                    renderNoteExtras={(entry) => (
                      <ActivityPicker
                        {...entry}
                        compact
                        overages={
                          entry.project.activities?.length
                            ? costingOverages(
                                entry.project,
                                data.settings,
                                entry.week,
                              )
                            : null
                        }
                        onTag={(activityId) =>
                          tagEntryActivity(
                            { ...entry, projectId: entry.project.id },
                            activityId,
                          )
                        }
                      />
                    )}
                    onNote={(projectId, taskId, wk, day) =>
                      setNoteTarget({ projectId, taskId, week: wk, day })
                    }
                    onAddLine={(project) => setLineTarget(project.id)}
                    onRemoveTaskLine={removeTaskLine}
                    onLeave={toggleLeave}
                    onEdit={(p, phaseId = null) => {
                      setFocusPhase(phaseId);
                      setEdit(p);
                      setPanel('project');
                    }}
                    onFrontload={(project) =>
                      setFrontloadTarget({ id: project.id })
                    }
                    onSuggestFrontload={(project, prompt) =>
                      setFrontloadTarget({
                        id: project.id,
                        prompt: true,
                        amount: prompt.amount,
                        adjustment: prompt.adjustment,
                      })
                    }
                    onRemove={setRemoveTarget}
                    onAddLink={addProjectworksLink}
                    onMove={move}
                    onPlace={place}
                    onPlaceTask={placeTask}
                  />
                  {mobileView === 'projects' ? (
                    <MobileCards
                      projects={matching}
                      category={category}
                      heldGroups={heldGroups}
                      week={week}
                      days={days}
                      leave={leave}
                      leaveWeeks={data.settings.leaveWeeks}
                      onEntry={setEntry}
                      onTaskEntry={setTaskEntry}
                      onAddLine={(project) => setLineTarget(project.id)}
                      onRemoveTaskLine={removeTaskLine}
                      onEdit={(p, phaseId = null) => {
                        setFocusPhase(phaseId);
                        setEdit(p);
                        setPanel('project');
                      }}
                      onFrontload={(project) =>
                        setFrontloadTarget({ id: project.id })
                      }
                    />
                  ) : (
                    <MobileDays
                      projects={matching}
                      week={week}
                      days={days}
                      leave={leave}
                      onEntry={setEntry}
                      onTaskEntry={setTaskEntry}
                    />
                  )}{' '}
                  {matching.length === 0 && (
                    <div className="no-results">
                      <h3>No projects match</h3>
                      <p>
                        Clear the current search or filter to see the whole
                        week.
                      </p>
                      <button
                        onClick={() => {
                          setQuery('');
                          setFilter('all');
                        }}
                      >
                        Clear filters
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
            <Insights
              projects={visible}
              week={week}
              leaveWeeks={data.settings.leaveWeeks}
            />
          </section>
        )}
        <nav className="phone-dock" aria-label="Mobile workspace">
          <button
            onClick={() =>
              document.querySelector('.week-head').scrollIntoView()
            }
          >
            Week
          </button>
          <button
            onClick={() => document.querySelector('.insights').scrollIntoView()}
          >
            Usage
          </button>
          <button
            onClick={() =>
              setView(view === 'financials' ? 'timesheet' : 'financials')
            }
          >
            {view === 'financials' ? 'Time' : 'Money'}
          </button>
          <button onClick={() => setPanel('manage')}>Projects</button>
          <button onClick={() => setPanel('file')}>File</button>
        </nav>
      </main>
      {notice && (
        <div className={`toast ${notice.type}`} role="status">
          <span>
            {String(
              notice.text ||
                'Something went wrong. Open File to export a backup.',
            )}
          </span>
          <button
            onClick={() => setNotice(null)}
            aria-label="Dismiss notification"
          >
            ×
          </button>
        </div>
      )}
      <ProjectModal
        focusPhase={focusPhase}
        isOpen={panel === 'project'}
        onClose={() => {
          setPanel(returnToManage ? 'manage' : null);
          setFocusPhase(null);
          setEdit(null);
          setReturnToManage(false);
        }}
        onSave={saveProject}
        onReuse={setReusing}
        initial={edit}
        projects={data.projects}
        visibleProjects={visible}
        weekKey={week}
        hourlyRate={hourlyRateOf(data.settings)}
        perDay={hoursPerDay(data.settings)}
        rateLevels={rateLevelsOf(data.settings)}
        roleName={levelOf(data.settings, data.settings.roleLevelId)?.name || null}
      />
      {panel === 'import' && (
        <ImportModal
          onClose={() => setPanel(null)}
          existingProjects={data.projects}
          onImport={importData}
        />
      )}
      <ManageProjectsModal
        isOpen={panel === 'manage'}
        onClose={() => setPanel(null)}
        projects={data.projects}
        updateProject={manageUpdate}
        deleteProject={(id) => {
          setPanel(null);
          deletePermanent(id);
        }}
        onImport={() => setPanel('import')}
        onSample={addSample}
        onAdd={() => {
          setEdit(null);
          setReturnToManage(true);
          setPanel('project');
        }}
        onEdit={(project) => {
          setEdit(project);
          setReturnToManage(true);
          setPanel('project');
        }}
      />
      <ConfirmDeleteModal
        key={removeTarget?.id || 'closed'}
        isOpen={!!removeTarget}
        onClose={() => setRemoveTarget(null)}
        project={removeTarget}
        onDeleteThisWeek={() => hide(removeTarget.id, week, true)}
        onDeleteThisWeekOnwards={() => hide(removeTarget.id, week)}
        onDeleteNextWeekOnwards={() =>
          hide(removeTarget.id, shiftWeek(week, 1))
        }
        onDeleteAllWeeks={() => deletePermanent(removeTarget.id)}
      />
      {panel === 'settings' && (
        <Settings
          settings={data.settings}
          focus={settingsFocus}
          onClose={() => {
            setPanel(null);
            setSettingsFocus(null);
          }}
          onSave={(settings) => {
            setData((d) => ({ ...d, settings }));
            setPanel(null);
            setSettingsFocus(null);
          }}
        />
      )}
      {noteProject && (
        <EntryNoteModal
          key={`${noteTarget.projectId}:${noteTarget.taskId}:${noteTarget.week}:${noteTarget.day}`}
          project={noteProject}
          taskName={
            noteTarget.taskId
              ? noteProject.tasks?.find((task) => task.id === noteTarget.taskId)
                  ?.name || 'Task'
              : 'General'
          }
          week={noteTarget.week}
          day={noteTarget.day}
          hours={
            noteTarget.taskId
              ? noteProject.taskEntries?.[noteTarget.taskId]?.[
                  noteTarget.week
                ]?.[noteTarget.day]
              : noteProject.entries?.[noteTarget.week]?.[noteTarget.day]
          }
          note={entryNote(
            noteProject,
            noteTarget.taskId,
            noteTarget.week,
            noteTarget.day,
          )}
          onSave={(text) => saveEntryNote(noteTarget, text)}
          renderExtras={(note) => (
            <ActivityPicker
              project={noteProject}
              taskId={noteTarget.taskId}
              week={noteTarget.week}
              day={noteTarget.day}
              note={note}
              onTag={(activityId) => tagEntryActivity(noteTarget, activityId)}
            />
          )}
          onClose={closeNote}
        />
      )}
      {capacityDetails && (
        <CapacityModal
          allProjects={data.projects}
          settings={data.settings}
          projects={visible}
          week={week}
          leaveWeeks={data.settings.leaveWeeks}
          totals={totals}
          onClose={() => setCapacityDetails(false)}
          onFillCapacity={fillCapacityWithDevelopment}
        />
      )}
      {frontloadTarget &&
        data.projects.find((project) => project.id === frontloadTarget.id) && (
          <FrontloadModal
            totals={totals}
            project={data.projects.find(
              (project) => project.id === frontloadTarget.id,
            )}
            week={week}
            leaveWeeks={data.settings.leaveWeeks}
            title={
              frontloadTarget.adjustment
                ? 'Adjust frontloaded hours?'
                : frontloadTarget.prompt
                  ? 'Frontload additional hours?'
                  : 'Frontload hours'
            }
            initialAmount={frontloadTarget.amount}
            preferInitial={frontloadTarget.adjustment}
            onClose={() => setFrontloadTarget(null)}
            onSave={(amount) => saveFrontload(frontloadTarget.id, week, amount)}
          />
        )}
      {lineTarget && (
        <ProjectLineModal
          projects={data.projects.map((project) => ({
            ...project,
            __visibleNow: visible.some((item) => item.id === project.id),
          }))}
          week={week}
          initialProjectId={lineTarget === true ? null : lineTarget}
          onClose={() => setLineTarget(null)}
          onAddTask={(id, task, targetWeek) => {
            showProjectForWeek(id, targetWeek);
            pinTaskLine(id, task, targetWeek);
          }}
          onAddProject={showProjectForWeek}
          onAddPhase={(id, name, targetWeek) => {
            const project = data.projects.find((item) => item.id === id);
            const result = project
              ? addPhaseLineRecord(project, name, targetWeek, uuid())
              : { error: 'That project no longer exists.' };
            if (result.error) return result;
            showProjectForWeek(id, targetWeek);
            setData((d) => ({
              ...d,
              projects: d.projects.map((item) =>
                item.id === id
                  ? addPhaseLineRecord(item, name, targetWeek, result.taskId)
                      .project
                  : item,
              ),
            }));
            return result;
          }}
          onManage={() => {
            setLineTarget(null);
            setPanel('manage');
          }}
        />
      )}
      {panel === 'file' && (
        <FilePanel
          attached={!!file}
          lost={!file && fileStatus === 'error' && !!fileName}
          fileName={fileName}
          status={saveStatusText}
          dirty={dirty}
          supported={supportsFileSystemAccess()}
          onClose={() => setPanel(null)}
          onOpen={openFile}
          onCreate={saveAs}
          needsAttention={fileStatus === 'error' || fileStatus === 'permission'}
          onSaveNow={() => saveAttachedFile({ notify: true })}
          onRefresh={refreshFile}
          onExport={() => {
            downloadBackup(backupPayload(data.projects, data.settings));
            setNotice({ type: 'success', text: 'Exported a backup copy.' });
          }}
          onExportCsv={() => {
            downloadTimesheetCsv(data.projects);
            setNotice({
              type: 'success',
              text: 'Exported the complete timesheet as CSV.',
            });
          }}
          onManage={() => setPanel('manage')}
        />
      )}
      {/* Last, so a confirmation asked from a panel (File → open another
          file) sits above that panel rather than under its backdrop. */}
      {confirm && (
        <ConfirmAction
          confirmation={confirm}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
    </LevelsContext.Provider>
  );
}
