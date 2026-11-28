import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ComposerAttachment } from "../../../src-shared/session/runtime-state.js";
import { ProviderSteerNotSentError } from "../provider-runtime.js";

const hookEvents = z.object({
  sessionId: z.string().min(1),
  event: z.enum(["PreInvocation", "PostInvocation"]),
});

// hook は公式 agy のイベントから必要な識別子だけを転送する。ユーザー入力や native transcript は読まない。
const hookScript = String.raw`
const buffers = [];
process.stdin.on("data", (chunk) => buffers.push(chunk));
process.stdin.on("end", async () => {
  try {
    const event = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    const response = await fetch(process.env.WITHMATE_AGY_STEER_HOOK, {
      method: "POST",
      body: JSON.stringify({ sessionId: event.conversationId, event: event.hookEventName }),
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) process.stdout.write(await response.text());
  } catch {
    // 到達失敗では空の hook 応答となり、別の方法で入力を送らない。
  }
});
`;

/** 1 つの既存の ACP prompt 内に送る候補。フックが取り出した後は同じ候補を再び返さない。 */
type PendingSteer = {
  text: string;
  claimed: boolean;
  echo: string;
  resolve: (value: { turnId: string }) => void;
  reject: (error: Error) => void;
};

/** 実行中の native セッション内の公式 hook と、WithMate が公開した一回限りの入力宛先を関連付ける。 */
export class AntigravitySteer {
  readonly turnId = randomUUID();
  readonly workspace: string;
  readonly environment: Record<string, string>;
  private sessionId?: string;
  private pending?: PendingSteer;
  private ready = false;
  private finished = false;

  /** 一時ファイルとこの Turn だけで有効なループバック接続を所有する。 */
  private constructor(
    private readonly server: ReturnType<typeof createServer>,
    private readonly endpoint: string,
    workspace: string,
    private readonly signal: AbortSignal,
    private readonly onReady: () => void,
  ) {
    this.workspace = workspace;
    this.environment = {
      WITHMATE_AGY_STEER_HOOK: `http://127.0.0.1:${(server.address() as AddressInfo).port}${endpoint}`,
    };
    server.on("request", (request, response) => {
      void this.receive(request, response).catch(() => response.destroy());
    });
    signal.addEventListener("abort", this.finish, { once: true });
  }

  /** 管理下の Hook を一時的な追加 root へ置く。ユーザーの workspace や agy 設定は更新しない。 */
  static async create(
    signal: AbortSignal,
    onReady: () => void,
  ): Promise<AntigravitySteer> {
    signal.throwIfAborted();
    const workspace = await mkdtemp(path.join(tmpdir(), "withmate-agy-steer-"));
    const server = createServer({
      requestTimeout: 5_000,
      headersTimeout: 5_000,
    });
    try {
      const filename = path.join(workspace, "steer.cjs");
      const definition = path.join(workspace, ".agents");
      await mkdir(definition);
      await writeFile(filename, hookScript, { encoding: "utf8", flag: "wx" });
      const hooks = [
        { type: "command", command: hookCommand(filename), timeout: 5 },
      ];
      await writeFile(
        path.join(definition, "hooks.json"),
        JSON.stringify({
          "withmate-session-steer": {
            PreInvocation: hooks,
            PostInvocation: hooks,
          },
        }),
        { encoding: "utf8", flag: "wx" },
      );
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      signal.throwIfAborted();
      return new AntigravitySteer(
        server,
        `/${randomUUID()}`,
        workspace,
        signal,
        onReady,
      );
    } catch (error) {
      // 所有している新規作業フォルダとリスナーだけを片付ける。
      server.close();
      await rm(workspace, { recursive: true, force: true });
      throw error;
    }
  }

  /** 既存の native prompt を送る直前に対象を確定する。 */
  target(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** Hook がこの Turn の model 実行内に到達し、まだ停止していない場合だけ操作を公開する。 */
  get available(): boolean {
    return this.ready && !this.finished && !this.signal.aborted;
  }

  /** 表示から接続 URL と、その一部である一時認証値を除去する。 */
  get redactionValues(): string[] {
    return [...Object.values(this.environment), this.endpoint.slice(1)];
  }

  /** 一つの対象へだけ追加入力を受け付け、別の Turn や表現できない画像は送信しない。 */
  send(
    expectedTurnId: string,
    message: string,
    attachments: ComposerAttachment[],
  ): Promise<{ turnId: string }> {
    if (!this.available || expectedTurnId !== this.turnId || this.pending) {
      // 次の invocation がない場合にも通常の session/prompt へ振り替えない。
      throw new ProviderSteerNotSentError(
        "The selected Antigravity turn no longer accepts input.",
      );
    }
    if (attachments.some((attachment) => attachment.kind === "image")) {
      // 公開 hook は userMessage の文字列だけを受け付け、画像を落として送信しない。
      throw new ProviderSteerNotSentError(
        "Antigravity cannot send images while a turn runs.",
      );
    }
    const refs = attachments.map((attachment) => attachment.absolutePath);
    const text = [
      `# WithMate Follow-up ${randomUUID()}`,
      message,
      refs.length ? `# File References\n${JSON.stringify(refs)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return new Promise((resolve, reject) => {
      this.pending = { text, resolve, reject, claimed: false, echo: "" };
    });
  }

  /** Native の user_message_chunk が当該入力そのものを通知したときだけ受付を確定する。 */
  observe(text: string): void {
    const pending = this.pending;
    if (!this.available || !pending?.claimed) return;
    // 別の履歴や途中までの echo を同じ送信として確定しない。
    const expected = pending.text;
    pending.echo = (pending.echo + text).slice(-expected.length);
    if (pending.echo === expected) {
      this.pending = undefined;
      pending.resolve({ turnId: this.turnId });
    }
  }

  /** 送信なしと結果不明を区別して閉じ、終了後の hook からは何も渡さない。 */
  readonly finish = (): void => {
    if (this.finished) return;
    this.finished = true;
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    pending.reject(
      pending.claimed
        ? new Error(
            "Antigravity did not confirm the additional input. Do not automatically resend it.",
          )
        : new ProviderSteerNotSentError(
            "The selected Antigravity turn ended before the input was sent.",
          ),
    );
  };

  /** Native を停止した後で、自分が生成した hook の作業領域を解放する。 */
  async dispose(): Promise<void> {
    this.finish();
    this.signal.removeEventListener("abort", this.finish);
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(this.workspace, { recursive: true, force: true });
  }

  /** 既知の callback と native Session を照合し、現行の model 実行からだけ入力を引き渡す。 */
  private async receive(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.method !== "POST" ||
      request.url !== this.endpoint ||
      request.socket.remoteAddress !== "127.0.0.1" ||
      request.headers.host !==
        `127.0.0.1:${(this.server.address() as AddressInfo | null)?.port}` ||
      request.headers.origin !== undefined
    ) {
      // UI／外部ネットワークや別の接続から受け取らない。
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request) {
      // Hook が送るのは短い制御メタデータのみ。
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 2_048) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(buffer);
    }
    const parsed = hookEvents.safeParse(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
    if (
      !parsed.success ||
      parsed.data.sessionId !== this.sessionId ||
      this.finished ||
      this.signal.aborted
    ) {
      // ストリーム受信中に取消や終端に進んだ場合も閉じたままにする。
      response.writeHead(409).end();
      return;
    }
    if (!this.ready) {
      // 実際に同じセッションの hook が動くまで、手元の実行フラグだけで Steer を見せない。
      this.ready = true;
      this.onReady();
      response.end("{}");
      return;
    }
    const pending = this.pending;
    if (!pending || pending.claimed) {
      // 潜在的なリトライや連続 invocation で同じ入力を流さない。
      response.end("{}");
      return;
    }
    pending.claimed = true;
    response.end(
      JSON.stringify({
        injectSteps: [{ userMessage: pending.text }],
        ...(parsed.data.event === "PostInvocation"
          ? { terminationBehavior: "force_continue" }
          : {}),
      }),
    );
  }
}

/** 同梱 Electron の Node モードを子だけに適用し、アプリ本体やユーザーのシェル設定を変更しない。 */
function hookCommand(filename: string): string {
  if (process.platform === "win32") {
    const windowsRoot = process.env.SystemRoot;
    if (!windowsRoot || !path.isAbsolute(windowsRoot)) {
      throw new Error("Windows PowerShell could not be located.");
    }
    // Workspace や PATH 上の同名コマンドではなく、OS の実行ファイルに固定する。
    const powershell = path.join(
      windowsRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    /** 取り込みのない PowerShell の単一リテラルとしてパスを渡す。 */
    const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const script = `$env:ELECTRON_RUN_AS_NODE = '1'; & ${literal(process.execPath)} ${literal(filename)}; exit $LASTEXITCODE`;
    return `"${powershell}" -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
  }
  /** 場所に空白や引用符があっても POSIX シェルに一つのパスとして渡す。 */
  const literal = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  return `ELECTRON_RUN_AS_NODE=1 ${literal(process.execPath)} ${literal(filename)}`;
}
