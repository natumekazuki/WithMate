/** IME が変換に使うキーを、確定・取消などの画面操作と区別する。 */
export function isImeKeyboardEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}
