// TUIs such as Claude Code read a fast multi-character burst as a paste and
// swallow a trailing Enter, so Enter goes out as its own keypress after a gap.
export const SUBMIT_ENTER_DELAY_MS = 50;

// Returns whether the text went out; `send` says no while the terminal is
// reconnecting.
export function submitLine(send, text) {
  if (!send(text)) return false;
  setTimeout(() => send('\r'), SUBMIT_ENTER_DELAY_MS);
  return true;
}
