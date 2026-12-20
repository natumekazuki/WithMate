import { createContext, useState } from "react";
import type { PreviewColorMode } from "../../src-shared/window/preview-color-mode.js";

/** Markdown 内の図へプレビューの配色を渡す。通常のチャット本文には適用しない。 */
export const PreviewColorContext = createContext<PreviewColorMode | undefined>(
  undefined,
);

/** 配色は表示個体だけが持ち、別のファイルへ遷移すると白へ戻る。 */
export function usePreviewColorMode(identity?: object) {
  const [darkPreview, setDarkPreview] = useState<{ identity?: object } | null>(
    null,
  );
  const dark = darkPreview !== null && darkPreview.identity === identity;
  if (darkPreview !== null && !dark) setDarkPreview(null);
  const mode: PreviewColorMode = dark ? "dark" : "light";
  return {
    mode,
    className: `preview-color-${mode}`,
    /** 現在の表示個体にだけ暗色を割り当てる。 */
    toggle: () =>
      setDarkPreview((current) =>
        current?.identity === identity && current !== null
          ? null
          : { identity },
      ),
  };
}

/** 内容の配色だけを切り替える、各プレビューで共通のトグル。 */
export function PreviewColorToggle({
  mode,
  onToggle,
  disabled,
}: {
  mode: PreviewColorMode;
  onToggle: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="preview-color-toggle"
      aria-label="Dark Preview"
      aria-pressed={mode === "dark"}
      title="Dark Preview"
      disabled={disabled}
      onClick={onToggle}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 2a6 6 0 0 1 0 12Z" fill="currentColor" />
      </svg>
    </button>
  );
}
