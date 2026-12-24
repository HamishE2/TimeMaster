import { SCHEMA_VERSION, migrateBackup } from './utils.js';

// The attached file is a plain copy of the workspace. The browser copy
// (IndexedDB) is the working copy and is always saved; writing the file
// replaces its whole content. Syncing it (for example with OneDrive) is the
// operating system's job, so TimeMaster treats it as an ordinary local file.

export const backupPayload = (projects, settings) => ({
  schemaVersion: SCHEMA_VERSION,
  exportedAt: new Date().toISOString(),
  projects,
  settings,
});

export const workspaceSignature = (data) =>
  JSON.stringify({
    schemaVersion: data?.schemaVersion ?? SCHEMA_VERSION,
    projects: data?.projects ?? [],
    settings: data?.settings ?? {},
  });

export const supportsFileSystemAccess = () =>
  typeof window !== 'undefined' &&
  typeof window.showOpenFilePicker === 'function' &&
  typeof window.showSaveFilePicker === 'function';

// Saves a Blob through a temporary download link. The link is attached to the
// page while it is clicked (older Firefox ignores detached links) and the
// object URL outlives the click long enough for slower browsers to read it.
export function downloadBlob(blob, name) {
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = name;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
}

export function downloadBackup(data, name = 'TimeMaster-backup.json') {
  downloadBlob(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
    name,
  );
}

export const FILE_UNRESPONSIVE_CODE = 'FILE_HANDLE_UNRESPONSIVE';
export const FILE_TIMEOUT_MS = 10000;
// A permission prompt waits on the person, so it gets longer than file I/O.
export const PERMISSION_TIMEOUT_MS = 60000;

export class FileUnresponsiveError extends Error {
  constructor(name) {
    super(
      `The browser stopped responding while reaching ${name || 'the attached file'}. Choose Reattach and save in File and pick the file again; your changes in this tab are kept.`,
    );
    this.name = 'FileUnresponsiveError';
    this.code = FILE_UNRESPONSIVE_CODE;
  }
}

// A file handle can stall forever (for example when the browser loses track
// of the file), so every call is time-boxed.
export function withTimeout(promise, ms, name) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new FileUnresponsiveError(name)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function readHandle(handle, timeoutMs = FILE_TIMEOUT_MS) {
  const file = await withTimeout(handle.getFile(), timeoutMs, handle.name);
  const text = await withTimeout(file.text(), timeoutMs, handle.name);
  return {
    handle,
    data: migrateBackup(JSON.parse(text)),
    name: file.name,
    lastModified: file.lastModified,
  };
}

export class FileChangedError extends Error {
  constructor(name, signature) {
    super(`${name} was changed somewhere else since TimeMaster last saved it.`);
    this.name = 'FileChangedError';
    // What the file holds, so replacing it can be agreed to.
    this.signature = signature;
  }
}

// Throws FileChangedError unless the file still holds one of the `expected`
// signatures. A missing or empty file has nothing to lose.
export async function checkUnchanged(handle, expected, timeoutMs = FILE_TIMEOUT_MS) {
  // Older copies lack defaults that opening them fills in. A missing
  // createdAt is filled with the time of opening, so it is left out.
  const comparable = (text) => {
    try {
      const { projects, settings } = migrateBackup(JSON.parse(text));
      return workspaceSignature({
        projects: projects.map((project) => ({
          ...project,
          createdAt: undefined,
        })),
        settings,
      });
    } catch {
      return text;
    }
  };
  let text;
  try {
    const file = await withTimeout(handle.getFile(), timeoutMs, handle.name);
    text = await withTimeout(file.text(), timeoutMs, handle.name);
  } catch (error) {
    if (error?.name === 'NotFoundError') return;
    throw error;
  }
  const found = comparable(text);
  if (text.trim() && !expected.some((known) => comparable(known) === found))
    throw new FileChangedError(handle.name, found);
}

// Asks to read and save an attached file. Browsers only raise the prompt for a
// click, and forget the answer once every TimeMaster tab is closed. Resolves
// to whether saving is allowed, and whether access may have come back just now:
// it was asked for and given, or the question may still be answered.
export async function askForAccess(handle) {
  if (typeof handle.queryPermission !== 'function')
    return { canSave: true, regained: false };
  const permission = { mode: 'readwrite' },
    allowed = async (promise, ms) =>
      (await withTimeout(promise, ms, handle.name)) === 'granted';
  try {
    if (await allowed(handle.queryPermission(permission), FILE_TIMEOUT_MS))
      return { canSave: true, regained: false };
    const canSave = await allowed(
      handle.requestPermission(permission),
      PERMISSION_TIMEOUT_MS,
    );
    return { canSave, regained: canSave };
  } catch (error) {
    // Refused, ignored or not available: the file may still be readable.
    return {
      canSave: false,
      regained: error?.code === FILE_UNRESPONSIVE_CODE,
    };
  }
}

// Asks to read an attached file again for a click on "Refresh from file", when
// the browser has forgotten its permission. Resolves as askForAccess does.
export async function allowRefresh(handle) {
  const access = await askForAccess(handle);
  if (
    !access.canSave &&
    (await withTimeout(
      handle.queryPermission({ mode: 'read' }),
      FILE_TIMEOUT_MS,
      handle.name,
    )) !== 'granted'
  )
    throw Object.assign(
      new Error(
        `TimeMaster needs your permission to open ${handle.name}. Choose Refresh from file again and allow it.`,
      ),
      { regained: access.regained },
    );
  return access;
}

// Picks a file to open: its handle, still to be read, or its content where the
// browser gives no handle.
export async function openBackup() {
  if (supportsFileSystemAccess()) {
    const [handle] = await window.showOpenFilePicker({
      multiple: false,
      types: [
        {
          description: 'TimeMaster JSON',
          accept: { 'application/json': ['.json'] },
        },
      ],
    });
    return { handle };
  }

  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    // Safari only opens pickers for inputs that are part of the page.
    document.body.appendChild(input);
    input.oncancel = () => {
      input.remove();
      reject(new DOMException('No file was chosen.', 'AbortError'));
    };
    input.onchange = async () => {
      input.remove();
      try {
        const file = input.files[0];
        if (!file) throw new DOMException('No file was chosen.', 'AbortError');
        const text = await file.text();
        resolve({
          handle: null,
          data: migrateBackup(JSON.parse(text)),
          name: file.name,
          lastModified: file.lastModified,
        });
      } catch (error) {
        reject(error);
      }
    };
    input.click();
  });
}

export async function chooseNewBackupHandle(suggestedName = 'TimeMaster.json') {
  if (!supportsFileSystemAccess()) return null;
  return window.showSaveFilePicker({
    suggestedName,
    types: [
      {
        description: 'TimeMaster JSON',
        accept: { 'application/json': ['.json'] },
      },
    ],
  });
}

export const FILE_PERMISSION_CODE = 'FILE_PERMISSION_REQUIRED';

export class FilePermissionError extends Error {
  constructor(name) {
    super(
      `TimeMaster needs your permission to keep saving ${name || 'the attached file'}. Choose Save now in File to allow it.`,
    );
    this.name = 'FilePermissionError';
    this.code = FILE_PERMISSION_CODE;
  }
}

// Writes the whole workspace to an attached file handle.
// `interactive` must only be true while handling a click: browsers refuse (or
// silently ignore) permission prompts without a user gesture, so an autosave
// reports FilePermissionError instead of asking.
// A write that times out can still land later; `onLate` is told when it does.
// `beforeWrite` runs once writing is allowed, told whether that had to be asked
// for, and stops the write by throwing. `onUnanswered` runs when the prompt was
// left open so long that it may still be answered after this gives up.
export async function writeHandle(
  handle,
  data,
  {
    timeoutMs = FILE_TIMEOUT_MS,
    permissionTimeoutMs = PERMISSION_TIMEOUT_MS,
    interactive = true,
    onLate = null,
    beforeWrite = null,
    onUnanswered = null,
  } = {},
) {
  const step = (promise, ms = timeoutMs) => withTimeout(promise, ms, handle.name);
  const permission = { mode: 'readwrite' },
    asks =
      typeof handle.queryPermission === 'function' &&
      (await step(handle.queryPermission(permission))) !== 'granted';
  if (asks) {
    if (!interactive || typeof handle.requestPermission !== 'function')
      throw new FilePermissionError(handle.name);
    const answer = await step(
      handle.requestPermission(permission),
      permissionTimeoutMs,
    ).catch(async (error) => {
      if (error?.code === FILE_UNRESPONSIVE_CODE) await onUnanswered?.();
      throw error;
    });
    if (answer !== 'granted')
      throw new Error('Permission to write the TimeMaster file was not granted.');
  }
  await beforeWrite?.(asks);

  const writable = await step(handle.createWritable()),
    writing = Promise.resolve()
      .then(() => writable.write(JSON.stringify(data, null, 2)))
      .then(() => writable.close());
  try {
    await step(writing, timeoutMs * 2);
  } catch (error) {
    writing.then(() => onLate?.(new Date())).catch(() => {});
    // Leave the file as it was rather than half-written.
    Promise.resolve()
      .then(() => writable.abort?.())
      .catch(() => {});
    throw error;
  }
  return new Date();
}
