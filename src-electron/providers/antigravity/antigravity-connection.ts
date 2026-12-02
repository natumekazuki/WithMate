import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  buildProviderAgentRuntimeBindingEnv,
  mergeDefinedProviderEnv,
} from "../provider-agent-runtime-binding.js";
import type { ProviderAgentRuntimeBindingProjection } from "../agent-runtime-binding.js";
import {
  client,
  ndJsonStream,
  type ClientApp,
  type ClientConnection,
  type SendRequestOptions,
} from "@agentclientprotocol/sdk/unstable";
import {
  OwnedProviderProcessAcquisitionError,
  spawnOwnedProviderProcess,
  type OwnedProviderProcessCleanupOwner,
} from "../owned-process.js";
import { ProviderModelSetupError } from "../provider-runtime.js";

/** SDK の待機を打ち切り、遅れて返った結果をその操作に採用しない。 */
export function acpRequestOptions(signal: AbortSignal): SendRequestOptions {
  return { cancellationSignal: signal, stopWaitingOnCancel: true };
}

/** Native の個人ログインに別認証の環境値を混ぜず、渡された場合だけ現行 Turn の binding を公開する。 */
export function antigravityEnvironment(
  binding?: ProviderAgentRuntimeBindingProjection | null,
): NodeJS.ProcessEnv {
  const env = mergeDefinedProviderEnv(
    process.env,
    buildProviderAgentRuntimeBindingEnv(binding),
  );
  for (const key of Object.keys(env)) {
    if (
      /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GOOGLE_GENAI_USE_VERTEXAI|GCLOUD_PROJECT|WITHMATE_AGY_STEER_HOOK)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}

/** シェルを介さず起動できる公式 CLI を探す。Windows の既定導入先は PATH が更新されていない場合にも使う。 */
export async function resolveAntigravityExecutable(): Promise<string> {
  const win = process.platform === "win32";
  const executable = win ? "agy.exe" : "agy";
  const directories = (process.env.PATH ?? "").split(path.delimiter);
  if (win && process.env.LOCALAPPDATA) {
    // 実行中のアプリにユーザーの更新した PATH が届いていない場合だけ補う。
    directories.push(path.join(process.env.LOCALAPPDATA, "agy", "bin"));
  }
  for (const directory of directories) {
    // 相対 PATH を選択 workspace に対して解決させない。
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, executable);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // 次の導入先を調べる。
    }
  }
  throw new ProviderModelSetupError(
    "Antigravity CLI not found. Install the official agy CLI and add it to PATH.",
  );
}

/** 1 回の ACP 接続と、それより長生きし得る native worker の所有権をまとめる。 */
export class AntigravityConnection {
  readonly acp: ClientConnection;
  readonly ready: Promise<void>;
  private readonly owner: OwnedProviderProcessCleanupOwner;
  private readonly exited: Promise<void>;
  private closing?: Promise<void>;

  /** 接続専用プロセスを起動し、端末・ファイル操作をクライアント代行としては公開しない。 */
  constructor(
    executable: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    app: ClientApp = client(),
    spawnProcess = spawnOwnedProviderProcess,
    sandboxEnabled = true,
  ) {
    let owned;
    try {
      owned = spawnProcess({
        executable,
        // コマンドや MCP の子プロセスも、この接続の所有範囲に入れる。
        arguments: [
          "acp",
          "--process-per-session",
          sandboxEnabled ? "--sandbox" : "--sandbox=false",
        ],
        cwd,
        env,
      });
    } catch (error) {
      // Job 取得が途中まで進んでいれば、その範囲だけを解放する。
      if (error instanceof OwnedProviderProcessAcquisitionError) {
        error.owner.child?.on("error", () => undefined);
        try {
          error.owner.terminate();
        } finally {
          error.owner.release();
        }
      }
      throw error;
    }
    this.owner = owned;
    this.ready = owned.ready;
    const { child } = owned;
    // プロセスの診断出力には認証・接続情報が含まれ得るため、画面やログへコピーしない。
    child.stderr.resume();
    child.on("error", () => undefined);
    this.exited = new Promise<void>((resolve) => child.once("close", resolve));
    // Node と DOM の lib で BYOB の型宣言が異なるが、実際には同じ Web Streams のバイト列を使う。
    const stdout = Readable.toWeb(child.stdout) as unknown as Parameters<
      typeof ndJsonStream
    >[1];
    this.acp = app.connect(ndJsonStream(Writable.toWeb(child.stdin), stdout));
  }

  /** ACP を閉じ、管理対象プロセスの終了を一度だけ待つ。 */
  close(): Promise<void> {
    return (this.closing ??= this.finish());
  }

  /** stdio の通常終了に時間を与え、残る同じ接続のプロセスだけを止める。 */
  private async finish(): Promise<void> {
    this.acp.close();
    this.owner.child?.stdin.end();
    const graceful = AbortSignal.timeout(250);
    await Promise.race([
      this.exited,
      new Promise<void>((resolve) =>
        graceful.addEventListener("abort", () => resolve(), { once: true }),
      ),
    ]);
    try {
      this.owner.terminate();
    } finally {
      // Windows Job Object を解放する。既存の CLI や他の Session を対象にしない。
      this.owner.release();
    }
    await this.exited;
  }
}
