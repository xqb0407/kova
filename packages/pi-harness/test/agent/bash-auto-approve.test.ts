/**
 * Bash 免审批窄白名单（isAutoApprovableBashCommand）安全边界测试：
 * - 放行纯本地只读命令（ls/cat/head/tail -n/git status 等）；
 * - 拒绝一切非单条形态（管道、重定向、&& 拼接、$ 展开、赋值前缀）；
 * - 拒绝有外部/写副作用风险的命令（curl、sudo、env、less、tail -f、find、git -c / --output 等）。
 * 不改 pi-agent-core，本测试只测 pi-harness 自己的分类逻辑。
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  classifyShellCommand,
  initShellPolicy,
  isAutoApprovableBashCommand,
} from "../../src/permissions/shell-policy";

beforeAll(async () => {
  await initShellPolicy();
});

describe("Bash 免审批窄白名单", () => {
  test("放行纯本地只读命令", () => {
    for (const cmd of [
      "ls -la",
      "cat package.json",
      "head -n 20 src/index.ts",
      "tail -n 50 error.log",
      "wc -l a.txt",
      "pwd",
      "grep -rn \"todo\" src/",
      "rg --no-config TODO src/",
      "git status",
      "git --no-pager diff",
      "git log -n 5 --oneline",
      "git show HEAD",
      "git rev-parse HEAD",
    ]) {
      expect(isAutoApprovableBashCommand(cmd)).toBe(true);
    }
  });

  test("拒绝非单条/动态形态（管道、重定向、链式、命令替换、赋值前缀）", () => {
    for (const cmd of [
      "ls | grep foo",
      "cat a.txt > b.txt",
      "cat a.txt >> b.txt",
      "ls > /tmp/x",
      "git status 2>/dev/null",
      "cat /dev/stdin < a.txt",
      "ls && pwd",
      "ls; pwd",
      "ls || pwd",
      "ls &",
      "$(cat a.txt)",
      "cat $(ls)",
      "cat `ls`",
      "cat $HOME/a.txt",
      "PAGER=less git log",
      "GIT_PAGER=sh git log",
      "FOO=bar ls",
      "cd /tmp && ls",
    ]) {
      expect(isAutoApprovableBashCommand(cmd)).toBe(false);
    }
  });

  test("拒绝有写盘/网络/交互/提权风险的命令（即便 plan inspect 分类会放行它们）", () => {
    for (const cmd of [
      "curl -s https://example.com",
      "curl https://example.com",
      "wget -O - https://example.com",
      "sudo ls",
      "sudo -n true",
      "env",
      "env ls",
      "env -S \"bash -c id\"",
      "less package.json",
      "more package.json",
      "tail -f app.log",
      "tail -f -n 10 app.log",
      "tail --pid=1 -n 10 app.log",
      "find . -name \"*.ts\"",
      "find . -fprint /tmp/out",
      "find . -exec ls {} +",
      "xargs ls",
      "command ls",
      "bash -c ls",
      "sh -c ls",
      "sed -n '1p' a.txt",
      "awk '{print}' a.txt",
      "sort a.txt",
      "rg TODO src/",
      "rg --no-config --pre=cat TODO",
      "git -c core.fsmonitor=true status",
      "git -C /tmp status",
      "git log --output=/tmp/x",
      "git diff --ext-diff",
      "git grep -O pattern",
      "git log --paginate",
      "node -v",
      "python --version",
      "npm test",
      "file -C -m magic.txt",
      "rm a.txt",
      "touch a.txt",
    ]) {
      expect(isAutoApprovableBashCommand(cmd)).toBe(false);
    }
  });

  test("shell-policy find 的 -fprint/-fls 写盘动作不再误判为 inspect（plan 模式同步收紧）", () => {
    for (const cmd of ["find . -fprint out.txt", "find . -fprint0 out.txt", "find . -fprintf out.txt '%p'", "find . -fls out.txt", "find . -delete"]) {
      expect(classifyShellCommand(cmd)).toBe("managed-write");
    }
    expect(classifyShellCommand("find . -name '*.ts'")).toBe("inspect");
  });
});
