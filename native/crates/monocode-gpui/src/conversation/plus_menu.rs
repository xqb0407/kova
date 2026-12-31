//! Composer「+」菜单（对齐 Electron ComposerPlusMenu）：添加文件、引用资料库笔记、
//! 优化提示词、模式（权限/能力）、专家、技能、连接器，以及 /、@ 目录的宿主数据刷新。
use super::*;
use crate::composer_plus::{CategoryEvent, CategoryItem, CategoryPicker};
use crate::popover::Flyout;
use crate::settings::Section;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 管理入口：把设置页打开交给 Shell（Conversation 没有 window 级设置入口）。
pub(crate) struct OpenSettings(pub Section);
impl EventEmitter<OpenSettings> for Conversation {}

fn category_flyout(
    id: &'static str,
    label: &'static str,
    icon_path: &'static str,
    title: &'static str,
    placeholder: &'static str,
    empty: &'static str,
    no_match: &'static str,
    items: Vec<CategoryItem>,
    manage: Option<(&'static str, Section)>,
    events: &mut Vec<Subscription>,
    window: &mut Window,
    cx: &mut Context<Conversation>,
) -> MenuAction {
    let picker = cx.new(|cx| {
        CategoryPicker::new(title, placeholder, empty, no_match, items, manage, cx)
    });
    let focus = picker.read(cx).search_focus(cx);
    events.push(cx.subscribe_in(
        &picker,
        window,
        |this, _, event: &CategoryEvent, window, cx| match event {
            CategoryEvent::Picked(insert) => this.insert_composer_chip(insert, window, cx),
            CategoryEvent::Manage(section) => {
                this.close_menu(window, cx);
                cx.emit(OpenSettings(*section));
            }
        },
    ));
    MenuAction::new(id, label)
        .icon(icon_path)
        .flyout(Flyout {
            view: picker.into(),
            width: 304.,
            padding: 4.,
            height: None,
            max_height: Some(340.),
            focus: Some(focus),
            surface: None,
        })
}

impl Conversation {
    pub(super) fn refresh_plus_catalog(&mut self, cx: &mut Context<Self>) {
        if self.summary.provider != "kova" || self.plus_loading {
            return;
        }
        self.plus_loading = true;
        self.plus_generation = self.plus_generation.wrapping_add(1);
        let generation = self.plus_generation;
        let cwd = self.summary.cwd.clone();
        let store = self.store.clone();
        let work = cx
            .background_executor()
            .spawn(async move { crate::composer_plus::fetch_catalog(&cwd, Some(&store)) });
        cx.spawn(async move |this, cx| {
            let catalog = work.await;
            let client_catalog = catalog.clone();
            let _ = this.update(cx, |this, cx| {
                if this.plus_generation != generation {
                    return;
                }
                this.plus_loading = false;
                this.plus_catalog = catalog;
                this.completion.update(cx, |completion, cx| {
                    completion.set_kova_catalog(client_catalog, cx)
                });
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn insert_composer_chip(
        &mut self,
        insert: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let input = self.input.clone();
        input.update(cx, |input, cx| {
            input.insert_text_at_cursor(&format!("{insert} "), window, cx);
        });
        self.close_menu(window, cx);
    }

    pub(super) fn start_prompt_optimize(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.optimizing_prompt {
            return;
        }
        let text = self.input.read(cx).content.to_string();
        if text.trim().is_empty() {
            return;
        }
        self.close_menu(window, cx);
        self.optimizing_prompt = true;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let job_id = format!("gpui-opt-{}-{nanos}", self.summary.id);
        let thread_id = self
            .summary
            .provider_id
            .clone()
            .unwrap_or_else(|| format!("gpui-thread-{}", self.summary.id));
        let mut payload = serde_json::json!({
            "type": "optimize_prompt",
            "threadId": thread_id,
            "sessionId": self.summary.provider_id.clone(),
            "jobId": job_id,
            "text": text,
        });
        if let Some((provider, model_id)) = self
            .model
            .as_deref()
            .and_then(|model| model.split_once('/'))
            .filter(|(provider, model_id)| !provider.is_empty() && !model_id.is_empty())
        {
            payload["model"] = serde_json::json!({
                "provider": provider,
                "modelId": model_id,
            });
        }
        cx.notify();
        let work = cx
            .background_executor()
            .spawn(async move {
                crate::kova_import::pi_request_now(payload, Duration::from_secs(130))
            });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.optimizing_prompt = false;
                match result {
                    Ok(value) if value["type"] == "prompt_optimized" => {
                        if let Some(text) = value["text"].as_str()
                            && !text.trim().is_empty()
                        {
                            let input = this.input.clone();
                            input.update(cx, |input, cx| input.set_text(text.to_string(), cx));
                        }
                    }
                    Ok(value) if value["type"] == "prompt_optimize_cancelled" => {}
                    Ok(value) => {
                        let error = value["errorText"]
                            .as_str()
                            .or_else(|| value["error"].as_str())
                            .unwrap_or("优化失败");
                        this.status = format!("优化提示词失败：{error}");
                    }
                    Err(error) => {
                        this.status = format!("优化提示词失败：{error}");
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn plus_menu_choice(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
        if let Some(access) = id.strip_prefix("plus-access:") {
            self.settings.access = AccessMode::from_id(access);
            remember_access(self.settings.access, cx);
            self.save_settings(cx);
            cx.notify();
            return true;
        }
        if let Some(mode) = id.strip_prefix("plus-capability:") {
            self.set_kova_capability(mode, cx);
            return true;
        }
        false
    }

    pub(super) fn set_kova_capability(&mut self, mode: &str, cx: &mut Context<Self>) {
        let mode = if matches!(mode, "agent" | "ask" | "plan" | "goal") {
            mode
        } else {
            "agent"
        };
        self.settings.kova_mode = Some(mode.to_owned());
        self.settings.plan = mode == "plan";
        self.save_settings(cx);
        if mode == "goal" {
            self.refresh_goal_details(cx);
        }
        if let Some((port, token)) = crate::kova_picker::resolve_host_addr() {
            crate::kova_picker::push_session_setting_now(
                port,
                &token,
                self.summary.provider_id.clone(),
                "mode".into(),
                mode.to_owned(),
            );
        }
        cx.notify();
    }

    pub(super) fn plus_menu_items(
        &self,
        events: &mut Vec<Subscription>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<MenuItem> {
        let catalog = &self.plus_catalog;
        let mut items: Vec<MenuItem> = Vec::new();
        items.push(
            MenuAction::new("upload", "添加文件")
                .icon("file-add")
                .description("Attach files or images")
                .into(),
        );
        items.push(
            category_flyout(
                "plus-library",
                "引用资料库笔记…",
                "note",
                "引用资料库笔记",
                "搜索笔记",
                if catalog.notes.is_empty() {
                    "暂无资料库笔记"
                } else {
                    ""
                },
                "没有匹配的笔记",
                catalog.note_items(),
                None,
                events,
                window,
                cx,
            )
            .into(),
        );
        let has_draft = !self.input.read(cx).content.trim().is_empty();
        let optimize_label = if self.optimizing_prompt {
            "正在优化…"
        } else {
            "优化提示词"
        };
        let optimize = MenuAction::new("optimize-prompt", optimize_label)
            .icon(if self.optimizing_prompt {
                "refresh-cw"
            } else {
                "sparkles"
            })
            .disabled(self.optimizing_prompt || !has_draft)
            .description(if self.optimizing_prompt {
                "正在优化提示词"
            } else if !has_draft {
                "输入内容并选择可用模型后可优化"
            } else {
                "优化提示词（保留技能/智能体芯片）"
            });
        items.push(optimize.into());
        items.push(MenuItem::Separator);

        let current_access = self.settings.access;
        let current_cap = self.kova_mode();
        let mut mode_items: Vec<MenuAction> = Vec::new();
        mode_items.push(
            MenuAction::new("mode-heading:access", "权限")
                .disabled(true)
                .into(),
        );
        for (mode, label, detail) in [
            (
                AccessMode::Supervised,
                "主动询问",
                "需要权限时主动询问确认。",
            ),
            (
                AccessMode::AutoAcceptEdits,
                "工作区内自动",
                "项目内改文件免确认；命令仍要确认。",
            ),
            (
                AccessMode::Auto,
                "AI 审查",
                "模型逐次判风险，低风险直接执行。",
            ),
            (
                AccessMode::FullAccess,
                "完全访问",
                "全部自动执行，不再询问。",
            ),
        ] {
            mode_items.push(
                MenuAction::new(format!("plus-access:{}", mode.id()), label)
                    .description(detail)
                    .checked(current_access == mode)
                    .into(),
            );
        }
        mode_items.push(MenuAction::new("mode-heading:cap", "能力").disabled(true).into());
        for (mode, label, detail) in [
            ("agent", "常规", "完整工具集，正常执行。"),
            ("ask", "问答", "只读工具，不碰你的项目。"),
            ("plan", "计划模式", "编辑前先出计划。"),
            ("goal", "目标模式", "给一个目标，我跨轮把它做完。"),
        ] {
            mode_items.push(
                MenuAction::new(format!("plus-capability:{mode}"), label)
                    .description(detail)
                    .checked(current_cap == mode)
                    .into(),
            );
        }
        let mode_shortcut = if current_cap == "agent" {
            current_access.label().to_string()
        } else {
            format!("{} · {}", current_access.label(), self.kova_mode_label())
        };
        items.push(
            MenuAction::new("plus-mode", "模式")
                .icon("sliders")
                .shortcut(mode_shortcut)
                .submenu(mode_items)
                .into(),
        );
        let loading = self.plus_loading || !catalog.loaded;
        items.push(
            category_flyout(
                "plus-agents",
                "专家",
                "bot",
                "专家",
                "搜索专家",
                if loading {
                    "加载中…"
                } else {
                    "暂无子智能体"
                },
                "没有匹配的专家",
                catalog.agent_items(),
                None,
                events,
                window,
                cx,
            )
            .into(),
        );
        items.push(
            category_flyout(
                "plus-skills",
                "技能",
                "note",
                "技能",
                "搜索技能",
                if loading {
                    "加载中…"
                } else {
                    "暂无技能"
                },
                "没有匹配的技能",
                catalog.skill_items(),
                Some(("管理技能", Section::Skills)),
                events,
                window,
                cx,
            )
            .into(),
        );
        items.push(
            category_flyout(
                "plus-connectors",
                "连接器",
                "globe",
                "连接器",
                "搜索连接器",
                if loading {
                    "加载中…"
                } else {
                    "暂无连接器"
                },
                "没有匹配的连接器",
                catalog.connector_items(),
                Some(("管理连接器", Section::Mcp)),
                events,
                window,
                cx,
            )
            .into(),
        );
        items
    }
}
