//! d3-force's simulation ticks in Rust, operation for operation, so a layout matches d3's.
//!
//! `ui/src/force/native.ts` keeps d3's API and calls `force_ticks` with two f64 buffers.
//! state: `[alpha, alpha_target, alpha_decay, velocity_decay, random, ticks, n]`, then
//! `x, y, vx, vy, fx, fy` per node (`fx`/`fy` NaN when free).
//! params: one record per force, in the simulation's order:
//! - link `[1, iterations, m]` + `source, target, distance, strength, bias` per link
//! - many-body `[2, theta2, distance_min2, distance_max2]` + a strength per node
//! - x `[3]` / y `[4]` + `target, strength` per node
//! - collide `[5, strength, iterations]` + a radius per node
//! - label boxes `[6, push, pick_every, tick]` + `label, r, w, fs, h, half` per node, a side per node, an order per node
//! - rings `[7, ring]` + `root, depth` per node (root -1 for none)
//!
//! `alpha`, `random`, the nodes and the label boxes' `tick`, sides and order are written back.
#![allow(
    clippy::many_single_char_names,
    clippy::float_cmp,
    unsafe_code,
    reason = "d3-force port: same names and exact comparisons as d3; FFI export"
)]
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "d3-force port: indices and coordinates are small non-negative values"
)]

use std::ffi::{CStr, c_char};

const HEADER: usize = 7;
const NODE: usize = 6;
const NONE: u32 = u32::MAX;

struct Lcg(f64);

impl Lcg {
    // d3's lcg: a * s stays below 2^53, so the f64 arithmetic is exact
    fn next(&mut self) -> f64 {
        self.0 = (1_664_525.0 * self.0 + 1_013_904_223.0) % 4_294_967_296.0;
        self.0 / 4_294_967_296.0
    }

    fn jiggle(&mut self) -> f64 {
        (self.next() - 0.5) * 1e-6
    }
}

struct Nodes<'a>(&'a mut [f64]);

impl Nodes<'_> {
    fn len(&self) -> usize {
        self.0.len() / NODE
    }
    fn x(&self, i: usize) -> f64 {
        self.0[i * NODE]
    }
    fn y(&self, i: usize) -> f64 {
        self.0[i * NODE + 1]
    }
    fn vx(&mut self, i: usize) -> &mut f64 {
        &mut self.0[i * NODE + 2]
    }
    fn vy(&mut self, i: usize) -> &mut f64 {
        &mut self.0[i * NODE + 3]
    }
}

// d3-quadtree: leaves chain coincident points through `next`, the last added first
#[derive(Clone, Copy)]
struct Quad {
    kids: [u32; 4],
    internal: bool,
    data: u32,
    next: u32,
    x: f64,
    y: f64,
    value: f64,
    r: f64,
}

#[derive(Default)]
struct Tree {
    quads: Vec<Quad>,
    root: u32,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
}

impl Tree {
    fn quad(&mut self, internal: bool, data: u32) -> u32 {
        self.quads.push(Quad {
            kids: [NONE; 4],
            internal,
            data,
            next: NONE,
            x: 0.0,
            y: 0.0,
            value: 0.0,
            r: 0.0,
        });
        (self.quads.len() - 1) as u32
    }

    // quadtree(nodes, x, y): addAll
    fn build(&mut self, xs: &[f64], ys: &[f64]) {
        self.quads.clear();
        self.root = NONE;
        (self.x0, self.y0, self.x1, self.y1) = (f64::NAN, f64::NAN, f64::NAN, f64::NAN);
        let (mut x0, mut y0, mut x1, mut y1) = (
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        );
        for (&x, &y) in xs.iter().zip(ys) {
            if x.is_nan() || y.is_nan() {
                continue;
            }
            if x < x0 {
                x0 = x;
            }
            if x > x1 {
                x1 = x;
            }
            if y < y0 {
                y0 = y;
            }
            if y > y1 {
                y1 = y;
            }
        }
        if x0 > x1 || y0 > y1 {
            return;
        }
        self.cover(x0, y0);
        self.cover(x1, y1);
        for i in 0..xs.len() {
            self.add(xs[i], ys[i], i as u32, xs, ys);
        }
    }

    fn cover(&mut self, x: f64, y: f64) {
        if x.is_nan() || y.is_nan() {
            return;
        }
        let (mut x0, mut y0, mut x1, mut y1) = (self.x0, self.y0, self.x1, self.y1);
        if x0.is_nan() {
            x0 = x.floor();
            x1 = x0 + 1.0;
            y0 = y.floor();
            y1 = y0 + 1.0;
        } else {
            let mut z = x1 - x0;
            if z == 0.0 || z.is_nan() {
                z = 1.0;
            }
            // d3 wraps the root only when it is internal; a lone leaf keeps its place
            let wrap = self.root != NONE && self.quads[self.root as usize].internal;
            let mut node = self.root;
            while x0 > x || x >= x1 || y0 > y || y >= y1 {
                let i = usize::from(y < y0) << 1 | usize::from(x < x0);
                if wrap {
                    let parent = self.quad(true, NONE);
                    self.quads[parent as usize].kids[i] = node;
                    node = parent;
                }
                z *= 2.0;
                match i {
                    0 => (x1, y1) = (x0 + z, y0 + z),
                    1 => (x0, y1) = (x1 - z, y0 + z),
                    2 => (x1, y0) = (x0 + z, y1 - z),
                    _ => (x0, y0) = (x1 - z, y1 - z),
                }
            }
            if wrap {
                self.root = node;
            }
        }
        (self.x0, self.y0, self.x1, self.y1) = (x0, y0, x1, y1);
    }

    fn add(&mut self, x: f64, y: f64, d: u32, xs: &[f64], ys: &[f64]) {
        if x.is_nan() || y.is_nan() {
            return;
        }
        let leaf = self.quad(false, d);
        if self.root == NONE {
            self.root = leaf;
            return;
        }
        let (mut x0, mut y0, mut x1, mut y1) = (self.x0, self.y0, self.x1, self.y1);
        let mut node = self.root;
        let mut parent = NONE;
        let mut i = 0;
        while self.quads[node as usize].internal {
            let xm = f64::midpoint(x0, x1);
            let right = x >= xm;
            if right {
                x0 = xm;
            } else {
                x1 = xm;
            }
            let ym = f64::midpoint(y0, y1);
            let bottom = y >= ym;
            if bottom {
                y0 = ym;
            } else {
                y1 = ym;
            }
            parent = node;
            i = usize::from(bottom) << 1 | usize::from(right);
            node = self.quads[parent as usize].kids[i];
            if node == NONE {
                self.quads[parent as usize].kids[i] = leaf;
                return;
            }
        }
        let old = self.quads[node as usize].data as usize;
        let (xp, yp) = (xs[old], ys[old]);
        if x == xp && y == yp {
            self.quads[leaf as usize].next = node;
            if parent == NONE {
                self.root = leaf;
            } else {
                self.quads[parent as usize].kids[i] = leaf;
            }
            return;
        }
        let j = loop {
            let split = self.quad(true, NONE);
            if parent == NONE {
                self.root = split;
            } else {
                self.quads[parent as usize].kids[i] = split;
            }
            parent = split;
            let xm = f64::midpoint(x0, x1);
            let right = x >= xm;
            if right {
                x0 = xm;
            } else {
                x1 = xm;
            }
            let ym = f64::midpoint(y0, y1);
            let bottom = y >= ym;
            if bottom {
                y0 = ym;
            } else {
                y1 = ym;
            }
            i = usize::from(bottom) << 1 | usize::from(right);
            let j = usize::from(yp >= ym) << 1 | usize::from(xp >= xm);
            if i != j {
                break j;
            }
        };
        self.quads[parent as usize].kids[j] = node;
        self.quads[parent as usize].kids[i] = leaf;
    }

    // visitAfter: children before their parent
    fn post_order(&self, out: &mut Vec<u32>) {
        out.clear();
        if self.root == NONE {
            return;
        }
        let mut stack = vec![self.root];
        while let Some(q) = stack.pop() {
            let quad = &self.quads[q as usize];
            if quad.internal {
                stack.extend(quad.kids.iter().copied().filter(|&k| k != NONE));
            }
            out.push(q);
        }
        out.reverse();
    }

    // visit: pre-order, children 0..3, skipping a quad's children when `f` returns true
    fn visit(
        &self,
        stack: &mut Vec<(u32, f64, f64, f64, f64)>,
        mut f: impl FnMut(&Quad, f64, f64, f64, f64) -> bool,
    ) {
        stack.clear();
        if self.root != NONE {
            stack.push((self.root, self.x0, self.y0, self.x1, self.y1));
        }
        while let Some((q, x0, y0, x1, y1)) = stack.pop() {
            let quad = &self.quads[q as usize];
            if !f(quad, x0, y0, x1, y1) && quad.internal {
                let (xm, ym) = (f64::midpoint(x0, x1), f64::midpoint(y0, y1));
                let k = quad.kids;
                if k[3] != NONE {
                    stack.push((k[3], xm, ym, x1, y1));
                }
                if k[2] != NONE {
                    stack.push((k[2], x0, ym, xm, y1));
                }
                if k[1] != NONE {
                    stack.push((k[1], xm, y0, x1, ym));
                }
                if k[0] != NONE {
                    stack.push((k[0], x0, y0, xm, ym));
                }
            }
        }
    }
}

#[derive(Default)]
struct Scratch {
    tree: Tree,
    order: Vec<u32>,
    stack: Vec<(u32, f64, f64, f64, f64)>,
    xs: Vec<f64>,
    ys: Vec<f64>,
    boxes: Vec<[f64; 4]>,
    starts: Vec<usize>,
    lefts: Vec<f64>,
}

#[allow(clippy::mut_mut, reason = "advances the caller's slice cursor")]
fn take<'a>(params: &mut &'a mut [f64], len: usize) -> Result<&'a mut [f64], &'static CStr> {
    if params.len() < len {
        return Err(c"truncated force record");
    }
    let (head, rest) = std::mem::take(params).split_at_mut(len);
    *params = rest;
    Ok(head)
}

fn link(nodes: &mut Nodes, rec: &[f64], links: &[f64], alpha: f64, rng: &mut Lcg) {
    for _ in 0..rec[1] as usize {
        for l in links.as_chunks::<5>().0 {
            let (s, t) = (l[0] as usize, l[1] as usize);
            let mut x = nodes.x(t) + nodes.0[t * NODE + 2] - nodes.x(s) - nodes.0[s * NODE + 2];
            if x == 0.0 || x.is_nan() {
                x = rng.jiggle();
            }
            let mut y = nodes.y(t) + nodes.0[t * NODE + 3] - nodes.y(s) - nodes.0[s * NODE + 3];
            if y == 0.0 || y.is_nan() {
                y = rng.jiggle();
            }
            let mut d = (x * x + y * y).sqrt();
            d = (d - l[2]) / d * alpha * l[3];
            x *= d;
            y *= d;
            let b = l[4];
            *nodes.vx(t) -= x * b;
            *nodes.vy(t) -= y * b;
            let b = 1.0 - b;
            *nodes.vx(s) += x * b;
            *nodes.vy(s) += y * b;
        }
    }
}

fn many_body(
    nodes: &mut Nodes,
    rec: &[f64],
    strengths: &[f64],
    alpha: f64,
    rng: &mut Lcg,
    s: &mut Scratch,
) {
    let (theta2, min2, max2) = (rec[1], rec[2], rec[3]);
    let n = nodes.len();
    s.xs.clear();
    s.ys.clear();
    s.xs.extend((0..n).map(|i| nodes.x(i)));
    s.ys.extend((0..n).map(|i| nodes.y(i)));
    s.tree.build(&s.xs, &s.ys);
    s.tree.post_order(&mut s.order);
    for &q in &s.order {
        let quad = s.tree.quads[q as usize];
        let mut strength = 0.0;
        if quad.internal {
            let (mut weight, mut x, mut y) = (0.0, 0.0, 0.0);
            for k in quad.kids {
                if k == NONE {
                    continue;
                }
                let child = &s.tree.quads[k as usize];
                let c = child.value.abs();
                // `(c = Math.abs(q.value))` is falsy for 0 and NaN
                if c != 0.0 && !c.is_nan() {
                    strength += child.value;
                    weight += c;
                    x += c * child.x;
                    y += c * child.y;
                }
            }
            let quad = &mut s.tree.quads[q as usize];
            quad.x = x / weight;
            quad.y = y / weight;
        } else {
            let d = quad.data as usize;
            let quad = &mut s.tree.quads[q as usize];
            quad.x = s.xs[d];
            quad.y = s.ys[d];
            let mut at = q;
            loop {
                let leaf = &s.tree.quads[at as usize];
                strength += strengths[leaf.data as usize];
                if leaf.next == NONE {
                    break;
                }
                at = leaf.next;
            }
        }
        s.tree.quads[q as usize].value = strength;
    }
    let tree = &s.tree;
    for i in 0..n {
        let (nx, ny) = (nodes.x(i), nodes.y(i));
        let (mut vx, mut vy) = (nodes.0[i * NODE + 2], nodes.0[i * NODE + 3]);
        tree.visit(&mut s.stack, |quad, x1, _, x2, _| {
            if quad.value == 0.0 || quad.value.is_nan() {
                return true;
            }
            let (mut x, mut y) = (quad.x - nx, quad.y - ny);
            let w = x2 - x1;
            let mut l = x * x + y * y;
            if w * w / theta2 < l {
                if l < max2 {
                    if x == 0.0 {
                        x = rng.jiggle();
                        l += x * x;
                    }
                    if y == 0.0 {
                        y = rng.jiggle();
                        l += y * y;
                    }
                    if l < min2 {
                        l = (min2 * l).sqrt();
                    }
                    vx += x * quad.value * alpha / l;
                    vy += y * quad.value * alpha / l;
                }
                return true;
            } else if quad.internal || l >= max2 {
                return false;
            }
            if quad.data as usize != i || quad.next != NONE {
                if x == 0.0 {
                    x = rng.jiggle();
                    l += x * x;
                }
                if y == 0.0 {
                    y = rng.jiggle();
                    l += y * y;
                }
                if l < min2 {
                    l = (min2 * l).sqrt();
                }
            }
            let mut leaf = quad;
            loop {
                if leaf.data as usize != i {
                    let w = strengths[leaf.data as usize] * alpha / l;
                    vx += x * w;
                    vy += y * w;
                }
                if leaf.next == NONE {
                    break;
                }
                leaf = &tree.quads[leaf.next as usize];
            }
            false
        });
        *nodes.vx(i) = vx;
        *nodes.vy(i) = vy;
    }
}

fn toward(nodes: &mut Nodes, axis: usize, targets: &[f64], alpha: f64) {
    for (i, t) in targets.as_chunks::<2>().0.iter().enumerate() {
        let at = nodes.0[i * NODE + axis];
        nodes.0[i * NODE + 2 + axis] += (t[0] - at) * t[1] * alpha;
    }
}

fn collide(nodes: &mut Nodes, rec: &[f64], radii: &[f64], rng: &mut Lcg, s: &mut Scratch) {
    let strength = rec[1];
    let n = nodes.len();
    for _ in 0..rec[2] as usize {
        s.xs.clear();
        s.ys.clear();
        s.xs.extend((0..n).map(|i| nodes.x(i) + nodes.0[i * NODE + 2]));
        s.ys.extend((0..n).map(|i| nodes.y(i) + nodes.0[i * NODE + 3]));
        s.tree.build(&s.xs, &s.ys);
        s.tree.post_order(&mut s.order);
        for &q in &s.order {
            let quad = s.tree.quads[q as usize];
            let r = if quad.internal {
                let mut r = 0.0;
                for k in quad.kids {
                    if k != NONE && s.tree.quads[k as usize].r > r {
                        r = s.tree.quads[k as usize].r;
                    }
                }
                r
            } else {
                radii[quad.data as usize]
            };
            s.tree.quads[q as usize].r = r;
        }
        let tree = &s.tree;
        for i in 0..n {
            let ri = radii[i];
            let ri2 = ri * ri;
            let xi = nodes.x(i) + nodes.0[i * NODE + 2];
            let yi = nodes.y(i) + nodes.0[i * NODE + 3];
            tree.visit(&mut s.stack, |quad, x0, y0, x1, y1| {
                let mut rj = quad.r;
                let mut r = ri + rj;
                if !quad.internal {
                    let j = quad.data as usize;
                    if j > i {
                        let mut x = xi - nodes.x(j) - nodes.0[j * NODE + 2];
                        let mut y = yi - nodes.y(j) - nodes.0[j * NODE + 3];
                        let mut l = x * x + y * y;
                        if l < r * r {
                            if x == 0.0 {
                                x = rng.jiggle();
                                l += x * x;
                            }
                            if y == 0.0 {
                                y = rng.jiggle();
                                l += y * y;
                            }
                            l = l.sqrt();
                            l = (r - l) / l * strength;
                            x *= l;
                            rj *= rj;
                            r = rj / (ri2 + rj);
                            nodes.0[i * NODE + 2] += x * r;
                            y *= l;
                            nodes.0[i * NODE + 3] += y * r;
                            r = 1.0 - r;
                            nodes.0[j * NODE + 2] -= x * r;
                            nodes.0[j * NODE + 3] -= y * r;
                        }
                    }
                    return false;
                }
                x0 > xi + r || x1 < xi - r || y0 > yi + r || y1 < yi - r
            });
        }
    }
}

// the k8s graph's dot-plus-label box with the label on `side` (r, l, t, b)
fn label_box(x: f64, y: f64, g: &[f64], side: f64) -> [f64; 4] {
    let (r, w, fs, h, half) = (g[1], g[2], g[3], g[4], g[5]);
    if g[0] == 0.0 {
        return [x - r - 2.0, x + r + 2.0, y - h, y + h];
    }
    match side as u8 {
        0 => [x - r - 2.0, x + r + 4.0 + w + 2.0, y - h, y + h],
        1 => [x - r - 4.0 - w - 2.0, x + r + 2.0, y - h, y + h],
        2 => [x - half, x + half, y - r - 4.0 - fs - 2.0, y + r + 2.0],
        _ => [x - half, x + half, y - r - 2.0, y + r + 4.0 + fs + 2.0],
    }
}

fn overlap(a: &[f64; 4], b: &[f64; 4]) -> f64 {
    let max0 = |v: f64| if v > 0.0 { v } else { 0.0 };
    max0(a[1].min(b[1]) - a[0].max(b[0])) * max0(a[3].min(b[3]) - a[2].max(b[2]))
}

fn label_boxes(nodes: &mut Nodes, rec: &mut [f64], body: &mut [f64], s: &mut Scratch) {
    let n = nodes.len();
    let (push, every) = (rec[1], rec[2]);
    let (geometry, rest) = body.split_at_mut(n * 6);
    let (sides, order) = rest.split_at_mut(n);
    let tick = rec[3];
    rec[3] += 1.0;
    if tick % every == 0.0 {
        s.boxes.clear();
        s.boxes.extend(
            (0..n).map(|i| label_box(nodes.x(i), nodes.y(i), &geometry[i * 6..], sides[i])),
        );
        s.starts.clear();
        s.starts.extend(0..n);
        s.starts.sort_by(|&a, &b| {
            s.boxes[a][0]
                .partial_cmp(&s.boxes[b][0])
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        s.lefts.clear();
        s.lefts.extend(s.starts.iter().map(|&i| s.boxes[i][0]));
        let widest = s.boxes.iter().fold(0.0f64, |w, b| w.max(b[1] - b[0]));
        for i in 0..n {
            let g = &geometry[i * 6..i * 6 + 6];
            if g[0] == 0.0 {
                continue;
            }
            let cost = |side: f64| {
                let c = label_box(nodes.x(i), nodes.y(i), g, side);
                let (mut lo, mut hi) = (0, s.lefts.len());
                while lo < hi {
                    let mid = usize::midpoint(lo, hi);
                    if s.lefts[mid] < c[0] - widest {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                let mut sum = 0.0;
                let mut k = lo;
                while k < s.lefts.len() && s.lefts[k] < c[1] {
                    if s.starts[k] != i {
                        sum += overlap(&c, &s.boxes[s.starts[k]]);
                    }
                    k += 1;
                }
                sum
            };
            let now = cost(sides[i]);
            if now == 0.0 {
                continue;
            }
            let (mut best, mut best_cost) = (sides[i], now);
            for side in 0..4 {
                let c = cost(f64::from(side));
                if c < best_cost * 0.7 {
                    best = f64::from(side);
                    best_cost = c;
                }
            }
            sides[i] = best;
        }
    }
    // boxes by left edge, kept sorted from the last tick by insertion sort
    s.boxes.clear();
    s.boxes
        .extend((0..n).map(|i| label_box(nodes.x(i), nodes.y(i), &geometry[i * 6..], sides[i])));
    for k in 1..n {
        let i = order[k];
        let at = s.boxes[i as usize][0];
        let mut m = k as isize - 1;
        while m >= 0 && s.boxes[order[m as usize] as usize][0] > at {
            order[m as usize + 1] = order[m as usize];
            m -= 1;
        }
        order[(m + 1) as usize] = i;
    }
    for k in 0..n {
        let i = order[k] as usize;
        let bi = s.boxes[i];
        let mut m = k + 1;
        while m < n && s.boxes[order[m] as usize][0] < bi[1] {
            let j = order[m] as usize;
            m += 1;
            let bj = s.boxes[j];
            let ox = bi[1].min(bj[1]) - bi[0].max(bj[0]);
            let oy = bi[3].min(bj[3]) - bi[2].max(bj[2]);
            if ox <= 0.0 || oy <= 0.0 {
                continue;
            }
            if oy <= ox {
                let s = oy * 0.5 * push;
                let sign = if nodes.y(i) < nodes.y(j) { -1.0 } else { 1.0 };
                *nodes.vy(i) += sign * s;
                *nodes.vy(j) -= sign * s;
            } else {
                let s = ox * 0.5 * push;
                let sign = if nodes.x(i) < nodes.x(j) { -1.0 } else { 1.0 };
                *nodes.vx(i) += sign * s;
                *nodes.vx(j) -= sign * s;
            }
        }
    }
}

// Hermes's Math.hypot (scaled, Kahan-summed), not libm's, so rings match d3 under Hermes
fn js_hypot(a: f64, b: f64) -> f64 {
    if a.is_infinite() || b.is_infinite() {
        return f64::INFINITY;
    }
    if a.is_nan() || b.is_nan() {
        return f64::NAN;
    }
    let max = a.abs().max(b.abs());
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut c) = (0.0f64, 0.0f64);
    for v in [a, b] {
        let y = (v / max) * (v / max) - c;
        let t = sum + y;
        c = (t - sum) - y;
        sum = t;
    }
    sum.sqrt() * max
}

fn rings(nodes: &mut Nodes, ring: f64, info: &[f64], alpha: f64) {
    for (i, r) in info.as_chunks::<2>().0.iter().enumerate() {
        let (root, depth) = (r[0], r[1]);
        if root < 0.0 || depth == 0.0 {
            continue;
        }
        let root = root as usize;
        let (dx, dy) = (nodes.x(i) - nodes.x(root), nodes.y(i) - nodes.y(root));
        let mut d = js_hypot(dx, dy);
        if d == 0.0 || d.is_nan() {
            d = 1.0;
        }
        let k = (depth * ring - d) / d * 0.5 * alpha;
        *nodes.vx(i) += dx * k;
        *nodes.vy(i) += dy * k;
    }
}

/// Runs `state[5]` ticks of the simulation the buffers describe.
pub(crate) fn run(state: &mut [f64], params: &mut [f64]) -> Result<(), &'static CStr> {
    if state.len() < HEADER {
        return Err(c"truncated simulation state");
    }
    let (head, body) = state.split_at_mut(HEADER);
    let n = head[6] as usize;
    if body.len() != n * NODE {
        return Err(c"node count does not match the state");
    }
    let mut nodes = Nodes(body);
    let (target, decay, velocity) = (head[1], head[2], head[3]);
    let mut rng = Lcg(head[4]);
    let mut scratch = Scratch::default();
    for _ in 0..head[5] as usize {
        head[0] += (target - head[0]) * decay;
        let alpha = head[0];
        let mut rest = &mut *params;
        while !rest.is_empty() {
            let kind = rest[0];
            match kind as u8 {
                1 => {
                    let rec = take(&mut rest, 3)?;
                    let m = rec[2] as usize;
                    let links = take(&mut rest, m * 5)?;
                    if links
                        .as_chunks::<5>()
                        .0
                        .iter()
                        .any(|l| l[0] as usize >= n || l[1] as usize >= n)
                    {
                        return Err(c"link to a missing node");
                    }
                    link(&mut nodes, rec, links, alpha, &mut rng);
                }
                2 => {
                    let rec = take(&mut rest, 4)?;
                    let strengths = take(&mut rest, n)?;
                    many_body(&mut nodes, rec, strengths, alpha, &mut rng, &mut scratch);
                }
                3 | 4 => {
                    take(&mut rest, 1)?;
                    toward(
                        &mut nodes,
                        kind as usize - 3,
                        take(&mut rest, n * 2)?,
                        alpha,
                    );
                }
                5 => {
                    let rec = take(&mut rest, 3)?;
                    let radii = take(&mut rest, n)?;
                    collide(&mut nodes, rec, radii, &mut rng, &mut scratch);
                }
                6 => {
                    let rec = take(&mut rest, 4)?;
                    let body = take(&mut rest, n * 8)?;
                    if body[n * 7..].iter().any(|&o| o as usize >= n) {
                        return Err(c"label order names a missing node");
                    }
                    label_boxes(&mut nodes, rec, body, &mut scratch);
                }
                7 => {
                    let ring = take(&mut rest, 2)?[1];
                    let info = take(&mut rest, n * 2)?;
                    if info.as_chunks::<2>().0.iter().any(|r| r[0] >= n as f64) {
                        return Err(c"ring root names a missing node");
                    }
                    rings(&mut nodes, ring, info, alpha);
                }
                _ => return Err(c"unknown force kind"),
            }
        }
        for i in 0..n {
            let at = i * NODE;
            let b = &mut nodes.0[at..at + NODE];
            if b[4].is_nan() {
                b[2] *= velocity;
                b[0] += b[2];
            } else {
                b[0] = b[4];
                b[2] = 0.0;
            }
            if b[5].is_nan() {
                b[3] *= velocity;
                b[1] += b[3];
            } else {
                b[1] = b[5];
                b[3] = 0.0;
            }
        }
    }
    head[4] = rng.0;
    Ok(())
}

/// The `__trameForceTicks` host function: null, or why the buffers were refused.
#[unsafe(no_mangle)]
pub(crate) extern "C" fn force_ticks(
    state: *mut f64,
    state_len: usize,
    params: *mut f64,
    params_len: usize,
) -> *const c_char {
    if state.is_null() || (params.is_null() && params_len > 0) {
        return c"missing simulation buffers".as_ptr();
    }
    // SAFETY: the bridge passes two distinct, aligned JS ArrayBuffers that stay alive for the call
    let state = unsafe { std::slice::from_raw_parts_mut(state, state_len) };
    let params: &mut [f64] = if params_len == 0 {
        Default::default()
    } else {
        unsafe { std::slice::from_raw_parts_mut(params, params_len) }
    };
    match run(state, params) {
        Ok(()) => std::ptr::null(),
        Err(error) => error.as_ptr(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numbers(line: &str) -> Vec<f64> {
        line.split_whitespace()
            .map(|v| v.parse().expect("a number"))
            .collect()
    }

    // a fixture is three lines: the state and params `native.ts` sends, then x, y, vx, vy per node after d3's ticks
    fn check(text: &str) -> (usize, f64) {
        let mut lines = text.lines();
        let mut state = numbers(lines.next().unwrap());
        let mut params = numbers(lines.next().unwrap());
        let expected = numbers(lines.next().unwrap());
        run(&mut state, &mut params).unwrap();
        let mut exact = 0;
        let mut worst = 0.0f64;
        for (i, e) in expected.as_chunks::<4>().0.iter().enumerate() {
            let got = &state[HEADER + i * NODE..HEADER + i * NODE + 4];
            exact += usize::from(got == e);
            for k in 0..4 {
                worst = worst.max((got[k] - e[k]).abs());
            }
        }
        (exact, worst)
    }

    #[test]
    fn matches_d3() {
        let text = include_str!("force/fixture.txt");
        let nodes = text.lines().nth(2).unwrap().split_whitespace().count() / 4;
        let (exact, worst) = check(text);
        assert_eq!(
            (exact, worst),
            (nodes, 0.0),
            "{exact} of {nodes} nodes exact, worst diff {worst}"
        );
    }

    #[test]
    fn matches_d3_on_local_fixtures() {
        let Some(dir) = std::env::var_os("FORCE_FIXTURES") else {
            return;
        };
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap();
            let nodes = text.lines().nth(2).unwrap().split_whitespace().count() / 4;
            let started = std::time::Instant::now();
            let (exact, worst) = check(&text);
            let ms = started.elapsed().as_secs_f64() * 1000.0;
            println!(
                "{}: {exact} of {nodes} nodes exact, worst diff {worst:e}, {ms:.0} ms",
                path.display()
            );
        }
    }

    #[test]
    fn refuses_bad_buffers() {
        let mut state = vec![
            1.0,
            0.0,
            0.02,
            0.6,
            1.0,
            1.0,
            2.0,
            0.0,
            0.0,
            0.0,
            0.0,
            f64::NAN,
            f64::NAN,
        ];
        assert_eq!(
            run(&mut state, &mut []),
            Err(c"node count does not match the state")
        );
        state.extend([1.0, 1.0, 0.0, 0.0, f64::NAN, f64::NAN]);
        assert_eq!(
            run(
                &mut state.clone(),
                &mut [1.0, 1.0, 1.0, 0.0, 5.0, 30.0, 1.0, 0.5]
            ),
            Err(c"link to a missing node")
        );
        assert_eq!(
            run(&mut state.clone(), &mut [9.0]),
            Err(c"unknown force kind")
        );
        assert_eq!(
            run(&mut state, &mut [2.0, 0.81, 1.0]),
            Err(c"truncated force record")
        );
    }
}
