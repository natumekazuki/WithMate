import { useState } from "react";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import type { SessionScheduleWindowApi } from "../../../src-shared/session/session-schedule-window-contract.js";
import { ButtonContent } from "../../ui/button-content.js";
import { ErrorDetailsButton } from "../../ui/error-details.js";

/** Session 側から同じ Home の Schedules 画面を対象個体で絞って開く操作。 */
export function SessionSchedulesControl({
  api,
  target,
  disabled,
}: {
  api: Pick<SessionScheduleWindowApi, "openHomeSchedules">;
  target: SessionTarget;
  disabled?: boolean;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");

  /** 対象 Main または通常 Auxiliary の個体で絞り込んだ Home Schedules を開く。 */
  const handleOpen = async () => {
    if (opening || disabled) return;
    setOpening(true);
    setError("");
    try {
      await api.openHomeSchedules({ target });
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Could not open Schedules.",
      );
    } finally {
      setOpening(false);
    }
  };

  return (
    <span className="composer-schedules-control">
      <button
        type="button"
        className="composer-instructions-trigger composer-schedules-trigger"
        disabled={disabled || opening}
        aria-busy={opening || undefined}
        onClick={() => void handleOpen()}
      >
        <ButtonContent busy={opening} busyLabel="Opening Schedules">
          Schedules
        </ButtonContent>
      </button>
      {error ? (
        <ErrorDetailsButton
          label="Open Schedules Error Details"
          message={error}
        />
      ) : null}
    </span>
  );
}
