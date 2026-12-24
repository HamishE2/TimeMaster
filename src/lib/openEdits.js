import { flushSync } from 'react-dom';

// Hours and notes are kept when the person leaves their box. Closing the Mac
// app's window does not leave it, so this does the same thing first. The box
// goes before the note, since a note needs its hours.
export const COMMIT_OPEN_EDITS = 'timemaster:commit-open-edits';

export function commitOpenEdits() {
  flushSync(() => document.activeElement?.blur?.());
  flushSync(() => document.dispatchEvent(new Event(COMMIT_OPEN_EDITS)));
}
