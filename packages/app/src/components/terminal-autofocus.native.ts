// Native panes have no document or DOM overlays to wait for.
export function requestTerminalAutofocus(focus: () => void): (() => void) | undefined {
  focus();
  return undefined;
}
