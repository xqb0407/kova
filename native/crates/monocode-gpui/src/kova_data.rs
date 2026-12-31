//! Kova 数据目录选择。
//!
//! 桌面版（Electron）与 Kova Native 可以共用一份数据目录，但同一时刻只允许一个
//! 宿主写入（`native-host` 的 instance-lock 会检查 state.db 打开者与调度器锁）。
//! 用户平时同时开着 Kova 桌面版时，原生客户端如果硬编码 `.dev` 就会在拉起
//! native-host 时直接 fatal，表现为模型目录为空、无法聊天。
//!
//! 选择策略：
//! 1. 显式设置 `KOVA_DATA_DIR` 时严格使用该目录（测试/沙箱语义不变）；
//! 2. 否则在 Kova 的桌面数据目录里找一个未被占用的（开发构建优先 `.dev`，
//!    发布构建优先正式版目录；已有活跃 native-host 的目录可直接复用）；
//! 3. 都不可用时回退到独立的 `com.kova.assistant.native` 目录，由 native-host
//!    启动时从 `~/.kova/credentials.json` 镜像注入凭据、自定义服务与模型。

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(crate) struct ResolvedKovaData {
    pub path: PathBuf,
    /// true = 使用独立目录（需要从共享凭据镜像注入配置）
    pub isolated: bool,
}

fn app_support_root() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
            .join("Library/Application Support")
    }
    #[cfg(windows)]
    {
        PathBuf::from(
            std::env::var_os("LOCALAPPDATA")
                .or_else(|| std::env::var_os("APPDATA"))
                .unwrap_or_default(),
        )
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share")
            })
    }
}

pub(crate) fn isolated_data_dir() -> PathBuf {
    app_support_root().join("com.kova.assistant.native")
}

pub(crate) fn shared_credentials_source_path() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
        .join(".kova/credentials.json")
}

pub(crate) fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    #[cfg(unix)]
    unsafe {
        libc::kill(pid, 0) == 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn json_pid(path: &Path) -> Option<i32> {
    let text = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let pid = value.get("pid")?.as_i64()?;
    i32::try_from(pid).ok().filter(|pid| *pid > 0)
}

fn raw_pid(path: &Path) -> Option<i32> {
    let text = std::fs::read_to_string(path).ok()?;
    let trimmed = text.trim();
    if let Ok(pid) = trimmed.parse::<i32>() {
        return (pid > 0).then_some(pid);
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let pid = value.get("pid")?.as_i64()?;
    i32::try_from(pid).ok().filter(|pid| *pid > 0)
}

/// 该目录已有活跃的 native-host，可以直接复用它的 WebSocket 端点。
fn live_native_endpoint(dir: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join("native-host/endpoint.json")) else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text.trim()) else {
        return false;
    };
    let pid = value["pid"].as_i64().unwrap_or(0) as i32;
    let port = value["port"].as_u64().unwrap_or(0) as u16;
    if !pid_alive(pid) || port == 0 {
        return false;
    }
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

#[cfg(unix)]
fn db_opened_by_other(path: &Path) -> bool {
    let mut files = vec![path.to_path_buf()];
    let wal = PathBuf::from(format!("{}-wal", path.display()));
    if wal.exists() {
        files.push(wal);
    }
    files.retain(|file| file.exists());
    if files.is_empty() {
        return false;
    }
    let Ok(output) = std::process::Command::new("lsof")
        .arg("-t")
        .arg("--")
        .args(&files)
        .output()
    else {
        return false;
    };
    let me = std::process::id() as i32;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.trim().parse::<i32>().ok())
        .any(|pid| pid > 0 && pid != me && pid_alive(pid))
}

#[cfg(not(unix))]
fn db_opened_by_other(_path: &Path) -> bool {
    false
}

/// 数据目录被其它 Kova 宿主占用（桌面版正在写 state.db / 调度器锁被持有 /
/// 另一个 native-host 持锁）。已有活跃 native-host 端点不算占用——直接复用。
pub(crate) fn data_dir_in_use(dir: &Path) -> bool {
    if live_native_endpoint(dir) {
        return false;
    }
    if let Some(pid) = json_pid(&dir.join("native-host.lock")) {
        if pid != std::process::id() as i32 && pid_alive(pid) {
            return true;
        }
    }
    if let Some(pid) = raw_pid(&dir.join("sessions/automation/scheduler.lock")) {
        if pid != std::process::id() as i32 && pid_alive(pid) {
            return true;
        }
    }
    db_opened_by_other(&dir.join("state.db"))
}

pub(crate) fn select_kova_data_dir(
    candidates: &[PathBuf],
    isolated: &Path,
    exists: impl Fn(&Path) -> bool,
    busy: impl Fn(&Path) -> bool,
) -> (PathBuf, bool) {
    for candidate in candidates {
        if exists(candidate) && !busy(candidate) {
            return (candidate.clone(), false);
        }
    }
    (isolated.to_path_buf(), true)
}

pub(crate) fn resolve() -> ResolvedKovaData {
    if let Some(explicit) = std::env::var_os("KOVA_DATA_DIR") {
        if !explicit.is_empty() {
            return ResolvedKovaData {
                path: PathBuf::from(explicit),
                isolated: false,
            };
        }
    }
    let root = app_support_root();
    let dev = root.join("com.kova.assistant.dev");
    let prod = root.join("com.kova.assistant");
    let isolated = root.join("com.kova.assistant.native");
    // 开发构建优先 .dev；发布构建优先正式版目录。两个目录是否可用由文件系统与
    // 进程占用决定，编译期只决定偏好顺序。
    let candidates = if cfg!(debug_assertions) {
        vec![dev, prod]
    } else {
        vec![prod, dev]
    };
    let (path, isolated_used) =
        select_kova_data_dir(&candidates, &isolated, |p| p.exists(), data_dir_in_use);
    ResolvedKovaData {
        path,
        isolated: isolated_used,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_first_existing_unlocked_candidate_and_falls_back_when_all_busy() {
        let dev = PathBuf::from("/tmp/kova-dev");
        let prod = PathBuf::from("/tmp/kova-prod");
        let isolated = PathBuf::from("/tmp/kova-isolated");
        let candidates = vec![dev.clone(), prod.clone()];

        let (path, iso) =
            select_kova_data_dir(&candidates, &isolated, |p| p == dev || p == prod, |_| false);
        assert_eq!(path, dev);
        assert!(!iso);

        let (path, iso) = select_kova_data_dir(
            &candidates,
            &isolated,
            |p| p == dev || p == prod,
            |p| p == dev,
        );
        assert_eq!(path, prod);
        assert!(!iso);

        let (path, iso) =
            select_kova_data_dir(&candidates, &isolated, |p| p == dev || p == prod, |_| true);
        assert_eq!(path, isolated);
        assert!(iso);
    }

    #[test]
    fn missing_candidates_go_to_isolated_directory() {
        let isolated = PathBuf::from("/tmp/kova-isolated");
        let (path, iso) = select_kova_data_dir(
            &[PathBuf::from("/tmp/absent")],
            &isolated,
            |_| false,
            |_| false,
        );
        assert_eq!(path, isolated);
        assert!(iso);
    }

    #[test]
    fn live_endpoint_is_reused_not_treated_as_busy() {
        let dir = std::env::temp_dir().join(format!("kova-data-test-{}", std::process::id()));
        let host_dir = dir.join("native-host");
        std::fs::create_dir_all(&host_dir).unwrap();
        // 本进程持有一个监听端口，endpoint 指向自己且端口可连：应视为可复用。
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            host_dir.join("endpoint.json"),
            serde_json::json!({"pid": std::process::id(), "port": port}).to_string(),
        )
        .unwrap();
        assert!(!data_dir_in_use(&dir));
        drop(listener);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
