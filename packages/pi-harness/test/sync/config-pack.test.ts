import { describe, expect, test } from "bun:test";
import {
  CONFIG_REDACTED,
  diffConfigPack,
  encodeConfigPackText,
  hashSkillFiles,
  parseConfigPackObject,
  parseConfigPackText,
  redactHookConfig,
  redactMcpDef,
  sha256Hex,
  redactSecretText,
  summarizePack,
  type ConfigPack,
  type LocalConfigSnapshot,
  type SkillPackEntry,
} from "../../src/sync/config-pack";

function skill(id: string, content: string): SkillPackEntry {
  const files = {
    "SKILL.md": `---\nname: ${id}\ndescription: ${id} desc\n---\n\n${content}\n`,
  };
  return { id, relPath: `${id}.md`, sha256: hashSkillFiles(files), files };
}

const basePack: ConfigPack = {
  format: "kova-config",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  source: { platform: "darwin", appVersion: "1.3.10" },
  categories: {
    skills: [skill("alpha", "alpha body")],
    commands: [{ id: "review.md", content: "review body", sha256: sha256Hex("review body") }],
    subagents: [
      {
        id: "reviewer.yml",
        content: "name: Reviewer\ndescription: review\nprompt: do it\ntools: [read]\n",
        sha256: sha256Hex("name: Reviewer\ndescription: review\nprompt: do it\ntools: [read]\n"),
      },
    ],
    mcpServers: [
      {
        name: "github",
        def: {
          type: "stdio",
          command: "npx",
          args: ["-y", "server"],
          env: { GITHUB_TOKEN: "ghp_secret123456" },
        },
      },
      {
        name: "web",
        def: {
          type: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer secret-token" },
        },
      },
    ],
    hooks: [
      {
        id: "h1",
        name: "notify",
        command: "curl -H 'Authorization: Bearer supersecret' https://x",
        event: "Notification",
        enabled: true,
      },
    ],
    pluginRefs: {
      marketplaces: [{ id: "dir-1", name: "Demo", type: "directory", path: "/tmp/demo", addedAt: "" }],
      installed: [
        { pluginId: "demo@dir-1", name: "demo", marketplaceId: "dir-1", version: "1.0.0" },
      ],
    },
  },
};

describe("配置包脱敏", () => {
  test("MCP env/headers 值置占位符并保留 key 名与结构字段", () => {
    const def = redactMcpDef({
      type: "stdio",
      command: "npx",
      env: { GITHUB_TOKEN: "ghp_secret", NODE_ENV: "production" },
    });
    expect(def.command).toBe("npx");
    expect(def.env).toEqual({ GITHUB_TOKEN: CONFIG_REDACTED, NODE_ENV: CONFIG_REDACTED });
    expect(def.type).toBe("stdio");
    const http = redactMcpDef({ type: "http", url: "https://x", headers: { Authorization: "Bearer abc" } });
    expect(http.headers).toEqual({ Authorization: CONFIG_REDACTED });
    // 畸形 env/headers（非对象）也不能原样带出明文
    expect(redactMcpDef({ type: "stdio", command: "x", env: "TOKEN=plaintext" }).env).toBe(
      CONFIG_REDACTED,
    );
    expect(redactMcpDef({ type: "http", url: "https://x", headers: ["Bearer x"] }).headers).toBe(
      CONFIG_REDACTED,
    );
  });

  test("hooks 命令里的疑似密钥被替换，结构与安全字段保留", () => {
    expect(redactSecretText("API_KEY=abc123 curl --token=xyz")).not.toContain("abc123");
    expect(redactSecretText("API_KEY=abc123 curl --token=xyz")).not.toContain("xyz");
    expect(redactSecretText("curl -H 'Authorization: Bearer supersecret' https://x")).toContain(
      "Authorization: <redacted>",
    );
    expect(redactSecretText("echo sk-1234567890abcdef")).toContain("<redacted>");
    const hook = redactHookConfig({
      id: "h1",
      name: "notify",
      command: "curl -H 'Authorization: Bearer supersecret' https://x",
      args: ["--header", "X-Token: xyz"],
      event: "Notification",
      enabled: true,
    });
    expect(hook.id).toBe("h1");
    expect(hook.event).toBe("Notification");
    expect(String(hook.command)).not.toContain("supersecret");
    expect(JSON.stringify(hook.args)).not.toContain("xyz");
  });
});

describe("配置包序列化/加密/校验", () => {
  test("明文包往返解析并重算哈希", () => {
    const { data, encrypted } = encodeConfigPackText(basePack);
    expect(encrypted).toBe(false);
    const parsed = parseConfigPackText(data);
    expect(parsed.encrypted).toBe(false);
    expect(parsed.pack.format).toBe("kova-config");
    expect(parsed.pack.categories.skills?.[0]?.id).toBe("alpha");
    expect(parsed.pack.categories.commands?.[0]?.sha256).toBe(sha256Hex("review body"));
  });

  test("includeSecrets 强制口令并整包 AES-256-GCM 加密；错口令/缺口令明确报错", () => {
    expect(() => encodeConfigPackText(basePack, { includeSecrets: true })).toThrow(/口令/);
    const { data, encrypted } = encodeConfigPackText(basePack, {
      includeSecrets: true,
      passphrase: "correct horse",
    });
    expect(encrypted).toBe(true);
    expect(data).not.toContain("ghp_secret123456");
    expect(data).not.toContain("supersecret");
    expect(() => parseConfigPackText(data)).toThrow(/需要口令/);
    expect(() => parseConfigPackText(data, "wrong")).toThrow(/口令错误或配置包已损坏/);
    const parsed = parseConfigPackText(data, "correct horse");
    expect(parsed.encrypted).toBe(true);
    expect(parsed.pack.categories.mcpServers?.[0]?.def).toEqual(
      basePack.categories.mcpServers?.[0]?.def,
    );
    // 密文封装格式：AES-256-GCM + PBKDF2-SHA256 600k
    const envelope = JSON.parse(data) as { encrypted: { algorithm: string; kdf: { iterations: number } } };
    expect(envelope.encrypted.algorithm).toBe("aes-256-gcm");
    expect(envelope.encrypted.kdf.iterations).toBe(600_000);
  });

  test("非法路径/重复项/缺字段被拒绝", () => {
    expect(() => parseConfigPackObject({ ...basePack, format: "other" })).toThrow(/format/);
    expect(() => parseConfigPackObject({ ...basePack, version: 2 })).toThrow(/版本/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: {
          skills: [
            {
              id: "bad",
              relPath: "bad.md",
              files: { "SKILL.md": "ok", "../escape.txt": "x" },
            },
          ],
        },
      }),
    ).toThrow(/非法路径/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: { commands: [{ id: "../evil.md", content: "x" }] },
      }),
    ).toThrow(/id 非法/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: {
          skills: [skill("dup", "a"), skill("DUP", "b")],
        },
      }),
    ).toThrow(/重复名称/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: {
          hooks: [{ id: "h", name: "no command", event: "Stop", enabled: true }],
        },
      }),
    ).toThrow(/command\/event\/enabled/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: {
          pluginRefs: {
            marketplaces: [{ id: "bad", name: "Bad", type: "shell", path: "/tmp/x" }],
            installed: [],
          },
        },
      }),
    ).toThrow(/type 必须是 git 或 directory/);
    expect(() =>
      parseConfigPackObject({
        ...basePack,
        categories: {
          pluginRefs: {
            marketplaces: [{ id: "bad2", name: "Bad", type: "directory", path: "/tmp/a\nb" }],
            installed: [],
          },
        },
      }),
    ).toThrow(/非法/);
  });

  test("summary 统计类别与脱敏标记", () => {
    const redacted: ConfigPack = {
      ...basePack,
      categories: {
        ...basePack.categories,
        mcpServers: basePack.categories.mcpServers!.map((entry) => ({
          name: entry.name,
          def: redactMcpDef(entry.def),
        })),
      },
    };
    const { data, encrypted } = encodeConfigPackText(redacted);
    const summary = summarizePack(redacted, { data, encrypted });
    expect(summary.counts.skills).toBe(1);
    expect(summary.counts.pluginRefs).toBe(2);
    expect(summary.totalItems).toBe(8);
    expect(summary.hasRedactedValues).toBe(true);
    expect(summary.encrypted).toBe(false);
  });
});

describe("配置包差异计算", () => {
  test("new/update/conflict/same 与只读层冲突默认不选", () => {
    const pack: ConfigPack = {
      ...basePack,
      categories: {
        skills: [skill("alpha", "new alpha"), skill("gamma", "gamma body"), skill("beta", "beta body")],
        commands: [{ id: "review.md", content: "review body", sha256: sha256Hex("review body") }],
        mcpServers: [
          {
            name: "github",
            def: {
              type: "stdio",
              command: "npx",
              args: ["-y", "server"],
              env: { GITHUB_TOKEN: CONFIG_REDACTED },
            },
          },
        ],
        hooks: [
          {
            id: "h1",
            name: "notify",
            command: "echo Authorization: <redacted>",
            event: "Stop",
            enabled: true,
          },
        ],
      },
    };
    const local: LocalConfigSnapshot = {
      skills: [skill("alpha", "old alpha")],
      commands: [{ id: "review.md", content: "review body", sha256: sha256Hex("review body") }],
      subagents: [],
      mcpServers: [
        {
          name: "github",
          def: {
            type: "stdio",
            command: "npx",
            args: ["-y", "server"],
            env: { GITHUB_TOKEN: "real-local-token" },
          },
        },
      ],
      hooks: [
        {
          id: "h1",
          name: "notify",
          command: "echo Authorization: local-secret",
          event: "Stop",
          enabled: true,
        },
      ],
      pluginRefs: { marketplaces: [], installed: [] },
      readonlySkillNames: ["gamma"],
    };
    const diff = diffConfigPack(pack, local);
    const flat = new Map(
      diff.categories.flatMap((cat) => cat.items.map((item) => [`${cat.id}:${item.id}`, item])),
    );
    expect(flat.get("skills:alpha")?.status).toBe("update");
    expect(flat.get("skills:alpha")?.selectedByDefault).toBe(true);
    expect(flat.get("skills:beta")?.status).toBe("new");
    expect(flat.get("skills:gamma")?.status).toBe("conflict");
    expect(flat.get("skills:gamma")?.selectedByDefault).toBe(false);
    expect(flat.get("commands:review.md")?.status).toBe("same");
    expect(flat.get("commands:review.md")?.selectedByDefault).toBe(false);
    // 脱敏占位与本地真实值等价 → same
    expect(flat.get("mcpServers:github")?.status).toBe("same");
    expect(flat.get("hooks:h1")?.status).toBe("same");
  });
});
