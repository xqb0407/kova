/**
 * 桌面 E2E 脚本的沙箱隔离守门（规则固化，不是文档）。
 *
 * 背景（2026-12-06 的真实事故）：桌面实例启动即整文件重建用户级
 * ~/.kova/credentials.json（ACP/standalone 的共享凭据镜像）。自拉起 Electron 的
 * E2E 脚本只隔离了 KOVA_DATA_DIR，没隔离 KOVA_CREDENTIALS_FILE，跑一次就把
 * 开发机真实的共享凭据镜像覆盖成测试数据（桌面重启才恢复）。
 *
 * 两条规则：
 *   1. 自己拉起 Electron（_electron.launch）的脚本：launch env 里必须设
 *      KOVA_CREDENTIALS_FILE，且紧跟 KOVA_DATA_DIR（同一沙箱根）。
 *   2. CDP 附着外部实例（connectOverCDP）的脚本：头部文档必须提醒启动沙箱
 *      实例时同时设 KOVA_CREDENTIALS_FILE——隔离责任在拉起实例的人。
 * 新增脚本按同款写法，漏了这条测试会红。
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts");
const e2eScripts = readdirSync(scriptsDir)
  .filter((name) => /^e2e-.*\.mjs$/.test(name))
  .sort();

describe("桌面 E2E 脚本的 KOVA_CREDENTIALS_FILE 隔离", () => {
  test("自拉起 Electron 的脚本：launch env 设了 KOVA_CREDENTIALS_FILE 且紧跟 KOVA_DATA_DIR", () => {
    const selfLaunching = e2eScripts.filter((name) =>
      readFileSync(join(scriptsDir, name), "utf8").includes("_electron.launch"),
    );
    expect(selfLaunching.length).toBeGreaterThan(0);
    for (const name of selfLaunching) {
      const source = readFileSync(join(scriptsDir, name), "utf8");
      const withEnv = source.match(
        /KOVA_DATA_DIR: dataDir,\n(.*?)KOVA_CREDENTIALS_FILE: join\(dataDir, "shared-credentials\.json"\)/s,
      );
      if (!withEnv) {
        throw new Error(
          `${name}: _electron.launch 的 env 里缺 KOVA_CREDENTIALS_FILE（参照其他脚本的写法）`,
        );
      }
      // 紧跟=中间只有注释，不允许隔了别的 env 项或两处 KOVA_DATA_DIR
      const between = withEnv[1]
        .split("\n")
        .filter((line) => line.trim() && !line.trim().startsWith("//"));
      if (between.length > 0) {
        throw new Error(`${name}: KOVA_CREDENTIALS_FILE 必须紧跟 KOVA_DATA_DIR`);
      }
    }
  });

  test("CDP 附着的脚本：头部文档提醒沙箱实例设 KOVA_CREDENTIALS_FILE", () => {
    const attaching = e2eScripts.filter((name) => {
      const source = readFileSync(join(scriptsDir, name), "utf8");
      return source.includes("connectOverCDP") && !source.includes("_electron.launch");
    });
    expect(attaching.length).toBeGreaterThan(0);
    for (const name of attaching) {
      const docblock = readFileSync(join(scriptsDir, name), "utf8").split("*/")[0];
      if (!docblock.includes("KOVA_CREDENTIALS_FILE")) {
        throw new Error(`${name}: 头部文档缺 KOVA_CREDENTIALS_FILE 的沙箱提醒`);
      }
    }
  });
});
