//! Kova-only new-chat resolver.
use super::new_chat_choice::*;
use super::*;
use crate::settings::{ModelChoice, Preferences};

const LOCAL: &str = "/work/project";

fn recent(model: Option<&str>) -> ModelChoice {
    ModelChoice {
        provider: "kova".into(),
        model: model.map(Into::into),
    }
}

fn pick(prefs: &Preferences, cwd: &str) -> (Kind, Option<String>) {
    let c = resolve(prefs, cwd);
    (c.kind, c.model)
}

#[test]
fn nothing_set_starts_kova() {
    assert_eq!(pick(&Preferences::default(), LOCAL), (Kind::Kova, None));
}

#[test]
fn legacy_monocode_providers_are_ignored() {
    let prefs = Preferences {
        default_provider: Some("claude".into()),
        default_models: [("codex".into(), "gpt-5".into())].into(),
        recent_models: vec![ModelChoice {
            provider: "codex".into(),
            model: Some("gpt-5".into()),
        }],
        ..Default::default()
    };
    assert_eq!(pick(&prefs, LOCAL), (Kind::Kova, None));
}

#[test]
fn settings_default_and_project_model_win_in_order() {
    let mut prefs = Preferences {
        default_models: [("kova".into(), "default-kova".into())].into(),
        recent_models: vec![recent(Some("recent-kova"))],
        ..Default::default()
    };
    assert_eq!(
        pick(&prefs, LOCAL),
        (Kind::Kova, Some("default-kova".into()))
    );
    prefs
        .project_providers
        .entry(LOCAL.into())
        .or_default()
        .models
        .insert("kova".into(), "project-kova".into());
    assert_eq!(
        pick(&prefs, LOCAL),
        (Kind::Kova, Some("project-kova".into()))
    );
}

#[test]
fn recent_kova_model_is_the_fallback() {
    let prefs = Preferences {
        recent_models: vec![recent(Some("recent-kova"))],
        ..Default::default()
    };
    assert_eq!(pick(&prefs, LOCAL), (Kind::Kova, Some("recent-kova".into())));
}

#[gpui::test]
fn shell_new_chat_always_creates_a_kova_session(cx: &mut gpui::TestAppContext) {
    let (window, _, _) = super::tests::window(cx);
    window
        .update(cx, |shell, _, cx| {
            shell.workspace.preferences.recent_models = vec![recent(Some("recent-kova"))];
            shell.new_chat(cx);
        })
        .unwrap();
    cx.run_until_parked();
    window
        .update(cx, |shell, _, cx| {
            let id = shell.workspace.active.expect("a new chat is active");
            let summary = shell.session_metadata(id, cx).summary;
            assert_eq!(summary.provider, "kova");
            let model = shell
                .store
                .lock()
                .unwrap()
                .agent_settings(id)
                .unwrap()
                .and_then(|settings| settings.model);
            assert_eq!(model.as_deref(), Some("recent-kova"));
        })
        .unwrap();
}
