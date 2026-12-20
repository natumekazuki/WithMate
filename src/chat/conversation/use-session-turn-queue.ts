import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { WithMateWindowApi } from "../../../src-shared/ipc/withmate-window-api.js";
import type { SessionTurnQueueReceipt } from "../../../src-shared/session/session-turn-queue.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import type { LiveSessionRunState } from "../../../src-shared/session/runtime-state.js";
import type { SessionTurnSubmission } from "../runtime/session-turn-submissions.js";

/** 予約キューの読取・変更購読・操作に使う API。提供されない機能を許容する。 */
export type SessionTurnQueueApi = Partial<
  Pick<
    WithMateWindowApi,
    | "listSessionTurnQueue"
    | "getSessionTurnQueueReceipt"
    | "listSessionTurnQueueReceipts"
    | "onSessionTurnQueueChanged"
    | "cancelQueuedSessionTurn"
    | "sendQueuedSessionInput"
    | "reorderQueuedSessionTurns"
  >
>;
const EMPTY_RECEIPTS: SessionTurnQueueReceipt[] = [];
/** セッションごとに実行中の受付と、確定履歴へ引き継ぐまで残す受付を分けた読取状態。 */
type QueueState = {
  owner: string;
  active: SessionTurnQueueReceipt[];
  bridges: SessionTurnQueueReceipt[];
  error: string;
  loading: boolean;
  ready: boolean;
  reconciledHistory?: {
    canonicalSignature: string;
    submissions: readonly SessionTurnSubmission[];
  };
};
/** 履歴との照合や読み直しを要するのは、新しい依頼か受付の更新。 */
const isSameSubmission = (
  previous: SessionTurnSubmission,
  next: SessionTurnSubmission,
) =>
  previous.requestId === next.requestId &&
  previous.receipt?.updatedAt === next.receipt?.updatedAt;
/** 予約行で進行中の操作に合わせ、対応するボタンの状態を出し分ける種別。 */
export type SessionTurnQueueActionKind =
  "cancel" | "input" | "move-up" | "move-down";
/** 保存済み予約順に対する一位置の移動方向。 */
export type SessionTurnQueueMoveDirection = "up" | "down";
/** 選択先を切り替えても旧キューの操作状態を表示しないための対象識別子と操作種別。 */
type QueueAction = {
  owner: string;
  id: string;
  kind: SessionTurnQueueActionKind;
};
/** 同じ受付・操作の結果を確認するまで残す診断。並べ替えは移動方向を区別しない。 */
type QueueActionFailure = {
  receipt: SessionTurnQueueReceipt;
  kind: "cancel" | "input" | "move";
  diagnostic?: string;
  guidance?: string;
  inputReceipt?: SessionTurnQueueReceipt;
  inputDestination?: QueueInputDestination;
};

/** 投入先の開始受付または履歴位置。追加入力自身の履歴位置とは区別する。 */
export type QueueInputAnchor = SessionTarget | null | number;
/** 開始時に確認できた位置を、正本受付が指す Turn と照合する。 */
type QueueInputDestination = { turnId: string; anchor: QueueInputAnchor };

/** 応答より先に正本が届いた場合に、操作診断へ渡す受付。 */
type ObservedQueueAction =
  | {
      kind: "cancel";
      receipt: SessionTurnQueueReceipt;
      result?: SessionTurnQueueReceipt;
    }
  | {
      kind: "input";
      receipt: SessionTurnQueueReceipt;
      result?: SessionTurnQueueReceipt;
      turnId?: string | null;
      destination?: QueueInputDestination;
    };

const EMPTY_ACTION_FAILURES: readonly QueueActionFailure[] = [];
const EMPTY_CANCELED_RECEIPTS: ReadonlyMap<string, SessionTurnQueueReceipt> =
  new Map();

/** 同じ Session の予約として確定した受付かを照合する。 */
export const sameQueueReceipt = (
  a: SessionTurnQueueReceipt,
  b: SessionTurnQueueReceipt,
) =>
  a.id === b.id &&
  a.requestId === b.requestId &&
  a.sessionId === b.sessionId &&
  a.incarnationId === b.incarnationId;

/** Turn の割り当てだけではなく、追加した入力が保存された受付だけを確定とする。 */
export const isConfirmedQueueInput = (receipt: SessionTurnQueueReceipt) =>
  receipt.state === "completed" &&
  receipt.turnId != null &&
  receipt.inputTurnId != null &&
  receipt.userMessageSeq != null;

/** Turn に割り当てられたが保存されず、中断になった追加入力を区別する。 */
export const isUnsavedQueueInputInterruption = (
  receipt: SessionTurnQueueReceipt,
) =>
  receipt.state === "interrupted" &&
  receipt.inputTurnId != null &&
  receipt.userMessageSeq === null;

/** キューの一覧に残る進行中の受付を、保存済みの終端と区別する。 */
const isActiveReceipt = ({ state }: SessionTurnQueueReceipt) =>
  state === "queued" || state === "starting" || state === "running";

/** 操作の応答を、同じ Session 世代で作り直された会話列にも届ける。 */
export class QueueActionDiagnostics {
  private snapshot = {
    failures: EMPTY_ACTION_FAILURES,
    canceled: EMPTY_CANCELED_RECEIPTS,
  };
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Set<ObservedQueueAction>();

  /** 診断が変わるまでは同じスナップショットを返す。 */
  readonly getSnapshot = () => this.snapshot;

  /** 表示中の会話列を購読に結び付ける。 */
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 操作の結果で診断が変わった場合だけ購読者に通知する。 */
  readonly update = (
    change: (
      current: readonly QueueActionFailure[],
    ) => readonly QueueActionFailure[],
  ) => {
    const failures = change(this.snapshot.failures);
    if (failures === this.snapshot.failures) return;
    this.publish({ ...this.snapshot, failures });
  };

  /** 読み取り中の列と再マウントされた列に同じ確定状態を届ける。 */
  private publish(next: typeof this.snapshot) {
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }

  /** 一覧の照合が操作応答より先に終わっても、その受付を診断の記録に使えるようにする。 */
  readonly observePending = (action: ObservedQueueAction) => {
    this.pending.add(action);
    return () => this.pending.delete(action);
  };

  /** 同一の手動 Steer について、操作時の受付と照合済みの正本を一緒に引き継ぐ。 */
  readonly observedInput = (receipt: SessionTurnQueueReceipt) => {
    const observations = [
      ...[...this.pending].flatMap((action) =>
        action.kind === "input" &&
        action.result &&
        sameQueueReceipt(action.receipt, receipt)
          ? [{ source: action.receipt, result: action.result }]
          : [],
      ),
      ...this.snapshot.failures.flatMap((action) =>
        action.kind === "input" &&
        action.inputReceipt &&
        sameQueueReceipt(action.receipt, receipt)
          ? [{ source: action.receipt, result: action.inputReceipt }]
          : [],
      ),
    ];
    return (
      observations.find(({ result }) => isConfirmedQueueInput(result)) ??
      observations.find(({ result }) => isUnsavedQueueInputInterruption(result))
    );
  };

  /** Turn を割り当てただけなら、照合した手動操作の診断は元の枠に残す。 */
  readonly unsavedInputSource = (receipt: SessionTurnQueueReceipt) => {
    if (
      (receipt.state !== "starting" && receipt.state !== "interrupted") ||
      receipt.inputTurnId == null ||
      receipt.userMessageSeq !== null
    )
      return undefined;
    const observed = this.observedInput(receipt);
    if (observed)
      return isUnsavedQueueInputInterruption(observed.result)
        ? observed.source
        : undefined;
    if (receipt.state !== "starting") return undefined;
    return [...this.pending, ...this.snapshot.failures].find(
      (action) =>
        action.kind === "input" && sameQueueReceipt(action.receipt, receipt),
    )?.receipt;
  };

  /** 列の再マウントで旧一覧がなくなっても、手動入力の同じ受付だけは照合対象に残す。 */
  readonly unresolvedInputs = () => [
    ...[...this.pending].flatMap((action) =>
      action.kind === "input" && !action.result ? [action.receipt] : [],
    ),
    ...this.snapshot.failures.flatMap((action) =>
      action.kind === "input" && !action.inputReceipt ? [action.receipt] : [],
    ),
  ];

  /** 開始情報を失う前に、この手動操作の投入先を同じ会話の診断へ引き継ぐ。 */
  readonly rememberInputDestinations = (
    resolve: (turnId: string) => QueueInputAnchor | undefined,
  ) => {
    for (const action of this.pending) {
      if (action.kind !== "input") continue;
      const turnId =
        action.result && isConfirmedQueueInput(action.result)
          ? action.result.turnId
          : action.turnId;
      if (!turnId || action.destination?.turnId === turnId) continue;
      const anchor = resolve(turnId);
      if (anchor !== undefined) action.destination = { turnId, anchor };
    }
    this.update((current) => {
      let changed = false;
      const next = current.map((action) => {
        const receipt = action.inputReceipt;
        if (
          action.kind !== "input" ||
          !receipt ||
          !isConfirmedQueueInput(receipt) ||
          !receipt.turnId ||
          action.inputDestination?.turnId === receipt.turnId
        )
          return action;
        const anchor = resolve(receipt.turnId);
        if (anchor === undefined) return action;
        changed = true;
        return {
          ...action,
          inputDestination: { turnId: receipt.turnId, anchor },
        };
      });
      return changed ? next : current;
    });
  };

  /** 確定した取消は解消し、保存された追加入力は回復失敗の診断を残したまま所属を更新する。 */
  readonly observeCanonical = (receipt: SessionTurnQueueReceipt) => {
    if (isActiveReceipt(receipt)) return;
    const canceledNow = receipt.state === "canceled";
    const confirmedInput = isConfirmedQueueInput(receipt);
    for (const action of this.pending) {
      if (!sameQueueReceipt(action.receipt, receipt)) continue;
      if (
        action.kind === "cancel"
          ? canceledNow
          : !action.result ||
            (confirmedInput && !isConfirmedQueueInput(action.result))
      )
        action.result = receipt;
    }
    const { failures, canceled } = this.snapshot;
    let changed = false;
    const remaining = failures.flatMap((action) => {
      if (!sameQueueReceipt(action.receipt, receipt)) return [action];
      if (action.kind === "cancel" && canceledNow) {
        changed = true;
        return [];
      }
      if (
        action.kind !== "input" ||
        (action.inputReceipt &&
          (!confirmedInput || isConfirmedQueueInput(action.inputReceipt)))
      )
        return [action];
      changed = true;
      return [{ ...action, inputReceipt: receipt }];
    });
    const known = canceled.get(receipt.requestId);
    const nextCanceled =
      canceledNow && (!known || !sameQueueReceipt(known, receipt))
        ? new Map(canceled).set(receipt.requestId, receipt)
        : canceled;
    if (changed || nextCanceled !== canceled)
      this.publish({
        failures: changed ? remaining : failures,
        canceled: nextCanceled,
      });
  };
}

/** 対象セッションのキューを購読し、ローカル送信・実行開始・保存済み履歴の間の受付を補完する。操作失敗時は再実行せず状態を読み直す。 */
export function useSessionTurnQueue(
  api: SessionTurnQueueApi | undefined,
  sessionId: string,
  incarnationId: string,
  enabled: boolean,
  canonicalUserSeqs: readonly number[] = [],
  submissions: readonly SessionTurnSubmission[] = [],
  liveRun?: LiveSessionRunState | null,
  reconciliationUserSeqs: readonly number[] = canonicalUserSeqs,
  cachedDiagnostics?: QueueActionDiagnostics,
) {
  const owner = `${sessionId}:${incarnationId}`;
  const [state, setState] = useState<QueueState>({
    owner,
    active: [],
    bridges: [],
    error: "",
    loading: true,
    ready: false,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const canonicalRef = useRef(new Set(canonicalUserSeqs));
  canonicalRef.current = new Set(canonicalUserSeqs);
  const canonicalSignature = canonicalUserSeqs.join(",");
  // 相手別ページは整合処理を要求できるが、Session 全体の履歴末尾が追いつくまで
  // 必要な受付情報を破棄することはできない。
  const reconciliationSignature = reconciliationUserSeqs.join(",");
  const submissionsRef = useRef(submissions);
  submissionsRef.current = submissions;
  const submissionSignature = submissions
    .map(
      (submission) =>
        `${submission.requestId}:${submission.receipt?.updatedAt ?? ""}`,
    )
    .join(",");
  const [revision, setRevision] = useState(0);
  const [pendingAction, setPendingAction] = useState<QueueAction | null>(null);
  const localDiagnostics = useMemo<QueueActionDiagnostics>(
    () => new QueueActionDiagnostics(),
    [owner],
  );
  const diagnostics = cachedDiagnostics ?? localDiagnostics;
  const { failures: actionFailures, canceled: canceledReceipts } =
    useSyncExternalStore(
      diagnostics.subscribe,
      diagnostics.getSnapshot,
      diagnostics.getSnapshot,
    );
  const updateActionFailures = diagnostics.update;
  const observeCanonical = diagnostics.observeCanonical;
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const [announcement, setAnnouncement] = useState<{
    owner: string;
    message: string;
  } | null>(null);
  const actionRef = useRef<QueueAction | null>(null);
  const generation = useRef(0);
  const reload = useCallback(() => setRevision((current) => current + 1), []);
  /** 履歴・ローカル送信の引き継ぎにまだ必要な受付だけを残す。 */
  const retainBridge = useCallback(
    (receipt: SessionTurnQueueReceipt) =>
      submissionsRef.current.some(
        (submission) => submission.requestId === receipt.requestId,
      ) ||
      (receipt.userMessageSeq === null
        ? receipt.state !== "canceled"
        : !canonicalRef.current.has(receipt.userMessageSeq)),
    [],
  );
  const startedId =
    liveRun?.sessionId === sessionId &&
    liveRun.queueReceipt?.incarnationId === incarnationId
      ? liveRun.queueReceipt.id
      : undefined;
  const startedSeq = startedId
    ? liveRun?.queueReceipt?.userMessageSeq
    : undefined;
  const startedTurnId = startedId ? liveRun?.sessionTurnId : undefined;
  useLayoutEffect(() => {
    if (!enabled || !startedId || startedSeq === undefined || !startedTurnId)
      return;
    // 実行開始は確定済み。開始前に始まった読み取りは破棄する。
    // 新しい正本の読み取りでキューのスナップショットが置き換わるまでは、この識別情報を保持する。
    ++generation.current;
    setState((current) => {
      if (current.owner !== owner) return current;
      const existing =
        [...current.active, ...current.bridges].find(
          (receipt) => receipt.id === startedId,
        ) ??
        submissionsRef.current.find(
          (submission) => submission.receipt?.id === startedId,
        )?.receipt;
      if (
        !existing ||
        existing.inputTurnId ||
        (existing.state !== "queued" && existing.state !== "starting")
      )
        return current;
      const started = {
        ...existing,
        state: "running" as const,
        turnId: startedTurnId,
        userMessageSeq: startedSeq,
      };
      return {
        ...current,
        active: [
          ...current.active.filter((receipt) => receipt.id !== startedId),
          started,
        ],
        bridges: current.bridges.filter((receipt) => receipt.id !== startedId),
      };
    });
    reload();
  }, [enabled, owner, startedId, startedSeq, startedTurnId, reload]);
  const observedCanonical = useRef({
    owner,
    signature: reconciliationSignature,
  });
  const observedSubmissions = useRef({ owner, enabled, submissions });
  useEffect(() => {
    setPendingAction(null);
  }, [owner]);
  useEffect(() => {
    const previous = observedSubmissions.current;
    const current = submissionsRef.current;
    observedSubmissions.current = { owner, enabled, submissions: current };
    // 確定した取消をローカル表示から除いたこと自体では、未確認の別受付を再照会しない。
    if (
      enabled &&
      previous.enabled &&
      previous.owner === owner &&
      current.some(
        (next) =>
          !previous.submissions.some((old) => isSameSubmission(old, next)),
      )
    )
      reload();
  }, [owner, enabled, submissionSignature, reload]);
  useEffect(() => {
    const previous = observedCanonical.current;
    observedCanonical.current = { owner, signature: reconciliationSignature };
    if (
      !enabled ||
      previous.owner !== owner ||
      previous.signature === reconciliationSignature
    )
      return;
    const known =
      stateRef.current.owner === owner
        ? [...stateRef.current.active, ...stateRef.current.bridges]
        : [];
    // 正本が先に届く場合でも、受付情報にユーザー入力の seq がまだ紐付いていないローカルリクエストを解決する必要がある。
    if (
      submissionsRef.current.some(
        (submission) =>
          reconciliationUserSeqs.some(
            (seq) => seq >= submission.historyMessageCount,
          ) &&
          submission.receipt?.userMessageSeq == null &&
          !known.some(
            (receipt) =>
              receipt.requestId === submission.requestId &&
              receipt.userMessageSeq !== null,
          ),
      )
    )
      reload();
  }, [owner, enabled, reconciliationSignature, reload]);
  useEffect(() => {
    setState((current) => {
      if (current.owner !== owner) return current;
      const bridges = current.bridges.filter(retainBridge);
      return bridges.length === current.bridges.length
        ? current
        : { ...current, bridges };
    });
  }, [owner, canonicalSignature, submissionSignature, retainBridge]);
  useEffect(() => {
    if (!enabled || !api?.listSessionTurnQueue) return;
    const request = ++generation.current;
    const previous = stateRef.current.owner === owner ? stateRef.current : null;
    // 受付情報の読み取りで整合を取れるのは、読み取り開始前に観測した履歴と送信だけ。
    const requestedSubmissions = submissionsRef.current;
    const reconciledHistory = {
      canonicalSignature: reconciliationSignature,
      submissions: requestedSubmissions,
    };
    /** 読み取り開始後に別の列で確定した取消も、再照会の対象にしない。 */
    const canceledFor = (
      requestId: string,
      receipt?: SessionTurnQueueReceipt,
    ) => {
      const canceled = diagnostics.getSnapshot().canceled.get(requestId);
      return (
        canceled?.sessionId === sessionId &&
        canceled.incarnationId === incarnationId &&
        (!receipt || sameQueueReceipt(canceled, receipt))
      );
    };
    /** 照合済みの手動中断は、同じ読取に含まれる別受付の成否を待たない。 */
    const observeReadReceipt = (receipt: SessionTurnQueueReceipt) => {
      if (generation.current !== request) return;
      observeCanonical(receipt);
      if (
        !isUnsavedQueueInputInterruption(receipt) ||
        canceledFor(receipt.requestId, receipt)
      )
        return;
      const observed = diagnostics.observedInput(receipt);
      if (!observed || !isUnsavedQueueInputInterruption(observed.result))
        return;
      // 現行の読取で確認した一件をここで渡す。後から読取がやり直されても取り消さない。
      setState((current) => {
        if (current.owner !== owner) return current;
        /** 別受付や、既に確定した保存・取消は中断で置き換えない。 */
        const matches = (item: SessionTurnQueueReceipt) =>
          sameQueueReceipt(item, receipt);
        if (
          [...current.active, ...current.bridges].some(
            (item) =>
              matches(item) &&
              (item === receipt ||
                item.userMessageSeq !== null ||
                item.state === "completed" ||
                item.state === "canceled"),
          )
        )
          return current;
        return {
          ...current,
          active: current.active.some(matches)
            ? current.active.map((item) => (matches(item) ? receipt : item))
            : [...current.active, receipt],
          bridges: current.bridges.filter((item) => !matches(item)),
        };
      });
    };
    setState((current) =>
      current.owner === owner
        ? { ...current, loading: true }
        : {
            owner,
            active: [],
            bridges: [],
            error: "",
            loading: true,
            ready: false,
          },
    );
    void (async () => {
      const active = (await api.listSessionTurnQueue!(sessionId)).filter(
        (receipt) =>
          receipt.sessionId === sessionId &&
          receipt.incarnationId === incarnationId &&
          !canceledFor(receipt.requestId, receipt),
      );
      const bridges = [...(previous?.bridges ?? [])];
      if (generation.current !== request) return;
      for (const receipt of active) observeReadReceipt(receipt);
      const reads = new Map<
        string,
        {
          result: Promise<SessionTurnQueueReceipt | null>;
          observed?: SessionTurnQueueReceipt;
        }
      >();
      /** 失敗した照会も、同じ読取のローカル送信と消えた予約から二重に呼ばない。 */
      const readOnce = (requestId: string) => {
        let read = reads.get(requestId);
        if (!read) {
          read = {
            result: Promise.resolve().then(() =>
              api.getSessionTurnQueueReceipt!(sessionId, requestId),
            ),
          };
          reads.set(requestId, read);
        }
        return read;
      };
      const failures: unknown[] = [];
      let canReconcileHistory = true;
      // 処理中のキューの最初のスナップショットがこの列に届く前に、ローカル送信が完了する場合がある。
      for (const submission of requestedSubmissions) {
        if (
          canceledFor(submission.requestId, submission.receipt) ||
          active.some((receipt) => receipt.requestId === submission.requestId)
        )
          continue;
        if (!api.getSessionTurnQueueReceipt) {
          canReconcileHistory = false;
          continue;
        }
        try {
          const read = readOnce(submission.requestId);
          const receipt = await read.result;
          if (generation.current !== request) return;
          if (
            !receipt ||
            receipt.sessionId !== sessionId ||
            receipt.incarnationId !== incarnationId ||
            receipt.requestId !== submission.requestId ||
            (submission.receipt &&
              !sameQueueReceipt(receipt, submission.receipt))
          )
            continue;
          read.observed = receipt;
          observeReadReceipt(receipt);
          if (isActiveReceipt(receipt)) active.push(receipt);
          else bridges.push(receipt);
        } catch (error) {
          if (generation.current !== request) return;
          failures.push(error);
        }
      }
      const tracked = [
        ...(previous?.active ?? []),
        ...diagnostics.unresolvedInputs(),
      ];
      for (const missing of tracked) {
        const alreadyRead = reads.get(missing.requestId)?.observed;
        if (
          !isActiveReceipt(missing) ||
          missing.sessionId !== sessionId ||
          missing.incarnationId !== incarnationId ||
          (alreadyRead && sameQueueReceipt(alreadyRead, missing)) ||
          active.some((candidate) => sameQueueReceipt(candidate, missing)) ||
          canceledFor(missing.requestId, missing)
        )
          continue;
        try {
          if (!api.getSessionTurnQueueReceipt)
            throw new Error("Could not resolve the finished turn's receipt.");
          const read = readOnce(missing.requestId);
          const terminal = await read.result;
          if (generation.current !== request) return;
          if (!terminal || !sameQueueReceipt(terminal, missing))
            throw new Error(
              "The finished turn's receipt could not be confirmed. Retry Queue.",
            );
          read.observed = terminal;
          observeReadReceipt(terminal);
          bridges.push(terminal);
        } catch (error) {
          if (generation.current !== request) return;
          failures.push(error);
        }
      }
      if (generation.current !== request) return;
      // 別受付の失敗は一覧全体の成功にせず、最初の診断を残す。
      if (failures.length) throw failures[0];
      const retained = [
        ...new Map(bridges.map((receipt) => [receipt.id, receipt])).values(),
      ].filter(
        (receipt) =>
          !active.some((candidate) => candidate.id === receipt.id) &&
          retainBridge(receipt),
      );
      setState({
        owner,
        active,
        bridges: retained,
        error: "",
        loading: false,
        ready: true,
        reconciledHistory: canReconcileHistory ? reconciledHistory : undefined,
      });
    })().catch((error) => {
      if (generation.current === request)
        setState((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
          loading: false,
        }));
    });
    return () => {
      ++generation.current;
    };
  }, [
    api,
    owner,
    enabled,
    revision,
    diagnostics,
    observeCanonical,
    retainBridge,
  ]);
  useEffect(() => {
    if (!enabled) return;
    return api?.onSessionTurnQueueChanged?.((changedId) => {
      if (changedId === sessionId) reload();
    });
  }, [api, enabled, sessionId, reload]);
  /** 行操作の結果は一覧の読取から独立させ、応答が失われても操作を自動で繰り返さない。 */
  const act = useCallback(
    async (
      receipt: SessionTurnQueueReceipt,
      kind: SessionTurnQueueActionKind,
      expectedTurnId?: string,
      order?: { expectedQueuedIds: string[]; queuedIds: string[] },
      inputStart?: { turnId: string; anchor?: QueueInputAnchor },
    ) => {
      if (
        receipt.sessionId !== sessionId ||
        receipt.incarnationId !== incarnationId
      )
        return;
      if (actionRef.current?.owner === owner) return;
      const action = { owner, id: receipt.id, kind };
      actionRef.current = action;
      setPendingAction(action);
      setAnnouncement(null);
      const diagnosticKind =
        kind === "move-up" || kind === "move-down" ? "move" : kind;
      const observed: ObservedQueueAction | null =
        diagnosticKind === "input"
          ? {
              kind: "input",
              receipt,
              turnId: inputStart?.turnId,
              destination:
                inputStart?.anchor === undefined
                  ? undefined
                  : {
                      turnId: inputStart.turnId,
                      anchor: inputStart.anchor,
                    },
            }
          : diagnosticKind === "cancel"
            ? { kind: "cancel", receipt }
            : null;
      const releaseObservation =
        observed && diagnostics.observePending(observed);
      /** 別の対象や操作の結果で、まだ回復していない診断を消さない。 */
      const matchesAction = (failure: QueueActionFailure) =>
        failure.receipt.id === receipt.id && failure.kind === diagnosticKind;
      /** 再試行で失敗した場合は同じ位置に新しい結果を表示する。 */
      const recordFailure = (
        details: Pick<QueueActionFailure, "diagnostic" | "guidance">,
      ) => {
        if (
          observed?.kind === "cancel" &&
          observed.result?.state === "canceled"
        )
          return;
        const failure: QueueActionFailure = {
          receipt,
          kind: diagnosticKind,
          inputReceipt:
            observed?.kind === "input" ? observed.result : undefined,
          inputDestination:
            observed?.kind === "input" ? observed.destination : undefined,
          ...details,
        };
        updateActionFailures((current) =>
          current.some(matchesAction)
            ? current.map((item) => (matchesAction(item) ? failure : item))
            : [...current, failure],
        );
      };
      try {
        let succeeded: boolean;
        if (diagnosticKind === "move") {
          if (!order || !api?.reorderQueuedSessionTurns)
            throw new Error("Queue reordering is unavailable.");
          const result = await api.reorderQueuedSessionTurns(sessionId, {
            incarnationId,
            ...order,
          });
          succeeded = result.outcome === "reordered";
          if (!succeeded)
            recordFailure({
              guidance: "The queue changed before the move was saved.",
            });
          if (currentOwner.current === owner) {
            // 変更前に始まった読み取りで、確定済みの順序を上書きしない。
            ++generation.current;
            const positions = new Map(
              result.receipts
                .filter((item) => item.state === "queued")
                .map((item) => [item.id, item.queuePosition]),
            );
            setState((current) =>
              current.owner !== owner
                ? current
                : {
                    ...current,
                    active: current.active.map((item) =>
                      item.state === "queued" && positions.has(item.id)
                        ? { ...item, queuePosition: positions.get(item.id)! }
                        : item,
                    ),
                  },
            );
            if (succeeded)
              setAnnouncement({
                owner,
                message: `Queue order saved. Message moved to position ${order.queuedIds.indexOf(receipt.id) + 1} of ${order.queuedIds.length}.`,
              });
          }
        } else if (kind === "input") {
          if (!expectedTurnId || !api?.sendQueuedSessionInput)
            throw new Error("Current-turn input is unavailable.");
          const accepted = await api.sendQueuedSessionInput(
            sessionId,
            receipt.id,
            expectedTurnId,
          );
          if (
            accepted.sessionId !== sessionId ||
            accepted.incarnationId !== incarnationId ||
            accepted.id !== receipt.id
          )
            throw new Error("Input receipt identity changed.");
          succeeded = accepted.state === "completed";
          if (currentOwner.current === owner && succeeded) {
            // 保存を確認した応答より前に始まった読取で、未保存へ戻さない。
            ++generation.current;
            setState((current) =>
              current.owner !== owner
                ? current
                : {
                    ...current,
                    active: current.active.filter(
                      (item) => item.id !== receipt.id,
                    ),
                    bridges:
                      accepted.userMessageSeq !== null &&
                      !canonicalRef.current.has(accepted.userMessageSeq)
                        ? [
                            ...current.bridges.filter(
                              (item) => item.id !== receipt.id,
                            ),
                            accepted,
                          ]
                        : current.bridges,
                  },
            );
          }
        } else {
          const operation = api?.cancelQueuedSessionTurn;
          if (!operation) throw new Error("Queue action is unavailable.");
          const canceled = await operation(sessionId, receipt.id);
          if (!sameQueueReceipt(canceled, receipt))
            throw new Error("Cancellation receipt identity changed.");
          // 送出が先に始まった場合も IPC は解決するが、取り消しが成功したわけではない。
          succeeded = canceled.state === "canceled";
          if (succeeded) {
            // 取消前に始まった一覧で、同じ受付を再び待機中に戻さない。
            if (currentOwner.current === owner) ++generation.current;
            observeCanonical(canceled);
          }
        }
        if (succeeded)
          updateActionFailures((current) =>
            current.some(matchesAction)
              ? current.filter((item) => !matchesAction(item))
              : current,
          );
        if (currentOwner.current === owner) reload();
      } catch (error) {
        if (currentOwner.current === owner) reload();
        recordFailure({
          diagnostic: error instanceof Error ? error.message : String(error),
          guidance:
            diagnosticKind === "move"
              ? "The queue move could not be confirmed. Check the refreshed order before trying again."
              : undefined,
        });
      } finally {
        releaseObservation?.();
        if (actionRef.current === action) {
          actionRef.current = null;
          setPendingAction(null);
        }
      }
    },
    [
      api,
      owner,
      sessionId,
      incarnationId,
      reload,
      diagnostics,
      observeCanonical,
      updateActionFailures,
    ],
  );
  const cancel = useCallback(
    (receipt: SessionTurnQueueReceipt) => void act(receipt, "cancel"),
    [act],
  );
  const sendInput = useCallback(
    (
      receipt: SessionTurnQueueReceipt,
      expectedTurnId: string,
      inputStart?: { turnId: string; anchor?: QueueInputAnchor },
    ) => void act(receipt, "input", expectedTurnId, undefined, inputStart),
    [act],
  );
  const receipts = useMemo(() => {
    if (!enabled) return EMPTY_RECEIPTS;
    const known =
      state.owner === owner ? [...state.active, ...state.bridges] : [];
    const all = [
      ...known,
      ...submissions.flatMap((submission) => {
        if (known.some((receipt) => receipt.requestId === submission.requestId))
          return [];
        // 応答が欠けた送信でも、正本の取消を既存のローカル受付の引き継ぎへ渡す。
        const receipt =
          submission.receipt ?? canceledReceipts.get(submission.requestId);
        if (
          receipt?.sessionId !== sessionId ||
          receipt.incarnationId !== incarnationId
        )
          return [];
        // 列が作り直されても、古いローカル待機受付より同じ操作の正本を優先する。
        const observed =
          isActiveReceipt(receipt) && receipt.userMessageSeq === null
            ? diagnostics.observedInput(receipt)
            : undefined;
        return [observed?.result ?? receipt];
      }),
    ].flatMap((receipt) => {
      const canceled = canceledReceipts.get(receipt.requestId);
      if (!canceled || !sameQueueReceipt(canceled, receipt)) return [receipt];
      return retainBridge(canceled) ? [canceled] : [];
    });
    if (!startedId || startedSeq === undefined || !startedTurnId) return all;
    return all.map((receipt) =>
      receipt.id === startedId &&
      !receipt.inputTurnId &&
      (receipt.state === "queued" || receipt.state === "starting")
        ? {
            ...receipt,
            state: "running" as const,
            turnId: startedTurnId,
            userMessageSeq: startedSeq,
          }
        : receipt,
    );
  }, [
    enabled,
    state.owner,
    owner,
    sessionId,
    incarnationId,
    state.active,
    state.bridges,
    submissions,
    canceledReceipts,
    diagnostics,
    actionFailures,
    retainBridge,
    startedId,
    startedSeq,
    startedTurnId,
  ]);
  const queuedReceipts = useMemo(
    () =>
      receipts
        .filter((receipt) => receipt.state === "queued")
        .sort((left, right) => left.queuePosition - right.queuePosition),
    [receipts],
  );
  const move = useCallback(
    (
      receipt: SessionTurnQueueReceipt,
      direction: SessionTurnQueueMoveDirection,
    ) => {
      const expectedQueuedIds = queuedReceipts.map((item) => item.id);
      const index = expectedQueuedIds.indexOf(receipt.id);
      const destination = index + (direction === "up" ? -1 : 1);
      if (
        index < 0 ||
        destination < 0 ||
        destination >= expectedQueuedIds.length
      )
        return;
      const queuedIds = [...expectedQueuedIds];
      [queuedIds[index], queuedIds[destination]] = [
        queuedIds[destination],
        queuedIds[index],
      ];
      void act(
        receipt,
        direction === "up" ? "move-up" : "move-down",
        undefined,
        { expectedQueuedIds, queuedIds },
      );
    },
    [act, queuedReceipts],
  );
  return {
    historyReconciled:
      state.owner === owner &&
      state.reconciledHistory?.canonicalSignature === reconciliationSignature &&
      submissions.every((next) =>
        state.reconciledHistory?.submissions.some((old) =>
          isSameSubmission(old, next),
        ),
      ),
    receipts,
    queuedReceipts,
    /** 表示用受付から外れた確定取消も、同じ会話世代の開始 Turn なら照合できる。 */
    isResponseTurnCanceled: (turnId: string) =>
      enabled &&
      Array.from(canceledReceipts.values()).some(
        (receipt) =>
          receipt.sessionId === sessionId &&
          receipt.incarnationId === incarnationId &&
          receipt.turnId === turnId &&
          receipt.inputTurnId == null,
      ),
    announcement:
      enabled && announcement?.owner === owner ? announcement.message : "",
    actionFailures: enabled ? actionFailures : EMPTY_ACTION_FAILURES,
    readError: enabled && state.owner === owner ? state.error : "",
    ready: state.owner === owner && state.ready,
    loading:
      enabled &&
      !!api?.listSessionTurnQueue &&
      (state.owner !== owner || (state.loading && !state.ready)),
    readBusy: enabled && state.owner === owner && state.loading,
    busyId: pendingAction?.owner === owner ? pendingAction.id : null,
    busyKind: pendingAction?.owner === owner ? pendingAction.kind : null,
    reload,
    cancel,
    sendInput,
    move,
  };
}
