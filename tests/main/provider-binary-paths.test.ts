import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";

import {
  listSupportedProviderBinaryPackageSpecifiers,
  resolveDevelopmentProviderBinaryPath,
  resolvePackagedProviderBinaryPath,
  resolveProviderBinarySpec,
} from "../../src-electron/providers/provider-binary-paths.js";

/** 公式実行物のパッケージ選択と、開発・配布で異なる配置の解決を検証する。 */
describe("provider-binary-paths", () => {
  /** WindowsとmacOSで正しいOpenCode実行物を選び、未対応構成や欠損を誤解決しないことを確認する。 */
  it("OpenCode公式baseline/arm64実行物を対応OSの配布pathへ解決する", () => {
    const packages = listSupportedProviderBinaryPackageSpecifiers();
    const targets = [
      ["win32", "x64", "@opencode/cli-windows-x64-baseline", "opencode.exe"],
      ["win32", "arm64", "@opencode/cli-windows-arm64", "opencode.exe"],
      ["darwin", "x64", "@opencode/cli-darwin-x64-baseline", "opencode"],
      ["darwin", "arm64", "@opencode/cli-darwin-arm64", "opencode"],
    ] as const;
    for (const [platform, arch, packageSpecifier, binary] of targets) {
      assert.deepEqual(resolveProviderBinarySpec("opencode", platform, arch), {
        packageSpecifier,
        binaryRelativePath: ["bin", binary],
      });
      assert.ok(packages.includes(packageSpecifier));
      const root = path.join("space 日本語", "node_modules", packageSpecifier);
      const expected = path.join(root, "bin", binary);
      assert.equal(
        resolveDevelopmentProviderBinaryPath(
          "opencode",
          (specifier) => {
            assert.equal(specifier, `${packageSpecifier}/package.json`);
            return path.join(root, "package.json");
          },
          (candidate) => candidate === expected,
          platform,
          arch,
        ),
        expected,
      );
      const resources = path.join("Program Files 日本語", "resources");
      const packaged = path.join(
        resources,
        "provider-binaries",
        packageSpecifier,
        "bin",
        binary,
      );
      assert.equal(
        resolvePackagedProviderBinaryPath(
          "opencode",
          resources,
          (candidate) => candidate === packaged,
          platform,
          arch,
        ),
        packaged,
      );
      assert.equal(
        resolvePackagedProviderBinaryPath(
          "opencode",
          resources,
          () => false,
          platform,
          arch,
        ),
        null,
      );
    }
    assert.equal(resolveProviderBinarySpec("opencode", "linux", "x64"), null);
    assert.equal(resolveProviderBinarySpec("opencode", "win32", "ia32"), null);
  });

  /** WindowsとmacOSでClaudeの公式パッケージ直下を開発と配布の双方から解決する。 */
  it("Claude公式実行物を対応OSのpackageとASAR外のpathへ解決する", () => {
    const packages = listSupportedProviderBinaryPackageSpecifiers();
    for (const platform of ["win32", "darwin"] as const) {
      for (const arch of ["x64", "arm64"]) {
        const packageSpecifier = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
        const fileName = platform === "win32" ? "claude.exe" : "claude";
        assert.deepEqual(resolveProviderBinarySpec("claude", platform, arch), {
          packageSpecifier,
          binaryRelativePath: [fileName],
        });
        assert.ok(packages.includes(packageSpecifier));
        const packageRoot = path.join(
          "work space 日本語",
          "node_modules",
          packageSpecifier,
        );
        assert.equal(
          resolveDevelopmentProviderBinaryPath(
            "claude",
            (specifier) => {
              assert.equal(specifier, `${packageSpecifier}/package.json`);
              return path.join(packageRoot, "package.json");
            },
            (candidate) => candidate === path.join(packageRoot, fileName),
            platform,
            arch,
          ),
          path.join(packageRoot, fileName),
        );
        const resourcesPath = path.join(
          "Program Files 日本語",
          "WithMate",
          "resources",
        );
        const expected = path.join(
          resourcesPath,
          "provider-binaries",
          packageSpecifier,
          fileName,
        );
        assert.equal(
          resolvePackagedProviderBinaryPath(
            "claude",
            resourcesPath,
            (candidate) => candidate === expected,
            platform,
            arch,
          ),
          expected,
        );
        assert.equal(
          resolvePackagedProviderBinaryPath(
            "claude",
            resourcesPath,
            () => false,
            platform,
            arch,
          ),
          null,
        );
      }
    }
    assert.equal(resolveProviderBinarySpec("claude", "win32", "ia32"), null);
    assert.equal(resolveProviderBinarySpec("claude", "linux", "x64"), null);
  });

  /** Copilot固有の配置を解決し、未対応のアーキテクチャには定義を返さない。 */
  it("Copilot の native package spec を返す", () => {
    assert.deepEqual(resolveProviderBinarySpec("copilot", "darwin", "arm64"), {
      packageSpecifier: "@github/copilot-sdk-darwin-arm64",
      binaryRelativePath: ["prebuilds", "darwin-arm64", "copilot-runtime"],
    });
    assert.equal(resolveProviderBinarySpec("copilot", "win32", "ia32"), null);
  });

  /** 開発時はCopilotのマニフェスト位置を基準にprebuilds配下の実行物を探す。 */
  it("development runtime では package.json 基準で native binary を解決する", () => {
    const packageJsonPath = path.join(
      "F:\\repo",
      "node_modules",
      "@github",
      "copilot-sdk-win32-x64",
      "package.json",
    );
    const expected = path.join(
      "F:\\repo",
      "node_modules",
      "@github",
      "copilot-sdk-win32-x64",
      "prebuilds",
      "win32-x64",
      "copilot-runtime.exe",
    );
    const resolved = resolveDevelopmentProviderBinaryPath(
      "copilot",
      (specifier) => {
        assert.equal(specifier, "@github/copilot-sdk-win32-x64/package.json");
        return packageJsonPath;
      },
      (candidate) => candidate === expected,
      "win32",
      "x64",
    );

    assert.equal(resolved, expected);
  });

  /** マニフェストが非公開ならパッケージのルートを照会し、取得した実行パスをそのまま使う。 */
  it("development runtime では package.json subpath が非公開でも root export から native binary を解決する", () => {
    const expected = path.join(
      "F:\\repo",
      "node_modules",
      "@github",
      "copilot-sdk-win32-x64",
      "prebuilds",
      "win32-x64",
      "copilot-runtime.exe",
    );
    const resolved = resolveDevelopmentProviderBinaryPath(
      "copilot",
      (specifier) => {
        if (specifier === "@github/copilot-sdk-win32-x64/package.json") {
          throw Object.assign(
            new Error(
              "Package subpath './package.json' is not defined by exports",
            ),
            {
              code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
            },
          );
        }
        assert.equal(specifier, "@github/copilot-sdk-win32-x64");
        return expected;
      },
      (candidate) => candidate === expected,
      "win32",
      "x64",
    );

    assert.equal(resolved, expected);
  });

  /** 端末版を使うCodexを stage に戻さず、同梱対象を維持する。 */
  it("stage 対象には同梱する provider のみを含む", () => {
    const specifiers = listSupportedProviderBinaryPackageSpecifiers();

    assert.ok(
      !specifiers.some((specifier) => specifier.startsWith("@openai/codex")),
    );
    assert.ok(specifiers.includes("@github/copilot-sdk-win32-x64"));
    assert.ok(specifiers.includes("@anthropic-ai/claude-agent-sdk-win32-x64"));
    assert.ok(specifiers.includes("@opencode/cli-windows-x64-baseline"));
  });
});
