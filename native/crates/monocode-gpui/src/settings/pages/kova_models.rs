//! 模型服务管理：直连 Kova host 的自定义服务（list/add/delete/toggle）协议。
//! 与桌面端「添加模型」弹窗同一后端数据源，表单保持原生 GPUI 风格。
use crate::{
    input::{self, Input},
    settings::{
        SettingsView,
        widgets::{note, secondary_button},
    },
    theme::*,
};
use gpui::{AnyElement, Context, Entity, FontWeight, Role, SharedString, Subscription, div, prelude::*, px};
use serde_json::{Value, json};
use std::time::Duration;

#[derive(Clone, Debug, Default)]
pub(crate) struct KovaCustomProvider {
    pub provider_id: String,
    pub name: String,
    pub base_url: String,
    pub api: String,
    pub api_key_masked: String,
    pub has_api_key: bool,
    pub enabled: bool,
    pub auto_discover: bool,
    pub models: Vec<String>,
}

pub(crate) struct ProviderEditor {
    pub editing_id: Option<String>,
    pub name: Entity<Input>,
    pub base_url: Entity<Input>,
    pub api_key: Entity<Input>,
    pub models: Entity<Input>,
    pub api: String,
    pub busy: bool,
    pub error: Option<String>,
    _subscriptions: Vec<Subscription>,
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or("").trim().to_string()
}

pub(super) fn parse_custom_providers(value: &Value) -> Vec<KovaCustomProvider> {
    value["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let provider_id = text(item, "providerId");
            if provider_id.is_empty() {
                return None;
            }
            let name = text(item, "name");
            let models = item["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|model| {
                    if model["auto"].as_bool().unwrap_or(false) {
                        return None;
                    }
                    model["id"]
                        .as_str()
                        .map(str::trim)
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                })
                .collect();
            Some(KovaCustomProvider {
                provider_id,
                name: if name.is_empty() { String::new() } else { name },
                base_url: text(item, "baseUrl"),
                api: text(item, "api"),
                api_key_masked: text(item, "apiKeyMasked"),
                has_api_key: item["hasApiKey"].as_bool().unwrap_or(false),
                enabled: item["enabled"].as_bool().unwrap_or(true),
                auto_discover: item["autoDiscover"].as_bool().unwrap_or(false),
                models,
            })
        })
        .collect()
}

fn editor_payload(editor: &ProviderEditor, cx: &Context<SettingsView>) -> Result<Value, String> {
    let name = editor.name.read(cx).content.trim().to_owned();
    let base_url = editor.base_url.read(cx).content.trim().to_owned();
    let api_key = editor.api_key.read(cx).content.trim().to_owned();
    let raw_models = editor.models.read(cx).content.to_string();
    let ids: Vec<String> = raw_models
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    if name.is_empty() {
        return Err("请填写服务名称".into());
    }
    if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err("API 地址需要以 http:// 或 https:// 开头".into());
    }
    if ids.is_empty() {
        return Err("至少填写一个模型 ID".into());
    }
    let mut payload = json!({
        "type": "add_custom_provider",
        "name": name,
        "baseUrl": base_url,
        "apiKey": api_key,
        "api": editor.api,
        "models": ids.iter().map(|id| json!({ "id": id, "name": id })).collect::<Vec<_>>(),
        "autoDiscover": false,
        "headers": {},
    });
    if let Some(id) = &editor.editing_id {
        payload["providerId"] = json!(id);
    }
    Ok(payload)
}

impl SettingsView {
    pub(crate) fn refresh_custom_providers(&mut self, cx: &mut Context<Self>) {
        #[cfg(test)]
        {
            self.providers_loading = false;
            self.providers_error = None;
            cx.notify();
            return;
        }
        #[cfg(not(test))]
        {
            if self.providers_loading {
                return;
            }
            self.providers_loading = true;
            self.providers_error = None;
            self.providers_generation += 1;
            let generation = self.providers_generation;
            let work = cx.background_executor().spawn(async move {
                crate::kova_import::pi_requests_now(
                    vec![
                        json!({ "type": "list_custom_providers" }),
                        json!({ "type": "list_models" }),
                    ],
                    Duration::from_secs(25),
                )
            });
            self.providers_task = Some(cx.spawn(async move |this, cx| {
                let responses = work.await;
                let _ = this.update(cx, |this, cx| {
                    if this.providers_generation != generation {
                        return;
                    }
                    this.providers_loading = false;
                    let mut responses = responses.into_iter();
                    match responses.next() {
                        Some(Ok(value)) if value["type"] != "error" => {
                            this.custom_providers = parse_custom_providers(&value);
                        }
                        Some(Ok(value)) => {
                            this.providers_error = Some(
                                value["errorText"]
                                    .as_str()
                                    .or_else(|| value["error"].as_str())
                                    .unwrap_or("读取模型服务失败")
                                    .to_string(),
                            );
                        }
                        Some(Err(error)) => this.providers_error = Some(error),
                        None => this.providers_error = Some("宿主没有返回模型服务清单".into()),
                    }
                    if let Some(Ok(models)) = responses.next() {
                        let catalog: Vec<(String, String)> = models["models"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|m| {
                                m["authed"].as_bool() != Some(false)
                                    && m["enabled"].as_bool() != Some(false)
                            })
                            .filter_map(|m| {
                                let provider = m["provider"].as_str()?;
                                let id = m["id"].as_str()?;
                                if provider.is_empty() || id.is_empty() {
                                    return None;
                                }
                                let name = m["name"]
                                    .as_str()
                                    .filter(|name| !name.is_empty())
                                    .unwrap_or(id);
                                Some((format!("{provider}/{id}"), name.to_string()))
                            })
                            .collect();
                        if !catalog.is_empty() {
                            this.ctx.catalogs.insert("kova".into(), catalog);
                        }
                    }
                    cx.notify();
                });
            }));
            cx.notify();
        }
    }

    pub(super) fn open_provider_editor(
        &mut self,
        editing: Option<KovaCustomProvider>,
        cx: &mut Context<Self>,
    ) {
        if self.provider_editor.as_ref().is_some_and(|editor| editor.busy) {
            return;
        }
        let mut field = |label: &'static str, placeholder: &'static str, value: String| {
            cx.new(|cx| {
                let mut input = Input::field(label, placeholder, content(0.35), cx);
                input.set_font_size(12.);
                if !value.is_empty() {
                    input.set_text(value, cx);
                }
                input
            })
        };
        let (editing_id, name_value, base_value, models_value, api) = match editing {
            Some(provider) => (
                Some(provider.provider_id),
                provider.name,
                provider.base_url,
                provider.models.join(", "),
                if provider.api.is_empty() {
                    "openai-chat".into()
                } else {
                    provider.api
                },
            ),
            None => (None, String::new(), String::new(), String::new(), "openai-chat".into()),
        };
        let name = field("服务名称", "例如 DeepSeek", name_value);
        let base_url = field("API 地址", "https://api.example.com/v1", base_value);
        let api_key = field("API Key", "sk-...（编辑时留空表示保持原 Key）", String::new());
        let models = field("模型 ID", "model-a, model-b", models_value);
        let subscriptions = vec![
            cx.subscribe(&name, |_, _, _: &input::Changed, cx| cx.notify()),
            cx.subscribe(&base_url, |_, _, _: &input::Changed, cx| cx.notify()),
            cx.subscribe(&api_key, |_, _, _: &input::Changed, cx| cx.notify()),
            cx.subscribe(&models, |_, _, _: &input::Changed, cx| cx.notify()),
        ];
        self.provider_editor = Some(ProviderEditor {
            editing_id,
            name,
            base_url,
            api_key,
            models,
            api,
            busy: false,
            error: None,
            _subscriptions: subscriptions,
        });
        cx.notify();
    }

    pub(super) fn save_provider_editor(&mut self, cx: &mut Context<Self>) {
        let Some(editor) = &mut self.provider_editor else {
            return;
        };
        if editor.busy {
            return;
        }
        let payload = match editor_payload(editor, cx) {
            Ok(payload) => payload,
            Err(error) => {
                editor.error = Some(error);
                cx.notify();
                return;
            }
        };
        editor.busy = true;
        editor.error = None;
        self.providers_busy = true;
        self.providers_generation += 1;
        let generation = self.providers_generation;
        let work = cx.background_executor().spawn(async move {
            crate::kova_import::pi_requests_now(vec![payload], Duration::from_secs(60))
        });
        cx.spawn(async move |this, cx| {
            let responses = work.await;
            let _ = this.update(cx, |this, cx| {
                this.providers_busy = false;
                if let Some(editor) = &mut this.provider_editor {
                    editor.busy = false;
                }
                let error = match responses.into_iter().next() {
                    Some(Ok(value)) if value["type"] != "error" => None,
                    Some(Ok(value)) => Some(
                        value["errorText"]
                            .as_str()
                            .or_else(|| value["error"].as_str())
                            .unwrap_or("保存模型服务失败")
                            .to_string(),
                    ),
                    Some(Err(error)) => Some(error),
                    None => Some("宿主没有返回保存结果".into()),
                };
                if let Some(error) = error {
                    if let Some(editor) = &mut this.provider_editor {
                        editor.error = Some(error);
                    } else {
                        this.providers_error = Some(error);
                    }
                    cx.notify();
                    return;
                }
                this.provider_editor = None;
                this.providers_generation = generation;
                this.refresh_custom_providers(cx);
                this.refresh(cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn delete_custom_provider(&mut self, provider_id: String, cx: &mut Context<Self>) {
        if self.providers_busy {
            return;
        }
        self.providers_busy = true;
        let payload = json!({ "type": "delete_custom_provider", "provider": provider_id });
        let work = cx.background_executor().spawn(async move {
            crate::kova_import::pi_requests_now(vec![payload], Duration::from_secs(30))
        });
        cx.spawn(async move |this, cx| {
            let responses = work.await;
            let _ = this.update(cx, |this, cx| {
                this.providers_busy = false;
                match responses.into_iter().next() {
                    Some(Ok(value)) if value["type"] != "error" => {
                        this.refresh_custom_providers(cx);
                        this.refresh(cx);
                    }
                    Some(Ok(value)) => {
                        this.providers_error = Some(
                            value["errorText"]
                                .as_str()
                                .unwrap_or("删除模型服务失败")
                                .to_string(),
                        );
                    }
                    Some(Err(error)) => this.providers_error = Some(error),
                    None => this.providers_error = Some("宿主没有返回删除结果".into()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn toggle_custom_provider(&mut self, provider_id: String, enabled: bool, cx: &mut Context<Self>) {
        if self.providers_busy {
            return;
        }
        self.providers_busy = true;
        let payload = json!({
            "type": "toggle_custom_provider",
            "provider": provider_id,
            "enabled": enabled,
        });
        let work = cx.background_executor().spawn(async move {
            crate::kova_import::pi_requests_now(vec![payload], Duration::from_secs(30))
        });
        cx.spawn(async move |this, cx| {
            let responses = work.await;
            let _ = this.update(cx, |this, cx| {
                this.providers_busy = false;
                match responses.into_iter().next() {
                    Some(Ok(value)) if value["type"] != "error" => {
                        this.refresh_custom_providers(cx);
                    }
                    Some(Ok(value)) => {
                        this.providers_error = Some(
                            value["errorText"]
                                .as_str()
                                .unwrap_or("切换模型服务状态失败")
                                .to_string(),
                        );
                    }
                    Some(Err(error)) => this.providers_error = Some(error),
                    None => this.providers_error = Some("宿主没有返回切换结果".into()),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn kova_model_services(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let busy = self.providers_busy
            || self.provider_editor.as_ref().is_some_and(|editor| editor.busy);
        let mut page: Vec<AnyElement> = Vec::new();
        if let Some(editor) = &self.provider_editor {
            let api = editor.api.clone();
            let editing = editor.editing_id.is_some();
            let error = editor.error.clone();
            page.push(
                div()
                    .debug_selector(|| "provider-editor".into())
                    .mb_4()
                    .rounded_xl()
                    .border_1()
                    .border_color(content(0.12))
                    .bg(content(0.03))
                    .p_4()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(if editing {
                                "编辑模型服务"
                            } else {
                                "添加模型服务"
                            }),
                    )
                    .child(self.provider_field("服务名称", editor.name.clone()))
                    .child(self.provider_field("API 地址", editor.base_url.clone()))
                    .child(self.provider_field(
                        if editing {
                            "API Key（留空保持原 Key）"
                        } else {
                            "API Key"
                        },
                        editor.api_key.clone(),
                    ))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(content(0.5))
                                    .child("API 格式"),
                            )
                            .child(self.segmented(
                                "provider-api",
                                "API 格式",
                                &api,
                                &[
                                    ("openai-chat", "OpenAI Chat"),
                                    ("openai-responses", "OpenAI Responses"),
                                    ("anthropic-messages", "Anthropic"),
                                ],
                                cx,
                                |this, value, cx| {
                                    if let Some(editor) = &mut this.provider_editor {
                                        editor.api = value.into();
                                    }
                                    cx.notify();
                                },
                            )),
                    )
                    .child(self.provider_field(
                        "模型 ID（逗号或换行分隔）",
                        editor.models.clone(),
                    ))
                    .when_some(error, |d, error| {
                        d.child(
                            div()
                                .text_size(px(12.))
                                .text_color(gpui::rgb(0xf87171))
                                .child(error),
                        )
                    })
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(
                                secondary_button("provider-cancel", "取消", false, false)
                                    .child("取消")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.provider_editor = None;
                                        cx.notify();
                                    })),
                            )
                            .child(
                                secondary_button("provider-save", "保存模型服务", false, busy)
                                    .debug_selector(|| "provider-save".into())
                                    .child(if busy { "保存中…" } else { "保存" })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.save_provider_editor(cx);
                                    })),
                            ),
                    )
                    .into_any_element(),
            );
        } else {
            page.push(self.group(
                Some("custom-model-services"),
                false,
                "模型服务",
                Some(
                    "连接到 OpenAI / Anthropic 兼容端点，保存后模型会出现在模型选择器与新会话默认模型列表中。"
                        .into(),
                ),
                Some(
                    secondary_button("add-provider-service", "添加模型服务", false, busy)
                        .debug_selector(|| "settings-add-provider".into())
                        .child(icon("plus", 14.))
                        .child("添加模型服务")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.open_provider_editor(None, cx);
                        }))
                        .into_any_element(),
                ),
                if self.providers_loading && self.custom_providers.is_empty() {
                    vec![note("正在读取模型服务…")]
                } else if self.custom_providers.is_empty() {
                    vec![note("还没有自定义模型服务。点击右上角「添加模型服务」创建。")]
                } else {
                    self.custom_providers
                        .iter()
                        .cloned()
                        .enumerate()
                        .map(|(ix, provider)| self.custom_provider_row(ix, provider, cx))
                        .collect()
                },
            ));
        }
        if let Some(error) = self.providers_error.clone() {
            page.push(
                div()
                    .mt_3()
                    .text_size(px(12.))
                    .text_color(gpui::rgb(0xf87171))
                    .child(format!("模型服务错误：{error}"))
                    .into_any_element(),
            );
        }
        page
    }

    fn provider_field(&self, label: &'static str, input: Entity<Input>) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .text_size(px(11.))
                    .text_color(content(0.5))
                    .child(label),
            )
            .child(
                div()
                    .w_full()
                    .min_w(px(0.))
                    .map(|d| d)
                    .child(input),
            )
            .into_any_element()
    }

    fn custom_provider_row(
        &self,
        ix: usize,
        provider: KovaCustomProvider,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let provider_id = provider.provider_id.clone();
        let edit_provider = provider.clone();
        let delete_id = provider.provider_id.clone();
        let toggle_id = provider.provider_id.clone();
        let enabled = provider.enabled;
        let switch = div()
            .id(SharedString::from(format!("provider-enabled-{ix}")))
            .role(Role::Switch)
            .aria_label(format!("启用 {}", provider.name))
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
            .bg(if enabled { accent_color() } else { content(0.2) })
            .child(
                div()
                    .absolute()
                    .top(px(2.))
                    .left(px(if enabled { 18. } else { 2. }))
                    .size(px(16.))
                    .rounded_full()
                    .bg(gpui::rgb(0xffffff)),
            )
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.toggle_custom_provider(toggle_id.clone(), !enabled, cx);
            }))
            .into_any_element();
        self.row(
            None,
            ix == 0,
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(if provider.name.is_empty() {
                            provider.provider_id.clone()
                        } else {
                            provider.name.clone()
                        }),
                )
                .when(!provider.enabled, |d| {
                    d.child(
                        div()
                            .rounded_full()
                            .bg(content(0.1))
                            .px_1p5()
                            .text_size(px(10.))
                            .text_color(content(0.5))
                            .child("已停用"),
                    )
                })
                .into_any_element(),
            Some(
                format!(
                    "{}{} · {} 个模型{}",
                    provider.api,
                    if provider.base_url.is_empty() {
                        String::new()
                    } else {
                        format!(" · {}", provider.base_url)
                    },
                    provider.models.len(),
                    if provider.has_api_key {
                        match &provider.api_key_masked {
                            masked if !masked.is_empty() => format!(" · Key {masked}"),
                            _ => " · 已保存 Key".into(),
                        }
                    } else {
                        " · 未设置 Key".into()
                    }
                )
                .into(),
            ),
            vec![
                switch,
                secondary_button(
                    SharedString::from(format!("provider-edit-{ix}")),
                    "编辑",
                    false,
                    self.providers_busy,
                )
                .child("编辑")
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_provider_editor(Some(edit_provider.clone()), cx);
                }))
                .into_any_element(),
                secondary_button(
                    SharedString::from(format!("provider-delete-{ix}")),
                    "删除",
                    true,
                    self.providers_busy,
                )
                .child("删除")
                .on_click(cx.listener(move |this, _, _, cx| {
                    let _ = &provider_id;
                    this.delete_custom_provider(delete_id.clone(), cx);
                }))
                .into_any_element(),
            ],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_custom_provider_list_from_host() {
        let providers = parse_custom_providers(&json!({
            "type": "custom_providers",
            "providers": [{
                "providerId": "custom-deepseek",
                "name": "DeepSeek",
                "baseUrl": "https://api.deepseek.com/v1",
                "api": "openai-chat",
                "hasApiKey": true,
                "apiKeyMasked": "****1234",
                "enabled": true,
                "autoDiscover": false,
                "models": [
                    { "id": "deepseek-chat", "name": "DeepSeek Chat" },
                    { "id": "auto-model", "auto": true }
                ]
            }]
        }));
        assert_eq!(providers.len(), 1);
        let provider = &providers[0];
        assert_eq!(provider.provider_id, "custom-deepseek");
        assert_eq!(provider.models, vec!["deepseek-chat"]);
        assert!(provider.has_api_key && provider.enabled);
    }
}
