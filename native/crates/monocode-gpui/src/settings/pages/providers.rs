//! Kova-only model settings. MonoCode's multi-harness accounts/CLIs/usage
//! panels are intentionally gone: Kova Native only talks to the Kova host.
use crate::settings::{SettingsView, widgets::note};
use gpui::{AnyElement, Context, SharedString, prelude::*};
use monocode_core::provider::Kind;

impl SettingsView {
    pub(super) fn providers_page(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let default_model = self
            .prefs
            .default_models
            .get(Kind::Kova.id())
            .cloned()
            .or_else(|| {
                self.prefs
                    .recent_models
                    .iter()
                    .find(|choice| Kind::from_id(&choice.provider) == Kind::Kova)
                    .and_then(|choice| choice.model.clone())
            });
        let models = self
            .ctx
            .catalogs
            .get(Kind::Kova.id())
            .cloned()
            .unwrap_or_default();
        let description = default_model
            .as_deref()
            .map(|model| format!("当前默认模型：{model}"))
            .unwrap_or_else(|| {
                "尚未固定默认模型；Kova 使用最近一次使用的模型。".to_string()
            });
        let controls = if models.is_empty() {
            vec![note(
                "可在输入框的模型面板中选择模型；模型目录来自 Kova 宿主。",
            )]
        } else {
            let selected = default_model
                .clone()
                .unwrap_or_else(|| models[0].0.clone());
            vec![self.select(
                "kova-default-model-picker",
                "默认 Kova 模型",
                &selected,
                models
                    .iter()
                    .map(|(id, name)| (id.clone(), SharedString::from(name.clone()), None))
                    .collect(),
                None,
                cx,
                |this, model, cx| {
                    this.update(cx, |p| {
                        p.default_models.insert(Kind::Kova.id().into(), model);
                    });
                },
            )]
        };
        let rows = vec![self.row(
            Some("kova-models"),
            true,
            "默认模型",
            Some(description.into()),
            controls,
        )];
        let mut page = vec![self.group(
            None,
            true,
            "默认模型",
            Some(
                "Kova Native 连接本地 Kova 宿主；模型服务与目录由宿主管理，下方可为新会话固定默认模型。"
                    .into(),
            ),
            None,
            rows,
        )];
        page.extend(self.kova_model_services(cx));
        page
    }
}
