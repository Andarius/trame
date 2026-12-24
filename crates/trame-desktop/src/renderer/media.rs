#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "pixel, cell and index values are small and in range"
)]
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    fmt::Write as _,
    fs::File,
    hash::{Hash, Hasher},
    io::{Cursor, Read},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::PathBuf,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow};
use data_url::DataUrl;
use gpui::{
    AnyElement, App, Asset, Bounds, ContentMask, DefiniteLength, Element, ElementId,
    GlobalElementId, Hsla, ImageCacheError, ImageId, InspectorElementId, LayoutId, Length,
    ObjectFit, Pixels, RenderImage, Rgba, Size, Style, StyleRefinement, Styled, Window, WindowId,
    div, http_client::Url, prelude::*, px,
};
use image::{
    AnimationDecoder, Delay, Frame, ImageDecoder, ImageFormat, ImageReader, RgbaImage,
    codecs::gif::GifDecoder,
    imageops::{self, FilterType},
};
use resvg::{tiny_skia, usvg};
use serde::Deserialize;
use serde_json::Value;
use zed_reqwest::{blocking::Client, redirect::Policy};

const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_ICON_SIDE: f32 = 512.0;
// decoded frames one GIF may hold; past it, frames are dropped evenly
const MAX_ANIMATION_BYTES: u64 = 48 * 1024 * 1024;
// an animation not painted for this long is freed
const ANIMATION_IDLE: Duration = Duration::from_secs(2);

type Painted = HashMap<Source, (Arc<RenderImage>, Instant)>;

thread_local! {
    // each window's animations and their last paint
    static ANIMATIONS: RefCell<HashMap<WindowId, Painted>> = RefCell::default();
}

#[derive(Clone, Eq, Hash, PartialEq)]
enum Source {
    Data(String),
    File(PathBuf),
    Http(Url),
    // another machine's image, loaded and cached as a browser would
    Remote(String),
    Icon(String),
}

impl Source {
    fn from_src(src: &str) -> Option<Self> {
        Self::from_src_with(src, crate::data_host::base_url().as_deref())
    }

    /// `base` is the bound backend: a root-relative path that is no local file resolves against it, as in a page.
    fn from_src_with(src: &str, base: Option<&str>) -> Option<Self> {
        let src = src.trim();
        if src.is_empty() {
            return None;
        }
        if src
            .get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
        {
            return (src.len() as u64 <= MAX_IMAGE_BYTES * 3).then(|| Self::Data(src.to_owned()));
        }
        match Url::parse(src) {
            Ok(url) if url.scheme() == "file" => url.to_file_path().ok().map(Self::File),
            Ok(url) if matches!(url.scheme(), "http" | "https") => {
                if !url.username().is_empty() || url.password().is_some() {
                    return None;
                }
                let host = url.host_str()?.trim_matches(['[', ']']);
                if host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback()) {
                    return Some(Self::Http(url));
                }
                crate::remote::remote(src).map(|url| Self::Remote(url.into()))
            }
            Ok(_) => None,
            Err(_)
                if src.starts_with('/')
                    && !src.starts_with("//")
                    && !std::path::Path::new(src).exists() =>
            {
                match base.and_then(|base| Url::parse(base).ok()?.join(src).ok()) {
                    Some(url) => Some(Self::Http(url)),
                    None => Some(Self::File(src.into())),
                }
            }
            Err(_) if !src.contains("://") => Some(Self::File(src.into())),
            Err(_) => None,
        }
    }

    fn read(&self) -> Result<Vec<u8>> {
        match self {
            Self::Data(src) => {
                let url = DataUrl::process(src)?;
                if url.mime_type().type_ != "image" {
                    return Err(anyhow!("data URL must have an image media type"));
                }
                let mut body = Vec::new();
                url.decode(|chunk| {
                    if body.len().saturating_add(chunk.len()) as u64 > MAX_IMAGE_BYTES {
                        return Err(());
                    }
                    body.extend_from_slice(chunk);
                    Ok(())
                })
                .map_err(|_| anyhow!("invalid or oversized image data URL"))?;
                Ok(body)
            }
            Self::File(path) => {
                if !path.metadata()?.is_file() {
                    return Err(anyhow!("image file must be a regular file"));
                }
                read_limited(File::open(path)?)
            }
            Self::Http(url) => {
                static CLIENT: LazyLock<zed_reqwest::Result<Client>> = LazyLock::new(|| {
                    Client::builder()
                        .no_proxy()
                        .redirect(Policy::none())
                        .timeout(Duration::from_secs(5))
                        .resolve_to_addrs(
                            "localhost",
                            &[
                                SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                                SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                            ],
                        )
                        .build()
                });
                let client = CLIENT.as_ref().map_err(|error| anyhow!("{error}"))?;
                let response = client.get(url.clone()).send()?;
                if !response.status().is_success() {
                    return Err(anyhow!("image request returned {}", response.status()));
                }
                read_limited(response)
            }
            Self::Icon(svg) => Ok(svg.as_bytes().to_vec()),
            Self::Remote(_) => Err(anyhow!("a remote image loads asynchronously")),
        }
    }
}

fn read_limited(reader: impl Read) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    reader.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut body)?;
    if body.len() as u64 > MAX_IMAGE_BYTES {
        return Err(anyhow!("image exceeds the size limit"));
    }
    Ok(body)
}

struct MediaAsset;

impl Asset for MediaAsset {
    type Source = Source;
    type Output = Result<Arc<RenderImage>, ImageCacheError>;

    fn load(
        source: Self::Source,
        _: &mut App,
    ) -> impl Future<Output = Self::Output> + Send + 'static {
        load_media(source)
    }
}

async fn load_media(source: Source) -> Result<Arc<RenderImage>, ImageCacheError> {
    if let Source::Remote(src) = &source {
        let url = crate::remote::remote(src).ok_or_else(|| anyhow!("not a remote image"))?;
        let bytes = crate::remote::fetch(url, MAX_IMAGE_BYTES)
            .await
            .map_err(|e| anyhow!("{e}"))?;
        return decode(&bytes).map_err(Into::into);
    }
    let bytes = source.read().map_err(ImageCacheError::from)?;
    decode(&bytes).map_err(Into::into)
}

fn decode(bytes: &[u8]) -> Result<Arc<RenderImage>> {
    let reader = || ImageReader::new(Cursor::new(bytes)).with_guessed_format();
    if reader()?.format() == Some(ImageFormat::Gif)
        && let Some(animation) = decode_gif(bytes, MAX_ANIMATION_BYTES)?
    {
        return Ok(animation);
    }
    let mut rgba = decode_rgba(bytes, 0)?;
    for pixel in rgba.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    Ok(Arc::new(RenderImage::new([Frame::new(rgba)])))
}

/// An image's first frame; an SVG at its own size, or `svg_side` across when that is larger.
pub(super) fn decode_rgba(bytes: &[u8], svg_side: u32) -> Result<RgbaImage> {
    let reader = || ImageReader::new(Cursor::new(bytes)).with_guessed_format();
    if reader()?.format().is_some() {
        let (width, height) = reader()?.into_dimensions()?;
        if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
            return Err(anyhow!("image exceeds the pixel limit"));
        }
        Ok(reader()?.decode()?.into_rgba8())
    } else {
        decode_svg(bytes, svg_side)
    }
}

/// An animated GIF's frames, None for a still one. Over the budget, every other frame goes and the kept one shows for both.
fn decode_gif(bytes: &[u8], max_bytes: u64) -> Result<Option<Arc<RenderImage>>> {
    let decoder = GifDecoder::new(Cursor::new(bytes))?;
    let (width, height) = decoder.dimensions();
    let pixels = u64::from(width) * u64::from(height);
    if pixels > MAX_IMAGE_PIXELS {
        return Err(anyhow!("image exceeds the pixel limit"));
    }
    let budget = (max_bytes / (pixels * 4).max(1)).max(1) as usize;
    let mut kept: Vec<(RgbaImage, u32)> = Vec::new();
    let mut stride = 1;
    for (index, frame) in decoder.into_frames().enumerate() {
        let frame = frame?;
        let (numer, denom) = frame.delay().numer_denom_ms();
        // browsers play a GIF's 0 or 10 ms delays at 100 ms
        let ms = match numer / denom.max(1) {
            0..=10 => 100,
            ms => ms,
        };
        match kept.last_mut() {
            Some(last) if index % stride != 0 => last.1 += ms,
            _ => kept.push((frame.into_buffer(), ms)),
        }
        if kept.len() > budget {
            kept = halve_frames(kept);
            stride *= 2;
        }
    }
    if kept.len() < 2 {
        return Ok(None);
    }
    let frames: Vec<Frame> = kept
        .into_iter()
        .map(|(mut rgba, ms)| {
            for pixel in rgba.pixels_mut() {
                pixel.0.swap(0, 2);
            }
            Frame::from_parts(rgba, 0, 0, Delay::from_numer_denom_ms(ms, 1))
        })
        .collect();
    Ok(Some(Arc::new(RenderImage::new(frames))))
}

/// Every other frame, each kept one showing for the dropped one's time too.
fn halve_frames(frames: Vec<(RgbaImage, u32)>) -> Vec<(RgbaImage, u32)> {
    let mut out: Vec<(RgbaImage, u32)> = Vec::with_capacity(frames.len().div_ceil(2));
    for (index, (rgba, ms)) in frames.into_iter().enumerate() {
        match out.last_mut() {
            Some(last) if index % 2 == 1 => last.1 += ms,
            _ => out.push((rgba, ms)),
        }
    }
    out
}

/// The frame an animation shows now, all of them looping on the shared clock.
fn current_frame(image: &RenderImage) -> usize {
    let delay = |i| Duration::from(image.delay(i)).as_millis().max(1);
    let total: u128 = (0..image.frame_count()).map(delay).sum();
    let mut t = super::tick::elapsed().as_millis() % total.max(1);
    for index in 0..image.frame_count() {
        if t < delay(index) {
            return index;
        }
        t -= delay(index);
    }
    0
}

/// Notes an animation's paint; GPUI keeps loaded assets for good, so one left unpainted is freed.
fn keep_animation(source: &Source, image: &Arc<RenderImage>, window: &mut Window, cx: &mut App) {
    let id = window.window_handle().window_id();
    let first = ANIMATIONS.with_borrow_mut(|all| {
        let painted = all.entry(id).or_default();
        let first = painted.is_empty();
        painted.insert(source.clone(), (image.clone(), Instant::now()));
        first
    });
    if !first {
        return;
    }
    window
        .spawn(cx, async move |cx| {
            loop {
                cx.background_executor().timer(ANIMATION_IDLE).await;
                let (stale, done) = ANIMATIONS.with_borrow_mut(|all| {
                    let painted = all.entry(id).or_default();
                    let stale: Vec<_> = painted
                        .extract_if(|_, (_, at)| at.elapsed() >= ANIMATION_IDLE)
                        .map(|(source, (image, _))| (source, image))
                        .collect();
                    let done = painted.is_empty();
                    if done {
                        all.remove(&id);
                    }
                    (stale, done)
                });
                let freed = cx.update(|window, cx| {
                    for (source, image) in stale {
                        let _ = window.drop_image(image);
                        cx.remove_asset::<MediaAsset>(&source);
                    }
                });
                if freed.is_err() {
                    ANIMATIONS.with_borrow_mut(|all| all.remove(&id));
                    break;
                }
                if done {
                    break;
                }
            }
        })
        .detach();
}

/// `original` halved `level` times, for painting it much smaller than its pixels.
#[derive(Clone)]
struct Mip {
    original: Arc<RenderImage>,
    level: u32,
}

impl PartialEq for Mip {
    fn eq(&self, other: &Self) -> bool {
        self.original.id == other.original.id && self.level == other.level
    }
}

impl Eq for Mip {}

impl Hash for Mip {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.original.id.hash(state);
        self.level.hash(state);
    }
}

struct MipAsset;

impl Asset for MipAsset {
    type Source = Mip;
    type Output = Option<Arc<RenderImage>>;

    fn load(mip: Mip, _: &mut App) -> impl Future<Output = Self::Output> + Send + 'static {
        // resized when the background executor polls it
        futures_util::future::lazy(move |_| {
            let image = halve(&mip.original, mip.level)?;
            Some(Arc::new(RenderImage::new([Frame::new(image)])))
        })
    }
}

/// How many times to halve `source` pixels painted on `target` device pixels: none under 4×, as GPU sampling reads that cleanly, else until under 2×.
fn mip_level(source: (u32, u32), target: (f32, f32)) -> u32 {
    if !(target.0 >= 1.0 && target.1 >= 1.0) {
        return 0;
    }
    let ratio = (source.0 as f32 / target.0).min(source.1 as f32 / target.1);
    if ratio >= 4.0 { ratio.log2() as u32 } else { 0 }
}

/// `image` with its sides halved `level` times, filtered with premultiplied alpha so clear pixels do not darken edges.
fn halve(image: &RenderImage, level: u32) -> Option<RgbaImage> {
    let size = image.size(0);
    let (width, height) = (u32::from(size.width), u32::from(size.height));
    let mut pixels = RgbaImage::from_raw(width, height, image.as_bytes(0)?.to_vec())?;
    for pixel in pixels.pixels_mut() {
        let alpha = u16::from(pixel.0[3]);
        for channel in &mut pixel.0[..3] {
            *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
        }
    }
    let mut output = imageops::resize(
        &pixels,
        (width >> level).max(1),
        (height >> level).max(1),
        FilterType::Triangle,
    );
    for pixel in output.pixels_mut() {
        let alpha = u16::from(pixel.0[3]);
        for channel in &mut pixel.0[..3] {
            let straight = (u16::from(*channel) * 255 + alpha / 2).checked_div(alpha);
            *channel = straight.unwrap_or(0).min(255) as u8;
        }
    }
    Some(output)
}

pub(super) fn decode_svg(bytes: &[u8], side: u32) -> Result<RgbaImage> {
    let resolvers = usvg::Resolvers {
        image_href: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _, _| None),
            resolve_string: Box::new(|_, _, _| None),
        },
    };
    let tree = usvg::Tree::from_data(bytes, &usvg::Options::default(), &resolvers)?;
    let own = tree.size();
    let scale = (side as f32 / own.width().max(own.height())).max(1.);
    let size = own
        .scale_by(scale)
        .ok_or_else(|| anyhow!("invalid SVG dimensions"))?
        .to_int_size();
    if u64::from(size.width()) * u64::from(size.height()) > MAX_IMAGE_PIXELS {
        return Err(anyhow!("SVG exceeds the pixel limit"));
    }
    let mut pixmap = tiny_skia::Pixmap::new(size.width(), size.height())
        .ok_or_else(|| anyhow!("invalid SVG dimensions"))?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );

    let mut rgba = RgbaImage::new(size.width(), size.height());
    for (target, pixel) in rgba.pixels_mut().zip(pixmap.pixels()) {
        let pixel = pixel.demultiply();
        target.0 = [pixel.red(), pixel.green(), pixel.blue(), pixel.alpha()];
    }
    Ok(rgba)
}

pub(super) struct Media {
    source: Option<Source>,
    fit: ObjectFit,
    alt: Option<String>,
    style: StyleRefinement,
    grayscale: bool,
    // `animate-spin`: the icon turned a step further each frame
    spin: Option<Vec<Source>>,
}

const SPIN_FRAMES: usize = 24;
// for pixel checks that wait for a still screen
static FREEZE_SPIN: LazyLock<bool> =
    LazyLock::new(|| std::env::var_os("TRAME_DESKTOP_FREEZE_SPINNERS").is_some());

impl Media {
    pub(super) fn grayscale(mut self, grayscale: bool) -> Self {
        self.grayscale = grayscale;
        self
    }
}

#[derive(Clone, Copy, PartialEq)]
struct Crop {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Crop {
    fn cover(width: u32, height: u32, bounds: Size<Pixels>) -> Option<Self> {
        if bounds.width <= px(0.0) || bounds.height <= px(0.0) {
            return None;
        }
        let ratio = bounds.width / bounds.height;
        let crop_width = ((height as f32 * ratio).round() as u32).clamp(1, width);
        let crop_height = ((width as f32 / ratio).round() as u32).clamp(1, height);
        (crop_width != width || crop_height != height).then_some(Self {
            x: (width - crop_width) / 2,
            y: (height - crop_height) / 2,
            width: crop_width,
            height: crop_height,
        })
    }

    fn image(self, image: &RenderImage, stride: u32) -> Arc<RenderImage> {
        let columns = (self.x * 4) as usize..((self.x + self.width) * 4) as usize;
        let mut output = RgbaImage::new(self.width, self.height);
        let source = image.as_bytes(0).unwrap_or_default();
        let input_rows = source
            .chunks_exact((stride * 4) as usize)
            .skip(self.y as usize);
        let output_rows = output.chunks_exact_mut((self.width * 4) as usize);
        for (input, output) in input_rows.zip(output_rows) {
            output.copy_from_slice(&input[columns.clone()]);
        }
        Arc::new(RenderImage::new([Frame::new(output)]))
    }
}

type CachedCrop = Option<(ImageId, Crop, Arc<RenderImage>)>;

pub(super) enum MediaLayout {
    Loading,
    Image(Arc<RenderImage>),
    Fallback(Option<AnyElement>),
}

impl Styled for Media {
    fn style(&mut self) -> &mut StyleRefinement {
        &mut self.style
    }
}

impl Element for Media {
    type RequestLayoutState = MediaLayout;
    type PrepaintState = Option<Arc<RenderImage>>;

    fn id(&self) -> Option<ElementId> {
        Some("image".into())
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default().refined(self.style.clone());
        if let Some(frames) = &self.spin {
            // one turn a second; a frame not decoded yet shows the first
            let index = (super::tick::elapsed().as_millis() % 1000) as usize * frames.len() / 1000;
            let mut ready = false;
            for (i, frame) in frames.iter().enumerate() {
                let loaded = window.use_asset::<MediaAsset>(frame, cx);
                ready |= i == index && matches!(loaded, Some(Ok(_)));
            }
            self.source = Some(frames[if ready { index } else { 0 }].clone());
        }
        let asset = self
            .source
            .as_ref()
            .map(|source| window.use_asset::<MediaAsset>(source, cx));
        let mut layout = match asset {
            Some(Some(Ok(image))) => {
                let intrinsic = image.size(0).map(|value| px(u32::from(value) as f32));
                set_intrinsic_size(&mut style, intrinsic, window.rem_size());
                MediaLayout::Image(image)
            }
            Some(None) => MediaLayout::Loading,
            Some(Some(Err(_))) | None => MediaLayout::Fallback(
                self.alt
                    .as_ref()
                    .map(|alt| div().child(alt.clone()).into_any_element()),
            ),
        };
        let child = match &mut layout {
            MediaLayout::Fallback(Some(fallback)) => Some(fallback.request_layout(window, cx)),
            _ => None,
        };
        (window.request_layout(style, child, cx), layout)
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        if let MediaLayout::Fallback(Some(fallback)) = layout {
            fallback.prepaint(window, cx);
        }
        let (Some(id), MediaLayout::Image(original)) = (id, layout) else {
            return None;
        };
        // mips and crops hold the first frame only
        if original.frame_count() > 1 {
            return None;
        }
        let size = original.size(0);
        let cover = matches!(self.fit, ObjectFit::Cover);
        let painted = if cover {
            bounds.size
        } else {
            self.fit.get_bounds(bounds, size).size
        };
        let scale = window.scale_factor();
        // icons are rasterized for their size: a mip only softens their strokes
        let level = if matches!(self.source, Some(Source::Icon(_))) {
            0
        } else {
            mip_level(
                (u32::from(size.width), u32::from(size.height)),
                (
                    painted.width / px(1.0) * scale,
                    painted.height / px(1.0) * scale,
                ),
            )
        };
        // until the mip is ready, the original
        let base = (level > 0)
            .then(|| {
                let mip = Mip {
                    original: original.clone(),
                    level,
                };
                window.use_asset::<MipAsset>(&mip, cx).flatten()
            })
            .flatten()
            .unwrap_or_else(|| original.clone());
        let base_size = base.size(0);
        let stride = u32::from(base_size.width);
        let requested = if cover {
            Crop::cover(stride, u32::from(base_size.height), bounds.size)
        } else {
            None
        };
        let cropped = window.with_element_state(id, |cached: Option<CachedCrop>, window| {
            let cached = cached.flatten();
            if let (Some((old_id, old_crop, image)), Some(next)) = (&cached, requested)
                && *old_id == base.id
                && *old_crop == next
            {
                return (Some(image.clone()), cached);
            }
            if let Some((_, _, image)) = cached {
                let _ = window.drop_image(image);
            }
            let next = requested.map(|crop| (base.id, crop, crop.image(&base, stride)));
            (next.as_ref().map(|(_, _, image)| image.clone()), next)
        });
        cropped.or_else(|| (base.id != original.id).then_some(base))
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        layout: &mut Self::RequestLayoutState,
        cropped: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        if bounds.size.width <= px(0.0) || bounds.size.height <= px(0.0) {
            return;
        }
        if self.spin.is_some() {
            super::tick::request(window, cx);
        }
        window.with_content_mask(Some(ContentMask { bounds }), |window| match layout {
            MediaLayout::Image(original) => {
                let image = cropped.as_ref().unwrap_or(original);
                let cover = matches!(self.fit, ObjectFit::Cover);
                let animated = image.frame_count() > 1;
                // a still cover image is cropped already; an animation overflows the box instead
                let image_bounds = if cover && !animated {
                    bounds
                } else {
                    // a mip is smaller than the image it stands for
                    self.fit.get_bounds(bounds, original.size(0))
                };
                let clip = if cover { bounds } else { image_bounds };
                let radii = Style::default()
                    .refined(self.style.clone())
                    .corner_radii
                    .to_pixels(window.rem_size())
                    .clamp_radii_for_quad_size(clip.size);
                let frame = if animated {
                    super::tick::request(window, cx);
                    if let Some(source) = &self.source {
                        keep_animation(source, image, window, cx);
                    }
                    current_frame(image)
                } else {
                    0
                };
                if let Err(error) = window.paint_image(
                    clip,
                    image_bounds,
                    radii,
                    image.clone(),
                    frame,
                    self.grayscale,
                ) {
                    eprintln!("trame-desktop: could not paint image: {error}");
                }
            }
            MediaLayout::Fallback(Some(fallback)) => fallback.paint(window, cx),
            _ => {}
        });
    }
}

fn set_intrinsic_size(style: &mut Style, intrinsic: Size<Pixels>, rem_size: Pixels) {
    let ratio = intrinsic.width / intrinsic.height;
    match (style.size.width, style.size.height) {
        // as CSS does for an image, a max width or height scales it down whole
        (Length::Auto, Length::Auto) => {
            let fit = |max: Length, length: Pixels| match max {
                Length::Definite(DefiniteLength::Absolute(max)) if length > px(0.0) => {
                    max.to_pixels(rem_size) / length
                }
                _ => 1.0,
            };
            let scale = fit(style.max_size.width, intrinsic.width)
                .min(fit(style.max_size.height, intrinsic.height))
                .min(1.0);
            style.size = intrinsic.map(|length| (length * scale).into());
        }
        (Length::Auto, Length::Definite(DefiniteLength::Absolute(height))) => {
            style.size.width = (height.to_pixels(rem_size) * ratio).into();
        }
        (Length::Definite(DefiniteLength::Absolute(width)), Length::Auto) => {
            style.size.height = (width.to_pixels(rem_size) / ratio).into();
        }
        (Length::Auto, _) | (_, Length::Auto) => style.aspect_ratio = Some(ratio),
        _ => {}
    }
}

pub(super) fn image(src: Option<&str>, alt: Option<&str>, fit: ObjectFit) -> Media {
    Media {
        source: src.and_then(Source::from_src),
        fit,
        alt: alt.filter(|alt| !alt.is_empty()).map(str::to_owned),
        style: StyleRefinement::default(),
        grayscale: false,
        spin: None,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SvgIcon {
    paths: Vec<(String, BTreeMap<String, Value>)>,
    size: f32,
    stroke_width: f32,
    color: String,
    absolute_stroke_width: bool,
}

impl SvgIcon {
    pub(super) fn size(&self) -> f32 {
        self.size.max(0.0)
    }

    /// The icon as SVG, turned `turn` degrees about its centre.
    fn to_svg(&self, inherited: Hsla, dark: bool, turn: f32) -> String {
        let size = self.size.clamp(0.0, MAX_ICON_SIDE);
        let pixels = (size * 2.0).max(48.0);
        let width = if self.absolute_stroke_width && size > 0.0 {
            self.stroke_width * 24.0 / size
        } else {
            self.stroke_width
        }
        .max(0.0);
        let color = super::style::parse_color(&self.color, dark).unwrap_or(inherited);
        let color = Rgba::from(color);
        let [r, g, b] = [color.r, color.g, color.b].map(|channel| (channel * 255.0).round() as u8);
        let mut svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="{pixels}" height="{pixels}" viewBox="0 0 24 24" color="#{r:02x}{g:02x}{b:02x}" fill="none" stroke="#{r:02x}{g:02x}{b:02x}" stroke-opacity="{}" stroke-width="{width}" stroke-linecap="round" stroke-linejoin="round">"##,
            color.a
        );
        if turn != 0.0 {
            let _ = write!(svg, r#"<g transform="rotate({turn} 12 12)">"#);
        }
        for (tag, attributes) in &self.paths {
            if !matches!(
                tag.as_str(),
                "path" | "circle" | "line" | "rect" | "polyline" | "polygon" | "ellipse"
            ) {
                continue;
            }
            let _ = write!(svg, "<{tag}");
            for (key, value) in attributes {
                if !matches!(
                    key.as_str(),
                    "d" | "cx"
                        | "cy"
                        | "r"
                        | "x"
                        | "y"
                        | "x1"
                        | "x2"
                        | "y1"
                        | "y2"
                        | "width"
                        | "height"
                        | "rx"
                        | "ry"
                        | "points"
                        | "transform"
                        | "stroke"
                        | "fill"
                        | "opacity"
                ) {
                    continue;
                }
                let escaped = match value {
                    Value::String(value) => value
                        .replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('"', "&quot;"),
                    Value::Number(value) => value.to_string(),
                    _ => continue,
                };
                let _ = write!(svg, " {key}=\"{escaped}\"");
            }
            svg.push_str("/>");
        }
        if turn != 0.0 {
            svg.push_str("</g>");
        }
        svg.push_str("</svg>");
        svg
    }
}

pub(super) fn icon(icon: &SvgIcon, color: Hsla, fit: ObjectFit, dark: bool, spin: bool) -> Media {
    let spin = (spin && !*FREEZE_SPIN).then(|| {
        (0..SPIN_FRAMES)
            .map(|i| Source::Icon(icon.to_svg(color, dark, i as f32 * 360.0 / SPIN_FRAMES as f32)))
            .collect()
    });
    Media {
        source: Some(Source::Icon(icon.to_svg(color, dark, 0.0))),
        fit,
        alt: None,
        style: StyleRefinement::default(),
        grayscale: false,
        spin,
    }
    .size(px(icon.size()))
}

#[cfg(test)]
mod tests {
    use std::{io::Write, net::TcpListener, thread};

    use gpui::{rgb, size};
    use serde_json::json;

    use super::*;

    fn gif(delays_ms: &[u32]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = image::codecs::gif::GifEncoder::new(&mut bytes);
        for (i, ms) in delays_ms.iter().enumerate() {
            let rgba = RgbaImage::from_pixel(2, 2, image::Rgba([i as u8 * 40, 0, 0, 255]));
            encoder
                .encode_frame(Frame::from_parts(
                    rgba,
                    0,
                    0,
                    Delay::from_numer_denom_ms(*ms, 1),
                ))
                .unwrap();
        }
        drop(encoder);
        bytes
    }

    #[test]
    fn gif_frames_fit_their_budget() {
        // 2x2 frames are 16 bytes each
        for (delays, max_bytes, want) in [
            (vec![50], 1024, None),
            (vec![50, 0, 70], 1024, Some(vec![50, 100, 70])),
            (vec![50, 60, 70, 80, 90], 48, Some(vec![110, 150, 90])),
            (vec![50, 60, 70, 80, 90], 32, Some(vec![260, 90])),
        ] {
            let image = decode_gif(&gif(&delays), max_bytes).unwrap();
            let got = image.map(|image| {
                (0..image.frame_count())
                    .map(|i| Duration::from(image.delay(i)).as_millis() as u32)
                    .collect::<Vec<_>>()
            });
            assert_eq!(got, want, "{delays:?} in {max_bytes} bytes");
        }
    }

    #[test]
    fn sources_are_local_paths_loopback_or_remote_network_images() {
        for src in ["./pixel.png", "/tmp/pixel.png", "file:///tmp/pixel.png"] {
            assert!(
                matches!(Source::from_src(src), Some(Source::File(_))),
                "{src}"
            );
        }
        for src in [
            "http://localhost:3000/pixel.png",
            "http://127.0.0.1/pixel.png",
            "http://[::1]/pixel.png",
            "https://localhost/pixel.png",
            "https://[::1]/pixel.png",
        ] {
            assert!(
                matches!(Source::from_src(src), Some(Source::Http(_))),
                "{src}"
            );
        }
        for src in [
            "http://localhost.example/pixel.png",
            "http://192.168.1.1/pixel.png",
            "https://example.test/pixel.png",
        ] {
            assert!(
                matches!(Source::from_src(src), Some(Source::Remote(_))),
                "{src}"
            );
        }
        let base = Some("http://127.0.0.1:4000");
        match Source::from_src_with("/api/plugins/k8s/icon/argo", base) {
            Some(Source::Http(url)) => assert_eq!(
                url.as_str(),
                "http://127.0.0.1:4000/api/plugins/k8s/icon/argo"
            ),
            _ => panic!("a root-relative src loads from the backend"),
        }
        assert!(matches!(
            Source::from_src_with("/tmp", base),
            Some(Source::File(_))
        ));
        for src in [
            "",
            "http://localhost@example.test/pixel.png",
            "http://user@localhost/pixel.png",
            "file://example.test/pixel.png",
            "ftp://example.test/pixel.png",
        ] {
            assert!(Source::from_src(src).is_none(), "{src}");
        }
    }

    #[test]
    fn loads_percent_encoded_svg_and_renders_tinted_lucide_geometry() {
        let source = Source::from_src(
            "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='1'%20height='1'%3E%3Crect%20width='1'%20height='1'%20fill='red'/%3E%3C/svg%3E",
        )
        .unwrap();
        let image = decode(&source.read().unwrap()).unwrap();
        assert_eq!(image.as_bytes(0), Some([0, 0, 255, 255].as_slice()));

        let icon: SvgIcon = serde_json::from_value(json!({
            "paths": [["line", { "x1": 2, "y1": 12, "x2": 22, "y2": 12 }]],
            "size": 32,
            "strokeWidth": 2,
            "color": "currentColor",
            "absoluteStrokeWidth": true
        }))
        .unwrap();
        let svg = icon.to_svg(rgb(0x0011_aaff).into(), false, 0.0);
        assert!(svg.contains("stroke-width=\"1.5\""));
        let image = decode(svg.as_bytes()).unwrap();
        assert!(
            image
                .as_bytes(0)
                .unwrap()
                .as_chunks::<4>()
                .0
                .contains(&[0xff, 0xaa, 0x11, 0xff])
        );
        let explicit = SvgIcon {
            color: "#f43f5e".to_owned(),
            ..icon
        };
        assert!(
            explicit
                .to_svg(rgb(0x0011_aaff).into(), false, 0.0)
                .contains("stroke=\"#f43f5e\"")
        );
    }

    #[test]
    fn mips_halve_images_painted_under_a_quarter_size() {
        for (source, target, level) in [
            ((512, 512), (26.0, 26.0), 4),
            ((512, 512), (100.0, 100.0), 2),
            ((512, 512), (130.0, 130.0), 0),
            ((1000, 100), (100.0, 100.0), 0),
            ((512, 512), (0.0, 26.0), 0),
        ] {
            assert_eq!(mip_level(source, target), level, "{source:?} on {target:?}");
        }
        // an opaque red pixel beside a clear one stays red, half covered
        let image = RgbaImage::from_raw(2, 1, vec![0, 0, 255, 255, 0, 0, 0, 0]).unwrap();
        let halved = halve(&RenderImage::new([Frame::new(image)]), 1).unwrap();
        assert_eq!(halved.dimensions(), (1, 1));
        let [blue, green, red, alpha] = halved.get_pixel(0, 0).0;
        assert_eq!((blue, green, red), (0, 0, 255));
        assert!((120..=135).contains(&alpha), "{alpha}");
    }

    #[test]
    fn cover_crops_the_center_before_scaling() {
        let mut image = RgbaImage::new(4, 2);
        image
            .pixels_mut()
            .enumerate()
            .for_each(|(index, pixel)| pixel.0 = [index as u8, 0, 0, 255]);
        let image = RenderImage::new([Frame::new(image)]);
        let crop = Crop::cover(4, 2, size(px(70.0), px(70.0))).unwrap();
        let result = crop.image(&image, 4);
        let pixels: Vec<_> = result
            .as_bytes(0)
            .unwrap()
            .as_chunks::<4>()
            .0
            .iter()
            .map(|pixel| pixel[0])
            .collect();
        assert_eq!(pixels, [1, 2, 5, 6]);
        assert!(Crop::cover(4, 2, size(px(80.0), px(40.0))).is_none());
    }

    fn serve_once(response: &'static [u8]) -> (Source, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 512]).unwrap();
            stream.write_all(response).unwrap();
        });
        (
            Source::from_src(&format!("http://localhost:{port}/image")).unwrap(),
            server,
        )
    }

    #[test]
    fn a_root_relative_svg_loads_and_decodes_from_the_backend() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 512];
            let read = stream.read(&mut request).unwrap();
            assert!(
                String::from_utf8_lossy(&request[..read])
                    .starts_with("GET /api/plugins/k8s/icon/argo ")
            );
            let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="#EF7B4D"/></svg>"##;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{svg}", svg.len()).unwrap();
        });
        let source = Source::from_src_with("/api/plugins/k8s/icon/argo", Some(&base)).unwrap();
        let image = decode(&source.read().unwrap()).unwrap();
        server.join().unwrap();
        assert_eq!(image.size(0).width.0, 4);
    }

    #[test]
    fn loads_loopback_http_and_rejects_redirects() {
        let (source, server) =
            serve_once(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc");
        assert_eq!(source.read().unwrap(), b"abc");
        server.join().unwrap();

        let (source, server) = serve_once(
            b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let error = source.read().unwrap_err();
        server.join().unwrap();
        assert!(error.to_string().contains("302"));
    }
}
