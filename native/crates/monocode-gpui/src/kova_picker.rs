//! Kova 原生模型选择面板（对齐 apps/desktop/components/agent-thread/model-picker.tsx 的结构与交互）：
//! - 标题「模型」 + 当前服务（厂商）头（名称 + 模型数徽标 + 右侧箭头，点击展开厂商列表）；
//! - 厂商列表（服务名 + 模型数徽标 + 当前勾选），点选只切换浏览的厂商、不关闭面板；
//! - 厂商内搜索框（按模型名 / id 空白分词 AND 匹配，仅过滤当前厂商）；
//! - 模型行（模型名 + 「视觉」能力徽标 + 当前选中勾）；
//! - 底部「思考深度」区：标题 + 当前档位中文名 + 档位按钮条（按当前模型 supportedThinkingLevels 收窄）。
//!
//! 数据直连 Kova native-host（pi_request list_models），不走 monocode 的模型目录转换，保证字段与 Kova 桌面版一致。

use std::time::Duration;

use gpui::{
    AnyElement, App, Context, EventEmitter, FocusHandle, Focusable, Role,     Subscription, Window, div, prelude::*, px,
};
use serde_json::{Value, json};
use tungstenite::Message;

use crate::{input, theme::*};

const THINKING_LABELS: &[(&str, &str)] = &[
    ("off", "关闭"),
    ("minimal", "最小"),
    ("low", "轻度"),
    ("medium", "中"),
    ("high", "高"),
    ("xhigh", "很高"),
    ("max", "最高"),
];

pub(crate) fn thinking_label(level: &str) -> &'static str {
    THINKING_LABELS
        .iter()
        .find(|(k, _)| *k == level)
        .map(|(_, v)| *v)
        .unwrap_or("中")
}

#[derive(Clone, Debug)]
pub(crate) struct KovaModelItem {
    pub provider: String,
    pub provider_name: String,
    pub id: String,
    pub name: String,
    pub vision: bool,
    pub thinking_levels: Vec<String>,
}

impl KovaModelItem {
    pub fn combined_id(&self) -> String {
        format!("{}/{}", self.provider, self.id)
    }
}

#[derive(Clone, Debug)]
pub(crate) struct KovaProviderGroup {
    pub key: String,
    pub title: String,
    pub provider_id: String,
    pub models: Vec<KovaModelItem>,
}

#[derive(Clone, Debug)]
pub(crate) enum KovaPickerEvent {
    PickModel(String),
    PickEffort(String),
    ManageModels,
}

impl EventEmitter<KovaPickerEvent> for KovaModelPicker {}

pub(crate) struct KovaModelPicker {
    groups: Vec<KovaProviderGroup>,
    browse_key: Option<String>,
    provider_menu_open: bool,
    current_model: Option<String>,
    current_effort: String,
    loading: bool,
    error: Option<String>,
    search: gpui::Entity<input::Input>,
    focus: FocusHandle,
    _sub: Subscription,
    host_port: u16,
    host_token: String,
    session_id: Option<String>,
}

/// 同步直连 native-host 拉取一次 list_models（在后台线程跑）
fn fetch_models_blocking(port: u16, token: &str) -> Result<Vec<KovaModelItem>, String> {
    let url = format!("ws://127.0.0.1:{port}/?token={token}&label=kova-picker-{pid}", pid = std::process::id());
    let (mut ws, _) = tungstenite::connect(url.as_str()).map_err(|e| format!("连接 Kova 宿主失败: {e}"))?;
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_mut() {
        let _ = s.set_read_timeout(Some(Duration::from_secs(25)));
    }
    let _ = ws.send(Message::Text(
        json!({"type": "hello", "label": "kova-picker"}).to_string().into(),
    ));
    let req_id = format!("mp-{}", std::process::id());
    ws.send(Message::Text(
        json!({
            "type": "invoke", "reqId": req_id, "cmd": "pi_request",
            "args": { "payload": { "type": "list_models" }, "timeoutMs": 30000 }
        })
        .to_string()
        .into(),
    ))
    .map_err(|e| e.to_string())?;

    let deadline = std::time::Instant::now() + Duration::from_secs(32);
    while std::time::Instant::now() < deadline {
        match ws.read() {
            Ok(Message::Text(t)) => {
                let Ok(v) = serde_json::from_str::<Value>(&t) else { continue };
                if v["type"] == "invoke_result" && v["reqId"].as_str() == Some(req_id.as_str()) {
                    let _ = ws.close(None);
                    if !v["ok"].as_bool().unwrap_or(false) {
                        return Err(v["error"].as_str().unwrap_or("拉取模型失败").to_string());
                    }
                    let val = v.get("value").cloned().unwrap_or(Value::Null);
                    let j: Value = match val.as_str() {
                        Some(s) => serde_json::from_str(s).unwrap_or(val),
                        None => val,
                    };
                    let arr = j["models"].as_array().cloned().unwrap_or_default();
                    let mut out = Vec::new();
                    for m in arr {
                        if m["authed"].as_bool() != Some(true) || m["enabled"].as_bool() == Some(false) {
                            continue;
                        }
                        let provider = m["provider"].as_str().unwrap_or("").to_string();
                        let provider_name = m["providerName"].as_str().filter(|s| !s.is_empty()).unwrap_or(&provider).to_string();
                        let id = m["id"].as_str().unwrap_or("").to_string();
                        if id.is_empty() { continue; }
                        let name = m["name"].as_str().filter(|s| !s.is_empty()).unwrap_or(&id).to_string();
                        let vision = m["input"].as_array().map(|a| a.iter().any(|v| v == "image")).unwrap_or(false)
                            || m["supportsImage"].as_bool().unwrap_or(false);
                        let thinking_levels = m["supportedThinkingLevels"].as_array().map(|a| {
                            a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect::<Vec<_>>()
                        }).unwrap_or_default();
                        out.push(KovaModelItem {
                            provider,
                            provider_name,
                            id,
                            name,
                            vision,
                            thinking_levels,
                        });
                    }
                    return Ok(out);
                }
            }
            Err(tungstenite::Error::Io(ref e))
                if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(e) => return Err(e.to_string()),
            _ => {}
        }
    }
    Err("拉取模型超时".into())
}

/// 非阻塞把模型/思考档位立即定靶到 Kova 会话（用于已存在 sessionId 的会话即时生效）
pub(crate) fn push_session_setting_now(port: u16, token: &str, session_id: Option<String>, kind: String, value: String) {
    // 没有真实 sessionId（本地草稿/新建未发送）时不下发：等首条消息建会话后
    // 由 apply_session_model_and_mode 统一下发，避免污染 Kova 的默认会话。
    let Some(session_id) = session_id.filter(|s| !s.is_empty()) else {
        return;
    };
    let token = token.to_string();
    std::thread::spawn(move || {
        let url = format!("ws://127.0.0.1:{port}/?token={token}&label=kova-set-model");
        let Ok((mut ws, _)) = tungstenite::connect(url.as_str()) else { return };
        if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_mut() {
            let _ = s.set_read_timeout(Some(Duration::from_secs(8)));
        }
        let _ = ws.send(Message::Text(json!({"type":"hello","label":"kova-set-model"}).to_string().into()));
        let mut payload = match kind.as_str() {
            "model" => {
                let (p, m) = value.split_once('/').unwrap_or(("", value.as_str()));
                json!({ "type": "set_model", "provider": p, "modelId": m })
            }
            "mode" => json!({ "type": "set_mode", "mode": value, "threadId": session_id }),
            _ => json!({ "type": "set_thinking", "level": value }),
        };
        payload["sessionId"] = json!(session_id);
        let req_id = format!("setm-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());
        let _ = ws.send(Message::Text(json!({
            "type": "invoke", "reqId": req_id, "cmd": "pi_request",
            "args": { "payload": payload, "timeoutMs": 10000 }
        }).to_string().into()));
        let _ = ws.close(None);
    });
}

/// 解析 native-host 连接参数（与 kova_host.rs 的端口/发现逻辑一致）
pub(crate) fn resolve_host_addr() -> Option<(u16, String)> {
    let data_dir = std::env::var("KOVA_DATA_DIR").unwrap_or_else(|_| {
        format!("{}/Library/Application Support/com.kova.assistant.dev", std::env::var("HOME").unwrap_or_default())
    });
    if let Ok(port_s) = std::env::var("KOVA_HOST_PORT") {
        if let Ok(port) = port_s.parse::<u16>() {
            let token = std::env::var("KOVA_HOST_TOKEN").ok().or_else(|| {
                std::fs::read_to_string(format!("{data_dir}/native-host/token")).ok().map(|s| s.trim().to_string())
            }).unwrap_or_default();
            return Some((port, token));
        }
    }
    let ep_txt = std::fs::read_to_string(format!("{data_dir}/native-host/endpoint.json")).ok()?;
    let v: Value = serde_json::from_str(&ep_txt).ok()?;
    let pid = v["pid"].as_i64().unwrap_or(0) as i32;
    if !crate::kova_data::pid_alive(pid) {
        // 上次宿主退出后残留的 endpoint.json，不能拿它去连死端口。
        return None;
    }
    let port = v["port"].as_u64().filter(|p| *p > 0)? as u16;
    let token_file = v["tokenFile"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("{data_dir}/native-host/token"));
    let token = std::fs::read_to_string(token_file).ok()?.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some((port, token))
}

impl KovaModelPicker {
    pub(crate) fn new(
        current_model: Option<String>,
        current_effort: Option<String>,
        session_id: Option<String>,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = cx.new(|cx| input::Input::field("搜索当前服务的模型", "搜索当前服务的模型", content(0.45), cx));
        let sub = cx.subscribe(&search, |this, _, _: &input::Changed, cx| {
            cx.notify();
        });
        let (port, token) = resolve_host_addr().unwrap_or((0, String::new()));

        let mut this = Self {
            groups: Vec::new(),
            browse_key: None,
            provider_menu_open: false,
            current_model,
            current_effort: current_effort.filter(|e| !e.is_empty()).unwrap_or_else(|| "high".into()),
            loading: true,
            error: None,
            search,
            focus: cx.focus_handle(),
            _sub: sub,
            host_port: port,
            host_token: token,
            session_id,
        };
        this.reload(cx);
        this
    }

    pub(crate) fn reload(&mut self, cx: &mut Context<Self>) {
        let port = self.host_port;
        let token = self.host_token.clone();
        if port == 0 {
            self.loading = false;
            self.error = Some("未找到运行中的 Kova 宿主".into());
            cx.notify();
            return;
        }
        self.loading = true;
        self.error = None;
        let task = cx.background_executor().spawn(async move { fetch_models_blocking(port, &token) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                this.loading = false;
                match result {
                    Ok(models) => this.set_models(models, cx),
                    Err(e) => this.error = Some(e),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn set_models(&mut self, models: Vec<KovaModelItem>, cx: &mut Context<Self>) {
        // 按服务名合并（与 Kova 桌面版口径一致：同名 providerName 合并为一组）
        let mut groups: Vec<KovaProviderGroup> = Vec::new();
        for m in models {
            if let Some(g) = groups.iter_mut().find(|g| g.key == m.provider_name) {
                g.models.push(m);
            } else {
                groups.push(KovaProviderGroup {
                    key: m.provider_name.clone(),
                    title: m.provider_name.clone(),
                    provider_id: m.provider.clone(),
                    models: vec![m],
                });
            }
        }
        // 默认浏览当前选中模型所在的服务；若当前模型不在列表中则选第一个
        let current_group_key = self
            .current_model
            .as_deref()
            .and_then(|cur| groups.iter().find(|g| g.models.iter().any(|m| m.combined_id() == cur)))
            .map(|g| g.key.clone())
            .or_else(|| groups.first().map(|g| g.key.clone()));
        self.groups = groups;
        if self.browse_key.as_ref().map_or(true, |k| !self.groups.iter().any(|g| &g.key == k)) {
            self.browse_key = current_group_key;
        }
        cx.notify();
    }

    pub(crate) fn set_initial_effort(&mut self, effort: Option<String>) {
        if let Some(e) = effort.filter(|s| !s.is_empty() && s != "default") {
            self.current_effort = e;
        }
    }

    pub(crate) fn search_focus(&self, cx: &App) -> gpui::FocusHandle {
        self.search.focus_handle(cx)
    }

    pub(crate) fn focus_search(&self, window: &mut Window, cx: &mut App) {
        let handle = self.search.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
    }

    fn active_group(&self) -> Option<&KovaProviderGroup> {
        self.browse_key
            .as_ref()
            .and_then(|k| self.groups.iter().find(|g| &g.key == k))
            .or_else(|| {
                self.current_model.as_deref().and_then(|cur| {
                    self.groups.iter().find(|g| g.models.iter().any(|m| m.combined_id() == cur))
                })
            })
            .or_else(|| self.groups.first())
    }

    /// 当前选中模型的思考档位支持集（含 off），与 Kova 桌面版 levels 计算一致
    fn supported_levels(&self) -> Vec<&'static str> {
        let supported: Option<&Vec<String>> = self.current_model.as_deref().and_then(|cur| {
            self.groups.iter().flat_map(|g| g.models.iter()).find(|m| m.combined_id() == cur).map(|m| &m.thinking_levels)
        });
        THINKING_LABELS
            .iter()
            .filter(|(key, _)| {
                *key == "off" || supported.map_or(true, |list| list.iter().any(|l| l == key))
            })
            .map(|(k, _)| *k)
            .collect()
    }

    fn filtered_indices(&self, cx: &App) -> Vec<usize> {
        let query = self.search.read(cx).content.to_string();
        let tokens: Vec<String> = query
            .split_whitespace()
            .map(|s| s.to_lowercase())
            .collect();
        let Some(group) = self.active_group() else { return Vec::new() };
        group
            .models
            .iter()
            .enumerate()
            .filter(|(_, m)| {
                if tokens.is_empty() {
                    return true;
                }
                let hay = format!("{} {}", m.name, m.id).to_lowercase();
                tokens.iter().all(|t| hay.contains(t))
            })
            .map(|(ix, _)| ix)
            .collect()
    }

    fn render_model_row(&self, ix_in_group: usize, m: &KovaModelItem, cx: &mut Context<Self>) -> AnyElement {
        let selected = self
            .current_model
            .as_deref()
            .is_some_and(|cur| cur == m.combined_id());
        let combined = m.combined_id();
        let thinking_levels = m.thinking_levels.clone();
        div()
            .id(("kova-model-row", ix_in_group))
            .role(Role::MenuItem)
            .cursor_pointer()
            .flex_shrink_0()
            .h(px(32.))
            .px_2()
            .rounded_md()
            .flex()
            .items_center()
            .gap_2()
            .text_size(px(13.))
            .text_color(content(1.))
            .when(selected, |d| d.bg(content(0.08)))
            .hover(|s| s.bg(content(0.07)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(m.name.clone()),
            )
            .when(m.vision, |d| {
                d.child(
                    div()
                        .flex_shrink_0()
                        .px_1p5()
                        .py(px(1.))
                        .rounded(px(4.))
                        .bg(content(0.08))
                        .text_size(px(11.))
                        .text_color(content(0.6))
                        .child("视觉"),
                )
            })
            .when(selected, |d| {
                d.child(icon("check-2", 14.).text_color(content(0.8)))
            })
            .on_click(cx.listener(move |this, _, _, cx| {
                this.current_model = Some(combined.clone());
                this.pick_model_set_effort_level(&thinking_levels, cx);
                cx.emit(KovaPickerEvent::PickModel(combined.clone()));
                cx.notify();
            }))
            .into_any_element()
    }

    /// 选中不支持当前档位的新模型时，把显示档位收敛到支持集内（对齐 Kova clampThinkingLevelToSupported）
    fn pick_model_set_effort_level(&mut self, levels: &[String], cx: &mut Context<Self>) {
        if self.current_effort == "off" || levels.iter().any(|l| l == &self.current_effort) {
            return;
        }
        let levels_supported = self.supported_levels();
        let fallback = if levels_supported.iter().any(|l| *l == "high") {
            "high"
        } else if levels_supported.len() > 1 {
            levels_supported[levels_supported.len() - 1]
        } else {
            "off"
        };
        self.current_effort = fallback.to_string();
        cx.emit(KovaPickerEvent::PickEffort(fallback.to_string()));
    }

    fn render_provider_row(&self, idx: usize, g: &KovaProviderGroup, cx: &mut Context<Self>) -> AnyElement {
        let active = self.active_group().is_some_and(|ag| ag.key == g.key);
        let key = g.key.clone();
        div()
            .id(("kova-provider-row", idx))
            .role(Role::MenuItem)
            .cursor_pointer()
            .h(px(32.))
            .px_2()
            .rounded_md()
            .flex()
            .items_center()
            .gap_2()
            .text_size(px(13.))
            .text_color(content(1.))
            .hover(|s| s.bg(content(0.07)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(g.title.clone()),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .px_1p5()
                    .rounded_full()
                    .bg(content(0.08))
                    .text_size(px(11.))
                    .text_color(content(0.6))
                    .child(g.models.len().to_string()),
            )
            .when(active, |d| d.child(icon("check-2", 14.).text_color(content(0.8))))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.browse_key = Some(key.clone());
                this.provider_menu_open = false;
                cx.notify();
            }))
            .into_any_element()
    }
}

fn icon(name: &'static str, size: f32) -> gpui::Svg {
    crate::theme::icon(name, size).text_color(content(0.6))
}

impl Render for KovaModelPicker {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let _ = &self.focus;
        let active = self.active_group().cloned();
        let levels = self.supported_levels();
        // 对齐 Kova 桌面版 clampThinkingLevelToSupported：当前档位不在支持集时收敛到最近支持档（不支持推理只剩 off）
        let shown_effort: &str = if levels.contains(&self.current_effort.as_str()) {
            self.current_effort.as_str()
        } else if levels.len() > 1 && levels.contains(&"high") {
            "high"
        } else if let Some(last) = levels.iter().rev().find(|l| **l != "off") {
            *last
        } else {
            "off"
        };
        let current_effort_label = thinking_label(shown_effort);
        let model_rows: Vec<AnyElement> = self
            .filtered_indices(cx)
            .into_iter()
            .enumerate()
            .filter_map(|(row_ix, group_ix)| {
                active.as_ref()?.models.get(group_ix).map(|m| self.render_model_row(row_ix, m, cx))
            })
            .collect();
        let empty_label = if self.loading {
            Some("正在加载模型…")
        } else if self.error.is_some() {
            self.error.as_deref()
        } else if self.groups.is_empty() {
            Some("没有可用模型，请先在 Kova 设置 → 模型里添加服务")
        } else if model_rows.is_empty() {
            Some("当前服务下没有匹配的模型")
        } else {
            None
        };

        let provider_dropdown: Vec<AnyElement> = if self.provider_menu_open {
            self.groups
                .iter()
                .enumerate()
                .map(|(idx, g)| self.render_provider_row(idx, g, cx))
                .collect()
        } else {
            Vec::new()
        };

        div()
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_col()
            .p_1p5()
            .gap_1()
            .child(
                // 「模型」标题
                div()
                    .px_2()
                    .pt_1()
                    .pb_1()
                    .text_size(px(13.))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(content(1.))
                    .child("模型"),
            )
            // 服务头（点击展开/收起厂商下拉列表）
            .child(
                div()
                    .id("kova-provider-trigger")
                    .role(Role::Button)
                    .cursor_pointer()
                    .h(px(32.))
                    .px_2()
                    .rounded_md()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_size(px(13.))
                    .when(self.provider_menu_open, |d| d.bg(content(0.08)))
                    .hover(|s| s.bg(content(0.06)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(active.as_ref().map(|g| g.title.clone()).unwrap_or_else(|| "选择服务".into())),
                    )
                    .when_some(active.as_ref(), |d, g| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .px_1p5()
                                .rounded_full()
                                .bg(content(0.08))
                                .text_size(px(11.))
                                .text_color(content(0.6))
                                .child(g.models.len().to_string()),
                        )
                    })
                    .child(icon(if self.provider_menu_open { "chevron-down" } else { "chevron-right" }, 14.))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.provider_menu_open = !this.provider_menu_open;
                        cx.notify();
                    })),
            )
            .when(self.provider_menu_open, |d| {
                d.child(
                    div()
                        .id("kova-provider-list")
                        .max_h(px(196.))
                        .overflow_y_scroll()
                        .p_0p5()
                        .rounded_md()
                        .bg(content(0.04))
                        .flex()
                        .flex_col()
                        .children(provider_dropdown),
                )
            })
            // 搜索框（只在当前厂商内过滤）
            .child(
                div()
                    .px_1()
                    .py_1()
                    .child(self.search.clone()),
            )
            // 模型列表
            .child(
                div()
                    .id("kova-model-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .children(model_rows)
                    .when_some(empty_label, |d, label| {
                        d.child(
                            div()
                                .px_2()
                                .py_4()
                                .text_size(px(12.))
                                .text_color(content(0.55))
                                .child(label.to_string()),
                        )
                    }),
            )
            // 底部思考深度区
            .child(div().h(px(1.)).w_full().bg(content(0.08)).mt_1())
            .child(
                div()
                    .px_2()
                    .pt_1p5()
                    .pb_1()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(content(1.))
                                    .child("思考深度"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(content(0.65))
                                    .child(current_effort_label),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap_1()
                            .children(levels.iter().enumerate().map(|(ix, level)| {
                                let is_cur = *level == shown_effort;
                                let level_str = level.to_string();
                                div()
                                    .id(("kova-effort-btn", ix))
                                    .cursor_pointer()
                                    .px_2()
                                    .py_0p5()
                                    .rounded(px(6.))
                                    .text_size(px(11.))
                                    .when(is_cur, |d| d.bg(content(0.14)).text_color(content(1.)))
                                    .when(!is_cur, |d| d.text_color(content(0.65)).hover(|s| s.bg(content(0.07)).text_color(content(1.))))
                                    .child(thinking_label(level))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.current_effort = level_str.clone();
                                        cx.emit(KovaPickerEvent::PickEffort(level_str.clone()));
                                        cx.notify();
                                    }))
                            })),
                    ),
            )
            .child(div().h(px(1.)).w_full().bg(content(0.08)))
            .child(
                div()
                    .id("kova-manage-models")
                    .debug_selector(|| "kova-manage-models".into())
                    .role(Role::Button)
                    .cursor_pointer()
                    .h(px(30.))
                    .px_2()
                    .mb_0p5()
                    .rounded_md()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_size(px(12.))
                    .text_color(content(0.75))
                    .hover(|s| s.bg(content(0.07)).text_color(content(1.)))
                    .child(icon("settings", 14.))
                    .child(div().flex_1().child("管理模型"))
                    .child(icon("chevron-right", 12.))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.provider_menu_open = false;
                        cx.emit(KovaPickerEvent::ManageModels);
                        cx.notify();
                    })),
            )
    }
}
