//! 「新建工作区」对话框（对齐 Kova desktop 的 workspace-create-dialog）：
//! - 源文件夹可反复添加：第一个为主目录，其余为附加目录（最多 9 个）；
//! - 名称按主目录名预填，可修改；
//! - 创建后以主目录作为项目根，附加目录随工作区一起持久化。
use super::*;
use crate::project_appearance_picker::{self, ProjectAppearancePicker};
use std::path::{Path, PathBuf};

/// Kova: 1 个主目录 + 8 个附加根
const MAX_FOLDERS: usize = 9;

pub(super) struct CreateWorkspace {
    pub(super) folders: Vec<PathBuf>,
    pub(super) name: Entity<input::Input>,
    pub(super) appearance: Entity<ProjectAppearancePicker>,
    pub(super) location_open: bool,
    _changed: Subscription,
    _appearance_changed: Subscription,
}

fn normalized(path: &Path) -> String {
    // 与 Kova 宿主 project_folders 的 realpath 保持一致（避免 /tmp vs /private/tmp 生成重复项目）。
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = path.to_string_lossy().trim().to_string();
    if text.len() > 1 {
        text.trim_end_matches('/').to_string()
    } else {
        text
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| normalized(path))
}

impl Shell {
    pub(super) fn open_workspace_create(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_menu(cx);
        let name = cx.new(|cx| input::Input::field("名称", "输入名称…", content(0.45), cx));
        let changed = cx.subscribe(&name, |_, _, _: &input::Changed, cx| cx.notify());
        let appearance = cx.new(|cx| {
            ProjectAppearancePicker::new(
                String::new(),
                monocode_core::project_appearance::ProjectAppearance::default(),
                cx,
            )
        });
        let appearance_changed = cx.subscribe(
            &appearance,
            |_, _, _: &project_appearance_picker::Event, cx| cx.notify(),
        );
        let focus = name.read(cx).focus_handle(cx);
        self.workspace_create = Some(CreateWorkspace {
            folders: Vec::new(),
            name,
            appearance,
            location_open: false,
            _changed: changed,
            _appearance_changed: appearance_changed,
        });
        window.focus(&focus, cx);
        cx.notify();
    }

    pub(super) fn close_workspace_create(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_create.take().is_some() {
            window.focus(&self.focus, cx);
            cx.notify();
        }
    }

    pub(super) fn add_workspace_create_folder(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .workspace_create
            .as_ref()
            .is_some_and(|dialog| dialog.folders.len() >= MAX_FOLDERS)
        {
            return;
        }
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("添加文件夹".into()),
        });
        cx.spawn_in(window, async move |this, window| {
            let Ok(Ok(Some(paths))) = picker.await else {
                return;
            };
            let Some(path) = paths.first().cloned() else {
                return;
            };
            let _ = this.update_in(window, |this, window, cx| {
                let (name_input, set_name) = {
                    let Some(dialog) = this.workspace_create.as_mut() else {
                        return;
                    };
                    let norm = normalized(&path);
                    if dialog.folders.len() >= MAX_FOLDERS
                        || dialog
                            .folders
                            .iter()
                            .any(|existing| normalized(existing) == norm)
                    {
                        return;
                    }
                    dialog.folders.push(PathBuf::from(norm));
                    let first = dialog.folders.len() == 1;
                    let empty = dialog.name.read(cx).content.trim().is_empty();
                    (
                        dialog.name.clone(),
                        first && empty,
                    )
                };
                if set_name {
                    let base = folder_name(&path);
                    name_input.update(cx, |input, cx| input.set_text(base, cx));
                }
                let focus = name_input.read(cx).focus_handle(cx);
                window.focus(&focus, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn create_workspace_from_dialog(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(dialog) = self.workspace_create.as_ref() else {
            return;
        };
        let Some(primary) = dialog.folders.first().cloned() else {
            return;
        };
        let additional: Vec<String> = dialog
            .folders
            .iter()
            .skip(1)
            .map(|p| normalized(p))
            .collect();
        let typed = dialog.name.read(cx).content.trim().to_string();
        let name = if typed.is_empty() {
            folder_name(&primary)
        } else {
            typed
        };
        let mut chosen = dialog.appearance.read(cx).appearance().clone();
        chosen.normalize();
        let path = normalized(&primary);
        self.workspace_create = None;
        self.workspace.add_project(&path);
        if !additional.is_empty() {
            self.workspace
                .workspace_folders
                .insert(path.clone(), additional.clone());
        }
        let custom_name = (name != folder_name(&primary)).then_some(name.as_str());
        if custom_name.is_some() || chosen.has_identity() || chosen.color.is_some() {
            let appearance = self
                .workspace
                .project_appearance
                .entry(path.clone())
                .or_default();
            if let Some(custom_name) = custom_name {
                appearance.name = custom_name.to_string();
            }
            appearance.color = chosen.color;
            appearance.glyph = chosen.glyph.clone();
            appearance.avatar = chosen.avatar.clone();
            appearance.mascot = chosen.mascot.clone();
            appearance.logo = chosen.logo.clone();
        }
        // 多文件夹工作区写回 Kova 宿主项目表：这样 agent 的附加目录、
        // 路径权限、会话 projectId 与工作区图标/颜色才能真正生效。
        let folders: Vec<String> = std::iter::once(path.clone())
            .chain(additional.iter().cloned())
            .collect();
        if let Err(error) =
            crate::kova_import::save_kova_project(&path, custom_name, &folders, Some(&chosen))
        {
            eprintln!("[kova-project] 新建工作区同步宿主失败：{error}");
        }
        self.select_project(path.clone(), window, cx);
        self.sync_file_tree_roots(cx);
        // 新工作区没有会话时直接开一个空白会话，落点就是该目录。
        if self.project_sessions(&path).is_empty() {
            self.new_chat(cx);
        }
        self.persist(cx);
        self.invalidate_chrome(cx);
        cx.notify();
    }

    pub(super) fn workspace_create_modal(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let dialog = self.workspace_create.as_ref()?;
        let maxed = dialog.folders.len() >= MAX_FOLDERS;
        let can_create = !dialog.folders.is_empty();

        let folder_rows: Vec<AnyElement> = dialog
            .folders
            .iter()
            .enumerate()
            .map(|(index, folder)| {
                let path = normalized(folder);
                let label = folder_name(folder);
                let is_primary = index == 0;
                div()
                    .id(("workspace-folder", index))
                    .h(px(40.))
                    .px_2()
                    .rounded_md()
                    .bg(content(0.05))
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(icon("folder", 15.).text_color(content(0.55)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .text_color(content(1.))
                                    .truncate()
                                    .child(label),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(content(0.45))
                                    .truncate()
                                    .child(path.clone()),
                            ),
                    )
                    .when(is_primary, |d| {
                        d.child(
                            div()
                                .flex_shrink_0()
                                .px_1p5()
                                .py_px()
                                .rounded(px(4.))
                                .bg(content(0.1))
                                .text_size(px(10.))
                                .text_color(content(0.6))
                                .child("主目录"),
                        )
                    })
                    .child(
                        div()
                            .id(("workspace-folder-remove", index))
                            .role(Role::Button)
                            .aria_label("移除文件夹")
                            .cursor_pointer()
                            .size(px(22.))
                            .rounded(px(6.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .hover(|s| s.bg(content(0.1)))
                            .child(icon("close", 12.).text_color(content(0.5)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                let clear_name = {
                                    let Some(dialog) = this.workspace_create.as_mut() else {
                                        return;
                                    };
                                    if index >= dialog.folders.len() {
                                        return;
                                    }
                                    dialog.folders.remove(index);
                                    dialog.folders.is_empty()
                                };
                                if clear_name {
                                    if let Some(dialog) = this.workspace_create.as_ref() {
                                        let name = dialog.name.clone();
                                        name.update(cx, |input, cx| {
                                            input.set_text(String::new(), cx)
                                        });
                                    }
                                }
                                window.focus(&this.focus, cx);
                                cx.notify();
                            })),
                    )
                    .into_any_element()
            })
            .collect();

        let add_area = div()
            .id("workspace-add-folder")
            .role(Role::Button)
            .aria_label("点击添加可读写文件夹")
            .cursor_pointer()
            .w_full()
            .when(dialog.folders.is_empty(), |d| d.h(px(150.)))
            .when(!dialog.folders.is_empty(), |d| d.h(px(44.)))
            .rounded(px(10.))
            .border_1()
            .border_color(content(0.14))
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .when(!maxed, |d| d.hover(|s| s.bg(content(0.04))))
            .child(
                div()
                    .relative()
                    .child(icon("folder", 20.).text_color(content(0.5)))
                    .child(
                        div()
                            .absolute()
                            .right(px(-5.))
                            .bottom(px(-3.))
                            .size(px(11.))
                            .rounded_full()
                            .bg(content(0.9))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon("plus", 8.).text_color(content(0.1))),
                    ),
            )
            .when(dialog.folders.is_empty(), |d| {
                d.child(
                    div()
                        .text_size(px(13.))
                        .text_color(content(0.6))
                        .child("点击添加可读写文件夹"),
                )
            })
            .when(!dialog.folders.is_empty(), |d| {
                d.child(
                    div()
                        .text_size(px(12.))
                        .text_color(content(0.55))
                        .child(if maxed {
                            "已达上限（最多 9 个）".to_string()
                        } else {
                            format!("再添加一个文件夹（{}/{}）", dialog.folders.len(), MAX_FOLDERS)
                        }),
                )
            })
            .when(!maxed, |d| {
                d.on_click(cx.listener(|this, _, window, cx| {
                    this.add_workspace_create_folder(window, cx);
                }))
            });

        let card = crate::modal::card()
            .w(px(520.))
            .child(
                div()
                    .id("workspace-create-dialog")
                    .role(Role::Dialog)
                    .aria_label("新建工作区")
                    .flex()
                    .flex_col()
                    .gap_3()
                    .px_5()
                    .pt_4()
                    .pb_4()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .child(
                                div()
                                    .flex_1()
                                    .text_size(px(16.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(content(1.))
                                    .child("新建工作区"),
                            )
                            .child(
                                div()
                                    .id("workspace-create-close")
                                    .role(Role::Button)
                                    .aria_label("关闭")
                                    .cursor_pointer()
                                    .size(px(24.))
                                    .rounded(px(6.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .hover(|s| s.bg(content(0.08)))
                                    .child(icon("close", 14.).text_color(content(0.5)))
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.close_workspace_create(window, cx)
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(content(0.75))
                                    .child("文件所在位置"),
                            )
                            .child(
                                div()
                                    .id("workspace-location")
                                    .h(px(38.))
                                    .px_3()
                                    .rounded_md()
                                    .bg(content(0.05))
                                    .flex()
                                    .items_center()
                                    .child(
                                        div()
                                            .flex_1()
                                            .text_size(px(13.))
                                            .text_color(content(1.))
                                            .child("此电脑"),
                                    )
                                    .child(icon("chevron-down", 14.).text_color(content(0.45))),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(content(0.75))
                                    .child("源文件夹"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(content(0.45))
                                    .child("第一个文件夹为主目录，其余作为附加目录（最多 9 个）"),
                            ),
                    )
                    .children(folder_rows)
                    .child(add_area)
                    .child(
                        // 与 Kova 新建工作区一致：图标选择按钮嵌在名称输入框左侧。
                        div()
                            .id("workspace-name-row")
                            .h(px(38.))
                            .px_2()
                            .rounded_md()
                            .bg(content(0.05))
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(dialog.appearance.clone())
                            .child(
                                div()
                                    .w(px(1.))
                                    .h(px(18.))
                                    .flex_shrink_0()
                                    .bg(content(0.12)),
                            )
                            .child(div().flex_1().min_w_0().child(dialog.name.clone())),
                    )
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(content(0.4))
                            .child("已按主文件夹名预填，可直接修改"),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(
                                crate::modal::ghost_button("workspace-create-cancel", "取消")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.close_workspace_create(window, cx)
                                    })),
                            )
                            .child({
                                let mut button = div()
                                    .id("workspace-create-submit")
                                    .role(Role::Button)
                                    .aria_label("创建")
                                    .h(px(30.))
                                    .px_3()
                                    .rounded_md()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .bg(accent_color())
                                    .text_color(gpui::white());
                                if can_create {
                                    button = button
                                        .cursor_pointer()
                                        .hover(|s| s.opacity(0.9))
                                        .on_click(cx.listener(
                                            |this, _, window, cx| {
                                                this.create_workspace_from_dialog(window, cx)
                                            },
                                        ));
                                } else {
                                    button = button.opacity(0.4);
                                }
                                button.child("创建")
                            }),
                    ),
            );

        Some(
            div()
                .absolute()
                .inset_0()
                .child(crate::modal::scrim("workspace-create-scrim"))
                .child(
                    div()
                        .absolute()
                        .inset_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(card),
                )
                .into_any_element(),
        )
    }
}

impl Shell {
    /// 项目设置里「添加源文件夹…」：把选中的目录追加为该工作区的附加根。
    pub(super) fn add_workspace_source_folder(
        &mut self,
        project: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let picker = PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("添加源文件夹".into()),
        };
        let picker = cx.prompt_for_paths(picker);
        cx.spawn_in(window, async move |this, window| {
            let Ok(Ok(Some(paths))) = picker.await else {
                return;
            };
            let Some(path) = paths.first().cloned() else {
                return;
            };
            let normalized = normalized(&path);
            let _ = this.update_in(window, |this, _window, cx| {
                let mut added = false;
                {
                    let list = this.workspace.workspace_folders.entry(project.clone()).or_default();
                    if list.len() < 8 && !list.iter().any(|item| item == &normalized) {
                        list.push(normalized.clone());
                        added = true;
                    }
                }
                if added {
                    if let Err(error) =
                        crate::kova_import::add_kova_project_dir(&project, &normalized)
                    {
                        eprintln!("[kova-project] 添加源文件夹同步宿主失败：{error}");
                    }
                }
                this.sync_file_tree_roots(cx);
                this.persist(cx);
                this.invalidate_chrome(cx);
                cx.notify();
            });
        })
        .detach();
    }
}
