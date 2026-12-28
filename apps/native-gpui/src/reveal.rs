//! 流式逐字浮现状态桩（默认不启用逐字延迟，直接全亮渲染，避免影响流式节奏）。
use std::ops::Range;

#[derive(Clone, Debug, Default)]
pub struct WordFades;

impl WordFades {
    pub fn intersects(&self, _range: Range<usize>) -> bool {
        false
    }
    pub fn opacity(&self, _word: usize) -> f32 {
        1.0
    }
}
