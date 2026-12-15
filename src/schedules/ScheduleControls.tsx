import type { ComponentProps, Ref } from "react";
import {
  ComposerIcon,
  type ComposerIconName,
} from "../chat/composer/composer-icon.js";
import { ButtonContent } from "../ui/button-content.js";

/** Session picker と標準 select で揃える山形。 */
export function ScheduleChevron({
  direction = "down",
}: {
  direction?: "down" | "left" | "right";
}) {
  return (
    <svg
      className="schedule-chevron"
      data-direction={direction}
      aria-hidden="true"
      viewBox="0 0 16 16"
      width="14"
      height="14"
    >
      <path
        d="M4 6l4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 選択とフォーカスはネイティブ select のまま、矢印だけを Picker と共用する。 */
export function ScheduleSelect(props: ComponentProps<"select">) {
  return (
    <span className="schedule-native-select">
      <select {...props} />
      <ScheduleChevron />
    </span>
  );
}

/** Schedules の移動・再開と共通ボタンの操作に使えるアイコン。 */
type ScheduleActionIcon =
  | ComposerIconName
  | "back"
  | "next"
  | "more"
  | "pause"
  | "play"
  | "copy"
  | "trash";

/** 対象付きの操作名を残し、処理中は同じ領域にスピナーだけを表示する。 */
export function ScheduleActionButton({
  label,
  icon,
  busy = false,
  danger = false,
  disabled,
  buttonRef,
  onClick,
}: {
  label: string;
  icon: ScheduleActionIcon;
  busy?: boolean;
  danger?: boolean;
  disabled?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  const shape =
    icon === "back" || icon === "next" || icon === "more" ? (
      <ScheduleChevron
        direction={
          icon === "back" ? "left" : icon === "next" ? "right" : "down"
        }
      />
    ) : icon === "pause" || icon === "play" ? (
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
        <path
          d={icon === "pause" ? "M6 5h4v14H6zm8 0h4v14h-4z" : "M8 5v14l11-7z"}
        />
      </svg>
    ) : icon === "trash" ? (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7" />
      </svg>
    ) : icon === "copy" ? (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M8.5 15.5H7A2.5 2.5 0 0 1 4.5 13V7A2.5 2.5 0 0 1 7 4.5h6A2.5 2.5 0 0 1 15.5 7v1.5" />
        <rect x="8.5" y="8.5" width="11" height="11" rx="3" />
      </svg>
    ) : (
      <ComposerIcon name={icon} />
    );
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`drawer-toggle compact ${danger ? "danger" : "secondary"} schedule-action-button`}
      aria-label={label}
      title={label}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={onClick}
    >
      <ButtonContent busy={busy}>{shape}</ButtonContent>
    </button>
  );
}
