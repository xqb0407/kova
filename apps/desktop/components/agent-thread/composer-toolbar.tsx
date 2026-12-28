"use client";

import { AuiIf, ComposerPrimitive } from "@assistant-ui/react";
import { MicIcon, SquareIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import type { FC } from "react";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useT } from "@/lib/i18n";
import { useSttSettings } from "@/lib/settings/stt-config";
import { isDesktop } from "@/lib/desktop-env";
import { SPRING_LAYOUT, SPRING_SWAP } from "@/lib/motion/ease";
import { useVoiceRecording } from "@/lib/voice/recording-state";
import { PiModelPicker } from "@/components/agent-thread/model-picker";
import {
  CapabilityModeChip,
  ModePicker,
} from "@/components/agent-thread/mode-picker";
import { ComposerPlusMenu } from "@/components/agent-thread/composer-plus-menu";
import { DesignThemePicker } from "@/components/agent-thread/design-theme-picker";
import { ContextButton } from "@/components/agent-thread/context-button";
import { AdaptiveSendButton } from "@/components/agent-thread/composer-send";
import type { ComposerFeatures } from "@/components/agent-thread/composer-features";

/**
 * 录音波形：细条镜像居中、固定宽度右侧对齐；新电平从右侧进入，旧条被
 * motion layout 动画持续推向左边。每根条带一点确定性「纹理抖动」，纯电平
 * 平滑后的波形会显得过于整齐（假）；抖动只影响视觉高度，不改音频数据。
 *
 * 订阅在组件内部：录音中每 60ms 一个电平，只有这 97px 的波形重渲，
 * 工具栏其余按钮不跟着动。
 */
const RECORDING_WAVE_BARS = 20;

const RecordingWaveform: FC = () => {
  const { levels, seq } = useVoiceRecording();
  const reduced = useReducedMotion();
  const windowLevels = levels.slice(-RECORDING_WAVE_BARS);
  const entries = windowLevels.map((level, index) => {
    // 确定性抖动：同一根条在相邻两帧高度连续，但相邻条不齐平
    const jitter = 0.82 + ((index * 31 + seq * 17) % 97) / 97 * 0.36;
    return {
      // seq 单调递增：同一窗口滑动时 key 稳定，布局动画才能把旧条推向左边
      key: seq - (windowLevels.length - 1 - index),
      height: Math.min(22, Math.round(4 + level * 16 * jitter)),
      opacity: 0.55 + (index / Math.max(1, windowLevels.length - 1)) * 0.45,
    };
  });

  return (
    <span
      className="flex h-6 w-[97px] shrink-0 items-center justify-end overflow-hidden"
      aria-hidden
    >
      <motion.span
        layout
        className="flex items-center gap-[3px]"
        transition={reduced ? { duration: 0 } : SPRING_LAYOUT}
      >
        {entries.map((entry) => (
          <motion.span
            key={entry.key}
            layout
            initial={reduced ? false : { opacity: 0, scaleX: 0.4 }}
            animate={{
              opacity: entry.opacity,
              scaleX: 1,
              height: entry.height,
            }}
            transition={reduced ? { duration: 0 } : SPRING_SWAP}
            className="bg-current w-[2px] shrink-0 rounded-full"
          />
        ))}
      </motion.span>
    </span>
  );
};

/**
 * 输入卡底栏工具行。
 *
 * 左右两组按钮由 ComposerFeatures 决定，而不是组件内部读副屏 scope：
 * - 左：+ 菜单 / 权限档 / 能力胶囊 / 设计主题；
 * - 右：上下文读数 / 模型选择 / 语音 / 发送。
 *
 * 后续其他智能体页面可以通过 `<Composer features={{ toolbar: ... }} />` 增删，
 * 或整个替换输入区。
 */
export const ComposerToolbar: FC<{
  features: ComposerFeatures;
  /** 提示词优化进行中（发送键进禁用态，全锁的视觉一部分） */
  optimizing: boolean;
  /** 优化按钮可用谓词（有草稿 && 有模型 && 不在优化中） */
  canOptimize: boolean;
  onOptimize: () => void;
}> = ({ features, optimizing, canOptimize, onOptimize }) => {
  const t = useT();
  // 语音输入总开关关闭时隐藏麦克风；网页端选本地模型也无法工作，一并隐藏
  const stt = useSttSettings();
  const sttReady =
    stt.settings.enabled &&
    (stt.settings.provider !== "local" || isDesktop());
  return (
    // flex-wrap：窄对话列（小窗口 + 右面板展开）时两组按钮各自成行，
    // 避免固有宽度撑破消息流（超长内容一律走截断，不靠横向滚动）
    // @container：本行自任容器——收成纯图标态的判据是「这条工具栏还剩多宽」，
    // 而栏宽随右面板开合/对话宽度档变化，跟窗口宽不是一回事，视口断点会判错；
    // 各按钮的文字在这个容器 < 42rem 时隐藏（@max-2xl:hidden），只留图标
    // 间距对齐 agy 的 surface-composer-card：输入区到工具行 18px（父级 gap-2
    // 只负责其余子节点，这里补 10px），工具行左右各留 4px（+ 外壳 6px = 10px）
    <div className="aui-composer-action-wrapper @container relative mt-2.5 flex flex-wrap items-center justify-between gap-y-1.5 px-1">
      <div className="flex items-center gap-1.5">
        {features.toolbar.plusMenu ? (
          <ComposerPlusMenu
            canOptimize={canOptimize}
            optimizing={optimizing}
            onOptimize={onOptimize}
            allowCapabilityModes={features.toolbar.capabilityModes}
            allowAttachments={features.input.attachments}
            allowLibraryPicker={features.input.mentions}
            allowOptimize={features.input.optimize}
            allowModes={features.toolbar.modePicker}
            allowDirectives={
              features.input.mentions || features.input.slashCommands
            }
          />
        ) : null}
        {features.toolbar.modePicker ? (
          // 副屏/嵌套 runtime 关掉 Shift+Tab：主会话同一监听也在跑，
          // 双实例会互相串台
          <ModePicker enableCycleShortcut={features.toolbar.modeCycleShortcut} />
        ) : null}
        {features.toolbar.capabilityChip ? <CapabilityModeChip /> : null}
        {features.toolbar.designTheme ? <DesignThemePicker /> : null}
      </div>
      <div className="flex items-center gap-1.5">
        {features.toolbar.contextReadout ? <ContextButton /> : null}
        {features.toolbar.modelPicker ? <PiModelPicker /> : null}
        {features.toolbar.dictation && sttReady ? (
          <AuiIf condition={(s) => s.thread.capabilities.dictation}>
            <AuiIf condition={(s) => s.composer.dictation == null}>
              <ComposerPrimitive.Dictate asChild>
                <TooltipIconButton
                  tooltip={t("chat.composer.voiceInput")}
                  side="bottom"
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="aui-composer-dictate text-muted-foreground hover:text-foreground size-8 rounded-lg"
                  aria-label={t("chat.composer.voiceInput")}
                >
                  <MicIcon className="aui-composer-dictate-icon size-4" />
                </TooltipIconButton>
              </ComposerPrimitive.Dictate>
            </AuiIf>
            <AuiIf condition={(s) => s.composer.dictation != null}>
              <span className="flex items-center gap-1.5">
                <span className="text-destructive flex h-8 items-center">
                  <RecordingWaveform />
                </span>
                <ComposerPrimitive.StopDictation asChild>
                  <TooltipIconButton
                    tooltip={t("chat.composer.stopVoiceInput")}
                    side="bottom"
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="aui-composer-stop-dictation text-destructive bg-destructive/10 hover:bg-destructive/15 size-8 shrink-0 rounded-full"
                    aria-label={t("chat.composer.stopVoiceInput")}
                  >
                    <SquareIcon className="aui-composer-stop-dictation-icon size-3.5 fill-current" />
                  </TooltipIconButton>
                </ComposerPrimitive.StopDictation>
              </span>
            </AuiIf>
          </AuiIf>
        ) : null}
        <AdaptiveSendButton
          blocked={optimizing}
          allowAnnotations={features.input.annotations}
          allowMissingRefs={features.input.missingRefs}
        />
      </div>
    </div>
  );
};
