import type { CoordinationIdentity } from "../../src-shared/coordination/coordination-contract.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";
import { sessionContextMenuTrigger } from "../ui/session-context-menu-trigger.js";

/** 右クリックと ContextMenu キーを、開く操作とは分けて同じ保存済み相談へ渡す。 */
export function coordinationShareMenu(
  id: string,
  initiator: CoordinationIdentity,
) {
  return sessionContextMenuTrigger((point) => {
    void getWithMateApi()
      ?.showCoordinationShareMenu?.({
        target: { kind: "coordination", id, initiator },
        point,
      })
      .then((result) => {
        if (result.status === "failed") showOpenPathFeedback(result.message);
      })
      .catch(() =>
        showOpenPathFeedback("Consultation link could not be copied."),
      );
  });
}
