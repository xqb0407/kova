/**
 * 回调落地页是浏览器里唯一可见的授权结果面：结构、转义与自包含性都直接
 * 影响用户判断（尤其失败原因来自 IdP，属于不可信输入）。
 */
import { describe, expect, test } from "bun:test";
import { renderCallbackPage } from "../../src/mcp/mcp-oauth-page";

const SERVER = "https://mcp.example.com/mcp?tenant=a&region=cn";
const NOW = new Date(2026, 10, 30, 14, 32, 8);

describe("MCP OAuth 回调落地页", () => {
  test("成功态：交接单结构、猫标与服务器 URL", () => {
    const page = renderCallbackPage({ status: "success", serverUrl: SERVER }, NOW);
    expect(page).toContain("授权完成");
    expect(page).toContain("扣瓦");
    expect(page).toContain('lang="zh-CN"');
    expect(page).toContain('name="color-scheme" content="light dark"');
    expect(page).toContain("data:image/png;base64,");
    expect(page).toContain("浏览器授权");
    expect(page).toContain("建立连接");
    expect(page).toContain("关闭页面");
    expect(page).toContain("received · 14:32:08");
    // URL 进页面前统一转义：& 不能原样出现
    expect(page).toContain("tenant=a&amp;region=cn");
    expect(page).not.toContain("tenant=a&region=cn");
  });

  test("失败态：错误文案转义，轨道停在第一步", () => {
    const page = renderCallbackPage(
      {
        status: "error",
        serverUrl: SERVER,
        message: `授权被拒绝 <script>alert("x")</script> & 'quoted'`,
      },
      NOW,
    );
    expect(page).toContain("授权失败");
    expect(page).toContain("未完成");
    expect(page).toContain("请回到扣瓦重新发起授权。");
    expect(page).toContain("&lt;script&gt;");
    expect(page).toContain("&quot;x&quot;");
    expect(page).toContain("&#39;quoted&#39;");
    expect(page).not.toContain("<script>alert");
  });

  test("404 态：单节点轨道，不伪装成授权结果", () => {
    const page = renderCallbackPage({ status: "not-found", serverUrl: SERVER }, NOW);
    expect(page).toContain("页面不存在");
    expect(page).toContain("回调地址");
    expect(page).toContain("无效");
    expect(page).not.toContain("浏览器授权");
    expect(page).not.toContain('class="track"');
  });

  test("自包含：无脚本、无外部资源", () => {
    const page = renderCallbackPage({ status: "success", serverUrl: SERVER }, NOW);
    expect(page).not.toContain("<script");
    expect(page).not.toMatch(/(?:src|href)="https?:/);
    expect(page).toContain('rel="icon" href="data:image/png;base64,');
    expect(page).toContain('src="data:image/png;base64,');
  });

  test("深色模式令牌块存在且覆盖颜色变量", () => {
    const page = renderCallbackPage({ status: "success", serverUrl: SERVER }, NOW);
    const darkStart = page.indexOf("@media (prefers-color-scheme:dark)");
    expect(darkStart).toBeGreaterThan(-1);
    const darkBlock = page.slice(darkStart);
    expect(darkBlock).toContain("--paper:");
    expect(darkBlock).toContain("--ink:");
  });
});
