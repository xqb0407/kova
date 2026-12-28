//! Native Mermaid previews with a bounded cache shared across virtualized rows.
use super::*;
fn mermaid_btn(id: &str, _icon: &str, _label: &str) -> gpui::Stateful<gpui::Div> {
    div().id(gpui::SharedString::from(id.to_string())).w(gpui::px(24.)).h(gpui::px(24.)).flex().items_center().justify_center().cursor_pointer()
}
use gpui::{ClipboardItem, Context, IntoElement, RenderImage, RenderOnce, Subscription, Task};
use mermaid_rs_renderer::{LayoutConfig, Theme, compute_layout, parse_mermaid_strict, render_svg};
use std::{collections::VecDeque, time::Duration};
#[path = "mermaid_curves.rs"]
mod curves;
use curves::flowchart_curves;
#[path = "mermaid_input.rs"]
mod input;
#[path = "mermaid_media.rs"]
mod media;
#[path = "mermaid_sequence.rs"]
mod sequence;

const SOURCE_HEIGHT: f32 = 320.;
const LOADING_HEIGHT: f32 = 128.;
const MAX_PREVIEW_HEIGHT: f32 = 640.;
const PREVIEW_PADDING: f32 = 16.;
const CACHE_BYTES: usize = 32 * 1024 * 1024;
const CACHE_ITEMS: usize = 32;
const MAX_SOURCE_BYTES: usize = 32 * 1024;
const MAX_SOURCE_LINES: usize = 512;
const MAX_GRAPH_ITEMS: usize = 256;
const MAX_IMAGE_SIDE: f32 = 2048.;

type PreviewResult = Result<Arc<RenderImage>, String>;
type PreviewKey = (SharedString, bool);

#[derive(Default)]
struct DiagramCache {
    entries: VecDeque<(PreviewKey, PreviewResult, usize)>,
    generation: u64,
}
impl gpui::Global for DiagramCache {}

pub fn generation(cx: &App) -> u64 {
    cx.try_global::<DiagramCache>()
        .map_or(0, |cache| cache.generation)
}

fn cached(key: &PreviewKey, cx: &mut App) -> Option<PreviewResult> {
    let cache = cx.default_global::<DiagramCache>();
    let ix = cache.entries.iter().position(|entry| &entry.0 == key)?;
    let entry = cache.entries.remove(ix).unwrap();
    let result = entry.1.clone();
    cache.entries.push_back(entry);
    Some(result)
}

fn remember(key: PreviewKey, result: PreviewResult, cx: &mut App) {
    let bytes = key.0.len()
        + result.as_ref().map_or(0, |image| {
            let size = image.size(0);
            size.width.0 as usize * size.height.0 as usize * 4
        });
    let cache = cx.default_global::<DiagramCache>();
    cache.generation = cache.generation.wrapping_add(1);
    if bytes > CACHE_BYTES {
        return;
    }
    let mut evicted = Vec::new();
    if let Some(ix) = cache.entries.iter().position(|entry| entry.0 == key)
        && let Some((_, Ok(image), _)) = cache.entries.remove(ix)
    {
        evicted.push(image);
    }
    cache.entries.push_back((key, result, bytes));
    while cache.entries.len() > CACHE_ITEMS
        || cache.entries.iter().map(|entry| entry.2).sum::<usize>() > CACHE_BYTES
    {
        if let Some((_, Ok(image), _)) = cache.entries.pop_front() {
            evicted.push(image);
        }
    }
    for image in evicted {
        cx.drop_image(image, None);
        // Other panes may still be painting the same image; redraw them so
        // they upload it again instead of referring to an evicted sprite.
        cx.refresh_windows();
    }
}

#[derive(IntoElement)]
pub(super) struct Diagram {
    pub id: SharedString,
    pub fence: Arc<Fence>,
    pub selection: Option<TextSelection>,
}

#[derive(Default)]
struct Preview {
    key: Option<PreviewKey>,
    result: Option<PreviewResult>,
    source: bool,
    copied: bool,
    copy_reset: Option<Task<()>>,
    task: Option<Task<()>>,
    _release: Option<Subscription>,
}

impl Preview {
    fn copy(&mut self, code: &str, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(
            code.strip_suffix("\r\n")
                .or_else(|| code.strip_suffix('\n'))
                .unwrap_or(code)
                .to_owned(),
        ));
        self.copied = true;
        cx.notify();
        self.copy_reset = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(1500))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.copied = false;
                this.copy_reset = None;
                cx.notify();
            });
        }));
    }

    fn clear_image(&mut self, cx: &mut App) {
        if let Some(Ok(image)) = self.result.take() {
            let retained = cx.try_global::<DiagramCache>().is_some_and(|cache| {
                cache
                    .entries
                    .iter()
                    .any(|entry| matches!(&entry.1, Ok(cached) if cached.id == image.id))
            });
            if !retained {
                cx.drop_image(image, None);
                cx.refresh_windows();
            }
        }
    }

    fn prepare(&mut self, source: SharedString, dark: bool, cx: &mut Context<Self>) {
        if self.key.as_ref() == Some(&(source.clone(), dark)) {
            return;
        }
        self.task = None;
        self.copied = false;
        self.copy_reset = None;
        self.clear_image(cx);
        let key = (source.clone(), dark);
        self.key = Some(key.clone());
        if self._release.is_none() {
            self._release = Some(cx.on_release(|this, cx| this.clear_image(cx)));
        }
        if let Some(result) = cached(&key, cx) {
            self.result = Some(result);
            return;
        }
        let renderer = cx.svg_renderer();
        let executor = cx.background_executor().clone();
        self.task = Some(cx.spawn(async move |this, cx| {
            // Dropping this task on the next source edit cancels the debounce.
            // Completed work belongs only to this revision and theme.
            executor.timer(Duration::from_millis(150)).await;
            let result = executor
                .spawn(async move { rasterize(&source, dark, &renderer) })
                .await;
            let _ = this.update(cx, |this, cx| {
                remember(key, result.clone(), cx);
                this.result = Some(result);
                this.task = None;
                cx.notify();
            });
        }));
    }
}

fn diagram_svg(source: &str, dark: bool) -> Result<(String, f32, f32), String> {
    if source.len() > MAX_SOURCE_BYTES || source.lines().count() > MAX_SOURCE_LINES {
        return Err("Diagram is too large to preview. You can still copy its source.".into());
    }
    input::expansion_budget(source)?;
    let mut parsed = parse_mermaid_strict(source).map_err(|error| error.to_string())?;
    input::validate_styles(&parsed.graph)?;
    if parsed.graph.nodes.len() + parsed.graph.edges.len() > MAX_GRAPH_ITEMS {
        return Err("Diagram has too many nodes or connections to preview.".into());
    }
    if parsed.graph.kind == mermaid_rs_renderer::ir::DiagramKind::Sequence {
        for node in parsed.graph.nodes.values_mut() {
            node.label = sequence::wrap_participant(&node.label);
        }
    }
    let mut theme = if dark { Theme::dark() } else { Theme::modern() };
    theme.background = "transparent".into();
    theme.font_family = format!("{}, monospace", crate::fonts::mono());
    let config = LayoutConfig::default();
    let layout = compute_layout(&parsed.graph, &theme, &config);
    if let mermaid_rs_renderer::layout::DiagramData::Error(error) = &layout.diagram {
        return Err(error.message.clone());
    }
    let dimensions = mermaid_rs_renderer::measure_svg_dimensions(&layout, &config, None);
    let width = dimensions.width;
    let height = dimensions.height;
    if !width.is_finite() || !height.is_finite() || width <= 0. || height <= 0. {
        return Err("Diagram has invalid dimensions.".into());
    }
    let mut svg = render_svg(&layout, &theme, &config);
    if layout.kind == mermaid_rs_renderer::ir::DiagramKind::Flowchart {
        flowchart_curves(&mut svg, &layout);
    }
    Ok((svg, width, height))
}

fn rasterize(
    source: &str,
    dark: bool,
    renderer: &gpui::SvgRenderer,
) -> Result<Arc<RenderImage>, String> {
    let (svg, width, height) = diagram_svg(source, dark)?;
    let scale = (MAX_IMAGE_SIDE / width.max(height)).min(2.);
    let svg = renderer
        .parse_svg(svg.as_bytes())
        .map_err(|error| error.to_string())?;
    renderer
        .render_parsed(
            &svg,
            gpui::SvgSize::ExactSize(gpui::size(
                gpui::DevicePixels((width * scale).ceil().clamp(1., MAX_IMAGE_SIDE) as i32),
                gpui::DevicePixels((height * scale).ceil().clamp(1., MAX_IMAGE_SIDE) as i32),
            )),
        )
        .map_err(|error| error.to_string())
}

fn source_preview(fence: &Arc<Fence>) -> Arc<Fence> {
    let mut end = fence.code.len().min(MAX_SOURCE_BYTES);
    if let Some(line) = fence.lines.get(MAX_SOURCE_LINES) {
        end = end.min(line.start);
    }
    while !fence.code.is_char_boundary(end) {
        end -= 1;
    }
    if end == fence.code.len() {
        fence.clone()
    } else {
        Arc::new(Fence::new("mermaid", &fence.code[..end]))
    }
}

impl RenderOnce for Diagram {
    fn render(self, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let state = window.use_keyed_state(
            SharedString::from(format!("{}-mermaid-state", self.id)),
            cx,
            |_, _| Preview::default(),
        );
        state.update(cx, |state, cx| {
            state.prepare(self.fence.code.clone(), !is_light(), cx)
        });
        let preview = state.read(cx);
        let is_copied = preview.copied;
        let has_diagram = matches!(preview.result, Some(Ok(_)));
        let show_source = preview.source || matches!(preview.result, Some(Err(_)));
        let ratio = preview
            .result
            .as_ref()
            .and_then(|result| result.as_ref().ok())
            .map(|image| {
                let size = image.size(0);
                size.width.0 as f32 / size.height.0 as f32
            });
        let mut status = match &preview.result {
            None => Some("Rendering diagram…".to_owned()),
            Some(Err(error)) => Some(format!("Unable to preview Mermaid: {error}")),
            Some(Ok(_)) => None,
        };
        let media = if show_source {
            let fence = source_preview(&self.fence);
            if !Arc::ptr_eq(&fence, &self.fence) {
                status =
                    Some("Source preview is truncated. Copy includes the complete source.".into());
            }
            div()
                .id("mermaid-source")
                .debug_selector(|| "mermaid-source".into())
                .size_full()
                .overflow_scroll()
                .py_2()
                .child(code_lines_selected(
                    &fence,
                    0..fence.lines.len(),
                    None,
                    "",
                    false,
                    self.selection,
                ))
                .into_any_element()
        } else if let Some(Ok(image)) = &preview.result {
            gpui::img(image.clone())
                .absolute()
                .inset_0()
                .debug_selector(|| "mermaid-image".into())
                .role(Role::Image)
                .aria_label(format!("Mermaid diagram\n{}", self.fence.code))
                .size_full()
                .object_fit(gpui::ObjectFit::Contain)
                .into_any_element()
        } else {
            div()
                .debug_selector(|| "mermaid-loading".into())
                .into_any_element()
        };
        let copied = self.fence.code.clone();
        let copy_state = state.clone();
        div()
            .id(self.id)
            .w_full()
            .min_w_0()
            .rounded(px(10.))
            .overflow_hidden()
            .border_1()
            .border_color(content(0.1))
            .bg(content(0.06))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px(px(10.))
                    .min_h(px(36.))
                    .text_size(px(12.))
                    .text_color(content(0.65))
                    .child(crate::file_icon_small("code.mermaid", 16.))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .child(self.fence.label.clone()),
                    )
                    .when(has_diagram, |d| {
                        d.child(
                            div()
                                .id("mermaid-toggle")
                                .debug_selector(|| "mermaid-toggle".into())
                                .role(Role::Button)
                                .aria_label(if show_source {
                                    "Show diagram"
                                } else {
                                    "Show source"
                                })
                                .cursor_pointer()
                                .hover(|s| s.text_color(content(1.)))
                                .child(if show_source { "Diagram" } else { "Source" })
                                .on_click(move |_, _, cx| {
                                    state.update(cx, |state, cx| {
                                        state.source = !state.source;
                                        cx.notify();
                                    });
                                    cx.stop_propagation();
                                }),
                        )
                    })
                    .child(
                        mermaid_btn(
                            "mermaid-copy",
                            if is_copied { "Copied" } else { "Copy code" },
                            if is_copied { "check" } else { "copy" },
                        )
                        .debug_selector(|| "mermaid-copy".into())
                        .on_click(move |_, _, cx| {
                            copy_state.update(cx, |state, cx| state.copy(&copied, cx));
                            cx.stop_propagation();
                        }),
                    ),
            )
            .child(
                div()
                    .w_full()
                    .debug_selector(|| "mermaid-panel".into())
                    .when(ratio.is_some(), |d| d.py(px(PREVIEW_PADDING)))
                    .when(ratio.is_none(), |d| {
                        d.h(px(if show_source {
                            SOURCE_HEIGHT
                        } else {
                            LOADING_HEIGHT
                        }))
                    })
                    .flex()
                    .flex_col()
                    .border_t_1()
                    .border_color(content(0.1))
                    .when_some(status, |d, status| {
                        d.child(
                            div()
                                .px_3()
                                .py_1()
                                .flex_shrink_0()
                                .truncate()
                                .text_size(px(12.))
                                .text_color(content(0.5))
                                .child(status),
                        )
                    })
                    .child(if let Some(ratio) = ratio {
                        media::FittedMedia::new(
                            media,
                            ratio,
                            MAX_PREVIEW_HEIGHT - 2. * PREVIEW_PADDING,
                        )
                        .into_any_element()
                    } else {
                        div()
                            .relative()
                            .flex_1()
                            .min_h_0()
                            .min_w_0()
                            .overflow_hidden()
                            .child(media)
                            .into_any_element()
                    }),
            )
    }
}

