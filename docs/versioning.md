# 版本管理

## 版本号规范

- [SemVer](https://semver.org/lang/zh-CN/)：`主.次.修订`，预发布阶段加
  `-preview` 后缀（如 `1.1.27-preview`）。
- 桌面端**最低系统**由 Electron 版本决定：当前 Electron 45 → **macOS 13
  Ventura** 起；macOS 安装包含 **arm64 + x64 双架构**，Windows 为 x64。
- 去掉 `-preview` 的第一个正式版即开源首个稳定版；此后按语义递增：
  破坏性变更升主版本、新能力升次版本、修复升修订号。

## 单一事实源

- **`apps/electron/package.json`** —— 打包权威来源（electron-builder 从它读
  version，产物与 Release 命名都跟随它）。
- 仓库根 `package.json` 与 `apps/desktop/package.json` 由发版脚本同步；
  **三处必须一致**，不要手改其中一处。

## 发版流程

1. 发版内容已提交，工作区干净。
2. `node scripts/release.mjs 1.2.0 --dry-run` 预演确认；去掉 `--dry-run` 执行
   —— 自动完成：三处版本号改写 → `release: vX.Y.Z` 提交 → `vX.Y.Z` tag →
   推送当前分支与 tag。
3. tag 推送触发 `.github/workflows/release.yml`：构建 macOS dmg 与 Windows
   安装包，产物上传到 **Draft Release**（对公众不可见）。
4. 构建全部完成后，流水线的 `publish` job 会校验产物齐全、从 CHANGELOG 生成
   中英文 Release 说明、把草稿自动发布为正式 Release（`--latest`），并把
   stable / preview 两个渠道的更新清单写进 Cloudflare KV。
   - 自动写 KV 需要仓库 Secrets 配置 `CLOUDFLARE_API_TOKEN`（Workers KV 写入
     权限）；未配置时该步会给出 warning 并跳过，Release 仍会自动发布。
5. 手动补写 / 重跑更新清单（本地 wrangler 登录或已配置 token 时）：

   ```bash
   node scripts/publish-update.mjs --version 1.3.7 \
     --notes-file release-notes.md \
     --electron-dmg Kova_1.3.7_arm64.dmg \
     --electron-dmg-x64 Kova_1.3.7_x64.dmg \
     --electron-exe Kova_1.3.7_x64-setup.exe
   # 正式版默认写 stable 渠道；再跑一次加 --channel preview，
   # 让 preview 渠道的存量用户也收到升级提示
   ```

   不做这一步，应用内更新检查永远显示「已是最新」。

## 应用内更新检查（版本审计）

应用自带版本检测（设置 → 关于 → 更新）：

- **时机**：启动后静默检查（每 12 小时最多一次，节流进 kv）+ 设置页「检查更新」
  手动触发；检查失败完全静默，不打扰使用。
- **清单**：`https://dl.openkova.site/{channel}/latest.json`（Cloudflare KV 存储、
  Worker 只读转发，见独立仓 `cloudfleare/kova-update`）；渠道按当前版本号
  自动分流——含 `-preview` 走 `preview` 渠道，正式版走 `stable` 渠道，互不串扰。
  端点可被 kv `update.endpoint` 覆盖（测试与私有部署用，不用改代码）。
- **清单协议**：`version` + `downloads[platform]`（平台键
  `macos-aarch64` / `macos-x64` / `windows-x64` / `linux-x64`）+ `pageUrl`。
- **安装动作**：发现新版本 → 应用内提示。Windows 与 macOS 都走
  `electron-updater`：从清单里的安装包直链推导 Release 目录，Windows 拉
  `latest.yml`、macOS 拉 `latest-mac.yml` → 下载 → sha512 校验 → 安装
  （Windows 显示 NSIS 安装进度页）→ 自动重启（NSIS / Squirrel.Mac）。
  整包下载支持**断点续传**：分片与元数据存放在系统缓存目录
  （`kova-updater/`，Windows 为 `%LOCALAPPDATA%`、macOS 为
  `~/Library/Caches`），网络中断会自动重试并从断点继续，应用重启后重试也
  不会从 0 开始；只有 sha512 校验通过的完整文件才会交给安装器。
  - macOS 的 Squirrel.Mac 会比对更新包与当前应用的 designated requirement，
    所以只有**固定证书签名**的包能走站内更新；ad-hoc 包（本地构建、旧版本）
    自动回退打开下载直链，由用户手动安装一次。从 ad-hoc 升级到第一个固定
    签名版本走的就是这条路，之后不再需要手动装。
  - macOS 更新产物必须包含 `zip` target 与 `latest-mac.yml`，与 dmg 放在同一
    Release；缺了会回退网页下载。
- **发布产物**：Windows Release 必须上传 `latest.yml`（`electron-builder` 依据
  `win.publish` 配置生成，release workflow 会自动带上），与 exe 同目录；
  `*.blockmap` 一并上传用于差分下载，缺了只会退化为整包下载。macOS 的 `zip`
  与 `latest-mac.yml` 同样由 workflow 自动上传。Release 缺 feed 清单（或 feed
  版本不比当前新）时，站内升级会自动回退到网页下载。
- **实现**：`apps/electron/main/update.ts`（清单拉取/节流/缓存 + 安装分流 +
  失败重试）、`apps/electron/main/update-download.ts`（Range 断点续传与
  sha512 校验）。

## macOS 代码签名

macOS 按**代码签名身份**（designated requirement）记 TCC 授权，Squirrel.Mac
也按它校验更新包。ad-hoc 签名的 requirement 是 cdhash，每次构建都会变：
屏幕录制/麦克风/自动化等授权每次更新都会失效，站内更新也装不上。

因此 macOS 需要一张**跨版本固定**的签名证书：

- 已有 `Apple Development: <Apple ID> (<TeamID>)` 的可以直接用；没有的话可用
  自签名证书（Keychain Access → 证书助理 → 创建证书，类型选 Code Signing，
  再把证书设为信任）。生成/信任只需一次。
- 导出 p12（证书 + 私钥），配置仓库 Secrets：
  - `MAC_CSC_LINK`：p12 的 base64（`base64 -i cert.p12 | pbcopy`）
  - `MAC_CSC_KEY_PASSWORD`：导出时设置的密码
  - `MAC_CSC_NAME`：`security find-identity -v -p codesigning` 里的完整名称
- 没有配置时 `after-pack.cjs` 回退 ad-hoc 深签，本地开发仍可打包；但 macOS
  只能网页下载安装，且每次更新会重新弹 TCC 授权。
- 证书续期时保持同一 Apple ID / Team（CN 不变），designated requirement 不变，
  TCC 授权可以继续沿用；换证书/换 Team 会有一次重新授权。
- 仍未公证：首次安装（或从 ad-hoc 升级到固定签名的第一个版本）仍需在
  「隐私与安全性」里放行一次；之后的应用内更新由 Squirrel.Mac 清 quarantine，
  不再弹 Gatekeeper。要彻底免掉首装提示，需要 Developer ID + notarize。
- Apple Development 证书按 Apple 条款属于开发用途；公开分发若在意合规，正式版
  仍应换 Developer ID。当前方案解决的是应用内更新与 TCC 授权保留，不解决首装
  的 Gatekeeper 提示。

## macOS 双架构包

- sidecar 产物按架构分开：`apps/electron/binaries/mac-arm64/` 与
  `binaries/mac-x64/`；`electron-builder` 的 `extraResources` 用
  `binaries/${os}-${arch}` 各取各的，三元组副本留在根目录、不参与打包。
- CI 在 arm64 runner 上原生构建 arm64（`bun run build:sidecar`），再用
  `bun run build:sidecar:x64` 交叉编译 x64；装了 Rosetta 时会对 x64 产物跑
  ping/ACP 冒烟，`after-pack.cjs` 还会断言包内 sidecar 架构与目标一致
  （Intel 包里混进 arm64 侧车会直接 fail）。
- 本地 `scripts/build-release.sh` 只打当前主机架构；双架构发布走 CI。

## 版本与依赖审计

- **版本一致性**：`bun run check:versions`（root / desktop / electron 三处
  必须一致，`--fix` 以 apps/electron 为准自动回写）；已纳入 `verify:goal`。
- **依赖漏洞审计**：仓库已开启 **Dependabot 漏洞告警 + 自动安全修复**——
  有漏洞依赖时 GitHub 自动在 Security 页告警并开修复 PR。本地 `bun audit`
  需临时切官方源（当前 npmmirror 镜像无审计端点）。

## 当前策略

- **安装包随正式版对外发布**（GitHub Releases）；预览迭代回到 `-preview`
  后缀走 preview 渠道，正式版走 stable 渠道。
- 合入 `main` 走 PR + 分支保护（禁强推、禁删除）。
- [CHANGELOG.md](../CHANGELOG.md) 与 [CHANGELOG_EN.md](../CHANGELOG_EN.md) 逐版维护，
  两边的版本节必须一一对应；发版时把 `[Unreleased]` 改写为带日期的版本节。
- 应用内「设置 → 关于 → 更新日志」与升级后的「本次更新内容」弹窗读的是构建时
  从这两份日志生成的 `apps/desktop/lib/changelog/generated.ts`，界面语言为英文时
  自动切到英文日志。改完日志跑 `bun run changelog` 并提交生成文件；
  `bun run check:changelog`（已纳入 `verify:goal` 与 CI）会校验两边是否同步。
