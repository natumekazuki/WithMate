import { ChildProcess } from "node:child_process";
import {
  CopilotClient,
  RuntimeConnection,
  type CopilotSession,
  type SessionEvent,
} from "@github/copilot-sdk";
import assert from "node:assert/strict";
import type { ProviderAgentRuntimeBindingProjection } from "../../../src-electron/providers/agent-runtime-binding.js";

/** Provider 実行主体に付く binding の最小形を作り、名前ごとに別の client キーへ分ける。 */
export function copilotTestBinding(
  name = "default",
): ProviderAgentRuntimeBindingProjection {
  return {
    bindingId: `binding-${name}`,
    bindingReference: `opaque-reference-${name}`,
    providerId: "copilot",
    executionGeneration: `generation-${name}`,
    transport: "env",
    expiresAt: null,
  };
}

/** SDK の応答順をテスト側で選ぶため、外部から解決・拒否できる Promise を作る。 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** 非同期の境界まで短く待機し、到達しないケースをタイムアウトとして失敗させる。 */
export async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  assert.fail("lifecycle boundary was not reached");
}

/** 送信、取り消し、切断、回答 ACK と SDK のイベントを個別に進められるセッションを模擬する。 */
export class FakeSession {
  private eventSequence = 0;
  readonly inputAck = deferred<{ success: boolean }>();
  readonly inputAckStarted = deferred<void>();
  readonly rpc = {
    eventLog: {
      /** イベントの種類を登録ハンドルとして返す。 */
      registerInterest: async ({ eventType }: { eventType: string }) => ({
        handle: eventType,
      }),
      /** テスト用のイベント関心を追加処理なしで解除する。 */
      releaseInterest: async () => ({}),
    },
    ui: {
      /** ネイティブ質問への回答処理開始を通知し、テストが解放するまで ACK を保留する。 */
      handlePendingUserInput: async () => {
        this.inputAckStarted.resolve();
        return this.inputAck.promise;
      },
      /** MCP 入力の回答も開始通知と保留した ACK を使い、取り消しとの順序を選べるようにする。 */
      handlePendingElicitation: async () => {
        this.inputAckStarted.resolve();
        return this.inputAck.promise;
      },
    },
  };
  readonly sessionId = "preserved-thread";
  readonly listeners = new Set<(event: SessionEvent) => void>();
  readonly retainedListeners = new Set<(event: SessionEvent) => void>();
  readonly sends: ReturnType<typeof deferred<string>>[] = [];
  onSend?: (prompt: string, session: FakeSession) => void;
  readonly abortReply = deferred<void>();
  readonly abortStarted = deferred<void>();
  readonly disconnectStarted = deferred<void>();
  readonly disconnectReply = deferred<void>();
  abortCalls = 0;
  disconnectCalls = 0;
  delayDisconnect = false;
  /** 現在の購読者を登録し、解除後にも遅延コールバックを模擬できる参照を保持する。 */
  on(listener: (event: SessionEvent) => void) {
    this.listeners.add(listener);
    this.retainedListeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** 送信済みのプロンプトを記録可能にし、SDK の送信 ACK を後で確定できるようにする。 */
  send({ prompt }: { prompt: string }) {
    const reply = deferred<string>();
    this.sends.push(reply);
    this.onSend?.(prompt, this);
    return reply.promise;
  }
  /** 取り消し要求を数え、ACK の到着をテスト側で制御する。 */
  abort() {
    this.abortCalls += 1;
    this.abortStarted.resolve();
    return this.abortReply.promise;
  }
  /** セッション切断の開始を知らせ、設定に応じて応答を保留する。 */
  disconnect() {
    this.disconnectCalls += 1;
    this.disconnectStarted.resolve();
    if (this.delayDisconnect) return this.disconnectReply.promise;
    this.listeners.clear();
    return Promise.resolve();
  }
  /** 通常の購読者または解除済みの購読者に一意なイベントを送り、到着順を再現する。 */
  emit(type: string, data: Record<string, unknown> = {}, late = false) {
    const event = {
      id: `event-${++this.eventSequence}`,
      type,
      data,
    } as SessionEvent;
    for (const listener of late ? this.retainedListeners : this.listeners) {
      listener(event);
    }
  }
  /** 通信終了を模擬し、保留中の送信を接続切断エラーで拒否する。 */
  closeTransport() {
    this.listeners.clear();
    for (const reply of this.sends)
      reply.reject(new Error("Connection is closed."));
    this.abortReply.reject(new Error("Connection is closed."));
    this.disconnectReply.reject(new Error("Connection is closed."));
    this.inputAck.reject(new Error("Connection is closed."));
    // 使われなかった RPC の待機点は fixture の制御用であり、送出された要求ではない。
    void this.abortReply.promise.catch(() => undefined);
    void this.disconnectReply.promise.catch(() => undefined);
    void this.inputAck.promise.catch(() => undefined);
  }
}

/** 停止要求の受理と実際の終了イベントを分離した子プロセスを模擬する。 */
export class FakeProcess extends ChildProcess {
  readonly exited = deferred<void>();
  autoExit = true;
  killAccepted = true;
  killCalls = 0;
  /** 停止シグナルの回数を記録し、設定に応じて拒否または即時終了する。 */
  override kill() {
    this.killCalls += 1;
    if (!this.killAccepted) return false;
    if (this.autoExit) this.exit();
    return true;
  }
  /** 終了コードを設定し、終了待ちと SDK の終了イベントを進める。 */
  exit() {
    Reflect.set(this, "exitCode", 0);
    this.emit("exit", 0, null);
    this.exited.resolve();
  }
}

/** SDK クライアントの作成・再開・通常停止・強制停止をテストから制御できるようにする。 */
export class FakeClient {
  readonly child = new FakeProcess();
  cliProcess: FakeProcess | null = this.child;
  readonly sessions: FakeSession[] = [];
  readonly resumeIds: string[] = [];
  readonly stopStarted = deferred<void>();
  readonly stopReply = deferred<Error[]>();
  readonly forceStarted = deferred<void>();
  readonly forceReply = deferred<void>();
  stopMode: "normal" | "pending" | "reject" | "failed-kill" = "normal";
  forceMode: "normal" | "pending" | "reject" | "sync-throw" = "normal";
  stopCalls = 0;
  forceCalls = 0;
  deferRpcClosure = false;
  onSend?: (prompt: string, session: FakeSession) => void;
  /** 新規セッションを生成し、送信観測用のフックを引き継ぐ。 */
  createSession() {
    const session = new FakeSession();
    session.onSend = this.onSend;
    this.sessions.push(session);
    return Promise.resolve(session);
  }
  /** 再開したスレッド ID を記録し、別の疑似セッションを返す。 */
  resumeSession(id: string) {
    this.resumeIds.push(id);
    return this.createSession();
  }
  /** RPC 終了を保留する指定がなければ、配下のセッションを閉じて停止応答を解放する。 */
  closeTransport() {
    if (this.deferRpcClosure) return;
    for (const session of this.sessions) session.closeTransport();
    this.stopReply.resolve([]);
  }
  /** 設定どおりに停止を保留・拒否し、正常系だけ子プロセスの終了完了まで待つ。 */
  async stop() {
    this.stopCalls += 1;
    this.stopStarted.resolve();
    if (this.stopMode === "pending") return this.stopReply.promise;
    if (this.stopMode === "reject") throw new Error("stop unavailable");
    this.closeTransport();
    this.cliProcess = null;
    if (this.stopMode === "failed-kill") {
      this.child.kill();
      return [new Error("kill was not accepted")];
    }
    this.child.kill();
    await this.child.exited.promise;
    return [];
  }
  /** 強制停止の呼出を数え、設定に応じて同期例外を投げるか、非同期の停止処理へ進む。 */
  forceStop(): Promise<void> {
    this.forceCalls += 1;
    this.forceStarted.resolve();
    if (this.forceMode === "sync-throw") {
      throw new Error("force stop threw synchronously");
    }
    return this.finishForceStop();
  }
  /** 強制停止では設定した故障を再現し、終了が確定する前にプロセスハンドルを失い得る。 */
  private async finishForceStop() {
    if (this.forceMode === "pending") await this.forceReply.promise;
    if (this.forceMode === "reject") throw new Error("force stop unavailable");
    this.closeTransport();
    // 終了に失敗する場合も含め、プロセスの終了確認なしで通信経路を破棄する状況を再現する。
    // アダプターは取得済みの子プロセスの生存期間を引き続き追跡する必要がある。
    const child = this.cliProcess;
    this.cliProcess = null;
    try {
      child?.kill();
    } catch {
      /* SDK は `kill` の失敗を握りつぶす。 */
    }
  }
}

/** 一回の送信に応答本文と idle を返し、その Turn を正常に完了させる。 */
export function completeFakeTurn(session: FakeSession) {
  session.sends.at(-1)!.resolve("sent");
  session.emit("assistant.message", {
    content: "answer",
    messageId: `answer-${session.sends.length}`,
  });
  session.emit("session.idle");
}

/** Copilot アダプターの `createClient` 入口へ渡す疑似 SDK 接続の作成方法。 */
type CopilotClientOptions = ConstructorParameters<typeof CopilotClient>[0];

/**
 * `CopilotAdapter` の `createClient` option へ渡す疑似接続の供給元。
 * 作成された client と作成時の設定を記録し、adapter が内部で保持する接続の寿命を公開入口から観測する。
 */
export class FakeCopilotSdk {
  readonly clients: FakeClient[] = [];
  readonly clientOptions: CopilotClientOptions[] = [];
  private answers = 0;

  /** 送信を自動完了する場合は、送信の完了本文と idle を即座に配送する。 */
  constructor(
    private readonly options: {
      autoComplete?: boolean;
      realForceStop?: boolean;
      configureClient?: (client: FakeClient, index: number) => void;
    } = {},
  ) {}

  /** adapter が新しい接続を必要とするたびに疑似 client を作り、作成順と作成時の設定を記録する。 */
  readonly createClient = (
    clientOptions: CopilotClientOptions,
  ): CopilotClient => {
    const fake = new FakeClient();
    if (this.options.autoComplete) {
      fake.onSend = (_prompt, session) => {
        session.sends.at(-1)!.resolve("sent");
        session.emit("assistant.message", {
          content: "answer",
          messageId: `answer-${++this.answers}`,
        });
        session.emit("session.idle");
      };
    }
    this.options.configureClient?.(fake, this.clients.length);
    this.clients.push(fake);
    this.clientOptions.push(clientOptions);
    if (!this.options.realForceStop) return fake as unknown as CopilotClient;
    // プロセスを起動せず、Copilot に接続せずに SDK のインスタンスを作る。
    const sdk = new CopilotClient({
      connection: RuntimeConnection.forStdio({
        path: "unused-cancel-fixture",
      }),
    });
    sdk.createSession = async () =>
      (await fake.createSession()) as unknown as CopilotSession;
    sdk.resumeSession = async (id) =>
      (await fake.resumeSession(id)) as unknown as CopilotSession;
    sdk.stop = async () => {
      const result = await fake.stop();
      Reflect.set(sdk, "cliProcess", fake.cliProcess);
      return result;
    };
    Reflect.set(sdk, "cliProcess", fake.child);
    Reflect.set(sdk, "connection", {
      /** SDK が接続を破棄したとき、疑似クライアントの RPC を閉じる。 */
      dispose: () => fake.closeTransport(),
    });
    const forceStop = sdk.forceStop.bind(sdk);
    sdk.forceStop = async () => {
      fake.forceCalls += 1;
      fake.forceStarted.resolve();
      await forceStop();
    };
    return sdk;
  };
}
