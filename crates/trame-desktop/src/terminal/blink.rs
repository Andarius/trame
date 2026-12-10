#![allow(
    clippy::cast_possible_truncation,
    reason = "pixel, cell and index values are small and in range"
)]
use std::time::{Duration, Instant};

use alacritty_terminal::vte::ansi::{CursorShape, CursorStyle};

// xterm.js: one phase of the caret blink.
pub(super) const PHASE: Duration = Duration::from_millis(600);

/// Caret blink phase, derived from the last restart (a keystroke or output) so repaints never drift it.
#[derive(Clone, Copy)]
pub(super) struct Blink {
    epoch: Instant,
}

impl Blink {
    pub(super) fn new(now: Instant) -> Self {
        Self { epoch: now }
    }

    pub(super) fn restart(&mut self, now: Instant) {
        self.epoch = now;
    }

    pub(super) fn visible(&self, now: Instant) -> bool {
        (now.saturating_duration_since(self.epoch).as_millis() / PHASE.as_millis())
            .is_multiple_of(2)
    }

    pub(super) fn until_change(&self, now: Instant) -> Duration {
        let elapsed = now.saturating_duration_since(self.epoch).as_millis() % PHASE.as_millis();
        Duration::from_millis((PHASE.as_millis() - elapsed) as u64)
    }
}

/// Whether the program's cursor style asks for a blinking caret in a terminal with this focus.
pub(super) fn blinks(focused: bool, style: CursorStyle) -> bool {
    focused && style.blinking && style.shape != CursorShape::Hidden
}

#[cfg(test)]
mod tests {
    use super::*;

    fn style(shape: CursorShape, blinking: bool) -> CursorStyle {
        CursorStyle { shape, blinking }
    }

    #[test]
    fn phases_alternate_every_600ms_and_restart_shows_the_caret() {
        let start = Instant::now();
        let mut blink = Blink::new(start);
        for (millis, visible) in [
            (0, true),
            (599, true),
            (600, false),
            (1199, false),
            (1200, true),
        ] {
            assert_eq!(
                blink.visible(start + Duration::from_millis(millis)),
                visible,
                "{millis}ms"
            );
        }
        assert_eq!(
            blink.until_change(start + Duration::from_millis(100)),
            Duration::from_millis(500)
        );
        let later = start + Duration::from_millis(700);
        blink.restart(later);
        assert!(blink.visible(later));
    }

    #[test]
    fn only_a_focused_blinking_visible_style_blinks() {
        for (focused, style, expected) in [
            (true, style(CursorShape::Block, true), true),
            (true, style(CursorShape::Beam, true), true),
            (true, style(CursorShape::Block, false), false),
            (false, style(CursorShape::Block, true), false),
            (true, style(CursorShape::Hidden, true), false),
        ] {
            assert_eq!(blinks(focused, style), expected);
        }
    }
}
