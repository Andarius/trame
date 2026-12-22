// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

export const termFontSize = (size: number) => Math.min(32, Math.max(8, size));
// what a window adds to `size` px once zoomed by `by` px; `by` 0: back to `size`
export const zoomBy = (size: number, zoom: number, by: number) => by && termFontSize(termFontSize(size + zoom) + by) - size;
