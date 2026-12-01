"use client";

import { useEffect, useMemo, useState, type CSSProperties, type FC } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { EditorState, type Extension } from "@codemirror/state";
import { indentOnInput, indentUnit } from "@codemirror/language";
import { cn } from "@/lib/utils";
import {
  codeThemeExtension,
  languageForPath,
  resolveCodeThemeName,
} from "@/lib/markdown/code-theme";
import { useHtmlDark } from "@/lib/settings/use-html-dark";
import { useUiPrefs } from "@/lib/settings/ui-prefs";
import "@/app/styles/codemirror.css";

/**
 * 可编辑 YAML 编辑器（CodeMirror）：子智能体「YAML 原文」页签等配置场景。
 * 与 cm-json-editor / cm-markdown-editor 共用主题与「外观 → 代码设置」字号；
 * 额外挂了 YAML 语言支持（语法高亮 + Enter 自动缩进）与 2 空格缩进单位。
 * 语义校验仍在 sidecar 保存路径，这里只负责编辑体验。
 */
export const YamlCodeEditor: FC<{
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  /** 编辑器固定高度（@uiw/react-codemirror 的 height，内部自行滚动） */
  height?: string;
}> = ({ value, onChange, placeholder, className, height }) => {
  const prefs = useUiPrefs();
  const dark = useHtmlDark();
  // YAML 语言扩展懒加载（language-data 按 .yml 命中 @codemirror/lang-yaml）
  const [lang, setLang] = useState<Extension[]>([]);
  useEffect(() => {
    let alive = true;
    void languageForPath("subagent.yml").then((exts) => {
      if (alive) setLang(exts);
    });
    return () => {
      alive = false;
    };
  }, []);

  const extensions = useMemo(
    () => [
      EditorView.lineWrapping,
      indentUnit.of("  "),
      EditorState.tabSize.of(2),
      indentOnInput(),
      ...lang,
      codeThemeExtension(resolveCodeThemeName(prefs, dark), dark),
    ],
    [lang, prefs, dark],
  );

  return (
    <div
      className={cn("aui-cm-code aui-cm-edit overflow-hidden", className)}
      style={{ "--cm-font-size": `${prefs.codeFontSize}px` } as CSSProperties}
    >
      <CodeMirror
        className="h-full"
        value={value}
        onChange={onChange}
        editable
        theme="none"
        height={height}
        placeholder={placeholder}
        basicSetup={{
          lineNumbers: true,
          foldGutter: true,
          highlightActiveLine: true,
          highlightActiveLineGutter: false,
          autocompletion: false,
          bracketMatching: true,
          closeBrackets: false,
          highlightSelectionMatches: false,
          searchKeymap: true,
        }}
        extensions={extensions}
      />
    </div>
  );
};
