//! The model a new Kova conversation starts with.
//!
//! Kova Native only drives the Kova runtime (`Kind::Kova`). The model comes
//! from the project's Kova default, then Settings' Kova default, then the most
//! recent Kova model choice. Everything else (Codex/Claude/... providers and
//! their hidden lists) belongs to the retired MonoCode multi-harness client
//! and is intentionally ignored here.
use super::*;
use crate::settings::Preferences;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NewChatChoice {
    pub kind: Kind,
    pub model: Option<String>,
}

impl NewChatChoice {
    /// A caller-picked provider is always Kova in this client; the kind
    /// parameter is kept for call-site compatibility.
    pub(crate) fn explicit(prefs: &Preferences, cwd: &str, _kind: Kind) -> Self {
        Self::of(Kind::Kova, default_model(prefs, cwd))
    }
    fn of(kind: Kind, model: Option<String>) -> Self {
        Self { kind, model }
    }
}

/// The project's Kova model, else the Settings default, else the latest
/// recent Kova model.
fn default_model(prefs: &Preferences, cwd: &str) -> Option<String> {
    prefs
        .project_providers
        .get(cwd)
        .and_then(|p| p.models.get(Kind::Kova.id()))
        .or_else(|| prefs.default_models.get(Kind::Kova.id()))
        .cloned()
        .or_else(|| {
            prefs
                .recent_models
                .iter()
                .find(|choice| Kind::from_id(&choice.provider) == Kind::Kova)
                .and_then(|choice| choice.model.clone())
        })
}

pub(crate) fn resolve(prefs: &Preferences, cwd: &str) -> NewChatChoice {
    NewChatChoice::of(Kind::Kova, default_model(prefs, cwd))
}

impl Shell {
    /// The choice for a new conversation in `cwd`.
    pub(super) fn new_chat_choice(&self, cwd: &str) -> NewChatChoice {
        resolve(&self.workspace.preferences, cwd)
    }
    /// A new chat in the current project.
    pub(super) fn default_choice(&self) -> NewChatChoice {
        self.new_chat_choice(&self.workspace.project)
    }
    /// A caller-picked provider in the current project.
    pub(super) fn explicit_choice(&self, kind: Kind) -> NewChatChoice {
        NewChatChoice::explicit(&self.workspace.preferences, &self.workspace.project, kind)
    }
}
