//! 右侧 Agent 面板状态（文件树、文件预览、Git 变更与 Diff）与侧栏置顶/会话菜单持久化。
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct DirEntryItem {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub expanded: bool,
}

#[derive(Clone, Debug)]
pub struct FilePreview {
    pub rel_path: String,
    pub content: String,
    pub binary: bool,
    pub truncated: bool,
    pub loading: bool,
}

#[derive(Clone, Debug)]
pub struct DiffFileItem {
    pub path: String,
    pub status: String,
    pub added: i64,
    pub removed: i64,
    pub patch: String,
    pub binary: bool,
}

pub struct PanelState {
    pub root_cwd: String,
    /// 已加载的目录列表：key = 相对路径（"" 表示根目录）
    pub dirs: HashMap<String, Vec<DirEntryItem>>,
    pub expanded_dirs: HashSet<String>,
    pub loading_dirs: HashSet<String>,
    pub preview: Option<FilePreview>,
    pub selected_file: Option<String>,
    pub git_files: Vec<DiffFileItem>,
    pub git_branch: String,
    pub git_dirty_count: usize,
    pub git_selected_file: Option<String>,
    pub pinned_sessions: Vec<String>,
    pub session_menu_target: Option<String>,
    pub renaming_session_id: Option<String>,
    pub pin_file_path: PathBuf,
    /// 右侧打开的标签列表（对齐桌面版标签页）
    pub open_tabs: Vec<PanelTabKind>,
    pub active_tab: PanelTabKind,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelTabKind {
    Git,
    Files,
    Preview,
    Terminal,
    Browser,
}

impl PanelState {
    pub fn new() -> Self {
        let pin_path = PathBuf::from(std::env::var("KOVA_DATA_DIR").unwrap_or_else(|_| "/tmp".into()))
            .join("native-host")
            .join("pinned-sessions.json");
        let pinned = std::fs::read_to_string(&pin_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
            .unwrap_or_default();
        Self {
            root_cwd: String::new(),
            dirs: HashMap::new(),
            expanded_dirs: HashSet::new(),
            loading_dirs: HashSet::new(),
            preview: None,
            selected_file: None,
            git_files: Vec::new(),
            git_branch: String::new(),
            git_dirty_count: 0,
            git_selected_file: None,
            pinned_sessions: pinned,
            session_menu_target: None,
            renaming_session_id: None,
            pin_file_path: pin_path,
            open_tabs: Vec::new(),
            active_tab: PanelTabKind::Files,
        }
    }

    pub fn save_pins(&self) {
        if let Some(parent) = self.pin_file_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(txt) = serde_json::to_string(&self.pinned_sessions) {
            let _ = std::fs::write(&self.pin_file_path, txt);
        }
    }

    pub fn toggle_pin_session(&mut self, id: &str) {
        if let Some(pos) = self.pinned_sessions.iter().position(|p| p == id) {
            self.pinned_sessions.remove(pos);
        } else {
            self.pinned_sessions.insert(0, id.to_string());
        }
        self.save_pins();
    }

    pub fn is_pinned(&self, id: &str) -> bool {
        self.pinned_sessions.iter().any(|p| p == id)
    }

    /// 重置文件树到新的根目录
    pub fn reset_root(&mut self, cwd: String) {
        self.root_cwd = cwd;
        self.dirs.clear();
        self.expanded_dirs.clear();
        self.preview = None;
        self.selected_file = None;
        self.loading_dirs.clear();
    }

    pub fn open_tab(&mut self, kind: PanelTabKind) {
        if !self.open_tabs.contains(&kind) {
            self.open_tabs.push(kind);
        }
        self.active_tab = kind;
    }

    pub fn close_tab(&mut self, kind: PanelTabKind) {
        if let Some(i) = self.open_tabs.iter().position(|k| *k == kind) {
            self.open_tabs.remove(i);
        }
        if self.active_tab == kind {
            self.active_tab = self
                .open_tabs
                .last()
                .copied()
                .unwrap_or(PanelTabKind::Files);
            if self.open_tabs.is_empty() {
                self.open_tabs.push(self.active_tab);
            }
        }
    }

    pub fn apply_dir_listing(&mut self, dir_rel: &str, value: &Value) {
        self.loading_dirs.remove(dir_rel);
        let obj = if let Some(s) = value.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| value.clone())
        } else {
            value.clone()
        };
        let mut items = Vec::new();
        if let Some(arr) = obj.get("entries").and_then(Value::as_array) {
            for e in arr {
                let name = e.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let is_dir = e.get("dir").and_then(Value::as_bool).unwrap_or(false);
                let rel = if dir_rel.is_empty() {
                    name.clone()
                } else {
                    format!("{dir_rel}/{name}")
                };
                items.push(DirEntryItem {
                    name,
                    rel_path: rel,
                    is_dir,
                    expanded: false,
                });
            }
        }
        self.dirs.insert(dir_rel.to_string(), items);
    }

    pub fn apply_file_content(&mut self, rel_path: &str, value: &Value) {
        let obj = if let Some(s) = value.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| value.clone())
        } else {
            value.clone()
        };
        self.preview = Some(FilePreview {
            rel_path: rel_path.to_string(),
            content: obj.get("content").and_then(Value::as_str).unwrap_or("").to_string(),
            binary: obj.get("binary").and_then(Value::as_bool).unwrap_or(false),
            truncated: obj.get("truncated").and_then(Value::as_bool).unwrap_or(false),
            loading: false,
        });
    }

    pub fn apply_git_status(&mut self, value: &Value) {
        let obj = if let Some(s) = value.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| value.clone())
        } else {
            value.clone()
        };
        self.git_branch = obj.get("branch").and_then(Value::as_str).unwrap_or("").to_string();
        self.git_dirty_count = obj.get("dirty").and_then(Value::as_u64).unwrap_or(0) as usize;
        if let Some(arr) = obj.get("files").and_then(Value::as_array) {
            // 保留已有的 patch/added/removed（等 git_diff 合并）
            let mut old_map: HashMap<String, DiffFileItem> = HashMap::new();
            for f in self.git_files.drain(..) {
                old_map.insert(f.path.clone(), f);
            }
            self.git_files = arr
                .iter()
                .filter_map(|f| {
                    let path = f.get("path")?.as_str()?.to_string();
                    if let Some(mut existing) = old_map.remove(&path) {
                        existing.status = f.get("status").and_then(Value::as_str).unwrap_or("").to_string();
                        return Some(existing);
                    }
                    Some(DiffFileItem {
                        path,
                        status: f.get("status").and_then(Value::as_str).unwrap_or("").to_string(),
                        added: 0,
                        removed: 0,
                        patch: String::new(),
                        binary: false,
                    })
                })
                .collect();
        }
    }

    pub fn apply_git_diff(&mut self, value: &Value) {
        let obj = if let Some(s) = value.as_str() {
            serde_json::from_str::<Value>(s).unwrap_or_else(|_| value.clone())
        } else {
            value.clone()
        };
        if let Some(arr) = obj.get("files").and_then(Value::as_array) {
            for f in arr {
                let path = f.get("path").and_then(Value::as_str).unwrap_or("");
                if path.is_empty() {
                    continue;
                }
                let item = DiffFileItem {
                    path: path.to_string(),
                    status: f.get("status").and_then(Value::as_str).unwrap_or("").to_string(),
                    added: f.get("added").and_then(Value::as_i64).unwrap_or(0),
                    removed: f.get("removed").and_then(Value::as_i64).unwrap_or(0),
                    patch: f.get("patch").and_then(Value::as_str).unwrap_or("").to_string(),
                    binary: f.get("binary").and_then(Value::as_bool).unwrap_or(false),
                };
                if let Some(slot) = self.git_files.iter_mut().find(|x| x.path == path) {
                    *slot = item;
                } else {
                    self.git_files.push(item);
                }
            }
            if self.git_selected_file.is_none() {
                self.git_selected_file = self.git_files.first().map(|f| f.path.clone());
            }
        }
    }

    /// 渲染根目录开始的可见文件树行（扁平列表，带缩进层级）
    pub fn visible_tree_rows(&self) -> Vec<TreeRow> {
        let mut out = Vec::new();
        self.collect_rows("", 0, &mut out);
        out
    }

    fn collect_rows(&self, dir_rel: &str, depth: usize, out: &mut Vec<TreeRow>) {
        if let Some(entries) = self.dirs.get(dir_rel) {
            for e in entries {
                let expanded = self.expanded_dirs.contains(&e.rel_path);
                out.push(TreeRow {
                    name: e.name.clone(),
                    rel_path: e.rel_path.clone(),
                    is_dir: e.is_dir,
                    depth,
                    expanded,
                });
                if e.is_dir && expanded {
                    self.collect_rows(&e.rel_path, depth + 1, out);
                }
            }
        }
    }
}

#[derive(Clone, Debug)]
pub struct TreeRow {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub depth: usize,
    pub expanded: bool,
}
