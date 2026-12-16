#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use alacritty_terminal::{
    grid::{Dimensions, Scroll},
    index::{Column, Point, Side},
    selection::{Selection, SelectionType},
    term::{Term, TermMode, cell::Flags},
};
use gpui::{App, Context, Modifiers, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent};
use url::Url;

use super::Terminal;

// `image`: an image path the shell printed, not a URL
#[derive(Clone, PartialEq, Eq)]
struct Link {
    url: String,
    first: Point,
    last: Point,
    image: bool,
}

#[derive(Default)]
pub(super) struct MouseState {
    hovered: Option<Link>,
    hover_point: Option<Point>,
    // the link the UI was last told about, and where the mouse is in the window
    told: Option<Link>,
    position: (f32, f32),
    selection_origin: Option<(Point, Side)>,
    pub(super) selection_end: Option<super::SelectionEnd>,
    pressed_link: Option<Link>,
    // a link clicked while a program has the mouse: not reported, opened on release
    claimed_link: Option<Link>,
    dragging: bool,
    reported: Option<MouseButton>,
    last_report: Option<Point>,
    scroll_lines: f32,
}

impl MouseState {
    pub(super) fn clear_hover(&mut self) {
        self.hovered = None;
        self.hover_point = None;
    }

    pub(super) fn has_link(&self) -> bool {
        self.hovered.is_some()
    }

    pub(super) fn highlights(&self, p: Point, uri: Option<&str>) -> bool {
        self.hovered.as_ref().is_some_and(|link| {
            if let Some(uri) = uri {
                uri == link.url
            } else {
                link.first <= p && p <= link.last
            }
        })
    }
}

impl Terminal {
    pub(super) fn mouse_down(
        &mut self,
        event: &MouseDownEvent,
        point: Point,
        side: Side,
        cx: &mut Context<Self>,
    ) {
        if self.report_mouse(event.modifiers) {
            if self.click_links
                && event.button == MouseButton::Left
                && event.click_count == 1
                && let Some(link) = link_at(&self.model, point)
            {
                self.mouse.claimed_link = Some(link);
                return;
            }
            if let Some(button) = button_code(event.button) {
                self.send_mouse(point, button, false, event.modifiers);
                self.mouse.reported = Some(event.button);
                self.mouse.last_report = Some(point);
            }
            return;
        }
        // a right click copies the selection, as the bubble's Copy does
        if event.button == MouseButton::Right {
            self.act_on_selection(false, cx);
            return;
        }
        if event.button != MouseButton::Left {
            return;
        }
        self.report_selection(None, cx);
        let kind = match event.click_count {
            0 | 1 if event.modifiers.alt => SelectionType::Block,
            0 | 1 => SelectionType::Simple,
            2 => SelectionType::Semantic,
            _ => SelectionType::Lines,
        };
        self.mouse.pressed_link = (event.click_count == 1)
            .then(|| link_at(&self.model, point))
            .flatten();
        self.mouse.selection_origin = Some((point, side));
        self.mouse.dragging = false;
        if event.modifiers.shift
            && let Some(selection) = self.model.selection.as_mut()
        {
            selection.update(point, side);
            self.mouse.pressed_link = None;
        } else {
            self.model.selection = Some(Selection::new(kind, point, side));
        }
        cx.notify();
    }

    pub(super) fn mouse_up(
        &mut self,
        event: &MouseUpEvent,
        point: Point,
        local: gpui::Point<gpui::Pixels>,
        hovered: bool,
        cx: &mut Context<Self>,
    ) {
        if event.button == MouseButton::Left
            && let Some(claimed) = self.mouse.claimed_link.take()
        {
            if hovered && link_at(&self.model, point).is_some_and(|l| l.url == claimed.url) {
                self.open_link(claimed, cx);
            }
            return;
        }
        if self.mouse.reported == Some(event.button) {
            self.mouse.reported = None;
            if let Some(button) = button_code(event.button) {
                self.send_mouse(point, button, true, event.modifiers);
            }
            return;
        }
        if event.button != MouseButton::Left || self.mouse.selection_origin.take().is_none() {
            return;
        }
        let pressed = self.mouse.pressed_link.take();
        if hovered
            && !self.mouse.dragging
            && let Some(pressed) = pressed
            && link_at(&self.model, point).is_some_and(|released| released.url == pressed.url)
        {
            self.model.selection = None;
            self.open_link(pressed, cx);
        }
        self.mouse.dragging = false;
        if self
            .model
            .selection_to_string()
            .is_some_and(|t| !t.is_empty())
        {
            let paste = self.model.mode().contains(TermMode::BRACKETED_PASTE);
            let (x, y) = (f32::from(local.x), f32::from(local.y));
            self.report_selection(Some(super::SelectionEnd { x, y, paste }), cx);
        }
    }

    pub(super) fn mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        point: Point,
        side: Side,
        hovered: bool,
        cx: &mut Context<Self>,
    ) {
        if self.report_mouse(event.modifiers) {
            let mode = *self.model.mode();
            let pressed = self.mouse.reported.and_then(button_code);
            let tracking = mode.contains(TermMode::MOUSE_MOTION)
                || (mode.contains(TermMode::MOUSE_DRAG) && pressed.is_some());
            if tracking && (hovered || pressed.is_some()) && self.mouse.last_report != Some(point) {
                self.send_mouse(point, pressed.unwrap_or(3) + 32, false, event.modifiers);
                self.mouse.last_report = Some(point);
            }
        }
        if let Some(origin) = self.mouse.selection_origin
            && let Some(selection) = self.model.selection.as_mut()
            && event.dragging()
        {
            self.mouse.dragging |= origin != (point, side);
            if self.mouse.dragging {
                selection.update(point, side);
                cx.notify();
            }
        }
        // a program that takes the mouse (Claude Code fullscreen) still gets its links' cards; clicks stay its own
        let hover_point = (hovered && !self.mouse.dragging).then_some(point);
        if self.mouse.hover_point != hover_point {
            self.mouse.hover_point = hover_point;
            let link = hover_point.and_then(|point| link_at(&self.model, point));
            if self.mouse.hovered != link {
                self.mouse.hovered = link;
                self.mouse.position = (event.position.x.into(), event.position.y.into());
                cx.notify();
            }
        }
        self.sync_hover(cx);
    }

    /// The link under the mouse again, after the screen changed under it.
    pub(super) fn refresh_hover(&mut self, cx: &mut Context<Self>) {
        let link = self
            .mouse
            .hover_point
            .and_then(|point| link_at(&self.model, point));
        if self.mouse.hovered != link {
            self.mouse.hovered = link;
            cx.notify();
        }
        self.sync_hover(cx);
    }

    /// Tells the UI the link the mouse is over now (for its preview card), when that changed.
    pub(super) fn sync_hover(&mut self, cx: &mut Context<Self>) {
        if self.mouse.told == self.mouse.hovered {
            return;
        }
        self.mouse.told = self.mouse.hovered.clone();
        let (x, y) = self.mouse.position;
        let hover = self.mouse.hovered.as_ref().map(|link| super::LinkHover {
            url: link.url.clone(),
            image: link.image,
            x,
            y,
        });
        (self.callbacks.hover)(hover, cx);
    }

    pub(super) fn scroll(
        &mut self,
        delta: f32,
        point: Point,
        modifiers: Modifiers,
        cx: &mut Context<Self>,
    ) {
        self.mouse.scroll_lines += delta;
        let lines = self.mouse.scroll_lines.trunc() as i32;
        self.mouse.scroll_lines -= lines as f32;
        if lines == 0 {
            return;
        }
        let count = lines.unsigned_abs().min(128);
        if self.report_mouse(modifiers) {
            let button = if lines > 0 { 64 } else { 65 };
            for _ in 0..count {
                self.send_mouse(point, button, false, modifiers);
            }
        } else if !modifiers.shift
            && self
                .model
                .mode()
                .contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL)
        {
            let arrow = if lines > 0 { b"\x1bOA" } else { b"\x1bOB" };
            (self.callbacks.input)(arrow.repeat(count as usize));
        } else {
            self.model.scroll_display(Scroll::Delta(lines));
            self.mouse.clear_hover();
            self.sync_hover(cx);
            self.report_selection(None, cx);
            cx.notify();
        }
    }

    /// Hands `link` to the UI: a URL to open, an image path to show.
    fn open_link(&mut self, link: Link, cx: &mut Context<Self>) {
        let callbacks = self.callbacks.clone();
        cx.defer(move |app: &mut App| {
            let open = if link.image {
                &callbacks.image
            } else {
                &callbacks.link
            };
            open(link.url, app);
        });
        cx.notify();
    }

    fn report_mouse(&self, modifiers: Modifiers) -> bool {
        !modifiers.shift
            && self.model.grid().display_offset() == 0
            && self.model.mode().intersects(TermMode::MOUSE_MODE)
    }

    fn send_mouse(&self, point: Point, button: u8, release: bool, modifiers: Modifiers) {
        if point.line.0 < 0 {
            return;
        }
        let modifiers = u8::from(modifiers.shift) * 4
            + u8::from(modifiers.alt) * 8
            + u8::from(modifiers.control) * 16;
        let column = point.column.0 + 1;
        let row = point.line.0 as usize + 1;
        let mode = *self.model.mode();
        let bytes = if mode.contains(TermMode::SGR_MOUSE) {
            let suffix = if release { 'm' } else { 'M' };
            format!("\x1b[<{};{column};{row}{suffix}", button + modifiers).into_bytes()
        } else {
            let mut bytes = vec![
                0x1b,
                b'[',
                b'M',
                if release { 3 } else { button } + modifiers + 32,
            ];
            if mode.contains(TermMode::UTF8_MOUSE) {
                if column > 2015 || row > 2015 {
                    return;
                }
                for coordinate in [column, row] {
                    let mut buffer = [0; 4];
                    let encoded =
                        char::from_u32(coordinate as u32 + 32).expect("valid mouse coordinate");
                    bytes.extend_from_slice(encoded.encode_utf8(&mut buffer).as_bytes());
                }
            } else {
                if column > 223 || row > 223 {
                    return;
                }
                bytes.extend_from_slice(&[column as u8 + 32, row as u8 + 32]);
            }
            bytes
        };
        (self.callbacks.input)(bytes);
    }
}

fn button_code(button: MouseButton) -> Option<u8> {
    match button {
        MouseButton::Left => Some(0),
        MouseButton::Middle => Some(1),
        MouseButton::Right => Some(2),
        MouseButton::Navigate(_) => None,
    }
}

fn link_at<T>(model: &Term<T>, mut point: Point) -> Option<Link> {
    let grid = model.grid();
    if grid[point].flags.contains(Flags::WIDE_CHAR_SPACER) {
        point.column.0 = point.column.0.saturating_sub(1);
    }
    if let Some(link) = grid[point].hyperlink() {
        return allowed_url(link.uri()).then(|| Link {
            url: link.uri().to_owned(),
            first: point,
            last: point,
            image: false,
        });
    }
    url_at(model, point).or_else(|| image_at(model, point))
}

fn url_at<T>(model: &Term<T>, point: Point) -> Option<Link> {
    let grid = model.grid();
    let last_col = grid.columns() - 1;
    let previous = |p: Point| {
        if p.column.0 > 0 {
            Some(Point::new(p.line, p.column - 1))
        } else {
            let previous = Point::new(p.line - 1, Column(last_col));
            (previous.line >= grid.topmost_line() && grid[previous].flags.contains(Flags::WRAPLINE))
                .then_some(previous)
        }
    };
    let next = |p: Point| {
        if p.column.0 < last_col {
            Some(Point::new(p.line, p.column + 1))
        } else {
            (p.line < grid.bottommost_line() && grid[p].flags.contains(Flags::WRAPLINE))
                .then(|| Point::new(p.line + 1, Column(0)))
        }
    };
    let delimiter = |p: Point| {
        let cell = &grid[p];
        !cell
            .flags
            .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            && (cell.c.is_whitespace() || "\"'<>`|\\".contains(cell.c))
    };
    if delimiter(point) {
        return None;
    }
    let mut first = point;
    for _ in 0..2048 {
        let Some(p) = previous(first).filter(|p| !delimiter(*p)) else {
            break;
        };
        first = p;
    }
    let mut token = String::new();
    let mut characters = Vec::new();
    let mut cursor = first;
    for _ in 0..4096 {
        if delimiter(cursor) {
            break;
        }
        let cell = &grid[cursor];
        if !cell
            .flags
            .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
        {
            characters.push((token.len(), cursor));
            token.push(cell.c);
            if let Some(extra) = cell.zerowidth() {
                token.extend(extra);
            }
        }
        let Some(p) = next(cursor) else { break };
        cursor = p;
    }
    let lower = token.to_ascii_lowercase();
    let prefix = ["https://", "http://", "file://", "trame://"]
        .into_iter()
        .filter_map(|scheme| lower.find(scheme))
        .min()?;
    let url = token[prefix..].trim_end_matches(['.', ',', ':', ';', '!', '?', ')', ']', '}']);
    let end = prefix + url.len();
    let first = characters.iter().find(|(index, _)| *index == prefix)?.1;
    let last = characters.iter().rev().find(|(index, _)| *index < end)?.1;
    (first <= point && point <= last && allowed_url(url)).then(|| Link {
        url: url.to_owned(),
        first,
        last,
        image: false,
    })
}

/// An image path the shell printed under `point` (`/abs/x.png`, `~/x.png`), across soft-wrapped rows.
fn image_at<T>(model: &Term<T>, point: Point) -> Option<Link> {
    let grid = model.grid();
    let last_col = Column(grid.columns() - 1);
    let wraps = |line| {
        grid[Point::new(line, last_col)]
            .flags
            .contains(Flags::WRAPLINE)
    };
    let mut line = point.line;
    while line > grid.topmost_line() && wraps(line - 1) {
        line -= 1;
    }
    let mut cells = Vec::new();
    loop {
        for column in 0..grid.columns() {
            let p = Point::new(line, Column(column));
            if !grid[p]
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                cells.push((grid[p].c, p));
            }
        }
        if line >= grid.bottommost_line() || !wraps(line) || cells.len() > 8192 {
            break;
        }
        line += 1;
    }
    let chars: Vec<char> = cells.iter().map(|(c, _)| *c).collect();
    let at = cells.iter().position(|(_, p)| *p >= point)?;
    let (start, end) = image_paths(&chars)
        .into_iter()
        .find(|(start, end)| *start <= at && at < *end)?;
    Some(Link {
        url: chars[start..end].iter().collect(),
        first: cells[start].1,
        last: cells[end - 1].1,
        image: true,
    })
}

/// The image paths in a line, as upstream's term/image-links.ts matches them (its `file://` form opens as a URL).
fn image_paths(chars: &[char]) -> Vec<(usize, usize)> {
    const EXTENSIONS: [&str; 6] = ["png", "jpeg", "jpg", "gif", "webp", "svg"];
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let in_path = |c: char| !c.is_whitespace() && !"'\"`<>()[]".contains(c);
    let mut found = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let home = chars[i] == '~' && chars.get(i + 1) == Some(&'/');
        let free = i == 0 || !(word(chars[i - 1]) || "./~:-".contains(chars[i - 1]));
        let mut end = None;
        if (chars[i] == '/' || home) && free {
            let mut j = i + if home { 2 } else { 1 };
            while end.is_none() && j < chars.len() && in_path(chars[j]) {
                if chars[j] == '.' {
                    end = EXTENSIONS.iter().find_map(|ext| {
                        let after = j + 1 + ext.len();
                        let matches = chars.len() >= after
                            && chars[j + 1..after]
                                .iter()
                                .zip(ext.chars())
                                .all(|(c, e)| c.to_ascii_lowercase() == e);
                        let bounded = chars
                            .get(after)
                            .is_none_or(|c| !(word(*c) || *c == '.' || *c == '-'));
                        (matches && bounded).then_some(after)
                    });
                }
                j += 1;
            }
        }
        if let Some(end) = end {
            found.push((i, end));
            i = end;
        } else {
            i += 1;
        }
    }
    found
}

fn allowed_url(uri: &str) -> bool {
    Url::parse(uri).is_ok_and(|url| match url.scheme() {
        "http" | "https" => true,
        "trame" => url.has_host(),
        "file" => url.to_file_path().is_ok(),
        _ => false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::{Events, GridSize, new_grid};
    use alacritty_terminal::{index::Line, vte::ansi::Processor};

    #[test]
    fn detects_trame_links_across_soft_wrapped_rows() {
        let mut model = new_grid(GridSize { cols: 16, rows: 3 }, Events::default());
        let mut parser: Processor = Processor::new();
        parser.advance(&mut model, b"(trame://view/my%20favorite).");
        let link = link_at(&model, Point::new(Line(1), Column(5))).unwrap();
        assert_eq!(link.url, "trame://view/my%20favorite");
        assert_eq!(link.first, Point::new(Line(0), Column(1)));
        assert!(link_at(&model, Point::new(Line(0), Column(0))).is_none());
    }

    #[test]
    fn finds_image_paths_like_the_web_terminal() {
        let paths = |line: &str| {
            let chars: Vec<char> = line.chars().collect();
            image_paths(&chars)
                .into_iter()
                .map(|(s, e)| chars[s..e].iter().collect::<String>())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            paths("saved /tmp/a b/shot.PNG and (~/x.jpeg), ./rel.png"),
            ["~/x.jpeg"]
        );
        assert_eq!(paths("wrote /tmp/shot.png to disk"), ["/tmp/shot.png"]);
        assert_eq!(paths("/tmp/shot.png. /a/b.png-x /c.svg"), ["/c.svg"]);
        assert_eq!(
            paths("https://x.io/a.png a:/b.png"),
            [] as [std::string::String; 0]
        );
    }

    #[test]
    fn hovers_an_image_path_across_soft_wrapped_rows() {
        let mut model = new_grid(GridSize { cols: 12, rows: 3 }, Events::default());
        let mut parser: Processor = Processor::new();
        parser.advance(&mut model, b"see ~/pics/cat.png now");
        let link = link_at(&model, Point::new(Line(1), Column(2))).unwrap();
        assert_eq!(link.url, "~/pics/cat.png");
        assert!(link.image);
        assert_eq!(link.first, Point::new(Line(0), Column(4)));
        assert_eq!(link.last, Point::new(Line(1), Column(5)));
        assert!(link_at(&model, Point::new(Line(0), Column(1))).is_none());
    }

    #[test]
    fn prefers_the_osc_destination_and_rejects_unsupported_schemes() {
        let mut model = new_grid(GridSize { cols: 32, rows: 2 }, Events::default());
        let mut parser: Processor = Processor::new();
        parser.advance(
            &mut model,
            b"\x1b]8;;trame://board?q=test\x1b\\Board\x1b]8;;\x1b\\ file:///tmp/demo",
        );
        assert_eq!(
            link_at(&model, Point::new(Line(0), Column(1))).unwrap().url,
            "trame://board?q=test"
        );
        assert_eq!(
            link_at(&model, Point::new(Line(0), Column(10)))
                .unwrap()
                .url,
            "file:///tmp/demo"
        );
        assert!(!allowed_url("file://remote-host/tmp/demo"));
        assert!(!allowed_url("javascript:alert(1)"));
    }
}
