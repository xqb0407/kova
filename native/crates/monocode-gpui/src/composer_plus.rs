//! Composer「+」菜单与 /、@ 目录：直连 Kova host 拉取自定义命令、子智能体、技能、
//! MCP 连接器，并用与 Electron 相同的可搜索分类面板插入指令芯片。
use crate::input::{self, Input};
use crate::theme::*;
use gpui::{
    AnyElement, App, Context, Entity, EventEmitter, FocusHandle, Focusable, Role, ScrollHandle,
    SharedString, Subscription, Window, div, prelude::*, px,
};
use serde_json::Value;
use std::time::Duration;

const CHIP_LABEL_MAX: usize = 1024;

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusCommand {
    pub name: String,
    pub description: String,
    pub argument_hint: Option<String>,
    pub icon: Option<String>,
    pub source: String,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusAgent {
    pub name: String,
    pub description: String,
    pub scope: String,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusSkill {
    pub name: String,
    pub description: String,
    pub scope: String,
    pub badge: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusTool {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusMcpServer {
    pub name: String,
    pub description: String,
    pub layer: String,
    pub enabled: bool,
    pub state: String,
    pub needs_auth: bool,
    pub tool_count: usize,
    pub tools: Vec<PlusTool>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusNote {
    pub slug: String,
    pub title: String,
    pub snippet: String,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct PlusCatalog {
    pub commands: Vec<PlusCommand>,
    pub agents: Vec<PlusAgent>,
    pub skills: Vec<PlusSkill>,
    pub mcp: Vec<PlusMcpServer>,
    pub notes: Vec<PlusNote>,
    pub loaded: bool,
    pub error: Option<String>,
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or("").trim().to_string()
}

fn directive_chip(kind: &str, label: &str, id: &str) -> String {
    let label: String = label.chars().filter(|c| !c.is_control() && *c != ']').take(CHIP_LABEL_MAX).collect();
    let id: String = id.chars().filter(|c| !c.is_control() && *c != '}').collect();
    let attrs = if id.is_empty() || id == label {
        String::new()
    } else {
        format!("{{name={id}}}")
    };
    format!(":{kind}[{label}]{attrs}")
}

impl PlusCatalog {
    pub(crate) fn command_chip(command: &PlusCommand) -> String {
        let name = command.name.trim_start_matches('/');
        directive_chip("command", &format!("/{name}"), &format!("command:{name}"))
    }
    pub(crate) fn agent_chip(agent: &PlusAgent) -> String {
        directive_chip("agent", &agent.name, &format!("agent:{}", agent.name))
    }
    pub(crate) fn skill_chip(skill: &PlusSkill) -> String {
        directive_chip("skill", &skill.name, &format!("skill:{}", skill.name))
    }
    pub(crate) fn tool_chip(server: &str, tool: &str) -> String {
        directive_chip("tool", tool, &format!("tool:{server}:{tool}"))
    }
    pub(crate) fn note_mention(note: &PlusNote) -> String {
        format!("@note/{}", note.slug)
    }
    pub(crate) fn agent_items(&self) -> Vec<CategoryItem> {
        self.agents
            .iter()
            .map(|agent| CategoryItem {
                insert: Self::agent_chip(agent),
                title: agent.name.clone(),
                detail: agent.description.clone(),
                icon: "bot",
                trailing: None,
                badge: (agent.scope == "plugin").then(|| "插件".into()),
                disabled: false,
                children: Vec::new(),
            })
            .collect()
    }
    pub(crate) fn skill_items(&self) -> Vec<CategoryItem> {
        self.skills
            .iter()
            .map(|skill| CategoryItem {
                insert: Self::skill_chip(skill),
                title: skill.name.clone(),
                detail: skill.description.clone(),
                icon: "note",
                trailing: None,
                badge: skill.badge.clone(),
                disabled: false,
                children: Vec::new(),
            })
            .collect()
    }
    pub(crate) fn connector_items(&self) -> Vec<CategoryItem> {
        self.mcp
            .iter()
            .map(|server| {
                let ready = server.enabled && server.state == "ready";
                let tools = if ready {
                    server
                        .tools
                        .iter()
                        .map(|tool| CategoryItem {
                            insert: Self::tool_chip(&server.name, &tool.name),
                            title: tool.name.clone(),
                            detail: tool.description.clone(),
                            icon: "hammer",
                            trailing: None,
                            badge: None,
                            disabled: false,
                            children: Vec::new(),
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                let trailing = if server.needs_auth {
                    Some("需要授权 · 去设置".to_string())
                } else if !server.enabled {
                    Some("未启用".to_string())
                } else if server.state == "connecting" {
                    Some("连接中…".to_string())
                } else if server.state == "backoff" {
                    Some("连接失败 · 重试".to_string())
                } else if !ready || server.tool_count == 0 {
                    Some(if ready { "无工具".to_string() } else { "未连接".to_string() })
                } else {
                    Some(tools.len().to_string())
                };
                CategoryItem {
                    insert: String::new(),
                    title: server.name.clone(),
                    detail: server.description.clone(),
                    icon: "globe",
                    trailing,
                    badge: None,
                    disabled: tools.is_empty(),
                    children: tools,
                }
            })
            .collect()
    }
    pub(crate) fn note_items(&self) -> Vec<CategoryItem> {
        self.notes
            .iter()
            .map(|note| CategoryItem {
                insert: Self::note_mention(note),
                title: note.title.clone(),
                detail: note.snippet.clone(),
                icon: "note",
                trailing: None,
                badge: Some("笔记".into()),
                disabled: false,
                children: Vec::new(),
            })
            .collect()
    }
}

fn parse_commands(value: &Value) -> Vec<PlusCommand> {
    value["commands"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = text(item, "name");
            if name.is_empty() {
                return None;
            }
            Some(PlusCommand {
                name,
                description: text(item, "description"),
                argument_hint: Some(text(item, "argumentHint")).filter(|s| !s.is_empty()),
                icon: Some(text(item, "icon")).filter(|s| !s.is_empty()),
                source: text(item, "source"),
            })
        })
        .collect()
}

fn parse_agents(value: &Value) -> Vec<PlusAgent> {
    value["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(value["pluginAgents"].as_array().into_iter().flatten())
        .filter(|item| item["enabled"].as_bool().unwrap_or(true))
        .filter_map(|item| {
            let name = text(item, "name");
            if name.is_empty() {
                return None;
            }
            Some(PlusAgent {
                name,
                description: text(item, "description"),
                scope: text(item, "scope"),
            })
        })
        .collect()
}

fn parse_skills(value: &Value) -> Vec<PlusSkill> {
    value["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(value["pluginSkills"].as_array().into_iter().flatten())
        .filter(|item| {
            item["enabled"].as_bool().unwrap_or(true)
                && !item["shadowed"].as_bool().unwrap_or(false)
                && !item["disableModelInvocation"].as_bool().unwrap_or(false)
        })
        .filter_map(|item| {
            let name = text(item, "qualifiedName");
            let name = if name.is_empty() { text(item, "name") } else { name };
            if name.is_empty() {
                return None;
            }
            let scope = text(item, "scope");
            let badge = match scope.as_str() {
                "workspace" | "compat-workspace" => Some("工作区"),
                "plugin" => Some("插件"),
                "external" | "compat" => Some("生态"),
                _ => Some("全局"),
            };
            Some(PlusSkill {
                name,
                description: text(item, "description"),
                scope,
                badge: badge.map(str::to_string),
            })
        })
        .collect()
}

fn parse_mcp(value: &Value) -> Vec<PlusMcpServer> {
    value["servers"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(value["pluginServers"].as_array().into_iter().flatten())
        .filter_map(|item| {
            let name = text(item, "name");
            if name.is_empty() {
                return None;
            }
            let status = &item["status"];
            let tool_names: Vec<PlusTool> = status["toolNames"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|name| {
                    let name = name.as_str()?.trim().to_string();
                    (!name.is_empty()).then(|| PlusTool {
                        name,
                        description: String::new(),
                    })
                })
                .collect();
            Some(PlusMcpServer {
                name,
                description: text(item, "description"),
                layer: text(item, "layer"),
                enabled: item["enabled"].as_bool().unwrap_or(false),
                state: status["state"].as_str().unwrap_or("idle").to_string(),
                needs_auth: status["needsAuth"].as_bool().unwrap_or(false),
                tool_count: status["toolCount"].as_u64().unwrap_or(0) as usize,
                tools: tool_names,
            })
        })
        .collect()
}

fn parse_tools(value: &Value) -> Vec<PlusTool> {
    value["tools"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let name = text(item, "name");
            if name.is_empty() {
                return None;
            }
            Some(PlusTool {
                name,
                description: text(item, "description"),
            })
        })
        .collect()
}

/// 后台线程：拉 Kova host 的目录 + 本地笔记清单。
pub(crate) fn fetch_catalog(cwd: &str, store: Option<&crate::runtime::Database>) -> PlusCatalog {
    let notes = store
        .and_then(|store| crate::runtime::locked(store).ok())
        .and_then(|store| store.list_notes().ok())
        .unwrap_or_default()
        .into_iter()
        .map(|note| PlusNote {
            slug: note.slug,
            title: note.title,
            snippet: note
                .body
                .lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or("")
                .chars()
                .take(120)
                .collect(),
        })
        .collect();
    let payloads = vec![
        serde_json::json!({ "type": "get_commands", "cwd": cwd }),
        serde_json::json!({ "type": "list_subagents", "cwd": cwd }),
        serde_json::json!({ "type": "list_skills", "cwd": cwd }),
        serde_json::json!({ "type": "list_mcp_servers", "cwd": cwd }),
    ];
    let mut results: Vec<Option<Result<Value, String>>> =
        crate::kova_import::pi_requests_now(payloads, Duration::from_secs(15))
            .into_iter()
            .map(Some)
            .collect();
    let mut catalog = PlusCatalog {
        notes,
        ..Default::default()
    };
    let mut errors = Vec::new();
    let commands = results.get_mut(0).and_then(Option::take);
    let agents = results.get_mut(1).and_then(Option::take);
    let skills = results.get_mut(2).and_then(Option::take);
    let mcp = results.get_mut(3).and_then(Option::take);
    let mut ok = false;
    match commands {
        Some(Ok(value)) => { catalog.commands = parse_commands(&value); ok = true; }
        Some(Err(error)) => errors.push(format!("命令：{error}")),
        None => {}
    }
    match agents {
        Some(Ok(value)) => { catalog.agents = parse_agents(&value); ok = true; }
        Some(Err(error)) => errors.push(format!("专家：{error}")),
        None => {}
    }
    match skills {
        Some(Ok(value)) => { catalog.skills = parse_skills(&value); ok = true; }
        Some(Err(error)) => errors.push(format!("技能：{error}")),
        None => {}
    }
    match mcp {
        Some(Ok(value)) => { catalog.mcp = parse_mcp(&value); ok = true; }
        Some(Err(error)) => errors.push(format!("连接器：{error}")),
        None => {}
    }
    // Electron 的「连接器」面板会为就绪服务器展示工具；状态里没带工具名时补一次查询。
    let mut tool_idx = Vec::new();
    let mut tool_payloads = Vec::new();
    for (ix, server) in catalog.mcp.iter().enumerate() {
        if server.enabled
            && server.state == "ready"
            && server.tools.is_empty()
            && server.tool_count > 0
        {
            tool_idx.push(ix);
            tool_payloads.push(serde_json::json!({
                "type": "get_mcp_server_tools",
                "name": server.name,
                "cwd": cwd,
            }));
        }
    }
    if !tool_payloads.is_empty() {
        let tool_results = crate::kova_import::pi_requests_now(tool_payloads, Duration::from_secs(35));
        for (ix, result) in tool_idx.into_iter().zip(tool_results) {
            if let Ok(value) = result {
                catalog.mcp[ix].tools = parse_tools(&value);
            }
        }
    }
    catalog.loaded = ok;
    catalog.error = (!errors.is_empty()).then(|| errors.join("；"));
    catalog
}

#[derive(Clone, Debug, Default)]
pub(crate) struct CategoryItem {
    pub insert: String,
    pub title: String,
    pub detail: String,
    pub icon: &'static str,
    pub trailing: Option<String>,
    pub badge: Option<String>,
    pub disabled: bool,
    pub children: Vec<CategoryItem>,
}

pub(crate) enum CategoryEvent {
    Picked(String),
    Manage(crate::settings::Section),
}

pub(crate) struct CategoryPicker {
    title: SharedString,
    placeholder: &'static str,
    empty: &'static str,
    no_match: &'static str,
    items: Vec<CategoryItem>,
    search: Entity<Input>,
    scroll: ScrollHandle,
    expanded: std::collections::HashSet<usize>,
    manage: Option<(&'static str, crate::settings::Section)>,
    _sub: Subscription,
    focus: FocusHandle,
}

impl EventEmitter<CategoryEvent> for CategoryPicker {}
impl Focusable for CategoryPicker {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl CategoryPicker {
    pub(crate) fn new(
        title: impl Into<SharedString>,
        placeholder: &'static str,
        empty: &'static str,
        no_match: &'static str,
        items: Vec<CategoryItem>,
        manage: Option<(&'static str, crate::settings::Section)>,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = cx.new(|cx| Input::field("搜索", placeholder, content(0.4), cx));
        let sub = cx.subscribe(&search, |_, _, _: &input::Changed, cx| cx.notify());
        Self {
            title: title.into(),
            placeholder,
            empty,
            no_match,
            items,
            search,
            scroll: ScrollHandle::new(),
            expanded: Default::default(),
            manage,
            _sub: sub,
            focus: cx.focus_handle(),
        }
    }
    pub(crate) fn search_focus(&self, cx: &App) -> FocusHandle {
        self.search.read(cx).focus_handle(cx)
    }
    fn matches(item: &CategoryItem, query: &str) -> bool {
        query.is_empty()
            || item.title.to_lowercase().contains(query)
            || item.detail.to_lowercase().contains(query)
    }
    fn row(
        &self,
        id: impl Into<gpui::ElementId>,
        selector: String,
        item: &CategoryItem,
        indent: bool,
        toggle: Option<usize>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let disabled = item.disabled && toggle.is_none();
        let insert = item.insert.clone();
        let trailing = item.trailing.clone();
        let badge = item.badge.clone();
        let open = toggle.is_some_and(|ix| self.expanded.contains(&ix));
        let has_children = !item.children.is_empty();
        let mut row = div()
            .id(id)
            .debug_selector(move || selector.clone())
            .role(Role::Button)
            .aria_label(item.title.clone())
            .flex()
            .items_center()
            .gap_2()
            .h(px(32.))
            .w_full()
            .min_w_0()
            .px_2()
            .rounded_md()
            .when(indent, |d| d.pl_6())
            .when(!disabled, |d| {
                d.cursor_pointer().hover(|s| s.bg(content(0.06)))
            })
            .when(disabled, |d| d.opacity(0.55))
            .child(icon(item.icon, 15.).text_color(content(0.55)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(13.))
                    .line_height(px(18.))
                    .text_color(content(0.92))
                    .child(item.title.clone()),
            );
        if let Some(badge) = badge {
            row = row.child(
                div()
                    .flex_shrink_0()
                    .px_1p5()
                    .py_px()
                    .rounded(px(4.))
                    .bg(content(0.08))
                    .text_size(px(10.))
                    .text_color(content(0.55))
                    .child(badge),
            );
        }
        if let Some(trailing) = trailing {
            row = row.child(
                div()
                    .flex_shrink_0()
                    .text_size(px(11.))
                    .text_color(content(0.5))
                    .child(trailing),
            );
        }
        if has_children {
            row = row.child(
                icon(if open { "chevron-down" } else { "chevron-right" }, 12.)
                    .text_color(content(0.45)),
            );
        }
        if let Some(ix) = toggle {
            row = row.on_click(cx.listener(move |this, _, _, cx| {
                if this.expanded.contains(&ix) {
                    this.expanded.remove(&ix);
                } else {
                    this.expanded.insert(ix);
                }
                cx.notify();
            }));
        } else if !disabled {
            row = row.on_click(cx.listener(move |_, _, _, cx| {
                cx.emit(CategoryEvent::Picked(insert.clone()));
            }));
        }
        row.into_any_element()
    }
    fn rows(&self, query: &str, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut rows = Vec::new();
        for (ix, item) in self.items.iter().enumerate() {
            let parent_match = Self::matches(item, query);
            let matching_children: Vec<(usize, &CategoryItem)> = item
                .children
                .iter()
                .enumerate()
                .filter(|(_, child)| Self::matches(child, query))
                .collect();
            if !parent_match && matching_children.is_empty() {
                continue;
            }
            let toggle = (!item.children.is_empty()).then_some(ix);
            rows.push(self.row(
                ("plus-cat-row", ix),
                format!("plus-cat-row-{ix}"),
                item,
                false,
                toggle,
                cx,
            ));
            let show_children = !item.children.is_empty()
                && (self.expanded.contains(&ix)
                    || (!query.is_empty() && !matching_children.is_empty()));
            if show_children {
                for (child_ix, child) in item.children.iter().enumerate() {
                    if !query.is_empty() && !Self::matches(child, query) {
                        continue;
                    }
                    rows.push(self.row(
                        ("plus-cat-child", ix * 1000 + child_ix),
                        format!("plus-cat-child-{ix}-{child_ix}"),
                        child,
                        true,
                        None,
                        cx,
                    ));
                }
            }
        }
        rows
    }
}

impl gpui::Render for CategoryPicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let query = self.search.read(cx).content.trim().to_lowercase();
        let rows = self.rows(&query, cx);
        let empty = rows.is_empty();
        let message = if self.items.is_empty() {
            self.empty
        } else if empty {
            self.no_match
        } else {
            ""
        };
        let mut panel = div()
            .id("composer-plus-panel")
            .debug_selector(|| "composer-plus-panel".into())
            .flex()
            .flex_col()
            .w_full()
            .h_full()
            .min_h_0()
            .when(!self.title.is_empty(), |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .px_3()
                        .pt_2()
                        .pb_1()
                        .text_size(px(12.))
                        .font_weight(gpui::FontWeight::MEDIUM)
                        .text_color(content(0.75))
                        .child(self.title.clone()),
                )
            })
            .child(
                div()
                    .flex_shrink_0()
                    .px_2()
                    .pb_1()
                    .h(px(34.))
                    .flex()
                    .items_center()
                    .child(self.search.clone()),
            );
        let list = div()
            .id("composer-plus-list")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .px_1()
            .pb_1()
            .children(rows)
            .when(empty, |d| {
                d.child(
                    div()
                        .px_2()
                        .py_4()
                        .text_size(px(12.))
                        .text_color(content(0.45))
                        .child(message),
                )
            });
        panel = panel.child(list);
        if let Some((label, section)) = self.manage {
            panel = panel.child(
                div()
                    .flex_shrink_0()
                    .mt_1()
                    .pt_1()
                    .border_t_1()
                    .border_color(content(0.07))
                    .px_1()
                    .pb_1()
                    .child(
                        div()
                            .id("composer-plus-manage")
                            .role(Role::Button)
                            .aria_label(label)
                            .flex()
                            .items_center()
                            .gap_2()
                            .h(px(30.))
                            .px_2()
                            .rounded_md()
                            .cursor_pointer()
                            .text_size(px(12.))
                            .text_color(content(0.6))
                            .hover(|s| s.bg(content(0.06)).text_color(content(1.)))
                            .child(icon("settings", 13.))
                            .child(label)
                            .on_click(cx.listener(move |_, _, _, cx| {
                                cx.emit(CategoryEvent::Manage(section));
                            })),
                    ),
            );
        }
        panel
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_kova_host_catalog_payloads() {
        let commands = parse_commands(&json!({
            "type": "commands",
            "commands": [
                {"name": "init", "description": "初始化", "argumentHint": "<目标>", "icon": "zap", "source": "builtin"},
                {"name": "deploy", "description": "发布", "source": "workspace"}
            ]
        }));
        assert_eq!(commands.len(), 2);
        assert_eq!(commands[0].name, "init");
        assert_eq!(commands[0].argument_hint.as_deref(), Some("<目标>"));
        assert_eq!(
            PlusCatalog::command_chip(&commands[0]),
            ":command[/init]{name=command:init}"
        );

        let agents = parse_agents(&json!({
            "agents": [
                {"name": "reviewer", "description": "审查", "scope": "workspace", "enabled": true},
                {"name": "disabled", "description": "", "scope": "workspace", "enabled": false}
            ],
            "pluginAgents": [
                {"name": "plugin-agent", "description": "插件", "scope": "plugin", "enabled": true}
            ]
        }));
        assert_eq!(agents.len(), 2);
        assert_eq!(
            PlusCatalog::agent_chip(&agents[0]),
            ":agent[reviewer]{name=agent:reviewer}"
        );

        let skills = parse_skills(&json!({
            "skills": [
                {"name": "deploy", "description": "发布", "scope": "workspace", "enabled": true},
                {"name": "hidden", "description": "", "scope": "workspace", "enabled": true, "shadowed": true},
                {"name": "manual", "description": "", "scope": "system", "enabled": true, "disableModelInvocation": true}
            ],
            "pluginSkills": [
                {"name": "ship", "qualifiedName": "ops:ship", "description": "发布", "scope": "plugin", "enabled": true}
            ]
        }));
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[1].name, "ops:ship");
        assert_eq!(
            PlusCatalog::skill_chip(&skills[1]),
            ":skill[ops:ship]{name=skill:ops:ship}"
        );

        let mcp = parse_mcp(&json!({
            "servers": [
                {"name": "docs", "description": "文档", "layer": "system", "enabled": true,
                 "status": {"state": "ready", "toolCount": 2, "toolNames": ["search", "read"]}},
                {"name": "off", "description": "", "layer": "workspace", "enabled": false,
                 "status": {"state": "idle", "toolCount": 0}}
            ]
        }));
        assert_eq!(mcp.len(), 2);
        assert_eq!(mcp[0].tools.len(), 2);
        assert_eq!(
            PlusCatalog::tool_chip("docs", "search"),
            ":tool[search]{name=tool:docs:search}"
        );
        let tools = parse_tools(&json!({
            "type": "mcp_server_tools",
            "name": "docs",
            "tools": [{"name": "search", "description": "搜索"}]
        }));
        assert_eq!(tools[0].name, "search");
    }
}
