import {
  supportsFileSystemAccess,
  workspaceSignature,
} from './backupService.js';
import { migrateBackup } from './utils.js';

// The browser copy of the workspace is shared by every open TimeMaster tab.
// Each change to it carries a new `revision`. A tab only writes over a
// revision it has shown or written itself, so an older tab can never put its
// copy over newer work; it shows the newer copy instead.

// How App starts from a stored session (null for a first visit).
export function restoreSession(session, blank) {
  const data = session?.data ? migrateBackup(session.data) : blank,
    signature = workspaceSignature(data),
    handle = session?.fileHandle || null,
    // The file this workspace was saving to. Older records only kept it
    // inside fileRevision.
    attachedName =
      session?.attachedName ||
      (handle ? handle.name : session?.fileRevision?.name) ||
      null,
    // Migration can fill defaults the stored copy lacks (archived: false,
    // sorted days), so a copy that matched the file still counts as saved, and
    // the file's own content stays recognised as ours.
    matchedFile =
      !!session?.savedSignature &&
      session.savedSignature === workspaceSignature(session.data),
    savedAt = session?.lastSavedAt || session?.fileRevision?.lastModified;
  return {
    data,
    signature,
    handle,
    attachedName,
    // The browser could not keep its link to the file (it cannot store the
    // handle again once it loses track of the file), so the file has to be
    // picked again before saves reach it.
    lost: !handle && !!attachedName && supportsFileSystemAccess(),
    saved: matchedFile
      ? signature
      : session?.savedSignature || (handle ? signature : ''),
    savedAt: savedAt ? new Date(savedAt) : null,
  };
}

// Whether a stored session came from another tab: its revision is one this
// tab has neither shown nor written. Copies without a revision predate this.
export const isNewerSession = (session, known) =>
  Boolean(session?.revision) && !known.includes(session.revision);

// Whether two handles point at the same file.
export async function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return a === b || (await a.isSameEntry(b));
  } catch {
    return false;
  }
}

// Tells other open tabs that the browser copy changed, and hears from them.
export function openTabChannel(onChange) {
  if (typeof BroadcastChannel !== 'function')
    return { announce() {}, close() {} };
  const channel = new BroadcastChannel('timemaster.workspace');
  channel.onmessage = onChange;
  return {
    announce: () => channel.postMessage('saved'),
    close: () => channel.close(),
  };
}

// Runs one step on the attached file at a time, across every tab: two saves
// never overlap, so an older one cannot land last, and a read never sees the
// file from before a save that is still landing.
let lastStep = Promise.resolve();
export function oneAtATime(task) {
  const step = lastStep.then(() => oneTabAtATime(task));
  lastStep = step.catch(() => {});
  return step;
}
async function oneTabAtATime(task) {
  let started = false;
  try {
    return await navigator.locks.request('timemaster.file', () => {
      started = true;
      return task();
    });
  } catch (error) {
    if (started) throw error;
    // No locks here (an older browser, or a page opened from disk).
    return task();
  }
}
