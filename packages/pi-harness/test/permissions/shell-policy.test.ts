import { beforeAll, describe, expect, test } from "bun:test";
import {
  classifyShellCommand,
  initShellPolicy,
  resetShellPolicyForTest,
  type ShellOperationClass,
  type ShellPolicyContext,
} from "../../src/permissions/shell-policy";

const PROJ = "/tmp/kova-shell-policy-project";
const CTX: ShellPolicyContext = {
  cwd: PROJ,
  roots: [PROJ],
  tempRoots: ["/tmp/kova-shell-policy-temp"],
};

beforeAll(async () => {
  await initShellPolicy();
});

const classify = (command: string): ShellOperationClass =>
  classifyShellCommand(command, CTX);

describe("shell-policy: 查看/验证", () => {
  test("只读文本工具", () => {
    expect(classify("sed -n '1,5p' a.txt")).toBe("inspect");
    expect(classify("cat a.txt")).toBe("inspect");
    expect(classify("grep -n foo a.txt")).toBe("inspect");
    expect(classify("ls -la")).toBe("inspect");
    expect(classify("git status")).toBe("inspect");
    expect(classify("git diff --stat")).toBe("inspect");
    expect(classify("echo ok >/dev/null")).toBe("inspect");
  });

  test("fd 复制重定向不是文件写入（2>&1 真实踩坑回归）", () => {
    expect(classify("ls -la /home/zkuser/test.html 2>&1")).toBe("inspect");
    expect(
      classify(`ls -la /home/zkuser/test.html 2>&1; echo "---"; wc -l /home/zkuser/test.html 2>&1`),
    ).toBe("inspect");
    expect(classify("cat a.txt 2>&1")).toBe("inspect");
    expect(classify("printf x >&2")).toBe("inspect");
    // 真正的重定向到项目内文件仍是写
    expect(classify("echo hi > out.txt")).toBe("inline-edit");
  });

  test("测试/构建/类型检查", () => {
    expect(classify("pnpm test")).toBe("verify");
    expect(classify("bun test")).toBe("verify");
    expect(classify("npm run build")).toBe("verify");
    expect(classify("tsc --noEmit")).toBe("verify");
    expect(classify("eslint .")).toBe("verify");
    expect(classify("prettier --check a.ts")).toBe("verify");
    expect(classify("pnpm --filter app test")).toBe("verify");
    expect(classify("pnpm run test:unit")).toBe("verify");
    expect(classify("git -C repo status")).toBe("inspect");
  });

  test("git/tar/unzip 只读形态", () => {
    expect(classify("git stash list")).toBe("inspect");
    expect(classify("git stash show")).toBe("inspect");
    expect(classify("git tag -l")).toBe("inspect");
    expect(classify("git submodule status")).toBe("inspect");
    expect(classify("git submodule")).toBe("inspect");
    expect(classify("git branch")).toBe("inspect");
    expect(classify("git branch --show-current")).toBe("inspect");
    expect(classify("git remote -v")).toBe("inspect");
    expect(classify("tar -tzf x.tgz")).toBe("inspect");
    expect(classify("tar --list -f x.tar")).toBe("inspect");
    expect(classify("unzip -l x.zip")).toBe("inspect");
  });

  test("包管理器裸子命令与 run 同判", () => {
    expect(classify("pnpm build")).toBe("verify");
    expect(classify("pnpm typecheck")).toBe("verify");
    expect(classify("yarn lint")).toBe("verify");
    expect(classify("pnpm --filter app build")).toBe("verify");
    expect(classify("pnpm format")).toBe("managed-write");
    // 脚本前的 flag 不能把 script 名挤掉
    expect(classify("pnpm run --silent build")).toBe("verify");
    expect(classify("npm run --if-present test")).toBe("verify");
    expect(classify("pnpm run -- build")).toBe("verify");
  });

  test("更多只读形态", () => {
    expect(classify("git tag")).toBe("inspect");
    expect(classify("git tag --sort=-creatordate")).toBe("inspect");
    expect(classify("git config user.name")).toBe("inspect");
    expect(classify("tar tzf x.tar")).toBe("inspect");
    expect(classify("unzip -p x.zip f")).toBe("inspect");
    expect(classify("sips -g all x.png")).toBe("inspect");
    expect(classify("curl https://x")).toBe("inspect");
    expect(classify("curl -I https://x")).toBe("inspect");
  });
});

describe("shell-policy: 命令自身写", () => {
  test("formatter / 包管理器 / git 写 / 文件操作", () => {
    expect(classify("prettier --write a.ts")).toBe("managed-write");
    expect(classify("eslint --fix .")).toBe("managed-write");
    expect(classify("pnpm add react")).toBe("managed-write");
    expect(classify("pnpm run lint:fix")).toBe("managed-write");
    expect(classify("git commit -m x")).toBe("managed-write");
    expect(classify("git apply fix.patch")).toBe("inline-edit");
    expect(classify("git apply --check fix.patch")).toBe("verify");
    expect(classify("cp a.txt b.txt")).toBe("managed-write");
    expect(classify("rm a.txt")).toBe("managed-write");
    expect(classify("find . -exec rm {} \\;")).toBe("managed-write");
    expect(classify("find . -exec sed -i s/a/b/ {} \\;")).toBe("inline-edit");
    expect(classify("xargs sed -i s/a/b/")).toBe("inline-edit");
    expect(classify("git branch feat")).toBe("managed-write");
    expect(classify("git branch -d feat")).toBe("managed-write");
    expect(classify("git remote add origin url")).toBe("managed-write");
    expect(classify("git remote prune origin")).toBe("managed-write");
    expect(classify("git stash push -m x")).toBe("managed-write");
    expect(classify("git tag v1.0.0")).toBe("managed-write");
    expect(classify("git submodule add url p")).toBe("managed-write");
    expect(classify("git rm a.txt")).toBe("managed-write");
    expect(classify("git mv a b")).toBe("managed-write");
    expect(classify("npm ci")).toBe("managed-write");
    expect(classify("pnpm test -u")).toBe("managed-write");
    expect(classify("tar -xzf x.tgz")).toBe("managed-write");
    expect(classify("unzip x.zip -d out")).toBe("managed-write");
    expect(classify("git config user.name x")).toBe("managed-write");
    expect(classify("git config --unset user.name")).toBe("managed-write");
    expect(classify("curl -o out.json https://x")).toBe("managed-write");
    expect(classify("wget -O out.html https://x")).toBe("managed-write");
  });
});

describe("shell-policy: 手工改文件", () => {
  test("in-place 编辑器与重定向", () => {
    expect(classify("sed -i 's/a/b/' a.txt")).toBe("inline-edit");
    expect(classify("perl -pi -e 's/a/b/' a.txt")).toBe("inline-edit");
    expect(classify("echo hi > a.txt")).toBe("inline-edit");
    expect(classify("cat <<EOF > a.txt\nhello\nEOF")).toBe("inline-edit");
    expect(classify("tee a.txt")).toBe("inline-edit");
    expect(classify("echo hi >> a.txt")).toBe("inline-edit");
    expect(classify("awk -iinplace 'BEGIN{print 1}' a.txt")).toBe("inline-edit");
    expect(classify("sed -n '1w out.txt' a.txt")).toBe("inline-edit");
    expect(classify("sed -n 'e touch x' a.txt")).toBe("inline-edit");
    expect(classify("awk 'BEGIN{system(\"touch x\")}' a.txt")).toBe("inline-edit");
    expect(classify("perl -e 'open my $f, \">\", \"x\"'")).toBe("inline-edit");
  });

  test("引号/赋值里的命令替换也要识别", () => {
    expect(classify('echo "$(sed -i s/a/b/ a.txt)"')).toBe("inline-edit");
    expect(classify("x=$(sed -i s/a/b/ a.txt)")).toBe("inline-edit");
    expect(classify("x=$(rm -f a.txt)")).toBe("dynamic");
  });

  test("只读诊断命令不误报", () => {
    expect(classify("command -v git")).toBe("inspect");
    expect(classify("git --version")).toBe("inspect");
  });

  test("wrapper / 替换仍能识别", () => {
    expect(classify("bash -c 'sed -i s/a/b/ a.txt'")).toBe("inline-edit");
    expect(classify("bash -lc 'sed -i s/a/b/ a.txt'")).toBe("inline-edit");
    expect(classify("env FOO=1 sed -i s/a/b/ a.txt")).toBe("inline-edit");
    expect(classify("sudo -u bob sed -i s/a/b/ a.txt")).toBe("inline-edit");
    expect(classify("npx --yes prettier --write a.ts")).toBe("managed-write");
  });

  test("项目外/临时目录重定向不算项目手写", () => {
    expect(classify("echo ok > /tmp/kova-shell-policy-temp/log")).toBe("inspect");
    expect(classify("echo ok > /tmp/kova-shell-policy-temp/log")).not.toBe("inline-edit");
  });
});

describe("shell-policy: 动态结构", () => {
  test("解释器脚本文件内容不可见，一律 dynamic", () => {
    expect(classify("perl evil.pl")).toBe("dynamic");
    expect(classify("perl -n")).toBe("dynamic");
    expect(classify("perl -e 'print 1'")).toBe("dynamic");
    expect(classify("perl --version")).toBe("inspect");
    expect(classify("perl -v")).toBe("inspect");
    expect(classify("awk -f w.awk f")).toBe("dynamic");
    expect(classify("gawk --file=w.awk f")).toBe("dynamic");
    expect(classify("sed -f s.sed a.txt")).toBe("dynamic");
    // gawk 的 -i/--include/-l/--load 同样加载磁盘代码；只有 inplace 例外
    expect(classify("awk -i evil.awk '{print}' f")).toBe("dynamic");
    expect(classify("gawk --include=evil.awk '{print}' f")).toBe("dynamic");
    expect(classify("gawk --load=evil.so '{print}' f")).toBe("dynamic");
    expect(classify("gawk -l evil.so '{print}' f")).toBe("dynamic");
  });

  test("多段 find -exec 逐段分类", () => {
    expect(
      classify("find . -exec rm {} \\; -exec sed -i s/a/b/ {} \\;"),
    ).toBe("inline-edit");
    expect(classify("find . -exec cat {} \\; -exec tee out.txt \\;")).toBe(
      "inline-edit",
    );
    expect(classify("find . -exec rm {} \\; -exec cat {} \\;")).toBe("managed-write");
  });

  test("kill 与变异 curl/wget 不是只读", () => {
    expect(classify("kill 123")).toBe("dynamic");
    expect(classify("pkill -f node")).toBe("dynamic");
    expect(classify("curl -X POST -d @d.json https://x")).toBe("dynamic");
    expect(classify("curl -XPOST https://x")).toBe("dynamic");
    expect(classify("wget --post-data=a=b https://x")).toBe("dynamic");
  });

  test("awk 管道执行命令不是只读", () => {
    expect(classify("awk '{\"touch x\" | getline}' f")).toBe("dynamic");
    expect(classify("awk '{print | \"touch x\"}' f")).toBe("dynamic");
    expect(classify("awk '{\"cmd\" |& getline}' f")).toBe("dynamic");
  });

  test("awk 正则 alternation 与普通 awk 不回归", () => {
    expect(classify("awk '/a|b/{print}' f")).toBe("inspect");
    expect(classify("awk '{print \"a|b\"}' f")).toBe("inspect");
    expect(classify("awk '{print}' f")).toBe("inspect");
  });

  test("命令替换/子 shell/解释器", () => {
    expect(classify("echo $(touch x)")).toBe("dynamic");
    expect(classify("echo `touch x`")).toBe("dynamic");
    expect(classify("python -c 'open(\"x\",\"w\")'")).toBe("dynamic");
    expect(classify("node -e 'require(\"fs\").writeFileSync(\"x\",\"y\")'")).toBe("dynamic");
    expect(classify("(cd sub && sed -i s/a/b/ f)")).toBe("inline-edit");
  });

  test("空命令", () => {
    expect(classify("   ")).toBe("dynamic");
  });
});

describe("shell-policy: cd 跟踪（&& 链）", () => {
  test("&& 链上的字面量 cd 传播 cwd：/tmp 写不算项目手写（真实踩坑回归）", () => {
    expect(classify("cd /tmp && cat > x")).toBe("inspect");
    expect(
      classify("cd /tmp && mkdir -p dbcheck && cd dbcheck && cat > check.js <<'EOF'\nx\nEOF"),
    ).not.toBe("inline-edit");
    expect(
      classify("cd /tmp && rm -rf cdp && mkdir -p cdp && cd cdp && cat > probe.js <<'PROBE'\nx\nPROBE"),
    ).not.toBe("inline-edit");
    expect(classify('cd "/tmp" && cat > x')).toBe("inspect");
    expect(classify("true && cd /tmp && cat > x")).toBe("inspect");
    expect(classify("cd /tmp && cat > x | head -3")).toBe("inspect");
  });

  test("cd 进项目内仍是手写；绝对路径落点优先于 cd", () => {
    expect(classify("cd sub && echo x > f")).toBe("inline-edit");
    expect(classify("cd sub && cd .. && echo x > f")).toBe("inline-edit");
    expect(classify(`cd /tmp && echo x > ${PROJ}/f`)).toBe("inline-edit");
  });

  test("保守边界：`;`/换行/||/动态 cd/pipeline 内 cd 不传播", () => {
    expect(classify("cd /tmp; cat > x")).toBe("inline-edit");
    expect(classify("cd /tmp\ncat > x")).toBe("inline-edit");
    expect(classify("cd /tmp || cat > x")).toBe("inline-edit");
    expect(classify("cd $TMPDIR && cat > x")).toBe("inline-edit");
    expect(classify("cd - && cat > x")).toBe("inline-edit");
    expect(classify("cd /tmp | cat > x")).toBe("inline-edit");
    expect(classify("(cd /tmp && cat > x) && cat > y")).toBe("inline-edit");
  });

  test("解析后的落点在项目外也不在临时根：managed-write", () => {
    expect(classify("cd /tmp && cat > ../x")).toBe("managed-write");
  });

  test("子 shell 内的 cd 只影响子 shell", () => {
    expect(classify("(cd /tmp && cat > x)")).not.toBe("inline-edit");
  });

  test("远程 POSIX cwd 同样适用", () => {
    expect(
      classifyShellCommand("cd /tmp && cat > x", {
        cwd: "/home/zkuser/project",
        roots: ["/home/zkuser/project"],
      }),
    ).toBe("inspect");
  });
});

describe("shell-policy: 规则表（sed 白名单）", () => {
  test("打印脚本：-n + p/Np/N,Mp，分号连接，可带字面量文件", () => {
    expect(classify("sed -n '1,5p' a.txt")).toBe("inspect");
    expect(classify("sed -n '1p;2p' a.txt")).toBe("inspect");
    expect(classify("sed -n '10,20p' -")).toBe("inspect");
    expect(classify("sed -n '1,5p' *.txt")).toBe("dynamic");
    expect(classify("sed -n '1,5p' $file")).toBe("dynamic");
    expect(classify("sed -e 's/a/b/' a.txt")).toBe("dynamic");
  });

  test("替换脚本：仅标准输入 + 严格 s/.../.../flags，拒绝 e/w 与文件参数", () => {
    expect(classify("sed 's/a/b/'")).toBe("inspect");
    expect(classify("sed 's/a/b/gp'")).toBe("inspect");
    expect(classify("sed 's/a\\/b/c\\&d/2'")).toBe("inspect");
    expect(classify("sed 's/a/b/w out.txt'")).toBe("inline-edit");
    expect(classify("sed 's/a/b/e'")).toBe("inline-edit");
    expect(classify("sed 's/a/b/' a.txt")).toBe("dynamic");
    expect(classify("sed -n 's/a/b/p'")).toBe("dynamic");
    expect(classify("sed -z 's/a/b/'")).toBe("dynamic");
    expect(classify("sed 's/a/b/x'")).toBe("dynamic");
  });

  test("脚本参数非字面量 / -e 多脚本 / 未知形态一律 dynamic", () => {
    expect(classify('sed -n "$script" a.txt')).toBe("dynamic");
    expect(classify('sed "$script" a.txt')).toBe("dynamic");
    expect(classify("sed -n '1,5p' a.txt --sandbox")).toBe("dynamic");
    expect(classify("sed -n 'w out.txt' a.txt")).toBe("inline-edit");
    expect(classify("sed -n '1p; w out.txt' a.txt")).toBe("inline-edit");
  });
});

describe("shell-policy: 规则表（git 精确参数）", () => {
  test("全局 -c/--config-env/--exec-path 可执行外部命令：dynamic", () => {
    expect(classify("git -c core.fsmonitor=id status")).toBe("dynamic");
    expect(classify("git -C repo -c core.pager=id diff")).toBe("dynamic");
    expect(classify("git --config-env=core.pager=X status")).toBe("dynamic");
    expect(classify("git --exec-path=/tmp status")).toBe("dynamic");
    expect(classify("git -C repo status")).toBe("inspect");
  });

  test("只读子命令的写盘/外部程序参数：dynamic", () => {
    expect(classify("git diff --output=out.txt")).toBe("dynamic");
    expect(classify("git diff --output out.txt")).toBe("dynamic");
    expect(classify("git log --output=out.txt")).toBe("dynamic");
    expect(classify("git diff --ext-diff")).toBe("dynamic");
    expect(classify("git show --textconv")).toBe("dynamic");
    expect(classify("git show --textconv=driver")).toBe("dynamic");
    expect(classify("git grep -O vim foo")).toBe("dynamic");
    expect(classify("git grep -nO foo")).toBe("dynamic");
    expect(classify("git grep --open-files-in-pager=less foo")).toBe("dynamic");
    // 安全形态不被误伤
    expect(classify("git diff --no-ext-diff")).toBe("inspect");
    expect(classify("git log --grep 'fix*'")).toBe("inspect");
    expect(classify("git grep foo")).toBe("inspect");
  });

  test("展开/glob 参数可偷渡选项：inspect 降级 dynamic", () => {
    expect(classify("git status $extra")).toBe("dynamic");
    expect(classify("git $flags status")).toBe("dynamic");
    expect(classify("git diff $(echo --output=x)")).toBe("dynamic");
    expect(classify("git log --grep fix*")).toBe("dynamic");
  });

  test("写操作子命令与新版危险 flag", () => {
    expect(classify("git branch --edit-description")).toBe("dynamic");
    expect(classify("git branch -u origin/main")).toBe("managed-write");
    expect(classify("git branch --set-upstream-to=origin/main")).toBe("managed-write");
    expect(classify("git remote set-branches origin '*'")).toBe("managed-write");
    expect(classify("git remote show origin")).toBe("inspect");
    expect(classify("git stash show --ext-diff")).toBe("dynamic");
    expect(classify("git tag -v v1")).toBe("dynamic");
    expect(classify("git submodule foreach 'echo hi'")).toBe("dynamic");
    expect(classify("git submodule status")).toBe("inspect");
    expect(classify("git config --get user.name")).toBe("inspect");
    expect(classify("git apply --check fix.patch")).toBe("verify");
  });
});

describe("shell-policy: 规则表（tar / unzip）", () => {
  test("tar 只读：必须 -f 归档 + 白名单参数 + 字面量归档名", () => {
    expect(classify("tar -tzf a.tgz")).toBe("inspect");
    expect(classify("tar tzf a.tar")).toBe("inspect");
    expect(classify("tar --list -f a.tar")).toBe("inspect");
    expect(classify("tar -tvf a.tar")).toBe("inspect");
    expect(classify("tar -tf -")).toBe("inspect");
    expect(classify("tar -tf '*.tar'")).toBe("inspect");
    expect(classify("tar -t")).toBe("dynamic");
    expect(classify("tar -tf a.tar --checkpoint-action=exec=id")).toBe("dynamic");
    expect(classify("tar -tf a.tar --use-compress-program=id")).toBe("dynamic");
    expect(classify("tar -tf a.tar --to-command=id")).toBe("dynamic");
    expect(classify("tar -I id -tf a.tar")).toBe("dynamic");
    expect(classify("tar -tf a.tar -C /tmp")).toBe("dynamic");
    expect(classify("tar -tf host:a.tar")).toBe("dynamic");
    expect(classify("tar -tf 'host:a.tar'")).toBe("dynamic");
    expect(classify("tar -tf host:a.tar --force-local")).toBe("inspect");
    expect(classify("tar -tf *.tar")).toBe("dynamic");
    expect(classify("tar -tf $archive")).toBe("dynamic");
    expect(classify("tar -xzf a.tgz")).toBe("managed-write");
    expect(classify("tar cf a.tar dir")).toBe("managed-write");
  });

  test("unzip 只读：列表/校验/输出 stdout + 白名单；-Z 仅首参数", () => {
    expect(classify("unzip -l a.zip")).toBe("inspect");
    expect(classify("unzip -v a.zip")).toBe("inspect");
    expect(classify("unzip -p a.zip f")).toBe("inspect");
    expect(classify("unzip -Z a.zip")).toBe("inspect");
    expect(classify("unzip -Z -l a.zip")).toBe("inspect");
    expect(classify("unzip -l -O UTF-8 a.zip")).toBe("inspect");
    expect(classify("unzip -l '*.zip'")).toBe("inspect");
    expect(classify("unzip -Z -M a.zip")).toBe("dynamic");
    expect(classify("unzip -l -- -l a.zip")).toBe("dynamic");
    expect(classify("unzip -l -d out a.zip")).toBe("managed-write");
    expect(classify("unzip -l *.zip")).toBe("dynamic");
    expect(classify("unzip -l $zip")).toBe("dynamic");
    expect(classify("unzip -l -o a.zip")).toBe("managed-write");
    expect(classify("unzip -O")).toBe("dynamic");
  });
});

describe("shell-policy: 规则表（curl / wget / rg / exec 传播）", () => {
  test("curl：补 --json/--form-string/--quote 等写远端形态与短簇解析", () => {
    expect(classify("curl https://x")).toBe("inspect");
    expect(classify("curl -I https://x")).toBe("inspect");
    expect(classify("curl --json '{}' https://x")).toBe("dynamic");
    expect(classify("curl --json '{}' -o out https://x")).toBe("dynamic");
    expect(classify("curl --form-string a=b https://x")).toBe("dynamic");
    expect(classify("curl -sd @d https://x")).toBe("dynamic");
    expect(classify("curl --request GET https://x")).toBe("inspect");
    expect(classify("curl --request POST https://x")).toBe("dynamic");
    expect(classify("curl -X PATCH https://x")).toBe("dynamic");
    expect(classify("curl -oout.json https://x")).toBe("managed-write");
    expect(classify("curl -sSo out.json https://x")).toBe("managed-write");
    expect(classify("curl --remote-name https://x")).toBe("managed-write");
    expect(classify("curl -o - https://x")).toBe("inspect");
    expect(classify("curl --output=- https://x")).toBe("inspect");
    expect(classify("curl -K config.txt https://x")).toBe("dynamic");
    expect(classify("curl $url")).toBe("dynamic");
    expect(classify("curl https://x/*.png")).toBe("dynamic");
    expect(classify("curl 'https://x/*.png'")).toBe("inspect");
  });

  test("wget：默认落盘 = managed-write；--spider / -O - = inspect", () => {
    expect(classify("wget https://x")).toBe("managed-write");
    expect(classify("wget --spider https://x")).toBe("inspect");
    expect(classify("wget -qO- https://x")).toBe("inspect");
    expect(classify("wget -O - https://x")).toBe("inspect");
    expect(classify("wget -qO out https://x")).toBe("managed-write");
    expect(classify("wget -o log.txt --spider https://x")).toBe("managed-write");
    expect(classify("wget --method=POST https://x")).toBe("dynamic");
    expect(classify("wget --method=GET --spider https://x")).toBe("inspect");
    expect(classify("wget -e robots=off https://x")).toBe("dynamic");
    expect(classify("wget $url")).toBe("dynamic");
  });

  test("rg：--pre/--search-zip 等外部执行参数与未引用展开拦下", () => {
    expect(classify("rg foo")).toBe("inspect");
    expect(classify("rg -n foo src")).toBe("inspect");
    expect(classify("rg --pre sh foo")).toBe("dynamic");
    expect(classify("rg --pre=sh foo")).toBe("dynamic");
    expect(classify("rg --pre-glob '*.txt' foo")).toBe("dynamic");
    expect(classify("rg --search-zip foo")).toBe("dynamic");
    expect(classify("rg -z foo")).toBe("dynamic");
    expect(classify("rg -nz foo")).toBe("dynamic");
    expect(classify("rg foo *.ts")).toBe("dynamic");
    expect(classify("rg foo '*.ts'")).toBe("inspect");
    expect(classify("rg $pattern")).toBe("dynamic");
  });

  test("find -exec / xargs / wrapper 不把 dynamic 降级", () => {
    expect(classify("find . -exec node x.js \\;")).toBe("dynamic");
    expect(classify("find . -exec cat {} \\;")).toBe("managed-write");
    expect(classify("xargs node script.js")).toBe("dynamic");
    expect(classify('bash -c "$cmd"')).toBe("dynamic");
  });
});

describe("shell-policy: fallback", () => {
  test("解析器不可用时仍能识别高信号写入", () => {
    resetShellPolicyForTest();
    expect(classify("sed -i s/a/b/ f")).toBe("inline-edit");
    expect(classify("sed -n '1,5p' f")).toBe("inspect");
    expect(classify("echo x > f")).toBe("inline-edit");
    expect(classify("pnpm test")).toBe("verify");
  });

  test("fallback 与 AST 对齐 /dev/* 目标", () => {
    resetShellPolicyForTest();
    expect(classify("pnpm test 2>/dev/null")).toBe("verify");
    expect(classify("echo ok >/dev/null")).toBe("inspect");
  });

  test("fallback 无 cd 跟踪：cd /tmp 链的相对重定向仍保守拦", () => {
    resetShellPolicyForTest();
    expect(classify("cd /tmp && cat > x")).toBe("inline-edit");
  });

  test("fallback 对新增危险形态同样保守", () => {
    resetShellPolicyForTest();
    expect(classify("sed -n '1w out' f")).toBe("dynamic");
    expect(classify("sed -n '1,5p' f")).toBe("inspect");
    expect(classify("rg --pre sh foo")).toBe("dynamic");
    expect(classify("git diff --output=x")).toBe("dynamic");
  });
});
