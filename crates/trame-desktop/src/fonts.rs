use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};

use gpui::{FontFeatures, TextSystem};

pub(crate) const MONO: &str = "JetBrains Mono";
pub(crate) const SANS: &str = "Inter";

pub(crate) static MONO_FEATURES: LazyLock<FontFeatures> = LazyLock::new(|| {
    FontFeatures(Arc::new(
        ["calt", "clig", "kern", "liga"]
            .map(|tag| (tag.into(), 0))
            .to_vec(),
    ))
});

pub(crate) fn register(text: &TextSystem) -> anyhow::Result<()> {
    let faces: [&[u8]; 10] = [
        include_bytes!("../assets/fonts/Inter-Regular.ttf"),
        include_bytes!("../assets/fonts/Inter-Italic.ttf"),
        include_bytes!("../assets/fonts/Inter-Medium.ttf"),
        include_bytes!("../assets/fonts/Inter-SemiBold.ttf"),
        include_bytes!("../assets/fonts/Inter-Bold.ttf"),
        include_bytes!("../assets/fonts/Inter-BoldItalic.ttf"),
        include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf"),
        include_bytes!("../assets/fonts/JetBrainsMono-Italic.ttf"),
        include_bytes!("../assets/fonts/JetBrainsMono-Bold.ttf"),
        include_bytes!("../assets/fonts/JetBrainsMono-BoldItalic.ttf"),
    ];
    text.add_fonts(faces.into_iter().map(Cow::Borrowed).collect())
}
