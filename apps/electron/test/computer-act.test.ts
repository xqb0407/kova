/**
 * 电脑控制的纯逻辑测试：坐标反算、键位映射、动作归一、rootId 解析。
 * 这些是"点歪了/按错了"的唯一可静态验证的部分——脚本侧只能真机跑。
 */
import { describe, expect, test } from "bun:test";
import {
  MAX_ACTIONS,
  MAX_KEYS,
  describeAction,
  frameToScreen,
  keysToSendKeys,
  normalizeActions,
  parseRootHwnd,
  verifyReceipt,
} from "../main/computer/act";

describe("frameToScreen", () => {
  test("帧与窗口同尺寸时是平移", () => {
    expect(
      frameToScreen({ x: 10, y: 20 }, { width: 800, height: 600 }, {
        left: 100,
        top: 50,
        width: 800,
        height: 600,
      }),
    ).toEqual({ x: 110, y: 70 });
  });

  test("帧被缩放时按各自轴换算（不做统一 scale）", () => {
    // 窗口 1600×900 抓成 800×450：x、y 都是 0.5 倍
    expect(
      frameToScreen({ x: 400, y: 225 }, { width: 800, height: 450 }, {
        left: 0,
        top: 0,
        width: 1600,
        height: 900,
      }),
    ).toEqual({ x: 800, y: 450 });
  });

  test("宽高比不一致时两轴独立换算", () => {
    // 帧 800×400、窗口 800×800：y 方向被压了一半
    expect(
      frameToScreen({ x: 800, y: 400 }, { width: 800, height: 400 }, {
        left: 10,
        top: 10,
        width: 800,
        height: 800,
      }),
    ).toEqual({ x: 810, y: 810 });
  });

  test("负坐标（多显示器左副屏）也按偏移算", () => {
    expect(
      frameToScreen({ x: 0, y: 0 }, { width: 100, height: 100 }, {
        left: -1920,
        top: 0,
        width: 100,
        height: 100,
      }),
    ).toEqual({ x: -1920, y: 0 });
  });
});

describe("keysToSendKeys", () => {
  test("修饰键折叠成前缀", () => {
    expect(keysToSendKeys(["Control", "C"])).toBe("^c");
    expect(keysToSendKeys(["Control", "Shift", "S"])).toBe("^+s");
    expect(keysToSendKeys(["Alt", "F4"])).toBe("%{F4}");
  });

  test("具名键翻成记号", () => {
    expect(keysToSendKeys(["Enter"])).toBe("{ENTER}");
    expect(keysToSendKeys(["Escape"])).toBe("{ESC}");
    expect(keysToSendKeys(["PageDown"])).toBe("{PGDN}");
  });

  test("只有修饰键时报错（不猜主键）", () => {
    expect(() => keysToSendKeys(["Control", "Shift"])).toThrow(/non-modifier/);
  });

  test("正文里的特殊字符要转义，否则会被当成修饰键", () => {
    expect(keysToSendKeys(["+"])).toBe("{+}");
    // 花括号不转义会被 SendKeys 当成记号起始：语法报错 → 整批中断
    const lbrace = "{";
    const lbracket = "[";
    expect(keysToSendKeys([lbrace])).toBe("{{}");
    expect(keysToSendKeys([lbracket])).toBe("{[}");
  });

  test("Win 键明确报错（SendKeys 表达不了，别发出一串错键）", () => {
    expect(() => keysToSendKeys(["Win", "r"])).toThrow(/Win\/Meta is not supported/);
  });

  test("词汇表之外的多字符键报错而不是原样拼进 SendKeys", () => {
    // 旧实现会拼成 {WHATEVER}，等于让调用方改 SendKeys 语义
    expect(() => keysToSendKeys(["Whatever"])).toThrow(/unknown key/);
    expect(() => keysToSendKeys(["a{b}"])).toThrow(/unknown key/);
    // F1–F24 仍在白名单内
    expect(keysToSendKeys(["Control", "F5"])).toBe("^{F5}");
  });
});

describe("normalizeActions", () => {
  test("click 缺帧尺寸直接拒绝（坐标无从反算）", () => {
    expect(() => normalizeActions([{ action: "click", x: 1, y: 2 }])).toThrow(/frameWidth/);
  });

  test("click 坐标被夹到帧内", () => {
    const [action] = normalizeActions([
      { action: "click", x: 9999, y: -5, frameWidth: 800, frameHeight: 600 },
    ]);
    expect(action).toEqual({
      action: "click",
      x: 799,
      y: 0,
      frameWidth: 800,
      frameHeight: 600,
      button: "left",
      count: 1,
    });
  });

  test("动作数量与键入长度有上限", () => {
    const many = Array.from({ length: MAX_ACTIONS + 1 }, () => ({ action: "keypress", keys: ["Enter"] }));
    expect(() => normalizeActions(many)).toThrow(/too many actions/);
    expect(() => normalizeActions([{ action: "typeText", text: "x".repeat(2001) }])).toThrow(
      /too long/,
    );
  });

  test("组合键数量也有上限（SendKeys 串不能无界）", () => {
    const keys = Array.from({ length: MAX_KEYS + 1 }, () => "a");
    expect(() => normalizeActions([{ action: "keypress", keys }])).toThrow(/too many keys/);
    const [ok] = normalizeActions([{ action: "keypress", keys: keys.slice(1) }]);
    expect(ok.action).toBe("keypress");
  });

  test("不支持的动作明确报错而不是静默丢弃", () => {
    expect(() => normalizeActions([{ action: "drag" }])).toThrow(/not supported/);
    expect(() => normalizeActions([])).toThrow(/non-empty/);
  });

  test("scroll 幅度被夹到 ±5", () => {
    const [action] = normalizeActions([{ action: "scroll", dy: -12 }]);
    expect(action).toEqual({ action: "scroll", dy: -5 });
  });
});

describe("parseRootHwnd", () => {
  test("window:<hwnd>:<n> 取出句柄", () => {
    expect(parseRootHwnd("window:131234:0")).toBe(131234);
  });

  test("非窗口源返回 null", () => {
    expect(parseRootHwnd("screen:0:0")).toBeNull();
    expect(parseRootHwnd("")).toBeNull();
  });
});

describe("verifyReceipt（坐标复算校验）", () => {
  const click = {
    action: "click" as const,
    x: 100,
    y: 50,
    frameWidth: 200,
    frameHeight: 100,
    button: "left" as const,
    count: 1,
  };
  // 窗口内容区 400×200，帧 200×100 → 2 倍放大：帧 (100,50) 应落在 screen (200,100)
  const rect = { left: 0, top: 0, w: 400, h: 200 };

  test("脚本结果与 frameToScreen 一致时判 worked", () => {
    const receipt = JSON.stringify({
      ok: true,
      steps: ["click 100,50 -> screen 200,100"],
      rect,
    });
    const out = verifyReceipt(receipt, [click], Date.now());
    expect(out.outcome).toBe("worked");
    expect(out.steps.length).toBe(1);
  });

  test("脚本换算与实际不一致时降级为 unknown 并留下告警（不谎称没执行）", () => {
    const receipt = JSON.stringify({
      ok: true,
      steps: ["click 100,50 -> screen 999,999"],
      rect,
    });
    const out = verifyReceipt(receipt, [click], Date.now());
    expect(out.outcome).toBe("unknown");
    expect(out.steps[out.steps.length - 1].detail).toContain("坐标复算不一致");
  });

  test("回执缺窗口边界时判 unknown（无法复核就不报成功）", () => {
    const receipt = JSON.stringify({ ok: true, steps: ["click 100,50 -> screen 200,100"] });
    const out = verifyReceipt(receipt, [click], Date.now());
    expect(out.outcome).toBe("unknown");
  });

  test("没有回执行直接抛错", () => {
    expect(() => verifyReceipt("", [click], Date.now())).toThrow(/no receipt/);
  });

  test("脚本中途失败时保留已完成步骤，且不谎称「没执行」", () => {
    // 三个动作：第 0 个已 click，第 1 个失败，第 2 个没跑
    const second = {
      action: "typeText" as const,
      text: "hello",
    };
    const third = { action: "scroll" as const, dy: -1 };
    const receipt = JSON.stringify({
      ok: false,
      failedAt: 1,
      steps: ["click 100,50 -> screen 200,100"],
      error: "clipboard-busy: another app is holding the clipboard, so nothing was typed",
    });
    const out = verifyReceipt(receipt, [click, second, third], Date.now());
    // 已经发过一个动作：UI 状态未知，不能报「没执行」
    expect(out.outcome).toBe("unknown");
    expect(out.completed).toBe(1);
    expect(out.error).toContain("clipboard-busy");
    expect(out.steps[0].detail).toContain("screen 200,100");
    expect(out.steps[1].detail).toContain("失败");
    expect(out.steps[2].detail).toContain("未执行");
  });

  test("第一个动作就失败时才算「没执行」（failedAt 0）", () => {
    const receipt = JSON.stringify({
      ok: false,
      failedAt: 0,
      steps: [],
      error: "foreground-lost: another window took focus",
    });
    const out = verifyReceipt(receipt, [click], Date.now());
    expect(out.outcome).toBe("didnt");
    expect(out.completed).toBe(0);
  });
});

describe("describeAction（审计只留元数据）", () => {
  test("keypress 不落具体键位（模型逐键输密码时键位也是秘密）", () => {
    expect(describeAction({ action: "keypress", keys: ["Control", "Shift", "s"] })).toBe(
      "keypress control+shift+1 key(s)",
    );
    expect(describeAction({ action: "typeText", text: "hunter2" })).toBe("typeText 7 chars");
  });
});
