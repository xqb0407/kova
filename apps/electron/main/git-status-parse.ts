/**
 * git status --porcelain=v2 解析（纯函数，无 electron/store 依赖）。
 *
 * 从 git.ts 抽出：仓库发现（git-repos.ts）只需要从同一份 status 输出里
 * 取分支/领先落后/改动数，不该为了一个解析器把整个 git.ts（含 store 静态
 * 导入）拖进 bun test。
 */

export interface StatusFile {
  path: string;
  oldPath: string | null;
  kind: string;
  staged: boolean;
}

export interface ParsedStatus {
  oid: string;
  head: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: StatusFile[];
}

function classify(path: string, oldPath: string | null, xy: string): StatusFile {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  const untracked = xy === "??";
  const staged = !untracked && x !== "." && x !== " ";
  let kind: string;
  if (untracked) kind = "?";
  else if (x === "D" || y === "D") kind = "D";
  else if (x === "R" || y === "R" || x === "C" || y === "C") kind = "R";
  else if (x === "A") kind = "A";
  else kind = "M";
  return { path, oldPath, kind, staged };
}

export function parseStatusV2(raw: Buffer): ParsedStatus {
  const recs = raw.toString("utf8").split("\0");
  const out: ParsedStatus = {
    oid: "",
    head: "",
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  };
  let i = 0;
  while (i < recs.length) {
    const rec = recs[i++];
    if (!rec) continue;
    if (rec.startsWith("# branch.oid ")) out.oid = rec.slice("# branch.oid ".length);
    else if (rec.startsWith("# branch.head ")) out.head = rec.slice("# branch.head ".length);
    else if (rec.startsWith("# branch.upstream ")) out.upstream = rec.slice("# branch.upstream ".length);
    else if (rec.startsWith("# branch.ab ")) {
      const parts = rec.slice("# branch.ab ".length).split(" ");
      out.ahead = parseInt(parts[0]?.replace("+", "") ?? "0", 10) || 0;
      out.behind = parseInt(parts[1]?.replace("-", "") ?? "0", 10) || 0;
    } else if (rec.startsWith("1 ")) {
      const parts = rec.slice(2).split(" ", 8);
      if (parts.length < 8) continue;
      out.files.push(classify(parts[7], null, parts[0]));
    } else if (rec.startsWith("2 ")) {
      const parts = rec.slice(2).split(" ", 9);
      if (parts.length < 9) continue;
      let old: string | null = null;
      if (i < recs.length) {
        old = recs[i++];
      }
      out.files.push(classify(parts[8], old, parts[0]));
    } else if (rec.startsWith("u ")) {
      const parts = rec.slice(2).split(" ", 11);
      if (parts.length < 11) continue;
      out.files.push(classify(parts[10], null, parts[0]));
    } else if (rec.startsWith("? ")) {
      out.files.push(classify(rec.slice(2), null, "??"));
    }
  }
  return out;
}
