import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  sessionOperationInputJsonSchema,
  sessionOperationRequestSchemas,
  sessionOperationSuccessSchemas,
  sessionOperationResultSchema,
  SESSION_AGENT_INSTRUCTIONS,
  SESSION_OPERATION_DESCRIPTIONS,
  type SessionOperation,
} from "../../src-shared/session/session-management-contract.js";
import {
  callSessionRuntime,
  createSessionTransportError,
  type SessionRuntimeClientDeps,
} from "../../src-electron/platform/mcp/withmate-session-runtime-client.js";

/** 操作失敗、入力不備、ランタイムとの通信失敗を呼び出し側が区別する終了コード。 */
export const WITHMATE_SESSION_CLI_EXIT_CODES = {
  ok: 0,
  operationError: 1,
  usage: 2,
  transportError: 3,
} as const;
/** ランタイム接続に加え、CLIが使うファイル読み取りと標準入出力を差し替えられる。 */
export type SessionCliDeps = SessionRuntimeClientDeps & {
  readFile?: typeof readFile;
  stdin?: NodeJS.ReadableStream;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
};
/** 通信失敗ではなく、利用者が修正できる入力不備を表す。 */
class SessionCliUsageError extends Error {}
const operations = Object.keys(
  sessionOperationRequestSchemas,
) as SessionOperation[];
/** 対応コマンドと接続先の指定、現在のSessionで許される操作を示すヘルプ。 */
export const SESSION_CLI_HELP = `Usage: withmate-session <command> [--json <json> | --file <path> | @file | --stdin]
Connection: --api-url <loopback-url> --instance <id> --generation <id>
help: this guide. schema: inputs and results. Commands accept - or _.
${SESSION_AGENT_INSTRUCTIONS}

${operations.map((operation) => `${operation.replaceAll("_", "-")}: ${SESSION_OPERATION_DESCRIPTIONS[operation]}`).join("\n")}
`;
/** コマンド名を内部名に正規化し、単一のJSON入力元と接続先オプションを読み取る。 */
export async function parseWithMateSessionCliArgs(
  args: readonly string[],
  deps: Pick<SessionCliDeps, "stdin" | "readFile"> = {},
) {
  const command = (args[0] ?? "help").replaceAll("-", "_");
  if (
    command !== "help" &&
    command !== "schema" &&
    !operations.includes(command as SessionOperation)
  )
    throw new SessionCliUsageError(`Unknown command: ${args[0]}`);
  let body: unknown = {};
  let inputSeen = false;
  const connection: Pick<
    SessionRuntimeClientDeps,
    "apiUrl" | "applicationInstanceId" | "runtimeGenerationId"
  > = {};
  for (let index = 1; index < args.length; index++) {
    const option = args[index];
    /** 現在のオプションの値を消費し、省略や次の長形式オプションを値として扱わない。 */
    const take = () => {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new SessionCliUsageError(`${option} requires a value.`);
      return value;
    };
    if (
      option === "--json" ||
      option === "--file" ||
      option === "--stdin" ||
      option.startsWith("@")
    ) {
      if (inputSeen)
        throw new SessionCliUsageError("Choose one JSON input source.");
      inputSeen = true;
      let raw: string;
      if (option === "--json") raw = take();
      else if (option === "--stdin") {
        const chunks: Buffer[] = [];
        for await (const chunk of deps.stdin ?? process.stdin)
          chunks.push(Buffer.from(chunk));
        raw = Buffer.concat(chunks).toString("utf8");
      } else
        raw = await (deps.readFile ?? readFile)(
          option === "--file" ? take() : option.slice(1),
          "utf8",
        );
      try {
        body = JSON.parse(raw);
      } catch {
        throw new SessionCliUsageError("Input must contain valid JSON.");
      }
    } else if (option === "--api-url") connection.apiUrl = take();
    else if (option === "--instance") connection.applicationInstanceId = take();
    else if (option === "--generation") connection.runtimeGenerationId = take();
    else throw new SessionCliUsageError(`Unknown option: ${option}`);
  }
  return {
    command: command as SessionOperation | "help" | "schema",
    body,
    ...connection,
  };
}
/** ヘルプとスキーマはローカルで出力し、操作の応答を標準出力と終了コードに変換する。 */
export async function runWithMateSessionCli(
  args: readonly string[],
  deps: SessionCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  try {
    const request = await parseWithMateSessionCliArgs(args, deps);
    if (request.command === "help") {
      stdout.write(SESSION_CLI_HELP);
      return 0;
    }
    if (request.command === "schema") {
      stdout.write(
        `${JSON.stringify({ resultEnvelope: z.toJSONSchema(sessionOperationResultSchema), operations: Object.fromEntries(operations.map((operation) => [operation, { description: SESSION_OPERATION_DESCRIPTIONS[operation], input: sessionOperationInputJsonSchema(operation), success: z.toJSONSchema(sessionOperationSuccessSchemas[operation], { unrepresentable: "any" }) }])) })}\n`,
      );
      return 0;
    }
    const value = await callSessionRuntime(request.command, request.body, {
      ...deps,
      ...request,
    });
    stdout.write(`${JSON.stringify(value)}\n`);
    return value.ok === false
      ? value.code === "SESSION_TRANSPORT_ERROR" ||
        (typeof value.code === "string" &&
          value.code.startsWith("WITHMATE_RUNTIME_"))
        ? 3
        : value.code === "SESSION_INVALID_REQUEST"
          ? 2
          : 1
      : 0;
  } catch (error) {
    const usage = error instanceof SessionCliUsageError;
    stdout.write(
      `${JSON.stringify(usage ? { ok: false, code: "SESSION_INVALID_REQUEST", message: error.message, effect: "none" } : createSessionTransportError())}\n`,
    );
    (deps.stderr ?? process.stderr).write(
      `${error instanceof Error ? error.message : "Session CLI failed."}\n`,
    );
    return usage ? 2 : 3;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await runWithMateSessionCli(process.argv.slice(2));
