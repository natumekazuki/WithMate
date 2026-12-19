import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  getSessionIncarnationId,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import {
  sessionTargetMainId,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import type {
  SessionOpenLinkTarget,
  WithMateOpenLinkResult,
} from "../../src-shared/window/withmate-open-link.js";
import type { ManagedSubagentWindowSelection } from "../../src-shared/window/withmate-window-types.js";
import {
  matchesRelatedSession,
  type RelatedSession,
} from "./session-relationship-resolver.js";

/** 所有 Window に渡す表示先。通常の Auxiliary と管理子で経路を取り違えない。 */
export type SessionLinkDestination = {
  mainId: string;
  mainIncarnationId: string;
  auxiliaryId?: string;
  managedSubagent?: ManagedSubagentWindowSelection;
};

/** アプリの保存世代に結び付けた、リンク解決に必要な読み取りだけ。 */
type SessionLinkLookup = {
  /** 開窓できる準備済みの Main の所属種別と世代を読む。 */
  readMain(
    id: string,
  ): Promise<
    | Pick<SessionSummary, "id" | "incarnationId" | "sessionKind">
    | null
    | undefined
  >;
  /** 会話本文は取得せず、保存済みの補助会話の所属と世代を読む。 */
  readAuxiliary(
    id: string,
  ): Promise<
    | Pick<AuxiliarySessionSummary, "id" | "parentSessionId" | "createdAt">
    | null
    | undefined
  >;
  /** 管理されている場合だけ、保存された実呼出元を返す。 */
  readManagedCaller(id: string): Promise<SessionTarget | null>;
  /** 呼出元が保存されている場合に、所属を照合するための情報を返す。 */
  readCaller(caller: SessionTarget): Promise<RelatedSession | null>;
};

const missing = "The linked Session could not be found.";
const replaced = "The linked Session was replaced.";
const mismatch = "The linked Session does not match its saved owner.";

/** URLの種別と保存済み個体を照合し、親や管理子の呼出元をURLから推測しない。 */
export async function resolveSessionLinkDestination(
  lookup: SessionLinkLookup,
  target: SessionOpenLinkTarget,
): Promise<SessionLinkDestination | string> {
  if (target.sessionKind === "main") {
    const main = await lookup.readMain(target.sessionId);
    if (!main) return missing;
    if (getSessionIncarnationId(main) !== target.incarnationId) return replaced;
    if (main.sessionKind !== "default") return mismatch;
    return { mainId: main.id, mainIncarnationId: target.incarnationId };
  }
  const [child, caller] = await Promise.all([
    lookup.readAuxiliary(target.sessionId),
    lookup.readManagedCaller(target.sessionId),
  ]);
  if (!child) return missing;
  if (child.createdAt !== target.incarnationId) return replaced;
  if (Boolean(caller) !== (target.sessionKind === "managed")) return mismatch;
  const main = await lookup.readMain(child.parentSessionId);
  if (!main || main.sessionKind !== "default") return mismatch;
  const mainIncarnationId = getSessionIncarnationId(main);
  if (caller) {
    if (
      sessionTargetMainId(caller) !== main.id ||
      (caller.kind === "main"
        ? caller.incarnationId
        : caller.mainIncarnationId) !== mainIncarnationId
    )
      return mismatch;
    const savedCaller = await lookup.readCaller(caller);
    if (
      !savedCaller ||
      savedCaller.managedCaller ||
      !matchesRelatedSession(savedCaller, caller)
    )
      return mismatch;
  }
  return {
    mainId: main.id,
    mainIncarnationId,
    auxiliaryId: child.id,
    ...(caller
      ? { managedSubagent: { caller, childIncarnationId: child.createdAt } }
      : {}),
  };
}

/** 照合失敗は対象固有の案内にし、Window/ストレージの例外は公開しない。 */
export async function openSavedSessionLink(
  lookup: SessionLinkLookup,
  target: SessionOpenLinkTarget,
  assertCurrent: () => void | Promise<void>,
  open: (
    destination: SessionLinkDestination,
    assertTarget: () => Promise<void>,
  ) => Promise<unknown>,
): Promise<WithMateOpenLinkResult> {
  try {
    const destination = await resolveSessionLinkDestination(lookup, target);
    await assertCurrent();
    if (typeof destination === "string")
      return { status: "failed", message: destination };
    await open(destination, async () => {
      const latest = await resolveSessionLinkDestination(lookup, target);
      await assertCurrent();
      if (JSON.stringify(latest) !== JSON.stringify(destination))
        throw new Error("Saved Session link destination changed.");
    });
    return { status: "opened" };
  } catch {
    return {
      status: "failed",
      message: "The linked Session could not be opened.",
    };
  }
}
