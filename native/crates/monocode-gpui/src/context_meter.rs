use gpui::{Bounds, PathBuilder, canvas, div, fill, point, prelude::*, px, rgb, size};

fn ring_with(
    ratio: f32,
    side: f32,
    radius: f32,
    stroke: f32,
    normal: u32,
    warn: u32,
    danger: u32,
    warn_at: f32,
    danger_at: f32,
) -> impl IntoElement {
    let color: gpui::Hsla = if ratio >= danger_at {
        rgb(danger).into()
    } else if ratio >= warn_at {
        rgb(warn).into()
    } else {
        rgb(normal).into()
    };
    div().size(px(side)).child(
        canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                let center = bounds.center();
                for (amount, alpha) in [(1., 0.25), (ratio, 1.)] {
                    if amount <= 0. {
                        continue;
                    }
                    let mut path = PathBuilder::stroke(px(stroke));
                    let steps = (amount * 100.).ceil() as usize;
                    for step in 0..=steps {
                        let angle = (step as f32 / steps as f32 * amount) * std::f32::consts::TAU
                            - std::f32::consts::FRAC_PI_2;
                        let p = center
                            + point(px(radius * angle.cos()), px(radius * angle.sin()));
                        if step == 0 {
                            path.move_to(p);
                        } else {
                            path.line_to(p);
                        }
                    }
                    let mut stroke_color: gpui::Hsla = color;
                    stroke_color.a *= alpha;
                    if amount == 1. {
                        path.close();
                    }
                    if let Ok(path) = path.build() {
                        window.paint_path(path, stroke_color);
                    }
                    if alpha == 1. && amount < 1. {
                        for angle in [
                            -std::f32::consts::FRAC_PI_2,
                            amount * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2,
                        ] {
                            let r = stroke * 0.5;
                            let p = center
                                + point(px(radius * angle.cos() - r), px(radius * angle.sin() - r));
                            window.paint_quad(
                                fill(Bounds::new(p, size(px(stroke), px(stroke))), stroke_color)
                                    .corner_radii(px(r)),
                            );
                        }
                    }
                }
            },
        )
        .size_full(),
    )
}

/// ContextMeter.tsx: 14px, 2px stroke, 25% track, clockwise from twelve.
pub(crate) fn ring(ratio: f32) -> impl IntoElement {
    ring_with(
        ratio,
        14.,
        6.,
        2.,
        0x737373,
        0xfbbf24,
        0xf87171,
        0.75,
        0.9,
    )
}

/// Electron `ContextButton` 的 18px 占用环（sky → amber → red）。
pub(crate) fn ring_18(ratio: f32) -> impl IntoElement {
    ring_with(ratio, 18., 7., 2.5, 0x0ea5e9, 0xf59e0b, 0xef4444, 0.7, 0.9)
}
