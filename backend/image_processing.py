import base64
from collections import OrderedDict
import gc
import hashlib
import io
import logging
import math
import os
import re
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageFilter, ImageOps

logger = logging.getLogger(__name__)

ALLOWED_OUTPUT_FORMATS = ("WEBP", "JPEG", "PNG")
ALLOWED_FIT_MODES = ("proportional", "contain", "cover", "stretch")
ALLOWED_FILL_MODES = ("edge", "blur", "solid", "transparent")
ALLOWED_CUTOUT_MODES = ("auto", "hq", "interactive")
ALLOWED_CUTOUT_BG_MODES = ("transparent", "solid")
MAX_DIMENSION = 8000

MODEL_SPECS: Dict[str, Dict[str, str]] = {
    "isnet": {
        "filename": "isnet-general-use.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
    },
    "birefnet": {
        "filename": "BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/BiRefNet-general-bb_swin_v1_tiny-epoch_232.onnx",
    },
    "sam_encoder": {
        "filename": "sam_vit_b_01ec64.encoder.quant.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/sam_vit_b_01ec64.encoder.quant.onnx",
    },
    "sam_decoder": {
        "filename": "sam_vit_b_01ec64.decoder.quant.onnx",
        "url": "https://github.com/danielgatis/rembg/releases/download/v0.0.0/sam_vit_b_01ec64.decoder.quant.onnx",
    },
}

ISNET_INPUT_SIZE = (1024, 1024)
BIREFNET_INPUT_SIZE = (1024, 1024)
SAM_INPUT_SIZE = (684, 1024)  # (height, width) matching rembg's exported SAM ONNX graph

# Keep at most 2 model groups loaded in RAM at once to keep VPS memory bounded
MAX_CACHED_MODEL_GROUPS = 2
_model_groups: "OrderedDict[str, Any]" = OrderedDict()
_model_load_lock = threading.Lock()
_inference_lock = threading.Lock()

# Cache up to 5 SAM image embeddings (~4 MB each) so refinement clicks take ~150 ms
MAX_SAM_EMBEDDINGS = 5
SAM_EMBEDDING_TTL_SECONDS = 900
_sam_embeddings: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_sam_embeddings_lock = threading.Lock()

HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")


def parse_hex_color(
    color: Optional[str], default: Tuple[int, int, int] = (255, 255, 255)
) -> Tuple[int, int, int]:
    """Parse a #RRGGBB hex string into an (R, G, B) tuple."""
    if not color:
        return default
    match = HEX_COLOR_RE.match(color.strip())
    if not match:
        raise ValueError(f"Invalid hex color '{color}'. Expected format #RRGGBB.")
    hex_val = match.group(1)
    return (int(hex_val[0:2], 16), int(hex_val[2:4], 16), int(hex_val[4:6], 16))


def _get_model_path(spec_key: str) -> Path:
    spec = MODEL_SPECS[spec_key]
    model_dir = Path(os.environ.get("BG_MODEL_DIR", Path.home() / ".cache" / "utilidades_models"))
    model_dir.mkdir(parents=True, exist_ok=True)
    return model_dir / spec["filename"]


def _ensure_model_downloaded(spec_key: str) -> Path:
    model_path = _get_model_path(spec_key)
    if model_path.exists() and model_path.stat().st_size > 1_000_000:
        return model_path

    spec = MODEL_SPECS[spec_key]
    tmp_path = model_path.with_suffix(".onnx.tmp")
    logger.info("Downloading ONNX model (%s) to %s...", spec["filename"], model_path)
    try:
        req = urllib.request.Request(
            spec["url"],
            headers={"User-Agent": "E1-Utility-Suite/1.0"},
        )
        with urllib.request.urlopen(req, timeout=300) as resp, open(tmp_path, "wb") as out:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
        os.replace(tmp_path, model_path)
        logger.info("Model %s downloaded (%d bytes).", spec["filename"], model_path.stat().st_size)
        return model_path
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _create_ort_session(model_path: Path):
    try:
        import onnxruntime as ort
    except ImportError as exc:
        raise RuntimeError(
            "onnxruntime is not installed on the server; AI background removal is unavailable."
        ) from exc

    sess_opts = ort.SessionOptions()
    # Cap threads so CPU inference does not starve sibling services on the VPS
    cpu_count = os.cpu_count() or 2
    sess_opts.intra_op_num_threads = max(1, min(4, cpu_count))
    sess_opts.inter_op_num_threads = 1
    sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

    return ort.InferenceSession(
        str(model_path),
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )


def _get_model_group(group_key: str):
    """Lazy-load an ONNX model group ('isnet', 'birefnet', or 'sam') with LRU eviction."""
    with _model_load_lock:
        if group_key in _model_groups:
            _model_groups.move_to_end(group_key)
            return _model_groups[group_key]

        if group_key == "isnet":
            loaded = _create_ort_session(_ensure_model_downloaded("isnet"))
        elif group_key == "birefnet":
            loaded = _create_ort_session(_ensure_model_downloaded("birefnet"))
        elif group_key == "sam":
            enc_path = _ensure_model_downloaded("sam_encoder")
            dec_path = _ensure_model_downloaded("sam_decoder")
            loaded = (_create_ort_session(enc_path), _create_ort_session(dec_path))
        else:
            raise ValueError(f"Unknown model group '{group_key}'")

        _model_groups[group_key] = loaded
        while len(_model_groups) > MAX_CACHED_MODEL_GROUPS:
            evicted_key, _ = _model_groups.popitem(last=False)
            logger.info("Evicted ONNX model group '%s' from RAM cache.", evicted_key)
            gc.collect()

        return loaded


def _apply_mask_to_rgba(image: Image.Image, mask_img: Image.Image) -> Image.Image:
    rgba = image.convert("RGBA")
    rgb = rgba.convert("RGB")
    if mask_img.size != rgb.size:
        mask_img = mask_img.resize(rgb.size, Image.Resampling.LANCZOS)

    orig_alpha = np.asarray(rgba.split()[-1], dtype=np.float32)
    new_alpha = np.asarray(mask_img.convert("L"), dtype=np.float32)
    combined_alpha = ((orig_alpha * new_alpha) / 255.0).clip(0, 255).astype(np.uint8)

    result = rgb.convert("RGBA")
    result.putalpha(Image.fromarray(combined_alpha, mode="L"))
    return result


def remove_background_ai(image: Image.Image) -> Image.Image:
    """Remove background using IS-Net (1024x1024) via ONNX Runtime."""
    rgb = image.convert("RGB")
    orig_size = rgb.size

    resized = rgb.resize(ISNET_INPUT_SIZE, Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32)
    # IS-Net normalization: (x / 255.0 - 0.5) / 1.0
    arr = arr / 255.0 - 0.5
    input_tensor = np.transpose(arr, (2, 0, 1))[np.newaxis, ...]

    session = _get_model_group("isnet")
    input_name = session.get_inputs()[0].name

    with _inference_lock:
        outputs = session.run(None, {input_name: input_tensor})

    pred = outputs[0][0, 0, :, :]
    ma = float(np.max(pred))
    mi = float(np.min(pred))
    if ma > mi:
        pred = (pred - mi) / (ma - mi)
    else:
        pred = np.zeros_like(pred)

    mask_img = Image.fromarray((pred * 255.0).clip(0, 255).astype(np.uint8), mode="L")
    mask_img = mask_img.resize(orig_size, Image.Resampling.LANCZOS)
    return _apply_mask_to_rgba(image, mask_img)


def remove_background_hq(image: Image.Image) -> Image.Image:
    """High-precision background removal using BiRefNet-general-lite (Swin-Tiny, 1024x1024)."""
    rgb = image.convert("RGB")
    orig_size = rgb.size

    resized = rgb.resize(BIREFNET_INPUT_SIZE, Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    arr = (arr - mean) / std
    input_tensor = np.transpose(arr, (2, 0, 1))[np.newaxis, ...]

    session = _get_model_group("birefnet")
    input_name = session.get_inputs()[0].name

    with _inference_lock:
        outputs = session.run(None, {input_name: input_tensor})

    logits = outputs[0][0, 0, :, :].astype(np.float32)
    logits = np.clip(logits, -60.0, 60.0)
    pred = 1.0 / (1.0 + np.exp(-logits))

    ma = float(np.max(pred))
    mi = float(np.min(pred))
    if ma > mi:
        pred = (pred - mi) / (ma - mi)
    else:
        pred = np.clip(pred, 0.0, 1.0)

    mask_img = Image.fromarray((pred * 255.0).clip(0, 255).astype(np.uint8), mode="L")
    mask_img = mask_img.resize(orig_size, Image.Resampling.LANCZOS)
    return _apply_mask_to_rgba(image, mask_img)


def _prepare_sam_canvas(rgb: Image.Image) -> Tuple[np.ndarray, float, int, int]:
    """Scale RGB image into SAM's (684, 1024) top-left canvas using uniform scaling."""
    width, height = rgb.size
    in_h, in_w = SAM_INPUT_SIZE
    scale = min(in_w / float(width), in_h / float(height))
    scaled_w = max(1, min(in_w, int(round(width * scale))))
    scaled_h = max(1, min(in_h, int(round(height * scale))))

    resized = rgb.resize((scaled_w, scaled_h), Image.Resampling.BILINEAR)
    canvas = np.zeros((in_h, in_w, 3), dtype=np.float32)
    canvas[:scaled_h, :scaled_w, :] = np.asarray(resized, dtype=np.float32)
    return canvas, scale, scaled_w, scaled_h


def _get_or_compute_sam_embedding(
    rgb: Image.Image, cache_key: Optional[str]
) -> Tuple[np.ndarray, float, int, int]:
    now = time.time()
    with _sam_embeddings_lock:
        # Purge expired entries
        for k in list(_sam_embeddings.keys()):
            if now - _sam_embeddings[k]["ts"] > SAM_EMBEDDING_TTL_SECONDS:
                _sam_embeddings.pop(k, None)
        if cache_key and cache_key in _sam_embeddings:
            entry = _sam_embeddings[cache_key]
            _sam_embeddings.move_to_end(cache_key)
            entry["ts"] = now
            return entry["embedding"], entry["scale"], entry["scaled_w"], entry["scaled_h"]

    canvas, scale, scaled_w, scaled_h = _prepare_sam_canvas(rgb)
    encoder, _ = _get_model_group("sam")
    enc_input_name = encoder.get_inputs()[0].name

    with _inference_lock:
        embedding = encoder.run(None, {enc_input_name: canvas})[0]

    if cache_key:
        with _sam_embeddings_lock:
            _sam_embeddings[cache_key] = {
                "embedding": embedding,
                "scale": scale,
                "scaled_w": scaled_w,
                "scaled_h": scaled_h,
                "ts": now,
            }
            while len(_sam_embeddings) > MAX_SAM_EMBEDDINGS:
                _sam_embeddings.popitem(last=False)

    return embedding, scale, scaled_w, scaled_h


def remove_background_interactive(
    image: Image.Image,
    points: List[Dict[str, Any]],
    cache_key: Optional[str] = None,
) -> Image.Image:
    """Interactive subject cutout using quantized SAM ViT-B guided by user click points.

    Each point is {"x": float, "y": float, "label": 1 | 0} in original image pixels.
    label=1 marks foreground to include; label=0 marks background to exclude.
    """
    rgb = image.convert("RGB")
    orig_w, orig_h = rgb.size

    if not points:
        points = [{"x": orig_w / 2.0, "y": orig_h / 2.0, "label": 1}]

    embedding, scale, scaled_w, scaled_h = _get_or_compute_sam_embedding(rgb, cache_key)
    _, decoder = _get_model_group("sam")

    coords = []
    labels = []
    for pt in points:
        x = float(pt["x"])
        y = float(pt["y"])
        label = int(pt.get("label", 1))
        if label not in (0, 1):
            raise ValueError("Point label must be 1 (include) or 0 (exclude).")
        # Clamp to image bounds and transform into SAM's scaled (684, 1024) canvas
        cx = max(0.0, min(float(orig_w - 1), x)) * scale
        cy = max(0.0, min(float(orig_h - 1), y)) * scale
        coords.append([cx, cy])
        labels.append(float(label))

    # Append SAM required padding point
    coords.append([0.0, 0.0])
    labels.append(-1.0)

    onnx_coord = np.array([coords], dtype=np.float32)  # (1, N+1, 2)
    onnx_label = np.array([labels], dtype=np.float32)  # (1, N+1)

    decoder_inputs = {
        "image_embeddings": embedding,
        "point_coords": onnx_coord,
        "point_labels": onnx_label,
        "mask_input": np.zeros((1, 1, 256, 256), dtype=np.float32),
        "has_mask_input": np.zeros(1, dtype=np.float32),
        "orig_im_size": np.array(SAM_INPUT_SIZE, dtype=np.float32),
    }

    with _inference_lock:
        outputs = decoder.run(None, decoder_inputs)

    masks = outputs[0]  # (1, K, 684, 1024)
    iou_preds = outputs[1] if len(outputs) > 1 else None

    if masks.shape[1] > 1 and iou_preds is not None and iou_preds.size >= masks.shape[1]:
        best_idx = int(np.argmax(iou_preds[0]))
        raw_mask = masks[0, best_idx]
    else:
        raw_mask = masks[0, 0]

    # Crop valid scaled area and map smoothly back to original image dimensions
    valid_mask = raw_mask[:scaled_h, :scaled_w]
    binary = (valid_mask > 0.0).astype(np.uint8) * 255
    mask_img = Image.fromarray(binary, mode="L").resize((orig_w, orig_h), Image.Resampling.BILINEAR)
    # Gentle edge feather to eliminate stair-stepping on diagonal edges
    mask_img = mask_img.filter(ImageFilter.GaussianBlur(radius=0.6))
    return _apply_mask_to_rgba(image, mask_img)


def _trim_transparent_margins(image: Image.Image, alpha_threshold: int = 15) -> Image.Image:
    """Crop an RGBA image tightly around its non-transparent foreground."""
    if image.mode != "RGBA":
        return image
    alpha = np.asarray(image.split()[-1])
    ys, xs = np.where(alpha > alpha_threshold)
    if xs.size == 0 or ys.size == 0:
        return image
    left = int(xs.min())
    top = int(ys.min())
    right = int(xs.max()) + 1
    bottom = int(ys.max()) + 1
    return image.crop((left, top, right, bottom))


def _pad_transparent(image: Image.Image, pad_x: int, pad_y: int) -> Image.Image:
    """Add symmetric transparent padding around an RGBA image."""
    if pad_x <= 0 and pad_y <= 0:
        return image
    rgba = image.convert("RGBA")
    new_w = rgba.width + 2 * pad_x
    new_h = rgba.height + 2 * pad_y
    canvas = Image.new("RGBA", (new_w, new_h), (0, 0, 0, 0))
    canvas.alpha_composite(rgba, dest=(pad_x, pad_y))
    return canvas


def _add_sticker_outline(
    image: Image.Image,
    outline_rgb: Tuple[int, int, int],
    outline_width: int,
) -> Image.Image:
    """Add a smooth, rounded sticker outline around an RGBA cutout."""
    r = max(1, min(30, int(outline_width)))
    rgba = image.convert("RGBA")
    alpha = np.asarray(rgba.split()[-1], dtype=np.uint8)
    h, w = alpha.shape

    # Circular multi-ring dilation using shifted slices (fast & produces rounded corners)
    if r <= 4:
        radii = [r]
    elif r <= 12:
        radii = [max(1, r // 2), r]
    else:
        radii = [max(1, r // 3), max(2, (2 * r) // 3), r]

    dilated = alpha.copy()
    for rad in radii:
        steps = max(12, min(32, rad * 4))
        seen_offsets = set()
        for i in range(steps):
            angle = (2.0 * math.pi * i) / steps
            dx = int(round(math.cos(angle) * rad))
            dy = int(round(math.sin(angle) * rad))
            if (dx, dy) == (0, 0) or (dx, dy) in seen_offsets:
                continue
            seen_offsets.add((dx, dy))

            src_y0 = max(0, -dy)
            src_y1 = h - max(0, dy)
            src_x0 = max(0, -dx)
            src_x1 = w - max(0, dx)
            dst_y0 = max(0, dy)
            dst_y1 = h - max(0, -dy)
            dst_x0 = max(0, dx)
            dst_x1 = w - max(0, -dx)
            if src_y1 > src_y0 and src_x1 > src_x0:
                np.maximum(
                    dilated[dst_y0:dst_y1, dst_x0:dst_x1],
                    alpha[src_y0:src_y1, src_x0:src_x1],
                    out=dilated[dst_y0:dst_y1, dst_x0:dst_x1],
                )

    outline_mask = Image.fromarray(dilated, mode="L").filter(ImageFilter.GaussianBlur(radius=0.6))
    outline_layer = Image.new("RGBA", rgba.size, (*outline_rgb, 255))
    outline_layer.putalpha(outline_mask)
    outline_layer.alpha_composite(rgba)
    return outline_layer


def _add_drop_shadow(image: Image.Image) -> Image.Image:
    """Add a soft studio drop shadow behind an RGBA cutout."""
    rgba = image.convert("RGBA")
    max_dim = max(rgba.width, rgba.height)
    blur_radius = max(6, min(36, int(round(max_dim * 0.02))))
    offset_x = max(3, min(20, int(round(max_dim * 0.008))))
    offset_y = max(5, min(28, int(round(max_dim * 0.014))))

    alpha = np.asarray(rgba.split()[-1], dtype=np.float32)
    shadow_alpha = (alpha * 0.42).clip(0, 255).astype(np.uint8)
    shadow_mask = Image.fromarray(shadow_alpha, mode="L")

    shadow_canvas = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    shadow_solid = Image.new("RGBA", rgba.size, (0, 0, 0, 255))
    shadow_solid.putalpha(shadow_mask)
    shadow_canvas.paste(shadow_solid, (offset_x, offset_y))
    shadow_canvas = shadow_canvas.filter(ImageFilter.GaussianBlur(radius=blur_radius))

    shadow_canvas.alpha_composite(rgba)
    return shadow_canvas


def process_subject_cutout(
    content: bytes,
    mode: str = "auto",
    points: Optional[List[Dict[str, Any]]] = None,
    auto_crop: bool = False,
    padding_percent: int = 5,
    bg_mode: str = "transparent",
    bg_color: str = "#FFFFFF",
    add_shadow: bool = False,
    add_outline: bool = False,
    outline_color: str = "#FFFFFF",
    outline_width: int = 8,
    output_format: str = "PNG",
    quality: int = 90,
) -> dict:
    """Cut out subject from image bytes using one of 3 free local ONNX modes."""
    if mode not in ALLOWED_CUTOUT_MODES:
        raise ValueError(f"mode must be one of {', '.join(ALLOWED_CUTOUT_MODES)}")
    if bg_mode not in ALLOWED_CUTOUT_BG_MODES:
        raise ValueError(f"bg_mode must be one of {', '.join(ALLOWED_CUTOUT_BG_MODES)}")
    if output_format not in ALLOWED_OUTPUT_FORMATS:
        raise ValueError("Format must be WEBP, JPEG, or PNG")
    if not (0 <= padding_percent <= 35):
        raise ValueError("padding_percent must be between 0 and 35")
    if not (1 <= outline_width <= 30):
        raise ValueError("outline_width must be between 1 and 30")

    bg_rgb = parse_hex_color(bg_color)
    outline_rgb = parse_hex_color(outline_color)

    image = Image.open(io.BytesIO(content))
    image = ImageOps.exif_transpose(image)
    if image.mode == "P":
        image = image.convert("RGBA")
    elif image.mode not in ("RGB", "RGBA", "LA"):
        image = image.convert("RGB")

    original_width, original_height = image.size

    if mode == "auto":
        cutout = remove_background_ai(image)
    elif mode == "hq":
        cutout = remove_background_hq(image)
    else:
        cache_key = hashlib.sha256(content).hexdigest()
        cutout = remove_background_interactive(image, points or [], cache_key=cache_key)

    if auto_crop:
        cutout = _trim_transparent_margins(cutout)
        # Ensure room for outline/shadow plus requested padding
        base_pad_x = int(round(cutout.width * (padding_percent / 100.0)))
        base_pad_y = int(round(cutout.height * (padding_percent / 100.0)))
        effect_pad = 0
        if add_outline:
            effect_pad += outline_width + 4
        if add_shadow:
            effect_pad += max(16, int(round(max(cutout.width, cutout.height) * 0.045)))
        cutout = _pad_transparent(cutout, max(base_pad_x, effect_pad), max(base_pad_y, effect_pad))
    elif add_outline or add_shadow:
        # Leave small room if subject touches border when adding outline/shadow
        extra = (outline_width + 2 if add_outline else 0) + (12 if add_shadow else 0)
        if extra > 0:
            # Keep original dimensions if possible by only expanding if alpha touches borders
            alpha_arr = np.asarray(cutout.split()[-1])
            touches = bool(
                np.any(alpha_arr[0, :] > 15)
                or np.any(alpha_arr[-1, :] > 15)
                or np.any(alpha_arr[:, 0] > 15)
                or np.any(alpha_arr[:, -1] > 15)
            )
            if touches:
                cutout = _pad_transparent(cutout, extra, extra)

    if add_outline:
        cutout = _add_sticker_outline(cutout, outline_rgb, outline_width)

    if add_shadow:
        cutout = _add_drop_shadow(cutout)

    # Composite onto background if solid or JPEG
    if bg_mode == "solid" or output_format == "JPEG":
        bg_canvas = Image.new("RGBA", cutout.size, (*bg_rgb, 255))
        bg_canvas.alpha_composite(cutout.convert("RGBA"))
        result = bg_canvas.convert("RGB")
    else:
        result = cutout.convert("RGBA")

    buffer = io.BytesIO()
    save_kwargs: Dict[str, Any] = {"format": output_format}
    if output_format != "PNG":
        save_kwargs["quality"] = max(1, min(100, int(quality)))
    result.save(buffer, **save_kwargs)
    buffer.seek(0)

    final_w, final_h = result.size
    return {
        "img_base64": base64.b64encode(buffer.getvalue()).decode(),
        "original_size": f"{original_width}x{original_height}",
        "new_size": f"{final_w}x{final_h}",
        "size_bytes": len(buffer.getvalue()),
        "format": output_format,
        "mode": mode,
    }


def _smooth_1d(arr: np.ndarray, radius: int) -> np.ndarray:
    """Smooth a (L, 3) float32 array along axis 0 using edge-padded box filtering."""
    if radius <= 0 or arr.shape[0] <= 2:
        return arr
    k = 2 * radius + 1
    padded = np.pad(arr, ((radius, radius), (0, 0)), mode="edge")
    cumsum = np.cumsum(padded, axis=0)
    cumsum = np.vstack([np.zeros((1, arr.shape[1]), dtype=arr.dtype), cumsum])
    return (cumsum[k:] - cumsum[:-k]) / float(k)


def _clean_edge_profile(
    raw_strip: np.ndarray,
    global_bg: np.ndarray,
    color_thresh: float,
) -> Tuple[np.ndarray, np.ndarray]:
    """Compute a clean 1D profile from a 2D border strip (depth, length, 3).

    Outlier pixels (e.g. a subject touching the edge) are interpolated from
    neighboring studio-background pixels so they do not create streaks.
    Returns (smoothed_profile, valid_mask).
    """
    profile = np.median(raw_strip, axis=0).astype(np.float32)
    length = profile.shape[0]
    dist = np.linalg.norm(profile - global_bg, axis=-1)
    valid = dist <= color_thresh

    valid_ratio = float(np.mean(valid))
    if valid_ratio < 0.15:
        return np.broadcast_to(global_bg, (length, 3)).copy(), np.zeros(length, dtype=bool)

    cleaned = profile.copy()
    if not np.all(valid):
        xs = np.arange(length, dtype=np.float32)
        valid_xs = xs[valid]
        for c in range(3):
            cleaned[:, c] = np.interp(xs, valid_xs, profile[valid, c])

    radius = max(2, min(18, length // 45))
    smoothed = _smooth_1d(cleaned, radius)
    return smoothed, valid


def _extend_studio_background(
    image: Image.Image,
    target_w: int,
    target_h: int,
    paste_x: int,
    paste_y: int,
) -> Image.Image:
    """Seamlessly extend a studio/fixed background to fill (target_w, target_h).

    Samples border strips with outlier rejection so soft studio lighting gradients
    continue naturally without harsh seams or object streaking.
    """
    rgb_img = image.convert("RGB")
    arr = np.asarray(rgb_img, dtype=np.float32)
    h, w, _ = arr.shape

    strip = max(2, min(10, h // 20 or 1, w // 20 or 1))
    top_strip = arr[:strip, :, :]
    bottom_strip = arr[h - strip :, :, :]
    left_strip = arr[:, :strip, :]
    right_strip = arr[:, w - strip :, :]

    all_border = np.concatenate(
        [
            top_strip.reshape(-1, 3),
            bottom_strip.reshape(-1, 3),
            left_strip.reshape(-1, 3),
            right_strip.reshape(-1, 3),
        ],
        axis=0,
    )
    global_bg = np.median(all_border, axis=0).astype(np.float32)

    border_dists = np.linalg.norm(all_border - global_bg, axis=-1)
    mad = float(np.median(border_dists))
    color_thresh = max(22.0, min(65.0, mad * 3.5 + 16.0))

    canvas = np.empty((target_h, target_w, 3), dtype=np.float32)
    canvas[:, :, :] = global_bg
    canvas[paste_y : paste_y + h, paste_x : paste_x + w, :] = arr

    if paste_y > 0:
        top_profile, top_valid = _clean_edge_profile(top_strip, global_bg, color_thresh)
        seam_row = np.where(top_valid[:, None], arr[0, :, :], top_profile)
        d = np.arange(paste_y - 1, -1, -1, dtype=np.float32)[:, None, None]
        decay_far = max(60.0, float(paste_y) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = top_profile[None, :, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        top_fill = seam_row[None, :, :] * w_seam + base * (1.0 - w_seam)
        canvas[:paste_y, paste_x : paste_x + w, :] = top_fill

    bottom_pad = target_h - (paste_y + h)
    if bottom_pad > 0:
        bottom_profile, bottom_valid = _clean_edge_profile(bottom_strip, global_bg, color_thresh)
        seam_row = np.where(bottom_valid[:, None], arr[-1, :, :], bottom_profile)
        d = np.arange(0, bottom_pad, dtype=np.float32)[:, None, None]
        decay_far = max(60.0, float(bottom_pad) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = bottom_profile[None, :, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        bottom_fill = seam_row[None, :, :] * w_seam + base * (1.0 - w_seam)
        canvas[paste_y + h :, paste_x : paste_x + w, :] = bottom_fill

    if paste_x > 0:
        left_profile, left_valid = _clean_edge_profile(
            np.transpose(left_strip, (1, 0, 2)), global_bg, color_thresh
        )
        full_col = canvas[:, paste_x, :].copy()
        full_col[paste_y : paste_y + h, :] = left_profile
        seam_col = full_col.copy()
        seam_col[paste_y : paste_y + h, :] = np.where(
            left_valid[:, None], arr[:, 0, :], left_profile
        )
        d = np.arange(paste_x - 1, -1, -1, dtype=np.float32)[None, :, None]
        decay_far = max(60.0, float(paste_x) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = full_col[:, None, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        left_fill = seam_col[:, None, :] * w_seam + base * (1.0 - w_seam)
        canvas[:, :paste_x, :] = left_fill

    right_pad = target_w - (paste_x + w)
    if right_pad > 0:
        right_profile, right_valid = _clean_edge_profile(
            np.transpose(right_strip, (1, 0, 2)), global_bg, color_thresh
        )
        full_col = canvas[:, paste_x + w - 1, :].copy()
        full_col[paste_y : paste_y + h, :] = right_profile
        seam_col = full_col.copy()
        seam_col[paste_y : paste_y + h, :] = np.where(
            right_valid[:, None], arr[:, -1, :], right_profile
        )
        d = np.arange(0, right_pad, dtype=np.float32)[None, :, None]
        decay_far = max(60.0, float(right_pad) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = full_col[:, None, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        right_fill = seam_col[:, None, :] * w_seam + base * (1.0 - w_seam)
        canvas[:, paste_x + w :, :] = right_fill

    return Image.fromarray(canvas.clip(0, 255).astype(np.uint8), mode="RGB")


def _fit_cover(image: Image.Image, target_w: int, target_h: int) -> Image.Image:
    """Scale image proportionally to cover (target_w, target_h) and center-crop."""
    src_w, src_h = image.size
    scale = max(target_w / src_w, target_h / src_h)
    scaled_w = max(target_w, int(round(src_w * scale)))
    scaled_h = max(target_h, int(round(src_h * scale)))
    resized = image.resize((scaled_w, scaled_h), Image.Resampling.LANCZOS)
    left = (scaled_w - target_w) // 2
    top = (scaled_h - target_h) // 2
    return resized.crop((left, top, left + target_w, top + target_h))


def _has_transparent_border(image: Image.Image) -> bool:
    """Check whether an image has transparency around its edges."""
    if image.mode not in ("RGBA", "LA"):
        return False
    alpha = np.asarray(image.split()[-1])
    border = np.concatenate([alpha[0, :], alpha[-1, :], alpha[:, 0], alpha[:, -1]])
    return bool(np.mean(border < 245) > 0.1)


def _apply_contain(
    image: Image.Image,
    original_for_blur: Image.Image,
    target_w: int,
    target_h: int,
    fill_mode: str,
    bg_rgb: Tuple[int, int, int],
    padding_percent: int,
    remove_bg: bool,
) -> Image.Image:
    """Fit image inside (target_w, target_h) without distortion and fill remaining canvas."""
    pad_frac = max(0.0, min(0.35, padding_percent / 100.0))
    avail_w = max(1, int(round(target_w * (1.0 - 2.0 * pad_frac))))
    avail_h = max(1, int(round(target_h * (1.0 - 2.0 * pad_frac))))

    src_w, src_h = image.size
    scale = min(avail_w / src_w, avail_h / src_h)
    new_w = max(1, min(avail_w, int(round(src_w * scale))))
    new_h = max(1, min(avail_h, int(round(src_h * scale))))

    scaled = image.resize((new_w, new_h), Image.Resampling.LANCZOS)
    paste_x = (target_w - new_w) // 2
    paste_y = (target_h - new_h) // 2

    effective_fill = fill_mode
    if effective_fill == "edge" and (remove_bg or _has_transparent_border(scaled)):
        effective_fill = "transparent"

    if effective_fill == "edge":
        return _extend_studio_background(scaled, target_w, target_h, paste_x, paste_y)

    if effective_fill == "blur":
        bg = _fit_cover(original_for_blur.convert("RGB"), target_w, target_h)
        blur_radius = max(14, min(48, int(round(max(target_w, target_h) * 0.03))))
        bg = bg.filter(ImageFilter.GaussianBlur(radius=blur_radius))
        if scaled.mode in ("RGBA", "LA"):
            bg_rgba = bg.convert("RGBA")
            bg_rgba.alpha_composite(scaled.convert("RGBA"), dest=(paste_x, paste_y))
            return bg_rgba.convert("RGB")
        bg.paste(scaled.convert("RGB"), (paste_x, paste_y))
        return bg

    if effective_fill == "solid":
        canvas = Image.new("RGBA", (target_w, target_h), (*bg_rgb, 255))
        if scaled.mode in ("RGBA", "LA"):
            canvas.alpha_composite(scaled.convert("RGBA"), dest=(paste_x, paste_y))
        else:
            canvas.paste(scaled.convert("RGB"), (paste_x, paste_y))
        return canvas.convert("RGB")

    canvas = Image.new("RGBA", (target_w, target_h), (0, 0, 0, 0))
    scaled_rgba = scaled.convert("RGBA")
    canvas.alpha_composite(scaled_rgba, dest=(paste_x, paste_y))
    return canvas


def process_resize_image(
    content: bytes,
    width: Optional[int] = None,
    height: Optional[int] = None,
    percentage: Optional[int] = None,
    quality: int = 85,
    output_format: str = "WEBP",
    fit_mode: str = "proportional",
    fill_mode: str = "edge",
    bg_color: str = "#FFFFFF",
    remove_bg: bool = False,
    padding_percent: int = 0,
) -> dict:
    """Resize and optionally extend studio background or remove background from image bytes."""
    if output_format not in ALLOWED_OUTPUT_FORMATS:
        raise ValueError("Format must be WEBP, JPEG, or PNG")
    if fit_mode not in ALLOWED_FIT_MODES:
        raise ValueError(f"fit_mode must be one of {', '.join(ALLOWED_FIT_MODES)}")
    if fill_mode not in ALLOWED_FILL_MODES:
        raise ValueError(f"fill_mode must be one of {', '.join(ALLOWED_FILL_MODES)}")
    if padding_percent < 0 or padding_percent > 35:
        raise ValueError("padding_percent must be between 0 and 35")

    bg_rgb = parse_hex_color(bg_color)

    image = Image.open(io.BytesIO(content))
    image = ImageOps.exif_transpose(image)
    if image.mode == "P":
        image = image.convert("RGBA")
    elif image.mode not in ("RGB", "RGBA", "LA"):
        image = image.convert("RGB")

    original_width, original_height = image.size
    original_for_blur = image.copy()

    if remove_bg:
        image = remove_background_ai(image)
        if fit_mode == "contain" and width and height and not percentage:
            image = _trim_transparent_margins(image)

    cur_w, cur_h = image.size

    if percentage:
        target_w = max(1, min(MAX_DIMENSION, int(round(original_width * percentage / 100))))
        target_h = max(1, min(MAX_DIMENSION, int(round(original_height * percentage / 100))))
        result = image.resize((target_w, target_h), Image.Resampling.LANCZOS)
        if remove_bg and fill_mode == "solid":
            bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
            bg_canvas.alpha_composite(result.convert("RGBA"))
            result = bg_canvas.convert("RGB")
    elif width or height:
        w = max(1, min(MAX_DIMENSION, int(width))) if width else None
        h = max(1, min(MAX_DIMENSION, int(height))) if height else None

        if fit_mode == "contain" and w and h:
            result = _apply_contain(
                image=image,
                original_for_blur=original_for_blur,
                target_w=w,
                target_h=h,
                fill_mode=fill_mode,
                bg_rgb=bg_rgb,
                padding_percent=padding_percent,
                remove_bg=remove_bg,
            )
        elif fit_mode == "cover" and w and h:
            result = _fit_cover(image, w, h)
            if remove_bg and fill_mode == "solid":
                bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
                bg_canvas.alpha_composite(result.convert("RGBA"))
                result = bg_canvas.convert("RGB")
        elif fit_mode == "stretch" and w and h:
            result = image.resize((w, h), Image.Resampling.LANCZOS)
            if remove_bg and fill_mode == "solid":
                bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
                bg_canvas.alpha_composite(result.convert("RGBA"))
                result = bg_canvas.convert("RGB")
        else:
            if w and h:
                scale = min(w / cur_w, h / cur_h)
                new_w = max(1, int(round(cur_w * scale)))
                new_h = max(1, int(round(cur_h * scale)))
            elif w:
                ratio = w / cur_w
                new_w = w
                new_h = max(1, int(round(cur_h * ratio)))
            else:
                ratio = h / cur_h
                new_w = max(1, int(round(cur_w * ratio)))
                new_h = h
            result = image.resize((new_w, new_h), Image.Resampling.LANCZOS)
            if remove_bg and fill_mode == "solid":
                bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
                bg_canvas.alpha_composite(result.convert("RGBA"))
                result = bg_canvas.convert("RGB")
    else:
        result = image
        if remove_bg and fill_mode == "solid":
            bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
            bg_canvas.alpha_composite(result.convert("RGBA"))
            result = bg_canvas.convert("RGB")

    if output_format == "JPEG" and result.mode in ("RGBA", "LA", "P"):
        background = Image.new("RGB", result.size, bg_rgb)
        rgba_res = result.convert("RGBA")
        background.paste(rgba_res, mask=rgba_res.split()[-1])
        result = background
    elif result.mode == "P":
        result = result.convert("RGBA")

    buffer = io.BytesIO()
    save_kwargs = {"format": output_format}
    if output_format != "PNG":
        save_kwargs["quality"] = max(1, min(100, int(quality)))
    result.save(buffer, **save_kwargs)
    buffer.seek(0)

    final_w, final_h = result.size
    img_base64 = base64.b64encode(buffer.getvalue()).decode()
    return {
        "img_base64": img_base64,
        "original_size": f"{original_width}x{original_height}",
        "new_size": f"{final_w}x{final_h}",
        "size_bytes": len(buffer.getvalue()),
        "format": output_format,
    }
