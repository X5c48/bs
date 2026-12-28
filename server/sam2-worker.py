#!/usr/bin/env python3
"""Persistent SAM 2.1 segmentation worker for Wuying (物映).
Communicates via line-delimited JSON over stdin/stdout.
Uses only PyTorch, Transformers, PIL, and NumPy from 毕设 ComfyUI's .venv (zero cv2/extra installs).
"""
import base64
import hashlib
import io
import json
import os
import sys
import time
import traceback

import numpy as np
from PIL import Image
try:
    from scipy import ndimage
except ImportError:
    ndimage = None
import torch
from transformers import Sam2Model, Sam2Processor

MODEL_ID = os.environ.get("WUYING_SAM2_MODEL", "facebook/sam2.1-hiera-small")

_processor = None
_model = None
_device = None
_dtype = None
_embed_cache = {}
_embed_order = []


def pick_device():
    if torch.cuda.is_available():
        try:
            free_bytes, _ = torch.cuda.mem_get_info()
            if free_bytes >= 900 * 1024 * 1024:
                dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
                return torch.device("cuda"), dtype
        except Exception:
            pass
    return torch.device("cpu"), torch.float32


def ensure_loaded():
    global _processor, _model, _device, _dtype
    if _model is None:
        t0 = time.perf_counter()
        _device, _dtype = pick_device()
        try:
            _processor = Sam2Processor.from_pretrained(MODEL_ID, local_files_only=True)
            _model = Sam2Model.from_pretrained(MODEL_ID, local_files_only=True, torch_dtype=_dtype)
        except Exception:
            os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
            _processor = Sam2Processor.from_pretrained(MODEL_ID)
            _model = Sam2Model.from_pretrained(MODEL_ID, torch_dtype=_dtype)
        _model = _model.to(_device).eval()
        sys.stderr.write(
            f"[sam2-worker] loaded {MODEL_ID} on {_device} ({_dtype}) in {time.perf_counter()-t0:.2f}s\n"
        )
        sys.stderr.flush()
    else:
        _device, _dtype = pick_device()
        _model = _model.to(device=_device, dtype=_dtype).eval()


def release_vram():
    global _model
    if _model is not None and _device is not None and _device.type == "cuda":
        try:
            _model = _model.to("cpu")
            _embed_cache.clear()
            _embed_order.clear()
            torch.cuda.empty_cache()
        except Exception:
            pass


def decode_data_url(data_url):
    if not isinstance(data_url, str) or not data_url:
        raise ValueError("missing image data")
    raw = data_url.split(",", 1)[1] if "," in data_url else data_url
    raw_bytes = base64.b64decode(raw)
    img = Image.open(io.BytesIO(raw_bytes))
    return img, hashlib.sha256(raw_bytes).hexdigest()


def get_embeddings(pil_rgb, img_hash):
    if img_hash in _embed_cache:
        return _embed_cache[img_hash]
    inputs = _processor(images=pil_rgb, return_tensors="pt")
    pixel_values = inputs["pixel_values"].to(device=_device, dtype=_dtype)
    original_sizes = inputs["original_sizes"]
    with torch.inference_mode():
        embeddings = _model.get_image_embeddings(pixel_values)
    entry = (embeddings, original_sizes, np.array(pil_rgb))
    _embed_cache[img_hash] = entry
    _embed_order.append(img_hash)
    while len(_embed_order) > 2:
        old = _embed_order.pop(0)
        _embed_cache.pop(old, None)
    return entry


def resize_mask_bool(mask_bool, size):
    img = Image.fromarray((mask_bool.astype(np.uint8)) * 255)
    return np.array(img.resize(size, Image.NEAREST)) >= 128


def binary_erode_3x3(mask):
    p = np.pad(mask, 1, mode="constant", constant_values=False)
    return (
        p[:-2, :-2] & p[:-2, 1:-1] & p[:-2, 2:]
        & p[1:-1, :-2] & p[1:-1, 1:-1] & p[1:-1, 2:]
        & p[2:, :-2] & p[2:, 1:-1] & p[2:, 2:]
    )


def binary_dilate_3x3(mask):
    p = np.pad(mask, 1, mode="constant", constant_values=False)
    return (
        p[:-2, :-2] | p[:-2, 1:-1] | p[:-2, 2:]
        | p[1:-1, :-2] | p[1:-1, 1:-1] | p[1:-1, 2:]
        | p[2:, :-2] | p[2:, 1:-1] | p[2:, 2:]
    )


def infer_foreground_mask(rgb_np, mask_data_url=None):
    h, w = rgb_np.shape[:2]
    if mask_data_url:
        m_img, _ = decode_data_url(mask_data_url)
        if m_img.size != (w, h):
            m_img = m_img.resize((w, h), Image.BILINEAR)
        if m_img.mode in ("RGBA", "LA"):
            alpha = np.array(m_img.getchannel("A"))
            fg = alpha >= 128
        else:
            gray = np.array(m_img.convert("L"))
            fg = gray >= 128
        if fg.sum() >= h * w * 0.015:
            return fg

    border = np.concatenate(
        [rgb_np[0, :], rgb_np[-1, :], rgb_np[:, 0], rgb_np[:, -1]], axis=0
    ).astype(np.float32)
    bg = np.median(border, axis=0)
    dist = np.linalg.norm(rgb_np.astype(np.float32) - bg[None, None, :], axis=2)
    border_spread = float(np.percentile(np.linalg.norm(border - bg[None, :], axis=1), 90))
    if border_spread <= 28.0:
        fg = dist > max(18.0, border_spread * 1.45)
        fg = binary_erode_3x3(binary_dilate_3x3(binary_dilate_3x3(fg)))
        if fg.sum() >= h * w * 0.02 and fg.sum() <= h * w * 0.96:
            return fg
    return np.ones((h, w), dtype=bool)


# Moore-neighbor outer boundary tracer on cropped mask (zero cv2 dependency)
_DIRS = ((1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1))


def _mask_bbox(mask_bool):
    rows = np.flatnonzero(mask_bool.any(axis=1))
    if rows.size == 0:
        return None
    cols = np.flatnonzero(mask_bool.any(axis=0))
    return int(cols[0]), int(cols[-1]), int(rows[0]), int(rows[-1])


def _trace_crop_contour(sub_mask, x0, y0):
    ch_raw, cw_raw = sub_mask.shape
    crop = np.pad(sub_mask, 1, mode="constant", constant_values=False)
    ch, cw = crop.shape
    # Python list-of-lists indexing avoids per-step NumPy scalar boxing overhead (~6x faster).
    grid = crop.tolist()
    sy = 1
    row1 = grid[sy]
    sx = row1.index(True)
    pts = [(sx, sy)]
    cx, cy = sx, sy
    back = 6  # came from above
    max_steps = (cw + ch) * 6 + 64
    dirs = _DIRS
    for _ in range(max_steps):
        found = False
        b1 = back + 1
        for k in range(8):
            d = (b1 + k) & 7
            dx, dy = dirs[d]
            nx, ny = cx + dx, cy + dy
            if grid[ny][nx]:
                cx, cy = nx, ny
                back = (d + 4) & 7
                found = True
                break
        if not found:
            break
        if cx == sx and cy == sy and len(pts) > 2:
            break
        pts.append((cx, cy))
    if len(pts) < 3:
        return None
    ox = x0 - 1
    oy = y0 - 1
    return [(float(px + ox), float(py + oy)) for px, py in pts]


def trace_outer_contour(mask_bool):
    if int(mask_bool.sum()) < 16:
        return None
    bb = _mask_bbox(mask_bool)
    if bb is None:
        return None
    x0, x1, y0, y1 = bb
    return _trace_crop_contour(mask_bool[y0 : y1 + 1, x0 : x1 + 1], x0, y0)


def rdp_simplify(pts, eps):
    n = len(pts)
    if n <= 4:
        return pts
    arr = np.asarray(pts, dtype=np.float64)
    xs = arr[:, 0]
    ys = arr[:, 1]
    keep = np.zeros(n, dtype=bool)
    keep[0] = True
    keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a <= 1:
            continue
        ax, ay = xs[a], ys[a]
        bx, by = xs[b], ys[b]
        dx, dy = bx - ax, by - ay
        denom = (dx * dx + dy * dy) ** 0.5
        sx = xs[a + 1 : b]
        sy = ys[a + 1 : b]
        if denom < 1e-6:
            dists = np.hypot(sx - ax, sy - ay)
        else:
            dists = np.abs(dy * sx - dx * sy + (bx * ay - by * ax)) / denom
        rel_i = int(np.argmax(dists))
        if float(dists[rel_i]) > eps:
            best_i = a + 1 + rel_i
            keep[best_i] = True
            stack.append((a, best_i))
            stack.append((best_i, b))
    return [pts[i] for i in np.flatnonzero(keep)]


def islands(mask, minimum):
    """Return connected foreground in descending area, ignoring detached noise."""
    if ndimage is None:
        yield mask
        return
    bb = _mask_bbox(mask)
    if bb is None:
        return
    x0, x1, y0, y1 = bb
    sub = mask[y0 : y1 + 1, x0 : x1 + 1]
    labels, n = ndimage.label(sub, structure=np.ones((3, 3), dtype=bool))
    counts = np.bincount(labels.ravel(), minlength=n + 1)
    for index in np.argsort(-counts[1:]) + 1:
        if counts[index] < minimum:
            break
        full = np.zeros_like(mask, dtype=bool)
        full[y0 : y1 + 1, x0 : x1 + 1] = labels == index
        yield full


def mask_to_part(mask_bool, rgb_np, score=1.0):
    # Contour, centroid, material sample and area must describe the same island.
    bb = _mask_bbox(mask_bool)
    if bb is None:
        return None
    x0, x1, y0, y1 = bb
    sub = mask_bool[y0 : y1 + 1, x0 : x1 + 1]
    if ndimage is not None:
        labels, n = ndimage.label(sub, structure=np.ones((3, 3), dtype=bool))
        if n == 0:
            return None
        if n > 1:
            counts = np.bincount(labels.ravel(), minlength=n + 1)
            best_lbl = int(np.argmax(counts[1:])) + 1
            area_px = int(counts[best_lbl])
            if area_px < 20:
                return None
            sub = labels == best_lbl
            sub_bb = _mask_bbox(sub)
            if sub_bb is None:
                return None
            sx0, sx1, sy0, sy1 = sub_bb
            x0, x1 = x0 + sx0, x0 + sx1
            y0, y1 = y0 + sy0, y0 + sy1
            sub = sub[sy0 : sy1 + 1, sx0 : sx1 + 1]
        else:
            area_px = int(sub.sum())
            if area_px < 20:
                return None
    else:
        area_px = int(sub.sum())
        if area_px < 20:
            return None

    raw_pts = _trace_crop_contour(sub, x0, y0)
    if not raw_pts or len(raw_pts) < 3:
        return None
    # Subsample huge contours slightly before RDP for speed
    if len(raw_pts) > 600:
        step = max(1, len(raw_pts) // 400)
        raw_pts = raw_pts[::step]
    raw_arr = np.asarray(raw_pts, dtype=np.float64)
    diffs = raw_arr - np.roll(raw_arr, 1, axis=0)
    peri = float(np.hypot(diffs[:, 0], diffs[:, 1]).sum())
    eps = max(0.85, min(2.5, peri * 0.0025))
    # Close loop for simplification, then drop duplicated endpoint
    simp = rdp_simplify(raw_pts + [raw_pts[0]], eps)
    if len(simp) > 3 and simp[0] == simp[-1]:
        simp = simp[:-1]
    if len(simp) < 3:
        return None

    pts = [{"x": round(p[0], 2), "y": round(p[1], 2)} for p in simp]
    xs = [p["x"] for p in pts]
    ys = [p["y"] for p in pts]
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    bw, bh = max_x - min_x, max_y - min_y
    if bw < 3 or bh < 3:
        return None

    # Exact centroid via 1D marginals (avoids full-frame np.where allocation)
    col_counts = sub.sum(axis=0, dtype=np.float64)
    row_counts = sub.sum(axis=1, dtype=np.float64)
    cx = float((col_counts * np.arange(x0, x1 + 1, dtype=np.float64)).sum() / area_px)
    cy = float((row_counts * np.arange(y0, y1 + 1, dtype=np.float64)).sum() / area_px)

    eroded = binary_erode_3x3(sub)
    sample_mask = eroded if int(eroded.sum()) >= 12 else sub
    sub_rgb = rgb_np[y0 : y1 + 1, x0 : x1 + 1]
    pixels = sub_rgb[sample_mask]
    if len(pixels) > 4096:
        pixels = pixels[:: max(1, len(pixels) // 4096)]
    med = np.median(pixels, axis=0).astype(int)
    hex_color = "#{:02x}{:02x}{:02x}".format(int(med[0]), int(med[1]), int(med[2]))

    return {
        "points": pts,
        "bounds": {
            "x": round(min_x, 2),
            "y": round(min_y, 2),
            "width": round(bw, 2),
            "height": round(bh, 2),
        },
        "area": round(float(area_px), 2),
        "centroid": {"x": round(cx, 2), "y": round(cy, 2)},
        "pixels": area_px,
        "sampledColor": hex_color,
        "score": round(float(score), 4),
    }


def mask_iou(a, b):
    inter = np.logical_and(a, b).sum()
    if inter == 0:
        return 0.0
    union = np.logical_or(a, b).sum()
    return float(inter) / float(max(1, union))


def find_uncovered_points(fg_small, covered_small, w, h, max_pts=16):
    """Find interior centroids of uncovered foreground components (recovers thin spouts/handles/knobs)."""
    uncov = fg_small & (~covered_small)
    sh, sw = uncov.shape
    if ndimage is not None:
        labels, n = ndimage.label(uncov)
        if n == 0:
            return []
        counts = np.bincount(labels.ravel(), minlength=n + 1)
        order = np.argsort(-counts[1:]) + 1
        out = []
        sx_scale = w / float(sw)
        sy_scale = h / float(sh)
        for lbl in order:
            if counts[lbl] < 10 or len(out) >= max_pts:
                break
            ys, xs = np.where(labels == lbl)
            mx = float(xs.mean())
            my = float(ys.mean())
            best = int(np.argmin((xs - mx) ** 2 + (ys - my) ** 2))
            out.append([float((xs[best] + 0.5) * sx_scale), float((ys[best] + 0.5) * sy_scale)])
        return out
    seen = np.zeros_like(uncov, dtype=bool)
    comps = []
    for y in range(sh):
        for x in range(sw):
            if not uncov[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pts = []
            while stack:
                cx, cy = stack.pop()
                pts.append((cx, cy))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = cx + dx, cy + dy
                    if 0 <= nx < sw and 0 <= ny < sh and uncov[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            if len(pts) >= 10:
                comps.append(pts)
    comps.sort(key=len, reverse=True)
    out = []
    for pts in comps[:max_pts]:
        mx = sum(p[0] for p in pts) / len(pts)
        my = sum(p[1] for p in pts) / len(pts)
        best = min(pts, key=lambda p: (p[0] - mx) ** 2 + (p[1] - my) ** 2)
        out.append([float((best[0] + 0.5) * w / sw), float((best[1] + 0.5) * h / sh)])
    return out


def decode_point_chunks(pil_rgb, embeddings, original_sizes, pts, fg_mask, fg_area, min_area, w, h):
    candidates = []
    batch_size = 32
    with torch.inference_mode():
        for start in range(0, len(pts), batch_size):
            chunk = pts[start : start + batch_size]
            input_points = [[[p] for p in chunk]]
            input_labels = [[[1] for _ in chunk]]
            p_in = _processor(
                images=pil_rgb,
                input_points=input_points,
                input_labels=input_labels,
                return_tensors="pt",
            )
            out = _model(
                image_embeddings=embeddings,
                input_points=p_in["input_points"].to(device=_device, dtype=_dtype),
                input_labels=p_in["input_labels"].to(device=_device),
                multimask_output=True,
            )
            post_masks = _processor.post_process_masks(
                out.pred_masks.cpu(),
                original_sizes,
                mask_threshold=0.0,
                binarize=True,
                max_hole_area=max(8, int(min_area * 0.25)),
                max_sprinkle_area=max(8, int(min_area * 0.25)),
            )[0]
            scores = out.iou_scores[0].float().cpu().numpy()
            masks_np = post_masks.numpy().astype(bool)

            for i in range(len(chunk)):
                for s_idx in range(3):
                    sc = float(scores[i, s_idx])
                    if sc < 0.72:
                        continue
                    m = masks_np[i, s_idx]
                    area_px = int(m.sum())
                    if area_px < min_area or area_px > w * h * 0.92:
                        continue
                    fg_overlap = float(np.logical_and(m, fg_mask).sum()) / float(area_px)
                    if fg_overlap < 0.76:
                        continue
                    if area_px < fg_area * 0.0022 and sc < 0.84:
                        continue
                    small = resize_mask_bool(m, (128, 128))
                    candidates.append((sc, area_px, m, small))
    return candidates


def prune_composite_unions(items):
    """Drop whole-product wrappers or parent unions (e.g. lid+knob) already >=82% covered by >=2 smaller sub-parts."""
    n = len(items)
    drop = [False] * n
    for i in range(n):
        big = items[i][3]
        big_sum = int(big.sum())
        if big_sum < 16:
            continue
        union = np.zeros_like(big, dtype=bool)
        child_count = 0
        for j in range(i + 1, n):
            if drop[j]:
                continue
            sub = items[j][3]
            sub_sum = int(sub.sum())
            if sub_sum < 4:
                continue
            inter = int(np.logical_and(big, sub).sum())
            if inter / float(sub_sum) >= 0.82 and sub_sum <= big_sum * 0.88:
                union |= (big & sub)
                child_count += 1
        if child_count >= 2 and int(union.sum()) / float(big_sum) >= 0.82:
            drop[i] = True
    return [items[i] for i in range(n) if not drop[i]]


def close_panel_seams(selected, foreground):
    """Close narrow seams left by independent segmentations within the observed foreground."""
    if foreground is None or ndimage is None or len(selected) < 2:
        return selected
    radius = max(1, round(min(foreground.shape) / 400))
    masks = [next(islands(item[2], 20), item[2]) for item in selected]
    counts = np.zeros_like(foreground, dtype=np.uint16)
    for mask in masks:
        counts += mask
    free = foreground & (counts == 0)
    supported = np.zeros_like(foreground)
    out = list(selected)
    for i in sorted(range(len(out)), key=lambda j: out[j][1], reverse=True):
        score, pixels, _, _ = out[i]
        # Insets already backed by a larger contour keep their exact dimensions.
        # Small exposed strips on the perimeter still need contact at both ends.
        if (masks[i] & supported).sum() >= pixels * .85:
            continue
        panel = ndimage.binary_dilation(masks[i] & foreground, iterations=radius * 6, mask=free)
        free &= ~panel
        panel = ndimage.binary_dilation(panel, iterations=max(2, radius * 2), mask=foreground)
        supported |= ndimage.binary_fill_holes(panel)
        out[i] = (score, int(panel.sum()), panel, None)
    return out


def select_visible_parts(candidates, limit, foreground, min_area, close_seams=True):
    """Reserve space for visible surfaces lost to high-scoring inset masks."""
    ranked = sorted(candidates, key=lambda item: item[0], reverse=True)
    selected = ranked[:limit]
    if foreground is None or ndimage is None or limit < 2:
        return selected
    area = int(foreground.sum())
    if not 0.015 < area / foreground.size < 0.94:
        return selected

    # The contour tracer uses just the largest island. Count exactly those pixels.
    masks = [next(islands(item[2], 20), item[2]) for item in selected]
    counts = np.zeros_like(foreground, dtype=np.uint16)
    for mask in masks:
        counts += mask
    missing = foreground & (counts == 0)
    if missing.sum() < area * .06:
        return selected

    # A whole-object mask would lock the handle along with the shell. Recover
    # only the exposed portion, and only where a discarded prediction agrees.
    evidence = np.zeros_like(foreground)
    for _, pixels, mask, _ in ranked[limit:]:
        if pixels < area * .90:
            evidence |= mask
    radius = max(1, round(min(foreground.shape) / 400))
    minimum = max(min_area * 2, area * .025)
    recovered = False
    for region in islands(ndimage.binary_opening(missing, iterations=radius), minimum):
        size = int(region.sum())
        if (region & evidence).sum() < size * .55:
            continue
        # Prefer dropping a redundant patch over a small independent control.
        def loss(index):
            visible = int((masks[index] & foreground & (counts == 1)).sum())
            return visible, selected[index][0]

        slot = min(range(limit), key=loss)
        if loss(slot)[0] >= size * .5:
            continue
        counts -= masks[slot]
        counts += region
        masks[slot] = region
        selected[slot] = (0., size, region, None)
        recovered = True
    if not recovered:
        return selected

    return close_panel_seams(selected, foreground) if close_seams else selected


def handle_auto(req):
    ensure_loaded()
    t0 = time.perf_counter()
    pil_img, img_hash = decode_data_url(req["image"])
    pil_rgb = pil_img.convert("RGB")
    w, h = pil_rgb.size
    embeddings, original_sizes, rgb_np = get_embeddings(pil_rgb, img_hash)

    fg_mask = infer_foreground_mask(rgb_np, req.get("mask"))
    fg_area = int(fg_mask.sum())
    ys, xs = np.where(fg_mask)
    if len(xs) < 32:
        release_vram()
        return {"parts": [], "elapsedMs": round((time.perf_counter() - t0) * 1000), "model": MODEL_ID}
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())

    max_parts = int(req.get("maxParts", 16))
    grid_n = 16
    min_area = max(36.0, float(req.get("minArea", w * h * 0.0005)))

    gx = np.linspace(x0 + (x1 - x0) * 0.03, x1 - (x1 - x0) * 0.03, grid_n)
    gy = np.linspace(y0 + (y1 - y0) * 0.03, y1 - (y1 - y0) * 0.03, grid_n)
    pts = []
    for py in gy:
        for px in gx:
            ix, iy = int(round(px)), int(round(py))
            if 0 <= ix < w and 0 <= iy < h and fg_mask[iy, ix]:
                pts.append([float(ix), float(iy)])
    if not pts:
        pts = [[float((x0 + x1) / 2), float((y0 + y1) / 2)]]

    # Pass 1: Dense foreground grid
    candidates = decode_point_chunks(pil_rgb, embeddings, original_sizes, pts, fg_mask, fg_area, min_area, w, h)

    # Pass 2: Recover any uncovered thin/small foreground regions (spouts, knobs, handles)
    fg_small = resize_mask_bool(fg_mask, (128, 128))
    covered_small = np.zeros_like(fg_small, dtype=bool)
    for _, _, _, sm in candidates:
        if int(sm.sum()) < int(fg_small.sum()) * 0.82:
            covered_small |= sm
    extra_pts = find_uncovered_points(fg_small, covered_small, w, h, max_pts=16)
    if extra_pts:
        candidates.extend(decode_point_chunks(pil_rgb, embeddings, original_sizes, extra_pts, fg_mask, fg_area, min_area, w, h))

    # NMS deduplication (higher confidence wins; suppress near-identical overlaps)
    candidates.sort(key=lambda item: item[0], reverse=True)
    kept = []
    for sc, area_px, m, small in candidates:
        sm_sum = max(1, int(small.sum()))
        dup = False
        for _, _, _, k_small in kept:
            iou = mask_iou(small, k_small)
            if iou >= 0.68:
                dup = True
                break
            inter = int(np.logical_and(small, k_small).sum())
            k_sum = max(1, int(k_small.sum()))
            ratio = max(sm_sum, k_sum) / float(min(sm_sum, k_sum))
            if ratio <= 1.45 and inter / float(min(sm_sum, k_sum)) >= 0.85:
                dup = True
                break
        if not dup:
            kept.append((sc, area_px, m, small))
            if len(kept) >= max_parts * 3:
                break

    # Sort largest-first & prune redundant whole-product / composite union wrappers
    kept.sort(key=lambda item: item[1], reverse=True)
    filtered = prune_composite_unions(kept)

    if len(filtered) > max_parts:
        filtered = select_visible_parts(filtered, max_parts, fg_mask if req.get("mask") else None, min_area, close_seams=False)
        filtered.sort(key=lambda x: x[1], reverse=True)

    # Sparse prompts can miss the grip or foot entirely. Recover only
    # substantial contiguous residuals supported by a real foreground mask.
    if req.get("mask") and ndimage is not None and 0.015 < fg_mask.mean() < 0.94:
        covered = np.zeros_like(fg_mask)
        for _, _, m, _ in filtered:
            covered |= next(islands(m, 20), m)
        missing = fg_mask & ~covered
        minimum = max(min_area * 1.5, fg_mask.sum() * 0.012)
        added_residual = False
        if missing.sum() >= minimum:
            core = ndimage.binary_opening(missing, iterations=max(1, round(min(w, h) / 400)))
            for region in islands(core, minimum):
                if len(filtered) >= max_parts:
                    break
                if region.sum() < minimum or ndimage.binary_erosion(region, iterations=2).sum() < 0.25 * region.sum():
                    continue
                if not np.any(ndimage.binary_dilation(region, iterations=3) & covered):
                    continue
                # An inset occupies pixels in front of its host. Restore the
                # support behind it, otherwise beveling two disjoint contours
                # opens a slot through the assembly. Keep the inset editable.
                yy, xx = np.where(region)
                box = np.s_[yy.min():yy.max()+1, xx.min():xx.max()+1]
                support = region.copy()
                edge = ndimage.binary_dilation(region, iterations=2)
                for _, area, part, _ in filtered:
                    if area > region.sum() * 0.55 or part[box].sum() < area * 0.94:
                        continue
                    if (edge & part).sum() < area * 0.06:
                        continue
                    support |= part & fg_mask
                support = ndimage.binary_closing(support, iterations=2) & fg_mask | region
                filtered.append((0.0, int(support.sum()), support, None))
                added_residual = True
            filtered.sort(key=lambda item: item[1], reverse=True)
        if added_residual:
            covered = np.zeros_like(fg_mask)
            for _, _, m, _ in filtered:
                covered |= next(islands(m, 20), m)
            missing = fg_mask & ~covered
        if len(filtered) >= 2 and missing.sum() > 0:
            filtered = close_panel_seams(filtered, fg_mask)
            filtered.sort(key=lambda item: item[1], reverse=True)

    parts = []
    for sc, _, m, _ in filtered:
        part = mask_to_part(m, rgb_np, sc)
        if part is not None:
            parts.append(part)

    release_vram()

    return {
        "parts": parts,
        "elapsedMs": round((time.perf_counter() - t0) * 1000),
        "model": MODEL_ID,
        "device": str(_device),
    }


def handle_point(req):
    ensure_loaded()
    t0 = time.perf_counter()
    pil_img, img_hash = decode_data_url(req["image"])
    pil_rgb = pil_img.convert("RGB")
    w, h = pil_rgb.size
    embeddings, original_sizes, rgb_np = get_embeddings(pil_rgb, img_hash)

    raw_pts = req.get("points") or []
    raw_labels = req.get("labels") or [1] * len(raw_pts)
    if not raw_pts:
        raise ValueError("points required")

    input_points = [[[[float(p[0]), float(p[1])] for p in raw_pts]]]
    input_labels = [[[int(l) for l in raw_labels]]]
    p_in = _processor(
        images=pil_rgb,
        input_points=input_points,
        input_labels=input_labels,
        return_tensors="pt",
    )
    with torch.inference_mode():
        out = _model(
            image_embeddings=embeddings,
            input_points=p_in["input_points"].to(device=_device, dtype=_dtype),
            input_labels=p_in["input_labels"].to(device=_device),
            multimask_output=True,
        )
        post_masks = _processor.post_process_masks(
            out.pred_masks.cpu(),
            original_sizes,
            mask_threshold=0.0,
            binarize=True,
            max_hole_area=12,
            max_sprinkle_area=12,
        )[0][0]
        scores = out.iou_scores[0][0].float().cpu().numpy()

    prefer_small = req.get("preferSmall", True)
    best_idx = int(np.argmax(scores))
    if prefer_small and len(raw_pts) == 1:
        areas = [int(post_masks[i].sum()) for i in range(3)]
        order = sorted(range(3), key=lambda i: areas[i])
        for idx in order:
            if areas[idx] >= max(24, w * h * 0.00015) and areas[idx] <= w * h * 0.65 and scores[idx] >= max(0.72, scores[best_idx] - 0.12):
                best_idx = idx
                break

    mask_bool = post_masks[best_idx].numpy().astype(bool)
    part = mask_to_part(mask_bool, rgb_np, float(scores[best_idx]))
    return {
        "part": part,
        "elapsedMs": round((time.perf_counter() - t0) * 1000),
        "model": MODEL_ID,
        "device": str(_device),
    }


def main():
    sys.stderr.write("[sam2-worker] ready (lazy model load)\n")
    sys.stderr.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            action = req.get("action")
            if action == "status":
                resp = {
                    "id": req_id,
                    "ok": True,
                    "data": {
                        "loaded": _model is not None,
                        "model": MODEL_ID,
                        "device": str(_device) if _device else ("cuda" if torch.cuda.is_available() else "cpu"),
                    },
                }
            elif action == "auto":
                resp = {"id": req_id, "ok": True, "data": handle_auto(req)}
            elif action == "point":
                resp = {"id": req_id, "ok": True, "data": handle_point(req)}
            else:
                resp = {"id": req_id, "ok": False, "error": f"unknown action: {action}"}
        except Exception as e:
            sys.stderr.write(traceback.format_exc() + "\n")
            sys.stderr.flush()
            resp = {"id": req_id, "ok": False, "error": str(e)}
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
