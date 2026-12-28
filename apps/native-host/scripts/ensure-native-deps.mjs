// 确保 node-pty 的 prebuilds/spawn-helper 有可执行权限。
// bun install 解包时偶尔丢 +x（实测在 1.4.4 出现），会导致运行时 posix_spawnp failed。
import { chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const req = createRequire(join(root, "apps/native-host/package.json"));

export function ensureNodePtyExecutable() {
  const pkgDir = dirname(req.resolve("node-pty/package.json"));
  const prebuilds = join(pkgDir, "prebuilds");
  if (existsSync(prebuilds)) {
    for (const dir of readdirSync(prebuilds)) {
      const helper = join(prebuilds, dir, "spawn-helper");
      if (existsSync(helper)) {
        try {
          if (!(statSync(helper).mode & 0o111)) chmodSync(helper, 0o755);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return pkgDir;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = ensureNodePtyExecutable();
  console.log(`[native-host] node-pty ready: ${dir}`);
}
