#![allow(
    clippy::option_option,
    clippy::float_cmp,
    reason = "`Some(None)` means explicitly unset; exact compares against literal defaults"
)]
#![allow(
    clippy::cast_precision_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::collections::{BTreeMap, HashMap, HashSet};

use gpui::{
    AbsoluteLength, DefiniteLength, EdgesRefinement, IsEmpty, Length, Pixels, Refineable, Size,
    StyleRefinement, Styled, TextStyleRefinement, px, relative, rems,
};
use serde_json::Value;

mod color;
mod gradient;
mod inline;
mod tracking;
mod utility;

pub(crate) use color::ink_and_block;
pub(super) use gradient::layer as gradient_layer;
pub(super) use tracking::{Tracking, Wrap, plain_text, text};

pub(super) fn parse_color(value: &str, dark: bool) -> Option<gpui::Hsla> {
    color::parse(value, dark)?.fixed()
}

#[derive(Clone, Copy, Default)]
pub(super) struct StyleState {
    pub hovered: bool,
    pub focused: bool,
    pub focus_visible: bool,
    pub active: bool,
    pub disabled: bool,
    /// Bit 0 is the unnamed `group`; the others are `group/<name>` ids from the resolver.
    pub groups: u64,
    pub dark: bool,
}

#[derive(Clone, Copy)]
enum Variant {
    GroupHover,
    Hover,
    Focus,
    FocusVisible,
    Active,
    Disabled,
    Dark,
}

impl Variant {
    const ORDERED: [(Self, &'static str, &'static str); 7] = [
        (Self::GroupHover, "group-hover", "groupHover"),
        (Self::Hover, "hover", "hover"),
        (Self::Focus, "focus", "focus"),
        (Self::FocusVisible, "focus-visible", "focusVisible"),
        (Self::Active, "active", "active"),
        (Self::Disabled, "disabled", "disabled"),
        (Self::Dark, "dark", "dark"),
    ];

    fn bit(self) -> u8 {
        1 << self as u8
    }

    fn matches(self, state: StyleState) -> bool {
        match self {
            Self::GroupHover => state.groups & 1 != 0,
            Self::Hover => state.hovered,
            Self::Focus => state.focused,
            Self::FocusVisible => state.focused && state.focus_visible,
            Self::Active => state.active,
            Self::Disabled => state.disabled,
            Self::Dark => state.dark,
        }
    }
}

#[derive(Default)]
pub(super) struct StyleResolver {
    pub scale: Option<f32>,
    classes: HashMap<String, [Option<ClassStyles>; 2]>,
    unknown: HashSet<String>,
    groups: Groups,
}

/// Interned `group/<name>` names; the index is the group's bit in [`StyleState::groups`].
#[derive(Default)]
struct Groups(Vec<String>);

impl Groups {
    fn bit(&mut self, name: &str) -> Option<u64> {
        let index = match self.0.iter().position(|known| known == name) {
            Some(index) => index,
            None if self.0.len() < 63 => {
                self.0.push(name.to_owned());
                self.0.len() - 1
            }
            None => return None,
        };
        Some(1 << (index + 1))
    }
}

#[derive(Default)]
struct ClassStyles {
    base: Style,
    /// Keyed by variant mask and, for group hover, the group's bit.
    variants: BTreeMap<(u8, u64), Style>,
    triggers: u8,
    groups: u64,
    placeholder: Placeholder,
    thumb: Option<Style>,
}

/// An input's `placeholder:` colour and font family.
#[derive(Clone, Default, PartialEq)]
pub(super) struct Placeholder {
    pub color: Option<gpui::Hsla>,
    pub family: Option<gpui::SharedString>,
}

pub(super) struct ResolvedStyle {
    style: Style,
    triggers: u8,
    groups: u64,
}

impl StyleResolver {
    pub(super) fn resolve(
        &mut self,
        class_name: Option<&str>,
        inline: Option<&Value>,
        state: StyleState,
    ) -> ResolvedStyle {
        let name = class_name.unwrap_or_default();
        let schemes = self.classes.entry(name.to_owned()).or_default();
        let classes = schemes[usize::from(state.dark)].get_or_insert_with(|| {
            utility::compile(name, &mut self.unknown, &mut self.groups, state.dark)
        });
        let enabled = Variant::ORDERED
            .iter()
            .filter(|(variant, _, _)| variant.matches(state))
            .fold(0, |mask, (variant, _, _)| mask | variant.bit());
        let mut style = classes.base.clone();
        let mut triggers = classes.triggers;
        let group_hover = Variant::GroupHover.bit();
        for (&(needed, group), patch) in &classes.variants {
            let mask = needed & !group_hover;
            let group_ok = needed & group_hover == 0 || state.groups & group != 0;
            if enabled & mask == mask && group_ok {
                style.overlay(patch.clone());
            }
        }

        let groups = classes.groups;
        self.apply_scale(&mut style);

        if let Some(inline) = inline.and_then(Value::as_object) {
            inline::apply(&mut style, inline, state.dark);
            for (variant, _, key) in Variant::ORDERED {
                if let Some(patch) = inline.get(key).and_then(Value::as_object) {
                    triggers |= variant.bit();
                    if variant.matches(state) {
                        inline::apply(&mut style, patch, state.dark);
                    }
                }
            }
        }

        ResolvedStyle {
            style,
            triggers,
            groups,
        }
    }

    // Inline positions can come from measured host coordinates.
    fn apply_scale(&self, style: &mut Style) {
        if let Some(scale) = self.scale.filter(|scale| *scale != 1.0) {
            for value in style
                .lengths
                .values_mut()
                .chain(style.space.iter_mut().flatten())
            {
                if let CssLength::Fixed(Length::Definite(DefiniteLength::Absolute(
                    AbsoluteLength::Pixels(px),
                ))) = value
                {
                    *px *= scale;
                }
            }
            if let Some(AbsoluteLength::Pixels(px)) = &mut style.text.font_size {
                *px *= scale;
            }
            for leading in [&mut style.leading, &mut style.default_leading]
                .into_iter()
                .flatten()
            {
                if let DefiniteLength::Absolute(AbsoluteLength::Pixels(px)) = leading {
                    *px *= scale;
                }
            }
        }
    }

    /// The `[&::-webkit-slider-thumb]:` style of a class string, if it sets one.
    pub(super) fn thumb(&mut self, class_name: Option<&str>, dark: bool) -> Option<ResolvedStyle> {
        let name = class_name.unwrap_or_default();
        let schemes = self.classes.entry(name.to_owned()).or_default();
        let mut style = schemes[usize::from(dark)]
            .get_or_insert_with(|| {
                utility::compile(name, &mut self.unknown, &mut self.groups, dark)
            })
            .thumb
            .clone()?;
        self.apply_scale(&mut style);
        Some(ResolvedStyle {
            style,
            triggers: 0,
            groups: 0,
        })
    }

    /// The `placeholder:` colour and font of a class string.
    pub(super) fn placeholder(&mut self, class_name: Option<&str>, dark: bool) -> Placeholder {
        let name = class_name.unwrap_or_default();
        let schemes = self.classes.entry(name.to_owned()).or_default();
        schemes[usize::from(dark)]
            .get_or_insert_with(|| {
                utility::compile(name, &mut self.unknown, &mut self.groups, dark)
            })
            .placeholder
            .clone()
    }
}

/// Each sRGB channel times `factor`, clamped, as CSS `brightness()` does.
fn brighten(color: gpui::Hsla, factor: f32) -> gpui::Hsla {
    let rgb = color.to_rgb();
    let scale = |channel: f32| (channel * factor).clamp(0.0, 1.0);
    gpui::Rgba {
        r: scale(rgb.r),
        g: scale(rgb.g),
        b: scale(rgb.b),
        a: rgb.a,
    }
    .into()
}

/// `repeat(n, minmax(0, 1fr))`, as Tailwind's `grid-cols-<n>`.
fn equal_tracks(repeat: u16) -> gpui::GridTemplate {
    gpui::GridTemplate {
        repeat,
        min_size: gpui::GridTemplateMinSize::Zero,
    }
}

impl ResolvedStyle {
    pub(super) fn apply<E: Styled>(&self, mut element: E, viewport: Size<Pixels>) -> E {
        let native = element.style();
        native.refine(&self.style.native);
        if let Some(columns) = self.style.grid_cols {
            native.grid_cols = columns.map(equal_tracks);
        }
        if let Some(rows) = self.style.grid_rows {
            native.grid_rows = rows.map(equal_tracks);
        }
        for (property, value) in &self.style.lengths {
            if self.style.sticky == Some(true) && matches!(property, Slot::Inset(_)) {
                continue;
            }
            property.apply(native, value.resolve(viewport));
        }
        for (axis, space) in [Axis::X, Axis::Y].into_iter().zip(self.style.space) {
            if let Some(space) =
                space.filter(|_| !self.style.lengths.contains_key(&Slot::Gap(axis)))
            {
                Slot::Gap(axis).apply(native, space.resolve(viewport));
            }
        }

        if self.style.space[Axis::Y as usize].is_some()
            && self.style.space[Axis::X as usize].is_none()
            && self.style.native.display.is_none()
            && self.style.native.flex_direction.is_none()
        {
            native.flex_direction = Some(gpui::FlexDirection::Column);
        }

        let leading = self.style.leading.or(self.style.default_leading);
        if !self.style.text.is_empty() || leading.is_some() || self.style.tabular.is_some() {
            let text = &mut native.text;
            text.refine(&self.style.text);
            if let Some(leading) = leading {
                text.line_height = Some(leading);
            }
            if let Some(tabular) = self.style.tabular {
                let mut features = text
                    .font_features
                    .as_ref()
                    .map(|features| features.0.as_ref().clone())
                    .unwrap_or_default();
                features.retain(|(tag, _)| tag != "tnum");
                features.push(("tnum".into(), u32::from(tabular)));
                text.font_features = Some(gpui::FontFeatures(std::sync::Arc::new(features)));
            }
        }
        if let Some(decoration) = self.style.decoration {
            let text = &mut native.text;
            let color = Some(decoration.resolve(text.color.unwrap_or_else(color::ink)));
            if let Some(underline) = text.underline.as_mut() {
                underline.color = color;
            }
            if let Some(strike) = text.strikethrough.as_mut() {
                strike.color = color;
            }
        }
        if self.style.border_hidden == Some(true) {
            for edge in EdgeGroup::All.edges() {
                edge.set(&mut native.border_widths, Some(px(0.0).into()));
            }
        }
        let foreground = native.text.color.unwrap_or_else(color::ink);
        if let (Some(color), Some(layers)) = (self.style.shadow_color, native.box_shadow.as_mut()) {
            for layer in layers {
                layer.color = color.resolve(foreground);
            }
        }
        if let Some(width) = self.style.ring_width.filter(|width| *width > 0.0) {
            let ring_color = self
                .style
                .ring_color
                .map_or(foreground, |color| color.resolve(foreground));
            native
                .box_shadow
                .get_or_insert_default()
                .push(shadow(0.0, 0.0, 0.25, width, ring_color));
        }
        if let Some(background) = self.style.background {
            native.background = Some(background.resolve(foreground).into());
        }
        if let Some(border) = self.style.border_color {
            native.border_color = Some(border.resolve(foreground));
        } else if self
            .style
            .lengths
            .keys()
            .any(|slot| matches!(slot, Slot::Border(_)))
        {
            native.border_color.get_or_insert(foreground);
        }
        if let Some(factor) = self.style.brightness.filter(|factor| *factor != 1.0) {
            if let Some(background) = self.style.background {
                native.background = Some(brighten(background.resolve(foreground), factor).into());
            }
            native.border_color = native.border_color.map(|c| brighten(c, factor));
            native.text.color = native.text.color.map(|c| brighten(c, factor));
        }
        if let Some(alignment) = self.style.align_self {
            native.align_self = alignment;
        }
        element
    }

    pub(super) fn z_index(&self) -> i32 {
        self.style.z_index.unwrap_or_default()
    }

    pub(super) fn tracking(&self) -> Option<Tracking> {
        self.style.tracking
    }

    pub(super) fn has_hover(&self) -> bool {
        self.triggers & Variant::Hover.bit() != 0
    }

    pub(super) fn has_active(&self) -> bool {
        self.triggers & Variant::Active.bit() != 0
    }

    /// Whether focus changes this style: `focus:`, or `focus-visible:` when `keyboard`.
    pub(super) fn reacts_to_focus(&self, keyboard: bool) -> bool {
        let visible = if keyboard {
            Variant::FocusVisible.bit()
        } else {
            0
        };
        self.triggers & (Variant::Focus.bit() | visible) != 0
    }

    pub(super) fn is_group(&self) -> bool {
        self.groups != 0
    }

    /// The group bits this element declares (`group`, `group/<name>`).
    pub(super) fn groups(&self) -> u64 {
        self.groups
    }

    pub(super) fn transform(&self) -> Option<TextTransform> {
        self.style.transform
    }

    pub(super) fn animation(&self) -> Option<Animation> {
        self.style.animation.filter(|a| *a != Animation::None)
    }

    /// `display: none`: the box lays out and paints nothing.
    pub(super) fn hides(&self) -> bool {
        self.style.native.display == Some(gpui::Display::None)
    }

    /// The cached region the box's children form, if any.
    pub(super) fn contained(&self) -> Option<Contain> {
        self.style.contain.filter(|c| *c != Contain::None)
    }

    pub(super) fn grayscale(&self) -> Option<bool> {
        self.style.grayscale
    }

    /// Lays children out in a column that stretches them across (`flex-col`, `items-stretch`).
    pub(super) fn stretches_children(&self) -> bool {
        let native = &self.style.native;
        native.display == Some(gpui::Display::Flex)
            && matches!(
                native.flex_direction,
                Some(gpui::FlexDirection::Column | gpui::FlexDirection::ColumnReverse)
            )
            && matches!(native.align_items, None | Some(gpui::AlignItems::Stretch))
    }

    /// The element's font size: `em` scales the inherited size, `rem` the root's.
    pub(super) fn font_size(&self, inherited: Pixels, rem: Pixels) -> Option<Pixels> {
        if let Some(em) = self.style.font_em {
            return Some(inherited * em);
        }
        self.style.text.font_size.map(|size| size.to_pixels(rem))
    }

    pub(super) fn has_em_font(&self) -> bool {
        self.style.font_em.is_some()
    }

    /// `w-fit` without an explicit `self-*`: the element keeps its content width.
    pub(super) fn fits_width(&self) -> bool {
        self.style.fit_width == Some(true) && self.style.align_self.is_none()
    }

    /// CSS `overflow-wrap`: where text may break inside a word.
    pub(super) fn overflow_wrap(&self) -> Option<Wrap> {
        self.style.overflow_wrap
    }

    /// `line-clamp-N` (false for `line-clamp-none`).
    pub(super) fn clamped(&self) -> Option<bool> {
        self.style.text.line_clamp.map(|lines| lines != usize::MAX)
    }

    pub(super) fn pointer_events(&self) -> Option<bool> {
        self.style.pointer_events
    }

    pub(super) fn selectable(&self) -> Option<bool> {
        self.style.selectable
    }

    pub(super) fn sticky_top(&self, viewport: Size<Pixels>) -> Option<Length> {
        if self.style.sticky != Some(true) {
            return None;
        }
        self.style
            .lengths
            .get(&Slot::Inset(Edge::Top))
            .map(|top| top.resolve(viewport))
            .filter(|top| *top != Length::Auto)
    }

    pub(super) fn whitespace(&self) -> Option<Whitespace> {
        self.style.whitespace
    }

    pub(super) fn scroll_axes(&self) -> (bool, bool) {
        let overflow = &self.style.native.overflow;
        (
            overflow.x == Some(gpui::Overflow::Scroll),
            overflow.y == Some(gpui::Overflow::Scroll),
        )
    }

    pub(super) fn color(&self) -> Option<gpui::Hsla> {
        self.style.text.color
    }

    /// The `linear-gradient()` or `bg-linear-*` background image, painted under the children.
    pub(super) fn gradient(&self, current: gpui::Hsla) -> Option<gradient::Gradient> {
        gradient::resolve(self.style.image.as_ref(), &self.style.gradient, current)
    }

    pub(super) fn divider(&self) -> Divider {
        self.style.divider
    }

    pub(super) fn has_width(&self) -> bool {
        self.has_size(Axis::X)
    }

    pub(super) fn has_height(&self) -> bool {
        self.has_size(Axis::Y)
    }

    /// The fixed width and height in pixels, at `rem` pixels per rem.
    pub(super) fn fixed_size(&self, rem: f32) -> [Option<f32>; 2] {
        [Axis::X, Axis::Y].map(|axis| match self.style.lengths.get(&Slot::Size(axis))? {
            CssLength::Fixed(Length::Definite(DefiniteLength::Absolute(length))) => {
                Some(match length {
                    AbsoluteLength::Pixels(px) => f32::from(*px),
                    AbsoluteLength::Rems(rems) => rems.0 * rem,
                })
            }
            _ => None,
        })
    }

    fn has_size(&self, axis: Axis) -> bool {
        self.style
            .lengths
            .get(&Slot::Size(axis))
            .is_some_and(|length| *length != CssLength::AUTO)
    }

    pub(super) fn object_fit(&self) -> gpui::ObjectFit {
        match self.style.object_fit {
            Some(ObjectFit::Contain) => gpui::ObjectFit::Contain,
            Some(ObjectFit::Cover) => gpui::ObjectFit::Cover,
            Some(ObjectFit::None) => gpui::ObjectFit::None,
            Some(ObjectFit::ScaleDown) => gpui::ObjectFit::ScaleDown,
            Some(ObjectFit::Fill) | None => gpui::ObjectFit::Fill,
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Whitespace {
    Collapse,
    Preserve,
    PreserveLines,
}

impl Whitespace {
    pub(super) fn normalize(self, text: String) -> String {
        let is_css_space = |ch| matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0c');
        match self {
            Self::Preserve => text,
            Self::Collapse => collapse_spaces(&text, is_css_space),
            Self::PreserveLines => text
                .replace("\r\n", "\n")
                .replace('\r', "\n")
                .split('\n')
                .map(|line| collapse_spaces(line, is_css_space))
                .collect::<Vec<_>>()
                .join("\n"),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Divider {
    widths: [Option<AbsoluteLength>; 2],
    color: Option<color::Color>,
}

impl Divider {
    pub(super) fn apply(&self, element: &mut impl Styled, foreground: gpui::Hsla) {
        let style = element.style();
        let mut applied = false;
        for (edge, width) in [Edge::Left, Edge::Top].into_iter().zip(self.widths) {
            if let Some(width) = width {
                edge.set(&mut style.border_widths, Some(width));
                applied = true;
            }
        }
        if applied {
            style.border_color = Some(
                self.color
                    .map_or(foreground, |color| color.resolve(foreground)),
            );
        }
    }

    fn overlay(&mut self, patch: Self) {
        for (width, patch) in self.widths.iter_mut().zip(patch.widths) {
            *width = patch.or(*width);
        }
        self.color = patch.color.or(self.color);
    }
}

fn collapse_spaces(text: &str, separator: impl Fn(char) -> bool) -> String {
    let mut output = String::with_capacity(text.len());
    let mut previous_space = false;
    for ch in text.chars() {
        let space = separator(ch);
        if !space || !previous_space {
            output.push(if space { ' ' } else { ch });
        }
        previous_space = space;
    }
    output
}

#[derive(Clone, Default)]
struct Style {
    native: StyleRefinement,
    text: TextStyleRefinement,
    lengths: BTreeMap<Slot, CssLength>,
    align_self: Option<Option<gpui::AlignSelf>>,
    background: Option<color::Color>,
    gradient: gradient::Parts,
    /// An inline background image; `Some(None)` clears the utility gradient.
    image: Option<Option<gradient::Linear>>,
    border_color: Option<color::Color>,
    border_hidden: Option<bool>,
    leading: Option<DefiniteLength>,
    default_leading: Option<DefiniteLength>,
    tracking: Option<Tracking>,
    z_index: Option<i32>,
    space: [Option<CssLength>; 2],
    whitespace: Option<Whitespace>,
    pointer_events: Option<bool>,
    selectable: Option<bool>,
    sticky: Option<bool>,
    object_fit: Option<ObjectFit>,
    grid_cols: Option<Option<u16>>,
    grid_rows: Option<Option<u16>>,
    ring_width: Option<f32>,
    ring_color: Option<color::Color>,
    divider: Divider,
    transform: Option<TextTransform>,
    tabular: Option<bool>,
    decoration: Option<color::Color>,
    animation: Option<Animation>,
    grayscale: Option<bool>,
    /// `brightness-*`: scales the element's own colours, as CSS `filter: brightness()` would.
    brightness: Option<f32>,
    /// `shadow-<color>`: recolours the box shadow's layers.
    shadow_color: Option<color::Color>,
    /// `w-fit`: content width, even where a column would stretch it.
    fit_width: Option<bool>,
    /// `text-[0.9em]`: a font size relative to the inherited one.
    font_em: Option<f32>,
    overflow_wrap: Option<Wrap>,
    contain: Option<Contain>,
}

/// `contain-strict`: the box's size never depends on its children. `contain-content`: the box
/// keeps its children's last height until they change.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Contain {
    None,
    Strict,
    Content,
}

/// Tailwind's `animate-*` utilities the renderer draws.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Animation {
    None,
    Pulse,
    Spin,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum TextTransform {
    None,
    Uppercase,
    Lowercase,
    Capitalize,
}

impl TextTransform {
    pub(super) fn apply(self, text: String) -> String {
        match self {
            Self::None => text,
            Self::Uppercase => text.to_uppercase(),
            Self::Lowercase => text.to_lowercase(),
            Self::Capitalize => {
                let mut start = true;
                text.chars()
                    .flat_map(|ch| {
                        let upper = start && ch.is_alphanumeric();
                        start = !ch.is_alphanumeric() && ch != '\'';
                        let mut out = vec![ch];
                        if upper {
                            out = ch.to_uppercase().collect();
                        }
                        out
                    })
                    .collect()
            }
        }
    }
}

#[derive(Clone, Copy)]
enum ObjectFit {
    Fill,
    Contain,
    Cover,
    None,
    ScaleDown,
}

impl Style {
    fn overlay(&mut self, patch: Self) {
        self.native.refine(&patch.native);
        self.text.refine(&patch.text);
        self.lengths.extend(patch.lengths);
        self.align_self = patch.align_self.or(self.align_self);
        self.background = patch.background.or(self.background);
        self.gradient.overlay(patch.gradient);
        if patch.image.is_some() {
            self.image = patch.image;
        }
        self.border_color = patch.border_color.or(self.border_color);
        self.border_hidden = patch.border_hidden.or(self.border_hidden);
        self.leading = patch.leading.or(self.leading);
        self.default_leading = patch.default_leading.or(self.default_leading);
        self.tracking = patch.tracking.or(self.tracking);
        self.z_index = patch.z_index.or(self.z_index);
        for (space, override_space) in self.space.iter_mut().zip(patch.space) {
            *space = override_space.or(*space);
        }
        self.whitespace = patch.whitespace.or(self.whitespace);
        self.pointer_events = patch.pointer_events.or(self.pointer_events);
        self.selectable = patch.selectable.or(self.selectable);
        self.sticky = patch.sticky.or(self.sticky);
        self.object_fit = patch.object_fit.or(self.object_fit);
        self.grid_cols = patch.grid_cols.or(self.grid_cols);
        self.grid_rows = patch.grid_rows.or(self.grid_rows);
        self.ring_width = patch.ring_width.or(self.ring_width);
        self.ring_color = patch.ring_color.or(self.ring_color);
        self.divider.overlay(patch.divider);
        self.transform = patch.transform.or(self.transform);
        self.tabular = patch.tabular.or(self.tabular);
        self.decoration = patch.decoration.or(self.decoration);
        self.animation = patch.animation.or(self.animation);
        self.grayscale = patch.grayscale.or(self.grayscale);
        self.brightness = patch.brightness.or(self.brightness);
        self.shadow_color = patch.shadow_color.or(self.shadow_color);
        self.fit_width = patch.fit_width.or(self.fit_width);
        self.contain = patch.contain.or(self.contain);
        if patch.text.font_size.is_some() {
            self.font_em = None;
        }
        self.font_em = patch.font_em.or(self.font_em);
        self.overflow_wrap = patch.overflow_wrap.or(self.overflow_wrap);
    }

    fn length(&mut self, slot: Slot, length: CssLength) {
        if slot.accepts(length) {
            self.lengths.insert(slot, length);
        }
    }

    fn border_style(&mut self, value: &str) -> Option<()> {
        if value == "none" {
            self.border_hidden = Some(true);
        } else {
            self.native.border_style = Some(utility::border_style(value)?);
            self.border_hidden = Some(false);
        }
        Some(())
    }

    fn edges(&mut self, slot: fn(Edge) -> Slot, edges: EdgeGroup, value: CssLength) {
        for edge in edges.edges() {
            self.length(slot(*edge), value);
        }
    }

    fn truncate(&mut self) {
        self.native.overflow.x = Some(gpui::Overflow::Hidden);
        self.native.overflow.y = Some(gpui::Overflow::Hidden);
        self.text.white_space = Some(gpui::WhiteSpace::Nowrap);
        self.whitespace = Some(Whitespace::Collapse);
        self.text.text_overflow = Some(text_overflow("…"));
    }

    fn set_position(&mut self, value: &str) -> Option<()> {
        self.native.position = position(value);
        self.native.position?;
        self.sticky = Some(value == "sticky");
        Some(())
    }

    fn set_whitespace(&mut self, value: &str) -> Option<()> {
        use gpui::WhiteSpace::{Normal, Nowrap};

        let (wrap, whitespace) = match value {
            "normal" => (Normal, Whitespace::Collapse),
            "nowrap" => (Nowrap, Whitespace::Collapse),
            "pre" => (Nowrap, Whitespace::Preserve),
            "pre-wrap" | "break-spaces" => (Normal, Whitespace::Preserve),
            "pre-line" => (Normal, Whitespace::PreserveLines),
            _ => return None,
        };
        self.text.white_space = Some(wrap);
        self.whitespace = Some(whitespace);
        Some(())
    }

    fn set_line_clamp(&mut self, lines: Option<usize>) {
        self.text.line_clamp = Some(lines.unwrap_or(usize::MAX));
        // the last line ends in an ellipsis instead of running past the box
        if lines.is_some() {
            self.text.text_overflow = Some(text_overflow("…"));
        }
        let overflow = if lines.is_some() {
            gpui::Overflow::Hidden
        } else {
            gpui::Overflow::Visible
        };
        self.native.overflow.x = Some(overflow);
        self.native.overflow.y = Some(overflow);
    }

    fn flex(&mut self, grow: f32, shrink: f32, basis: CssLength) {
        self.native.flex_grow = Some(grow);
        self.native.flex_shrink = Some(shrink);
        self.length(Slot::Basis, basis);
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum CssLength {
    Fixed(Length),
    Viewport(Axis, f32),
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Axis {
    X,
    Y,
}

impl CssLength {
    const AUTO: Self = Self::Fixed(Length::Auto);

    fn pixels(value: f32) -> Self {
        Self::Fixed(px(value).into())
    }

    fn fraction(value: f32) -> Self {
        Self::Fixed(relative(value).into())
    }

    fn parse(value: &str) -> Option<Self> {
        let value = value.trim();
        if value == "auto" {
            return Some(Self::AUTO);
        }
        if let Some(value) = value.strip_suffix("px") {
            return number(value).map(Self::pixels);
        }
        if let Some(value) = value.strip_suffix("rem") {
            return number(value).map(|value| Self::Fixed(rems(value).into()));
        }
        if let Some(value) = value.strip_suffix('%') {
            return number(value).map(|value| Self::fraction(value / 100.0));
        }
        for (unit, axis) in [("vw", Axis::X), ("vh", Axis::Y)] {
            if let Some(value) = value.strip_suffix(unit) {
                return Some(Self::Viewport(axis, number(value)? / 100.0));
            }
        }
        number(value).map(Self::pixels)
    }

    fn negated(self) -> Self {
        match self {
            Self::Fixed(Length::Auto) => self,
            Self::Fixed(Length::Definite(length)) => Self::Fixed((-length).into()),
            Self::Viewport(axis, fraction) => Self::Viewport(axis, -fraction),
        }
    }

    fn is_nonnegative(self) -> bool {
        match self {
            Self::Fixed(Length::Auto) => true,
            Self::Fixed(Length::Definite(DefiniteLength::Absolute(AbsoluteLength::Pixels(
                value,
            )))) => value >= px(0.0),
            Self::Fixed(Length::Definite(DefiniteLength::Absolute(AbsoluteLength::Rems(
                value,
            )))) => value.0 >= 0.0,
            Self::Fixed(Length::Definite(DefiniteLength::Fraction(value)))
            | Self::Viewport(_, value) => value >= 0.0,
        }
    }

    fn resolve(self, viewport: Size<Pixels>) -> Length {
        match self {
            Self::Fixed(length) => length,
            Self::Viewport(Axis::X, fraction) => (viewport.width * fraction).into(),
            Self::Viewport(Axis::Y, fraction) => (viewport.height * fraction).into(),
        }
    }

    fn absolute(self) -> Option<AbsoluteLength> {
        match self {
            Self::Fixed(Length::Definite(DefiniteLength::Absolute(length))) => Some(length),
            _ => None,
        }
    }

    fn definite(self) -> Option<DefiniteLength> {
        match self {
            Self::Fixed(Length::Definite(length)) => Some(length),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Slot {
    Size(Axis),
    Minimum(Axis),
    Maximum(Axis),
    Gap(Axis),
    Basis,
    Margin(Edge),
    Padding(Edge),
    Inset(Edge),
    Border(Edge),
    Radius(Corner),
}

impl Slot {
    fn accepts(self, length: CssLength) -> bool {
        match self {
            Self::Margin(_) | Self::Inset(_) => true,
            Self::Padding(_) | Self::Gap(_) => length != CssLength::AUTO && length.is_nonnegative(),
            Self::Border(_) | Self::Radius(_) => {
                length.absolute().is_some() && length.is_nonnegative()
            }
            _ => length.is_nonnegative(),
        }
    }

    fn apply(self, style: &mut StyleRefinement, length: Length) {
        match self {
            Self::Size(Axis::X) => style.size.width = Some(length),
            Self::Size(Axis::Y) => style.size.height = Some(length),
            Self::Minimum(Axis::X) => style.min_size.width = Some(length),
            Self::Minimum(Axis::Y) => style.min_size.height = Some(length),
            Self::Maximum(Axis::X) => style.max_size.width = Some(length),
            Self::Maximum(Axis::Y) => style.max_size.height = Some(length),
            Self::Gap(Axis::X) => style.gap.width = definite(length),
            Self::Gap(Axis::Y) => style.gap.height = definite(length),
            Self::Basis => style.flex_basis = Some(length),
            Self::Margin(edge) => edge.set(&mut style.margin, Some(length)),
            Self::Padding(edge) => edge.set(&mut style.padding, definite(length)),
            Self::Inset(edge) => edge.set(&mut style.inset, Some(length)),
            Self::Border(edge) => edge.set(&mut style.border_widths, absolute(length)),
            Self::Radius(corner) => {
                let radius = absolute(length);
                match corner {
                    Corner::TopLeft => style.corner_radii.top_left = radius,
                    Corner::TopRight => style.corner_radii.top_right = radius,
                    Corner::BottomRight => style.corner_radii.bottom_right = radius,
                    Corner::BottomLeft => style.corner_radii.bottom_left = radius,
                }
            }
        }
    }
}

fn definite(length: Length) -> Option<DefiniteLength> {
    match length {
        Length::Definite(length) => Some(length),
        Length::Auto => None,
    }
}

fn absolute(length: Length) -> Option<AbsoluteLength> {
    match definite(length)? {
        DefiniteLength::Absolute(length) => Some(length),
        DefiniteLength::Fraction(_) => None,
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub(super) enum Edge {
    Top,
    Right,
    Bottom,
    Left,
}

impl Edge {
    fn set<T: Clone + std::fmt::Debug + Default + PartialEq>(
        self,
        edges: &mut EdgesRefinement<T>,
        value: Option<T>,
    ) {
        match self {
            Self::Top => edges.top = value,
            Self::Right => edges.right = value,
            Self::Bottom => edges.bottom = value,
            Self::Left => edges.left = value,
        }
    }
}

#[derive(Clone, Copy)]
enum EdgeGroup {
    All,
    Axis(Axis),
    Side(Edge),
}

impl EdgeGroup {
    fn edges(self) -> &'static [Edge] {
        use Edge::{Bottom, Left, Right, Top};
        match self {
            Self::All => &[Top, Right, Bottom, Left],
            Self::Axis(Axis::X) => &[Right, Left],
            Self::Axis(Axis::Y) => &[Top, Bottom],
            Self::Side(Top) => &[Top],
            Self::Side(Right) => &[Right],
            Self::Side(Bottom) => &[Bottom],
            Self::Side(Left) => &[Left],
        }
    }

    fn order(self) -> u16 {
        match self {
            Self::All => 0,
            Self::Axis(axis) => 1 + axis as u16,
            Self::Side(edge) => 3 + edge as u16,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Corner {
    TopLeft,
    TopRight,
    BottomRight,
    BottomLeft,
}

fn number(value: &str) -> Option<f32> {
    value.parse::<f32>().ok().filter(|value| value.is_finite())
}

fn text_overflow(marker: &'static str) -> gpui::TextOverflow {
    gpui::TextOverflow::Truncate(gpui::SharedString::new_static(marker))
}

fn align_item(value: &str) -> Option<gpui::AlignItems> {
    Some(match value {
        "flex-start" | "start" => gpui::AlignItems::FlexStart,
        "flex-end" | "end" => gpui::AlignItems::FlexEnd,
        "center" => gpui::AlignItems::Center,
        "baseline" => gpui::AlignItems::Baseline,
        "stretch" => gpui::AlignItems::Stretch,
        _ => return None,
    })
}

fn justify_content(value: &str) -> Option<gpui::JustifyContent> {
    Some(match value {
        "flex-start" | "start" | "normal" => gpui::JustifyContent::FlexStart,
        "flex-end" | "end" => gpui::JustifyContent::FlexEnd,
        "center" => gpui::JustifyContent::Center,
        "space-between" | "between" => gpui::JustifyContent::SpaceBetween,
        "space-around" | "around" => gpui::JustifyContent::SpaceAround,
        "space-evenly" | "evenly" => gpui::JustifyContent::SpaceEvenly,
        "stretch" => gpui::JustifyContent::Stretch,
        _ => return None,
    })
}

fn font_weight(value: &str) -> Option<gpui::FontWeight> {
    let weight = match value {
        "thin" => 100.0,
        "extralight" => 200.0,
        "light" => 300.0,
        "normal" => 400.0,
        "medium" => 500.0,
        "semibold" => 600.0,
        "bold" => 700.0,
        "extrabold" => 800.0,
        "black" => 900.0,
        _ => number(value)?,
    };
    (1.0..=1000.0)
        .contains(&weight)
        .then_some(gpui::FontWeight(weight))
}

fn overflow(value: &str) -> Option<gpui::Overflow> {
    Some(match value {
        "visible" => gpui::Overflow::Visible,
        "hidden" => gpui::Overflow::Hidden,
        "clip" => gpui::Overflow::Clip,
        "auto" | "scroll" => gpui::Overflow::Scroll,
        _ => return None,
    })
}

fn display(value: &str) -> Option<gpui::Display> {
    Some(match value {
        "flex" => gpui::Display::Flex,
        "block" => gpui::Display::Block,
        "grid" => gpui::Display::Grid,
        "hidden" | "none" => gpui::Display::None,
        _ => return None,
    })
}

fn position(value: &str) -> Option<gpui::Position> {
    Some(match value {
        "relative" | "static" | "sticky" => gpui::Position::Relative,
        "absolute" => gpui::Position::Absolute,
        _ => return None,
    })
}

fn shadow(x: f32, y: f32, blur: f32, spread: f32, color: impl Into<gpui::Hsla>) -> gpui::BoxShadow {
    gpui::BoxShadow {
        color: color.into(),
        offset: gpui::point(px(x), px(y)),
        blur_radius: px(blur),
        spread_radius: px(spread),
        inset: false,
    }
}

#[cfg(test)]
mod tests {
    use gpui::{
        AlignItems, CursorStyle, Display, FlexDirection, FlexWrap, JustifyContent, Overflow,
        Position, Rgba, TextOverflow, WhiteSpace, rgb, size,
    };
    use serde_json::json;

    use super::*;

    fn native(style: &ResolvedStyle, width: f32, height: f32) -> StyleRefinement {
        style.apply(StyleRefinement::default(), size(px(width), px(height)))
    }

    #[test]
    fn invisible_keeps_its_box_but_hides_it() {
        let mut resolver = StyleResolver::default();
        let hidden = native(
            &resolver.resolve(Some("invisible"), None, StyleState::default()),
            800.0,
            600.0,
        );
        assert_eq!(hidden.visibility, Some(gpui::Visibility::Hidden));
        assert_eq!(hidden.display, None);
        let shown = native(
            &resolver.resolve(Some("visible"), None, StyleState::default()),
            800.0,
            600.0,
        );
        assert_eq!(shown.visibility, Some(gpui::Visibility::Visible));
    }

    #[test]
    fn utility_precedence_is_independent_of_class_order() {
        let mut resolver = StyleResolver::default();
        for classes in [
            "p-10 px-1 pl-0 p-2 m-4 mx-auto -mt-2 gap-2 gap-x-3 gap-y-px flex-none flex-1 grow-2 shrink-0",
            "shrink-0 grow-2 flex-1 flex-none gap-y-px gap-x-3 gap-2 -mt-2 mx-auto m-4 p-2 pl-0 px-1 p-10",
        ] {
            let style = native(
                &resolver.resolve(Some(classes), None, StyleState::default()),
                800.0,
                600.0,
            );
            assert_eq!(style.padding.top, Some(px(40.0).into()));
            assert_eq!(style.padding.right, Some(px(4.0).into()));
            assert_eq!(style.padding.left, Some(px(0.0).into()));
            assert_eq!(style.margin.top, Some(px(-8.0).into()));
            assert_eq!(style.margin.left, Some(Length::Auto));
            assert_eq!(style.margin.bottom, Some(px(16.0).into()));
            assert_eq!(style.gap.width, Some(px(12.0).into()));
            assert_eq!(style.gap.height, Some(px(1.0).into()));
            assert_eq!(style.flex_grow, Some(2.0));
            assert_eq!(style.flex_shrink, Some(0.0));
            assert_eq!(style.flex_basis, Some(Length::Auto));
        }
    }

    #[test]
    fn resolves_sizing_layout_and_position_at_the_current_viewport() {
        let mut resolver = StyleResolver::default();
        let classes = "flex flex-col flex-wrap items-baseline justify-between self-center relative              absolute inset-0 inset-x-[10%] top-px -left-2 z-10 cursor-pointer w-screen h-[50vh]              min-w-[18.5rem] max-w-3/4 min-h-px max-h-full";
        let style = resolver.resolve(Some(classes), None, StyleState::default());
        let first = native(&style, 700.0, 400.0);
        let second = native(&style, 800.0, 500.0);
        assert_eq!(first.display, Some(Display::Flex));
        assert_eq!(first.flex_direction, Some(FlexDirection::Column));
        assert_eq!(first.flex_wrap, Some(FlexWrap::Wrap));
        assert_eq!(first.align_items, Some(AlignItems::Baseline));
        assert_eq!(first.justify_content, Some(JustifyContent::SpaceBetween));
        assert_eq!(first.align_self, Some(AlignItems::Center));
        // Both position utilities are in the same Tailwind rule group.
        assert_eq!(first.position, Some(Position::Relative));
        assert_eq!(first.inset.top, Some(px(1.0).into()));
        assert_eq!(first.inset.left, Some(px(-8.0).into()));
        assert_eq!(first.inset.right, Some(relative(0.1).into()));
        assert_eq!(style.z_index(), 10);
        assert_eq!(first.mouse_cursor, Some(CursorStyle::PointingHand));
        assert_eq!(first.size.width, Some(px(700.0).into()));
        assert_eq!(second.size.width, Some(px(800.0).into()));
        assert_eq!(first.size.height, Some(px(200.0).into()));
        assert_eq!(second.size.height, Some(px(250.0).into()));
        assert_eq!(first.min_size.width, Some(rems(18.5).into()));
        assert_eq!(first.min_size.height, Some(px(1.0).into()));
        assert_eq!(first.max_size.width, Some(relative(0.75).into()));
        assert_eq!(first.max_size.height, Some(relative(1.0).into()));
        assert_eq!(resolver.classes.len(), 1);
    }

    #[test]
    fn hover_and_inline_refinements_preserve_unrelated_properties() {
        let mut resolver = StyleResolver::default();
        let classes = "flex px-6 pt-8 bg-card hover:bg-panel hover:opacity-50 hover:px-2              text-lg font-bold leading-tight hover:tracking-wide self-center hover:self-auto";
        let inline = json!({
            "display": "none",
            "padding": "9px 11px",
            "paddingLeft": 7,
            "fontSize": 13,
            "hover": {"paddingRight": 5}
        });
        let idle = resolver.resolve(Some(classes), Some(&inline), StyleState::default());
        let hovered = resolver.resolve(
            Some(classes),
            Some(&inline),
            StyleState {
                hovered: true,
                ..StyleState::default()
            },
        );
        assert!(idle.has_hover());
        assert_eq!(idle.tracking(), None);
        assert_eq!(hovered.tracking(), Some(Tracking::Em(0.025)));

        let idle = native(&idle, 700.0, 500.0);
        let hovering = native(&hovered, 700.0, 500.0);
        assert_eq!(idle.display, Some(Display::None));
        assert_eq!(hovering.display, Some(Display::None));
        assert_eq!(idle.padding.top, Some(px(9.0).into()));
        assert_eq!(idle.padding.right, Some(px(11.0).into()));
        assert_eq!(hovering.padding.right, Some(px(5.0).into()));
        assert_eq!(hovering.padding.left, Some(px(7.0).into()));
        assert_eq!(idle.background, Some(rgb(0x00ee_f0f4).into()));
        assert_eq!(hovering.background, Some(rgb(0x00ff_ffff).into()));
        assert_eq!(idle.opacity, None);
        assert_eq!(hovering.opacity, Some(0.5));
        assert_eq!(idle.align_self, Some(AlignItems::Center));
        assert_eq!(hovering.align_self, None);
        let text = hovering.text;
        assert_eq!(text.font_size, Some(px(13.0).into()));
        assert_eq!(text.font_weight, Some(gpui::FontWeight(700.0)));
        assert_eq!(text.line_height, Some(relative(1.25)));
        let cached = native(
            &resolver.resolve(Some(classes), None, StyleState::default()),
            700.0,
            500.0,
        );
        assert_eq!(cached.padding.left, Some(px(24.0).into()));
    }

    #[test]
    fn maps_paint_and_truncation_utilities() {
        let classes = "block truncate overflow-x-visible bg-[#08fc] border border-x-4 border-l-2             border-line/50 border-dashed rounded-lg rounded-tl-[5px] shadow-md text-ink-soft";
        let mut resolver = StyleResolver::default();
        let resolved = resolver.resolve(Some(classes), None, StyleState::default());
        let style = native(&resolved, 800.0, 600.0);
        assert_eq!(style.display, Some(Display::Block));
        assert_eq!(style.overflow.x, Some(Overflow::Visible));
        assert_eq!(style.overflow.y, Some(Overflow::Hidden));
        assert_eq!(style.background, Some(gpui::rgba(0x0088_ffcc).into()));
        assert_eq!(style.border_widths.top, Some(px(1.0).into()));
        assert_eq!(style.border_widths.right, Some(px(4.0).into()));
        assert_eq!(style.border_widths.left, Some(px(2.0).into()));
        assert_eq!(style.border_style, Some(gpui::BorderStyle::Dashed));
        assert_eq!(Rgba::from(style.border_color.unwrap()).a, 0.5);
        assert_eq!(style.corner_radii.top_left, Some(px(5.0).into()));
        assert_eq!(style.corner_radii.bottom_left, Some(px(8.0).into()));
        assert_eq!(style.box_shadow.unwrap().len(), 2);
        let text = style.text;
        assert_eq!(text.color, Some(rgb(0x004b_5262).into()));
        assert_eq!(text.white_space, Some(WhiteSpace::Nowrap));
        assert_eq!(text.text_overflow, Some(TextOverflow::Truncate("…".into())));
    }

    #[test]
    fn caches_classes_and_records_each_unknown_candidate_once() {
        let mut resolver = StyleResolver::default();
        let first = resolver.resolve(
            Some("bg-typo hover:nope hover:nope flex"),
            None,
            StyleState::default(),
        );
        let second = resolver.resolve(
            Some("bg-typo hover:nope block"),
            None,
            StyleState {
                hovered: true,
                ..StyleState::default()
            },
        );
        assert!(!first.has_hover());
        assert!(!second.has_hover());
        assert_eq!(resolver.classes.len(), 2);
        assert_eq!(
            resolver.unknown,
            HashSet::from(["bg-typo".into(), "hover:nope".into()])
        );
    }

    #[test]
    fn resolves_composed_state_variants() {
        let mut resolver = StyleResolver::default();
        let classes = "group bg-white group-hover:bg-card hover:bg-panel focus:px-2 \
            focus-visible:px-3 focus-visible:ring-2 focus-visible:ring-blue-500 \
            active:opacity-75 disabled:opacity-50 dark:hover:bg-slate-900";
        let inline = json!({ "focusVisible": { "borderWidth": 2 } });
        let state = StyleState {
            groups: 1,
            focused: true,
            ..StyleState::default()
        };
        let result = resolver.resolve(Some(classes), Some(&inline), state);
        assert!(result.is_group() && result.has_hover() && result.has_active());
        let style = native(&result, 800.0, 600.0);
        assert_eq!(style.background, Some(rgb(0x00ee_f0f4).into()));
        assert_eq!(style.padding.left, Some(px(8.0).into()));
        assert_eq!(style.border_widths.top, None);
        assert!(style.box_shadow.is_none());

        let dark = resolver.resolve(
            Some(classes),
            None,
            StyleState {
                dark: true,
                ..state
            },
        );
        assert_eq!(
            native(&dark, 800.0, 600.0).background,
            Some(rgb(0x001d_2129).into())
        );

        let state = StyleState {
            hovered: true,
            focus_visible: true,
            active: true,
            disabled: true,
            dark: true,
            ..state
        };
        let result = resolver.resolve(Some(classes), Some(&inline), state);
        let style = native(&result, 800.0, 600.0);
        let expected = color::utility("slate-900", false).unwrap().fixed().unwrap();
        assert_eq!(style.background, Some(expected.into()));
        assert_eq!(style.padding.left, Some(px(12.0).into()));
        assert_eq!(style.border_widths.top, Some(px(2.0).into()));
        assert_eq!(style.opacity, Some(0.5));
        let ring = &style.box_shadow.unwrap()[0];
        assert_eq!(ring.spread_radius, px(2.0));
        assert_eq!(
            ring.color,
            color::utility("blue-500", false).unwrap().fixed().unwrap()
        );
        assert_eq!(resolver.classes.len(), 1);
    }

    #[test]
    fn brightness_and_shadow_colour_recolour_the_element() {
        let mut resolver = StyleResolver::default();
        let classes = "border border-[#202020] bg-[#808080] text-[#ff0000] shadow-2xl shadow-black/50 hover:brightness-110";
        let idle = resolver.resolve(Some(classes), None, StyleState::default());
        let hovered = StyleState {
            hovered: true,
            ..StyleState::default()
        };
        let lit = resolver.resolve(Some(classes), None, hovered);
        assert!(resolver.unknown.is_empty() && lit.has_hover());
        let (idle, lit) = (native(&idle, 800.0, 600.0), native(&lit, 800.0, 600.0));
        let grey: gpui::Hsla = rgb(0x0080_8080).into();
        assert_eq!(idle.background, Some(grey.into()));
        assert_eq!(lit.background, Some(brighten(grey, 1.1).into()));
        assert!((brighten(grey, 1.1).to_rgb().r - 128.0 / 255.0 * 1.1).abs() < 0.001);
        assert!((lit.border_color.unwrap().to_rgb().r - 0x20 as f32 / 255.0 * 1.1).abs() < 0.01);
        assert_eq!(lit.text.color.unwrap().to_rgb().r, 1.0);
        let shadow = &idle.box_shadow.unwrap()[0];
        assert_eq!((shadow.color.l, shadow.color.a), (0.0, 0.5));
    }

    #[test]
    fn parent_relative_width_font_and_grid_utilities() {
        let mut resolver = StyleResolver::default();
        let mut resolve =
            |classes: &str| resolver.resolve(Some(classes), None, StyleState::default());
        assert!(resolve("flex flex-col gap-1").stretches_children());
        assert!(!resolve("flex flex-col items-center").stretches_children());
        assert!(!resolve("flex flex-row").stretches_children());
        assert!(resolve("flex w-fit rounded-md").fits_width());
        assert!(!resolve("w-fit self-center").fits_width());
        let (parent, rem) = (px(12.5), px(16.0));
        assert_eq!(
            resolve("font-mono text-[0.92em]").font_size(parent, rem),
            Some(parent * 0.92)
        );
        assert_eq!(
            resolve("text-[0.75rem]").font_size(parent, rem),
            Some(px(12.0))
        );
        assert_eq!(resolve("flex").font_size(parent, rem), None);
        let span = native(&resolve("col-span-2"), 800.0, 600.0)
            .grid_location
            .unwrap()
            .column;
        assert_eq!(
            span,
            gpui::GridPlacement::Span(2)..gpui::GridPlacement::Span(2)
        );
        assert!(resolver.unknown.is_empty());
    }

    #[test]
    fn inline_grid_templates_keep_their_tracks() {
        use gpui::{
            GridTrack,
            GridTrackBreadth::{Auto, Fraction, Length, MaxContent},
        };
        let track = |min, max| GridTrack { min, max };
        let mut resolver = StyleResolver::default();
        let mut columns = |template: &str| {
            let inline = json!({ "display": "grid", "gridTemplateColumns": template });
            let style = native(
                &resolver.resolve(None, Some(&inline), StyleState::default()),
                800.0,
                600.0,
            );
            (
                style.grid_template_columns,
                style.grid_cols.map(|template| template.repeat),
            )
        };
        let px24 = Length(px(24.0).into());
        assert_eq!(
            columns("24px repeat(2, auto) minmax(auto, 92.5fr) 1fr"),
            (
                Some(vec![
                    track(px24, px24),
                    track(Auto, Auto),
                    track(Auto, Auto),
                    track(Auto, Fraction(92.5)),
                    track(Auto, Fraction(1.0)),
                ]),
                None
            )
        );
        assert_eq!(
            columns("repeat(3, max-content)").0,
            Some(vec![track(MaxContent, MaxContent); 3])
        );
        // equal tracks keep the cheaper count; a fraction can't be a minimum
        assert_eq!(columns("repeat(4, minmax(0, 1fr))"), (None, Some(4)));
        assert_eq!(columns("minmax(1fr, 2fr)"), (None, None));
        assert_eq!(columns("-4px auto"), (None, None));
    }

    #[test]
    fn maps_grid_spacing_clamp_sticky_and_event_utilities() {
        let classes = "grid grid-cols-3 space-y-2 gap-x-4 line-clamp-2 whitespace-pre-line \
            sticky top-1 select-text pointer-events-none object-cover size-8 \
            divide-y-2 divide-slate-200 [overflow-wrap:anywhere] grayscale animate-pulse";
        let mut resolver = StyleResolver::default();
        let resolved = resolver.resolve(Some(classes), None, StyleState::default());
        let style = native(&resolved, 800.0, 600.0);
        assert_eq!(style.display, Some(Display::Grid));
        assert_eq!(style.grid_cols.map(|template| template.repeat), Some(3));
        assert_eq!(style.gap.width, Some(px(16.0).into()));
        assert_eq!(style.gap.height, Some(px(8.0).into()));
        assert_eq!(style.text.line_clamp, Some(2));
        assert_eq!(style.inset.top, None);
        assert_eq!(
            resolved.sticky_top(size(px(800.0), px(600.0))),
            Some(px(4.0).into())
        );
        assert_eq!(resolved.pointer_events(), Some(false));
        assert_eq!(resolved.selectable(), Some(true));
        assert_eq!(resolved.overflow_wrap(), Some(Wrap::Anywhere));
        let mut wrap = |classes| {
            resolver
                .resolve(Some(classes), None, StyleState::default())
                .overflow_wrap()
        };
        assert_eq!(wrap("break-words"), Some(Wrap::BreakWord));
        assert_eq!(wrap("break-all wrap-normal"), Some(Wrap::Normal));
        assert_eq!(resolved.grayscale(), Some(true));
        assert_eq!(resolved.animation(), Some(Animation::Pulse));
        assert!(resolver.unknown.is_empty());
        assert!(matches!(resolved.object_fit(), gpui::ObjectFit::Cover));
        assert!(resolved.has_width() && resolved.has_height());
        let mut child = StyleRefinement::default();
        resolved
            .divider()
            .apply(&mut child, rgb(0x0000_0000).into());
        assert_eq!(child.border_widths.top, Some(px(2.0).into()));
        assert_eq!(child.border_widths.left, None);
        assert_eq!(
            child.border_color,
            color::utility("slate-200", false).unwrap().fixed()
        );
        assert_eq!(
            resolved
                .whitespace()
                .unwrap()
                .normalize("one   two\r\nthree".into()),
            "one two\nthree"
        );
        assert!(resolver.unknown.is_empty());
    }

    #[test]
    fn flex_gap_survives_an_auto_margin() {
        use taffy::prelude::*;
        let mut tree: TaffyTree<()> = TaffyTree::new();
        let item = |margin| Style {
            size: Size {
                width: length(20.0_f32),
                height: length(10.0_f32),
            },
            margin: Rect {
                left: margin,
                right: zero(),
                top: zero(),
                bottom: zero(),
            },
            ..Default::default()
        };
        let items =
            [zero(), zero(), auto(), zero()].map(|margin| tree.new_leaf(item(margin)).unwrap());
        let row = Style {
            size: Size {
                width: length(200.0_f32),
                height: length(10.0_f32),
            },
            gap: Size {
                width: length(6.0_f32),
                height: zero(),
            },
            ..Default::default()
        };
        let root = tree.new_with_children(row, &items).unwrap();
        tree.compute_layout(root, Size::MAX_CONTENT).unwrap();
        let x: Vec<f32> = items
            .iter()
            .map(|id| tree.layout(*id).unwrap().location.x)
            .collect();
        assert_eq!(x, [0.0, 26.0, 154.0, 180.0]);
    }

    #[test]
    fn auto_height_column_counts_a_negative_margin_once() {
        use taffy::prelude::*;
        // (flex-shrink, margin-top) of the second item; the column holds 20 + 19 + margin
        for (shrink, margin, height) in
            [(0.0, -10.0, 29.0), (1.0, -10.0_f32, 29.0), (0.0, 6.0, 45.0)]
        {
            let mut tree: TaffyTree<()> = TaffyTree::new();
            let fixed = |h: f32| Style {
                size: Size {
                    width: length(50.0_f32),
                    height: length(h),
                },
                ..Default::default()
            };
            let first = tree.new_leaf(fixed(20.0)).unwrap();
            let inner = tree.new_leaf(fixed(19.0)).unwrap();
            let second = tree
                .new_with_children(
                    Style {
                        flex_shrink: shrink,
                        margin: Rect {
                            left: zero(),
                            right: zero(),
                            top: length(margin),
                            bottom: zero(),
                        },
                        ..Default::default()
                    },
                    &[inner],
                )
                .unwrap();
            let column = Style {
                flex_direction: FlexDirection::Column,
                ..Default::default()
            };
            let root = tree.new_with_children(column, &[first, second]).unwrap();
            tree.compute_layout(root, Size::MAX_CONTENT).unwrap();
            assert_eq!(
                tree.layout(root).unwrap().size.height,
                height,
                "shrink {shrink} margin {margin}"
            );
        }
    }

    #[test]
    fn named_groups_only_fire_for_their_own_hovered_ancestor() {
        let mut resolver = StyleResolver::default();
        let row = resolver.resolve(Some("group/row flex"), None, StyleState::default());
        let head = resolver.resolve(Some("group/head group"), None, StyleState::default());
        assert!(row.is_group() && head.is_group());
        assert_eq!(head.groups() & 1, 1);
        let classes = "opacity-0 group-hover/row:opacity-100 group-hover:opacity-50";
        for (groups, expected) in [
            (0, Some(0.0)),
            (row.groups(), Some(1.0)),
            (head.groups() & !1, Some(0.0)),
            (1, Some(0.5)),
        ] {
            let style = resolver.resolve(
                Some(classes),
                None,
                StyleState {
                    groups,
                    ..StyleState::default()
                },
            );
            assert_eq!(
                native(&style, 800.0, 600.0).opacity,
                expected,
                "groups {groups:#b}"
            );
        }
        assert!(resolver.unknown.is_empty());
    }

    #[test]
    fn maps_case_numeric_decoration_shadow_and_placeholder_utilities() {
        let mut resolver = StyleResolver::default();
        let classes = "uppercase tabular-nums font-mono underline decoration-copper/40 shadow-lg \
            cursor-grab inline-block placeholder:text-ink-faint placeholder:font-sans outline-none [scrollbar-width:none]";
        let resolved = resolver.resolve(Some(classes), None, StyleState::default());
        assert_eq!(resolved.transform(), Some(TextTransform::Uppercase));
        let style = native(&resolved, 800.0, 600.0);
        assert_eq!(style.display, Some(Display::Block));
        assert_eq!(style.mouse_cursor, Some(CursorStyle::OpenHand));
        assert_eq!(style.box_shadow.unwrap()[0].offset.y, px(10.0));
        let text = style.text;
        let features = text.font_features.unwrap();
        assert!(features.0.contains(&("tnum".into(), 1)));
        assert!(features.0.contains(&("liga".into(), 0)));
        let underline = text.underline.unwrap().color.unwrap();
        assert_eq!(Rgba::from(underline).a, 0.4);
        assert_eq!(
            resolver.placeholder(Some(classes), false).color,
            color::utility("ink-faint", false).unwrap().fixed()
        );
        assert_eq!(
            resolver.placeholder(Some(classes), false).family,
            Some(crate::fonts::SANS.into())
        );
        assert_eq!(
            TextTransform::Capitalize.apply("tab one's".into()),
            "Tab One's"
        );
        assert!(resolver.unknown.is_empty());
    }
}
