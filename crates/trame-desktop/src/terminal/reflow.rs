#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::ops::RangeInclusive;

use alacritty_terminal::{
    event::EventListener,
    grid::{Dimensions, Grid, GridCell},
    index::{Column, Line},
    term::{
        Term, TermMode,
        cell::{Cell, Flags},
    },
    vte::ansi::Color,
};

use super::GridSize;

/// Resizes like xterm.js: the cursor row is cut, not reflowed, and a shrink fills empty rows first.
pub(super) fn resize<T: EventListener>(model: &mut Term<T>, size: GridSize) {
    let cols = usize::from(size.cols);
    let rows = usize::from(size.rows);
    let old_cols = model.columns();
    // the hidden primary grid is out of reach: alacritty's own reflow
    if model.mode().contains(TermMode::ALT_SCREEN) || old_cols == cols {
        model.resize(size);
        return;
    }
    if model.screen_lines() != rows {
        model.resize(GridSize {
            cols: old_cols as u16,
            rows: size.rows,
        });
    }
    let grid = model.grid_mut();
    let group = cursor_group(grid, old_cols);
    let history = grid.history_size();
    let cursor = grid.cursor.point.line.0 as usize;
    if cols < old_cols {
        cut_rows(grid, &group, old_cols, cols);
        grid.cursor.point.column = grid.cursor.point.column.min(Column(cols - 1));
        grid.cursor.input_needs_wrap = false;
        model.resize(size);
        let grid = model.grid_mut();
        if history == 0 {
            // xterm.js moves the cursor down over the bottom rows before scrolling
            let pops = grid.history_size().min(rows - 1 - cursor);
            if pops > 0 {
                grid.resize::<Color>(false, rows + pops, cols);
                grid.resize::<Color>(false, rows, cols);
                grid.cursor.point.line = Line((cursor + pops) as i32);
            }
        }
    } else {
        let cursor_line = grid.cursor.point.line.0;
        let wrapped: Vec<i32> = group
            .filter_map(|line| {
                let cell = &mut grid[Line(line)][Column(old_cols - 1)];
                cell.flags.contains(Flags::WRAPLINE).then(|| {
                    cell.flags.remove(Flags::WRAPLINE);
                    line - cursor_line
                })
            })
            .collect();
        let merged = merged_rows(grid, old_cols, cols);
        model.resize(size);
        let grid = model.grid_mut();
        // xterm.js moves the cursor up for every merged row history can't make up for
        let cursor_line = cursor.saturating_sub(merged.saturating_sub(history)) as i32;
        grid.cursor.point.line = Line(cursor_line);
        for offset in wrapped {
            grid[Line(cursor_line + offset)][Column(cols - 1)]
                .flags
                .insert(Flags::WRAPLINE);
        }
    }
}

/// The cursor row and its soft-wrapped neighbours, left for the program to redraw.
fn cursor_group(grid: &Grid<Cell>, cols: usize) -> RangeInclusive<i32> {
    let wraps = |line: Line| grid[line][Column(cols - 1)].flags.contains(Flags::WRAPLINE);
    let top = Line(-(grid.history_size() as i32));
    let bottom = Line(grid.screen_lines() as i32 - 1);
    let mut start = grid.cursor.point.line;
    while start > top && wraps(start - 1) {
        start -= 1;
    }
    let mut end = grid.cursor.point.line;
    while end < bottom && wraps(end) {
        end += 1;
    }
    start.0..=end.0
}

/// How many rows widening to `cols` saves by joining soft-wrapped rows.
fn merged_rows(grid: &Grid<Cell>, old_cols: usize, cols: usize) -> usize {
    let last = Column(old_cols - 1);
    let bottom = grid.screen_lines() as i32 - 1;
    let (mut merged, mut rows, mut cells) = (0, 0, 0);
    for line in -(grid.history_size() as i32)..=bottom {
        let row = &grid[Line(line)];
        rows += 1;
        if line < bottom && row[last].flags.contains(Flags::WRAPLINE) {
            cells +=
                old_cols - usize::from(row[last].flags.contains(Flags::LEADING_WIDE_CHAR_SPACER));
            continue;
        }
        cells += (0..old_cols)
            .rposition(|col| !row[Column(col)].is_empty())
            .map_or(0, |col| col + 1);
        merged += rows - cells.div_ceil(cols).max(1);
        (rows, cells) = (0, 0);
    }
    merged
}

/// Truncates rows to `cols`, keeping their soft-wrap flag, so the reflow leaves them be.
fn cut_rows(grid: &mut Grid<Cell>, lines: &RangeInclusive<i32>, old_cols: usize, cols: usize) {
    for line in lines.clone() {
        let row = &mut grid[Line(line)];
        let wrapped = row[Column(old_cols - 1)].flags.contains(Flags::WRAPLINE);
        for col in cols..old_cols {
            row[Column(col)] = Cell::default();
        }
        let last = &mut row[Column(cols - 1)];
        if last.flags.contains(Flags::WIDE_CHAR) {
            *last = Cell::default();
        }
        if wrapped {
            last.flags.insert(Flags::WRAPLINE);
        }
    }
}

#[cfg(test)]
mod tests {
    use alacritty_terminal::{
        grid::Dimensions,
        index::{Column, Line},
        term::{Term, cell::Flags},
        vte::ansi::Processor,
    };

    use crate::terminal::{Events, GridSize, new_grid};

    /// Scrollback (`H`) and screen (`S`) rows, `~` on soft-wrapped ones, and the cursor.
    fn dump(model: &Term<Events>) -> (Vec<String>, (usize, i32)) {
        let grid = model.grid();
        let history = grid.history_size() as i32;
        let cols = grid.columns();
        let rows = (-history..grid.screen_lines() as i32)
            .map(|line| {
                let wrapped = line > -history
                    && grid[Line(line - 1)][Column(cols - 1)]
                        .flags
                        .contains(Flags::WRAPLINE);
                let text: String = (0..cols).map(|c| grid[Line(line)][Column(c)].c).collect();
                let kind = if line < 0 { 'H' } else { 'S' };
                format!(
                    "{kind}{}{}",
                    if wrapped { '~' } else { ' ' },
                    text.trim_end()
                )
            })
            .collect();
        let cursor = grid.cursor.point;
        (rows, (cursor.column.0, cursor.line.0))
    }

    type Step = ((u16, u16), &'static [&'static str], (usize, i32));

    // expectations recorded from xterm.js 6.0 (scrollback 10000) fed the same bytes
    #[test]
    fn resizes_like_xterm_js() {
        let cases: &[(&str, &[u8], &[Step])] = &[
            (
                "wrapped first row stays on screen, then unwraps",
                b"abcdefghijklmno\r\n$ ",
                &[
                    (
                        (6, 5),
                        &["S abcdef", "S~ghijkl", "S~mno", "S $", "S "],
                        (2, 3),
                    ),
                    (
                        (10, 5),
                        &["S abcdefghij", "S~klmno", "S $", "S ", "S "],
                        (2, 2),
                    ),
                ],
            ),
            (
                "cursor on the last row scrolls into history",
                b"abcdefghijklmno\r\n1\r\n2\r\n$ ",
                &[
                    (
                        (6, 5),
                        &["H abcdef", "S~ghijkl", "S~mno", "S 1", "S 2", "S $"],
                        (2, 4),
                    ),
                    (
                        (10, 5),
                        &["S abcdefghij", "S~klmno", "S 1", "S 2", "S $"],
                        (2, 4),
                    ),
                ],
            ),
            (
                "rows below the cursor are used before history",
                b"abcdefghijklmnopqrstu\r\n$ ",
                &[
                    (
                        (4, 5),
                        &[
                            "H abcd", "H~efgh", "S~ijkl", "S~mnop", "S~qrst", "S~u", "S $",
                        ],
                        (2, 4),
                    ),
                    (
                        (10, 5),
                        &["S abcdefghij", "S~klmnopqrst", "S~u", "S $", "S "],
                        (2, 3),
                    ),
                ],
            ),
            (
                "the cursor's wrapped line is cut, not reflowed",
                b"x\r\n$ abcdefghijkl",
                &[
                    ((6, 5), &["S x", "S $ abcd", "S~ijkl", "S ", "S "], (4, 2)),
                    ((10, 5), &["S x", "S $ abcd", "S~ijkl", "S ", "S "], (4, 2)),
                ],
            ),
            (
                "a wrap below the cursor still moves it down",
                b"$ \r\n\r\nabcdefghijklmno\x1b[1;3H",
                &[
                    (
                        (6, 5),
                        &["S $", "S ", "S abcdef", "S~ghijkl", "S~mno"],
                        (2, 1),
                    ),
                    (
                        (10, 5),
                        &["S $", "S ", "S abcdefghij", "S~klmno", "S "],
                        (2, 0),
                    ),
                ],
            ),
            (
                "rows and columns at once",
                b"abcdefghijklmno\r\n$ ",
                &[
                    ((6, 3), &["H abcdef", "S~ghijkl", "S~mno", "S $"], (2, 2)),
                    (
                        (10, 5),
                        &["S abcdefghij", "S~klmno", "S $", "S ", "S "],
                        (2, 2),
                    ),
                ],
            ),
        ];
        for (name, input, steps) in cases {
            let mut model = new_grid(GridSize { cols: 10, rows: 5 }, Events::default());
            let mut parser: Processor = Processor::new();
            parser.advance(&mut model, input);
            for &((cols, rows), screen, cursor) in *steps {
                super::resize(&mut model, GridSize { cols, rows });
                let expected = (
                    screen
                        .iter()
                        .map(std::string::ToString::to_string)
                        .collect(),
                    cursor,
                );
                assert_eq!(dump(&model), expected, "{name} at {cols}x{rows}");
            }
        }
    }
}
