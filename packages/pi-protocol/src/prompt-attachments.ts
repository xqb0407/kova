/**
 * 用户附件（prompt attachments）的文档白名单——桌面 composer 与 sidecar
 * 闸门共用的单一来源。
 *
 * ext → { mime, label }：桌面端只消费 mime（判类 / data URL）；label 是
 * sidecar 落盘说明行里给模型看的类型名。文本/配置/代码类同样只交路径给
 * agent，本层不解析格式。
 *
 * 增删格式只改这一处：desktop 的 dialog 过滤器、accept 串与 sidecar 的
 * 判定会自动跟随（历史上这三处各抄一份，曾出现 png 加不进去的漂移）。
 */

export type PromptDocType = { mime: string; label: string };

/** 办公文档 */
const OFFICE_DOC_TYPES: Readonly<Record<string, PromptDocType>> = {
  pdf: { mime: "application/pdf", label: "PDF 文档" },
  doc: { mime: "application/msword", label: "Word 文档" },
  docx: {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "Word 文档",
  },
  ppt: { mime: "application/vnd.ms-powerpoint", label: "PPT 演示" },
  pptx: {
    mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    label: "PPT 演示",
  },
  xls: { mime: "application/vnd.ms-excel", label: "Excel 表格" },
  xlsx: {
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    label: "Excel 表格",
  },
  csv: { mime: "text/csv", label: "CSV 表格" },
  txt: { mime: "text/plain", label: "文本文件" },
  md: { mime: "text/markdown", label: "Markdown 文档" },
  rtf: { mime: "application/rtf", label: "RTF 文档" },
};

/** 文本 / 配置 / 数据类 */
const TEXT_DOC_TYPES: Readonly<Record<string, PromptDocType>> = {
  json: { mime: "application/json", label: "JSON 数据" },
  jsonl: { mime: "application/x-ndjson", label: "JSON Lines 数据" },
  ndjson: { mime: "application/x-ndjson", label: "JSON Lines 数据" },
  yaml: { mime: "application/yaml", label: "YAML 配置" },
  yml: { mime: "application/yaml", label: "YAML 配置" },
  toml: { mime: "application/toml", label: "TOML 配置" },
  xml: { mime: "application/xml", label: "XML 文档" },
  ini: { mime: "text/plain", label: "配置文件" },
  cfg: { mime: "text/plain", label: "配置文件" },
  conf: { mime: "text/plain", label: "配置文件" },
  properties: { mime: "text/plain", label: "配置文件" },
  log: { mime: "text/plain", label: "日志文件" },
  sql: { mime: "application/sql", label: "SQL 脚本" },
  tsv: { mime: "text/tab-separated-values", label: "TSV 表格" },
  diff: { mime: "text/plain", label: "补丁文件" },
  patch: { mime: "text/plain", label: "补丁文件" },
  graphql: { mime: "application/graphql", label: "GraphQL 文档" },
  gql: { mime: "application/graphql", label: "GraphQL 文档" },
  tex: { mime: "application/x-tex", label: "LaTeX 文档" },
  rst: { mime: "text/x-rst", label: "reST 文档" },
  mdx: { mime: "text/markdown", label: "Markdown 文档" },
};

/** 常见源码后缀（扩展名优先判类：.ts 即使被系统报成 MPEG-TS 也按源码处理） */
const CODE_DOC_TYPES: Readonly<Record<string, PromptDocType>> = {
  html: { mime: "text/html", label: "HTML 文档" },
  htm: { mime: "text/html", label: "HTML 文档" },
  css: { mime: "text/css", label: "样式表" },
  scss: { mime: "text/x-scss", label: "Sass 样式表" },
  less: { mime: "text/x-less", label: "Less 样式表" },
  js: { mime: "text/javascript", label: "JavaScript 源码" },
  mjs: { mime: "text/javascript", label: "JavaScript 源码" },
  cjs: { mime: "text/javascript", label: "JavaScript 源码" },
  jsx: { mime: "text/javascript", label: "JavaScript 源码" },
  ts: { mime: "text/typescript", label: "TypeScript 源码" },
  tsx: { mime: "text/typescript", label: "TypeScript 源码" },
  vue: { mime: "text/plain", label: "Vue 组件" },
  svelte: { mime: "text/plain", label: "Svelte 组件" },
  py: { mime: "text/x-python", label: "Python 源码" },
  pyi: { mime: "text/x-python", label: "Python 源码" },
  java: { mime: "text/x-java", label: "Java 源码" },
  kt: { mime: "text/x-kotlin", label: "Kotlin 源码" },
  kts: { mime: "text/x-kotlin", label: "Kotlin 源码" },
  c: { mime: "text/x-c", label: "C 源码" },
  h: { mime: "text/x-c", label: "C 源码" },
  cc: { mime: "text/x-c++", label: "C++ 源码" },
  cpp: { mime: "text/x-c++", label: "C++ 源码" },
  cxx: { mime: "text/x-c++", label: "C++ 源码" },
  hpp: { mime: "text/x-c++", label: "C++ 源码" },
  hh: { mime: "text/x-c++", label: "C++ 源码" },
  cs: { mime: "text/x-csharp", label: "C# 源码" },
  go: { mime: "text/x-go", label: "Go 源码" },
  rs: { mime: "text/x-rust", label: "Rust 源码" },
  rb: { mime: "text/x-ruby", label: "Ruby 源码" },
  php: { mime: "text/x-php", label: "PHP 源码" },
  swift: { mime: "text/x-swift", label: "Swift 源码" },
  sh: { mime: "text/x-shellscript", label: "Shell 脚本" },
  bash: { mime: "text/x-shellscript", label: "Shell 脚本" },
  zsh: { mime: "text/x-shellscript", label: "Shell 脚本" },
  fish: { mime: "text/x-shellscript", label: "Shell 脚本" },
  ps1: { mime: "text/x-powershell", label: "PowerShell 脚本" },
  bat: { mime: "text/plain", label: "批处理脚本" },
  cmd: { mime: "text/plain", label: "批处理脚本" },
  lua: { mime: "text/x-lua", label: "Lua 源码" },
  r: { mime: "text/x-r", label: "R 脚本" },
  pl: { mime: "text/x-perl", label: "Perl 源码" },
  pm: { mime: "text/x-perl", label: "Perl 源码" },
  dart: { mime: "text/x-dart", label: "Dart 源码" },
  scala: { mime: "text/x-scala", label: "Scala 源码" },
  clj: { mime: "text/x-clojure", label: "Clojure 源码" },
  cljs: { mime: "text/x-clojure", label: "Clojure 源码" },
  hs: { mime: "text/x-haskell", label: "Haskell 源码" },
  ex: { mime: "text/x-elixir", label: "Elixir 源码" },
  exs: { mime: "text/x-elixir", label: "Elixir 源码" },
  erl: { mime: "text/x-erlang", label: "Erlang 源码" },
  fs: { mime: "text/x-fsharp", label: "F# 源码" },
  fsx: { mime: "text/x-fsharp", label: "F# 源码" },
  vb: { mime: "text/x-vb", label: "Visual Basic 源码" },
  sol: { mime: "text/x-solidity", label: "Solidity 合约" },
  tf: { mime: "text/plain", label: "Terraform 配置" },
  hcl: { mime: "text/plain", label: "Terraform 配置" },
  asm: { mime: "text/plain", label: "汇编源码" },
  s: { mime: "text/plain", label: "汇编源码" },
};

export const PROMPT_DOC_TYPES: Readonly<Record<string, PromptDocType>> = {
  ...OFFICE_DOC_TYPES,
  ...TEXT_DOC_TYPES,
  ...CODE_DOC_TYPES,
};

/** 全部文档扩展名（不含点）：dialog 过滤器与 accept 串用 */
export const PROMPT_DOC_EXTENSIONS: readonly string[] = Object.keys(PROMPT_DOC_TYPES);

/** 白名单内的文档 MIME（同一 mime 可能对应多个扩展名，如 yaml/yml） */
export const PROMPT_DOC_MIME_SET: ReadonlySet<string> = new Set(
  Object.values(PROMPT_DOC_TYPES).map((t) => t.mime),
);
