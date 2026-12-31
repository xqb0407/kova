//! 插件管理页：直连 Kova host 的 list_plugins / set_plugin_enabled，
//! 与 Electron MarketplaceView 的「已安装插件」同源，不直接读写插件缓存目录。
use crate::{
    settings::{
        SettingsView,
        widgets::{note, secondary_button},
    },
    theme::*,
};
use gpui::{AnyElement, Context, Role, SharedString, div, prelude::*, px};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Clone, Debug)]
pub(crate) struct KovaPlugin {
    pub plugin_id: String,
    pub name: String,
    pub display_name: String,
    pub marketplace_name: String,
    pub version: String,
    pub description: String,
    pub enabled: bool,
    pub linked: bool,
    pub skills: usize,
    pub mcp_servers: usize,
    pub subagents: usize,
    pub hooks: usize,
    pub panels: usize,
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or("").trim().to_string()
}

fn count(value: &Value, key: &str) -> usize {
    value["components"][key]
        .as_array()
        .map_or(0, Vec::len)
}

pub(super) fn parse_plugins(value: &Value) -> Vec<KovaPlugin> {
    value["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = text(item, "name");
            let plugin_id = text(item, "pluginId");
            if name.is_empty() && plugin_id.is_empty() {
                return None;
            }
            let display_name = text(item, "displayName");
            Some(KovaPlugin {
                display_name: if display_name.is_empty() {
                    name.clone()
                } else {
                    display_name
                },
                plugin_id,
                name,
                marketplace_name: text(item, "marketplaceName"),
                version: text(item, "version"),
                description: text(item, "description"),
                enabled: item["enabled"].as_bool().unwrap_or(true),
                linked: item["linked"].as_bool().unwrap_or(false),
                skills: count(item, "skills"),
                mcp_servers: count(item, "mcpServers"),
                subagents: count(item, "subagents"),
                hooks: count(item, "hooks"),
                panels: count(item, "panels"),
            })
        })
        .collect()
}

fn plugin_payload(kind: &str, plugin_id: &str, cwd: &str, enabled: Option<bool>) -> Value {
    let mut payload = json!({ "type": kind, "pluginId": plugin_id });
    if !cwd.is_empty() {
        payload["cwd"] = json!(cwd);
    }
    if let Some(enabled) = enabled {
        payload["enabled"] = json!(enabled);
    }
    payload
}

impl SettingsView {
    pub(crate) fn refresh_plugins(&mut self, cx: &mut Context<Self>) {
        #[cfg(test)]
        {
            // 测试环境没有可依赖的宿主；页面仍渲染空态，协议解析由纯单测覆盖。
            self.plugins_loading = false;
            self.plugins_error = None;
            cx.notify();
        }
        #[cfg(not(test))]
        {
        let cwd = if self.selected_project.is_empty() {
            self.ctx.cwd.clone()
        } else {
            self.selected_project.clone()
        };
        self.plugins_generation += 1;
        let generation = self.plugins_generation;
        self.plugins_loading = true;
        self.plugins_error = None;
        let mut payload = json!({ "type": "list_plugins" });
        if !cwd.is_empty() {
            payload["cwd"] = json!(cwd);
        }
        let work = cx.background_executor().spawn(async move {
            crate::kova_import::pi_requests_now(vec![payload], Duration::from_secs(20))
        });
        self.plugins_task = Some(cx.spawn(async move |this, cx| {
            let responses = work.await;
            let _ = this.update(cx, |this, cx| {
                if this.plugins_generation != generation {
                    return;
                }
                this.plugins_loading = false;
                match responses.into_iter().next() {
                    Some(Ok(value)) => this.plugins = parse_plugins(&value),
                    Some(Err(error)) => this.plugins_error = Some(error),
                    None => this.plugins_error = Some("宿主没有返回插件清单".into()),
                }
                cx.notify();
            });
        }));
        cx.notify();
        }
    }

    pub(super) fn set_plugin_enabled(
        &mut self,
        plugin_id: String,
        enabled: bool,
        cx: &mut Context<Self>,
    ) {
        if self.plugins_busy.is_some() {
            return;
        }
        let cwd = if self.selected_project.is_empty() {
            self.ctx.cwd.clone()
        } else {
            self.selected_project.clone()
        };
        let payload = plugin_payload("set_plugin_enabled", &plugin_id, &cwd, Some(enabled));
        let busy_id = plugin_id.clone();
        self.plugins_busy = Some(busy_id.clone());
        self.plugins_error = None;
        let work = cx.background_executor().spawn(async move {
            crate::kova_import::pi_requests_now(vec![payload], Duration::from_secs(30))
        });
        cx.spawn(async move |this, cx| {
            let responses = work.await;
            let _ = this.update(cx, |this, cx| {
                this.plugins_busy = None;
                match responses.into_iter().next() {
                    Some(Ok(value)) => {
                        if value["plugins"].is_array() {
                            this.plugins = parse_plugins(&value);
                        } else if let Some(plugin) = this
                            .plugins
                            .iter_mut()
                            .find(|plugin| plugin.plugin_id == busy_id)
                        {
                            plugin.enabled = enabled;
                        }
                        // 插件开关会热重载技能 / MCP / 子智能体；同时刷新本地发现。
                        this.refresh(cx);
                    }
                    Some(Err(error)) => this.plugins_error = Some(error),
                    None => this.plugins_error = Some("宿主没有返回更新后的插件清单".into()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn plugins_page(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let busy = self.plugins_busy.is_some();
        let mut page = vec![div()
            .flex()
            .items_center()
            .justify_between()
            .gap_3()
            .pb_4()
            .child(
                div()
                    .min_w_0()
                    .child(
                        div()
                            .text_size(px(14.))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child("已安装插件"),
                    )
                    .child(
                        div()
                            .mt_1()
                            .text_size(px(12.))
                            .text_color(content(0.55))
                            .child("开关即时生效；插件提供的技能、MCP 与子智能体会跟随热重载。"),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap_2()
                    .child(
                        secondary_button("refresh-plugins", "刷新", false, self.plugins_loading)
                            .debug_selector(|| "settings-refresh-plugins".into())
                            .child(icon("refreshcw", 14.))
                            .child("刷新")
                            .on_click(cx.listener(|this, _, _, cx| this.refresh_plugins(cx))),
                    ),
            )
            .into_any_element()];

        if let Some(error) = self.plugins_error.clone() {
            let danger: gpui::Hsla = gpui::rgb(0xf87171).into();
            page.push(
                div()
                    .mb_3()
                    .rounded_md()
                    .border_1()
                    .border_color(danger.opacity(0.4))
                    .bg(danger.opacity(0.08))
                    .px_3()
                    .py_2()
                    .text_size(px(12.))
                    .child(format!("读取插件失败：{error}"))
                    .into_any_element(),
            );
        }
        if self.plugins_loading && self.plugins.is_empty() {
            page.push(
                div()
                    .rounded_xl()
                    .border_1()
                    .border_color(content(0.1))
                    .bg(content(0.03))
                    .child(note("正在读取已安装插件…"))
                    .into_any_element(),
            );
            return page;
        }
        if self.plugins.is_empty() {
            page.push(
                div()
                    .rounded_xl()
                    .border_1()
                    .border_color(content(0.1))
                    .bg(content(0.03))
                    .child(note("还没有安装插件。可以从插件市场安装，或从本地目录导入。"))
                    .into_any_element(),
            );
            return page;
        }

        let plugins = self.plugins.clone();
        let mut rows = Vec::new();
        for (index, plugin) in plugins.into_iter().enumerate() {
            let mut meta = Vec::new();
            if !plugin.version.is_empty() {
                meta.push(format!("v{}", plugin.version));
            }
            if !plugin.marketplace_name.is_empty() {
                meta.push(plugin.marketplace_name.clone());
            }
            if plugin.linked {
                meta.push("本地链接".into());
            }
            let mut components = Vec::new();
            if plugin.skills > 0 {
                components.push(format!("{} 技能", plugin.skills));
            }
            if plugin.mcp_servers > 0 {
                components.push(format!("{} MCP", plugin.mcp_servers));
            }
            if plugin.subagents > 0 {
                components.push(format!("{} 子智能体", plugin.subagents));
            }
            if plugin.hooks > 0 {
                components.push(format!("{} 钩子", plugin.hooks));
            }
            if plugin.panels > 0 {
                components.push(format!("{} 面板", plugin.panels));
            }
            if !components.is_empty() {
                meta.push(components.join(" · "));
            }
            let mut detail: Vec<String> = meta;
            if !plugin.description.is_empty() {
                detail.push(plugin.description.clone());
            }
            let detail = detail.join(" · ");
            let plugin_id = plugin.plugin_id.clone();
            let display = plugin.display_name.clone();
            let is_busy = self.plugins_busy.as_deref() == Some(plugin_id.as_str());
            let enabled = plugin.enabled;
            let toggle_id = format!("plugin-toggle-{plugin_id}");
            let toggle_label = format!("启用 {}", plugin.display_name);
            let switch = div()
                .id(SharedString::from(toggle_id.clone()))
                .debug_selector(move || toggle_id.clone())
                .role(Role::Switch)
                .aria_label(toggle_label)
                .aria_toggled(if enabled {
                    gpui::Toggled::True
                } else {
                    gpui::Toggled::False
                })
                .relative()
                .h(px(20.))
                .w(px(36.))
                .flex_shrink_0()
                .rounded_full()
                .bg(if enabled {
                    accent_color()
                } else {
                    content(0.2)
                })
                .when(is_busy || busy, |d| d.opacity(0.4))
                .child(
                    div()
                        .absolute()
                        .top(px(2.))
                        .left(px(if enabled { 18. } else { 2. }))
                        .size(px(16.))
                        .rounded_full()
                        .bg(gpui::rgb(0xffffff)),
                )
                .when(!is_busy && !busy, |d| {
                    d.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                        this.set_plugin_enabled(plugin_id.clone(), !enabled, cx);
                    }))
                })
                .into_any_element();
            let status = div()
                .text_size(px(11.))
                .text_color(content(if enabled { 0.55 } else { 0.35 }))
                .child(if is_busy {
                    "保存中…"
                } else if enabled {
                    "已启用"
                } else {
                    "已禁用"
                })
                .into_any_element();
            let label = div()
                .flex()
                .items_center()
                .gap_2()
                .child(icon("zap", 16.).text_color(content(0.6)))
                .child(display)
                .into_any_element();
            rows.push(self.row(
                None,
                index == 0,
                label,
                Some(detail.into()),
                vec![status, switch],
            ));
        }
        page.push(
            div()
                .overflow_hidden()
                .rounded_xl()
                .border_1()
                .border_color(content(0.1))
                .bg(content(0.03))
                .flex()
                .flex_col()
                .children(rows)
                .into_any_element(),
        );
        page
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plugin_list_payload_from_host() {
        let plugins = parse_plugins(&json!({
            "type": "plugins",
            "plugins": [{
                "pluginId": "demo@market",
                "name": "demo",
                "displayName": "演示插件",
                "marketplaceName": "官方市场",
                "version": "1.2.3",
                "description": "示例描述",
                "enabled": false,
                "components": {
                    "skills": [{ "name": "a" }],
                    "mcpServers": [{ "name": "s" }, { "name": "t" }],
                    "subagents": [],
                    "hooks": []
                }
            }]
        }));
        assert_eq!(plugins.len(), 1);
        let plugin = &plugins[0];
        assert_eq!(plugin.display_name, "演示插件");
        assert_eq!(plugin.plugin_id, "demo@market");
        assert!(!plugin.enabled);
        assert_eq!((plugin.skills, plugin.mcp_servers), (1, 2));
        assert_eq!(plugin.marketplace_name, "官方市场");
    }

    #[test]
    fn toggle_payload_includes_workspace_and_enabled_flag() {
        let payload = plugin_payload("set_plugin_enabled", "p", "/work", Some(false));
        assert_eq!(payload["type"], "set_plugin_enabled");
        assert_eq!(payload["pluginId"], "p");
        assert_eq!(payload["cwd"], "/work");
        assert_eq!(payload["enabled"], false);
    }
}
