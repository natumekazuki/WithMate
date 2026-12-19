import { isDeepStrictEqual } from "node:util";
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
  auxiliary?: { id: string; incarnationId: string };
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
  /** 開窓できない Main も、ID の重複を判定するときは除外しない。 */
  hasSavedMain(id: string): Promise<boolean>;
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
const mismatch = "The linked Session does not match its saved owner.";

/** 同じ ID の保存個体が一意な場合だけ、その世代と所有 Window を確定する。 */
export async function resolveSessionLinkDestination(
  lookup: SessionLinkLookup,
  sessionId: string,
): Promise<SessionLinkDestination | string> {
  const [main, child] = await Promise.all([
    lookup.readMain(sessionId),
    lookup.readAuxiliary(sessionId),
  ]);
  if (child && (main || (await lookup.hasSavedMain(sessionId))))
    return "The linked Session ID matches more than one saved Session.";
  if (main) {
    if (main.sessionKind !== "default") return mismatch;
    return {
      mainId: main.id,
      mainIncarnationId: getSessionIncarnationId(main),
    };
  }
  if (!child) return missing;
  const [owner, caller] = await Promise.all([
    lookup.readMain(child.parentSessionId),
    lookup.readManagedCaller(child.id),
  ]);
  if (!owner || owner.sessionKind !== "default") return mismatch;
  const mainIncarnationId = getSessionIncarnationId(owner);
  if (caller) {
    if (
      sessionTargetMainId(caller) !== owner.id ||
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
    mainId: owner.id,
    mainIncarnationId,
    auxiliary: { id: child.id, incarnationId: child.createdAt },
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
    const destination = await resolveSessionLinkDestination(
      lookup,
      target.sessionId,
    );
    await assertCurrent();
    if (typeof destination === "string")
      return { status: "failed", message: destination };
    await open(destination, async () => {
      const latest = await resolveSessionLinkDestination(
        lookup,
        target.sessionId,
      );
      await assertCurrent();
      if (!isDeepStrictEqual(latest, destination))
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
