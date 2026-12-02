// Host-only notes for a stream: kept in this browser's localStorage, never sent anywhere and never drawn on the canvas.

export const NOTES_MAX_CHARS = 20000;

export const notesKey = (streamId: string): string => `streambird:studio:notes:v1:${streamId}`;

export function noteStats(text: string): { words: number; chars: number } {
  const trimmed = text.trim();
  return { words: trimmed === '' ? 0 : trimmed.split(/\s+/).length, chars: text.length };
}

export function loadNotes(streamId: string): string {
  try {
    return localStorage.getItem(notesKey(streamId)) ?? '';
  } catch {
    return '';
  }
}

export function saveNotes(streamId: string, text: string): void {
  try {
    if (text === '') localStorage.removeItem(notesKey(streamId));
    else localStorage.setItem(notesKey(streamId), text);
  } catch {
    // best-effort: notes are a convenience
  }
}
