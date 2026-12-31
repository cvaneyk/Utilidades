import base64
import io
import logging
import os
import re
import threading
import urllib.request
from pathlib import Path
from typing import Optional, Tuple

import numpy as np
from PIL import Image, ImageFilter, ImageOps

logger = logging.getLogger(__name__)

ALLOWED_OUTPUT_FORMATS = ("WEBP", "JPEG", "PNG")
ALLOWED_FIT_MODES = ("proportional", "contain", "cover", "stretch")
ALLOWED_FILL_MODES = ("edge", "blur", "solid", "transparent")
MAX_DIMENSION = 8000

ISNET_MODEL_NAME = "isnet-general-use.onnx"
ISNET_MODEL_URL = (
    "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx"
)
ISNET_INPUT_SIZE = (1024, 1024)

_bg_session = None
_bg_session_lock = threading.Lock()
_bg_inference_lock = threading.Lock()

HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")


def parse_hex_color(color: Optional[str], default: Tuple[int, int, int] = (255, 255, 255)) -> Tuple[int, int, int]:
    """Parse a #RRGGBB hex string into an (R, G, B) tuple."""
    if not color:
        return default
    match = HEX_COLOR_RE.match(color.strip())
    if not match:
        raise ValueError(f"Invalid hex color '{color}'. Expected format #RRGGBB.")
    hex_val = match.group(1)
    return (int(hex_val[0:2], 16), int(hex_val[2:4], 16), int(hex_val[4:6], 16))


def _get_model_path() -> Path:
    model_dir = Path(os.environ.get("BG_MODEL_DIR", Path.home() / ".cache" / "utilidades_models"))
    model_dir.mkdir(parents=True, exist_ok=True)
    return model_dir / ISNET_MODEL_NAME


def _ensure_model_downloaded() -> Path:
    model_path = _get_model_path()
    if model_path.exists() and model_path.stat().st_size > 1_000_000:
        return model_path

    tmp_path = model_path.with_suffix(".onnx.tmp")
    logger.info("Downloading background removal model (%s) to %s...", ISNET_MODEL_NAME, model_path)
    try:
        req = urllib.request.Request(
            ISNET_MODEL_URL,
            headers={"User-Agent": "E1-Utility-Suite/1.0"},
        )
        with urllib.request.urlopen(req, timeout=180) as resp, open(tmp_path, "wb") as out:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
        os.replace(tmp_path, model_path)
        logger.info("Model downloaded successfully (%d bytes).", model_path.stat().st_size)
        return model_path
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _get_bg_session():
    """Lazy-load a single CPU ONNX Runtime session for IS-Net background removal."""
    global _bg_session
    if _bg_session is not None:
        return _bg_session

    with _bg_session_lock:
        if _bg_session is not None:
            return _bg_session

        try:
            import onnxruntime as ort
        except ImportError as exc:
            raise RuntimeError(
                "onnxruntime is not installed on the server; background removal is unavailable."
            ) from exc

        model_path = _ensure_model_downloaded()
        sess_opts = ort.SessionOptions()
        # Cap threads so CPU inference does not starve sibling services on the VPS
        cpu_count = os.cpu_count() or 2
        sess_opts.intra_op_num_threads = max(1, min(4, cpu_count))
        sess_opts.inter_op_num_threads = 1
        sess_opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

        _bg_session = ort.InferenceSession(
            str(model_path),
            sess_options=sess_opts,
            providers=["CPUExecutionProvider"],
        )
        return _bg_session


def remove_background_ai(image: Image.Image) -> Image.Image:
    """Remove background from an image using IS-Net (1024x1024) via ONNX Runtime.

    Returns an RGBA image with the predicted foreground alpha mask.
    """
    rgba = image.convert("RGBA")
    rgb = rgba.convert("RGB")
    orig_size = rgb.size

    resized = rgb.resize(ISNET_INPUT_SIZE, Image.Resampling.LANCZOS)
    arr = np.asarray(resized, dtype=np.float32)
    # IS-Net normalization: (x / 255.0 - 0.5) / 1.0
    arr = arr / 255.0 - 0.5
    input_tensor = np.transpose(arr, (2, 0, 1))[np.newaxis, ...]

    session = _get_bg_session()
    input_name = session.get_inputs()[0].name

    # Serialize inference to bound peak RAM on multi-image batches
    with _bg_inference_lock:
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

    # Respect any pre-existing alpha channel
    orig_alpha = np.asarray(rgba.split()[-1], dtype=np.float32)
    new_alpha = np.asarray(mask_img, dtype=np.float32)
    combined_alpha = ((orig_alpha * new_alpha) / 255.0).clip(0, 255).astype(np.uint8)

    result = rgb.convert("RGBA")
    result.putalpha(Image.fromarray(combined_alpha, mode="L"))
    return result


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


def _smooth_1d(arr: np.ndarray, radius: int) -> np.ndarray:
    """Smooth a (L, 3) float32 array along axis 0 using edge-padded box filtering."""
    if radius <= 0 or arr.shape[0] <= 2:
        return arr
    k = 2 * radius + 1
    padded = np.pad(arr, ((radius, radius), (0, 0)), mode="edge")
    cumsum = np.cumsum(padded, axis=0)
    # Prepend zeros row for exact sliding-window sums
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
    profile = np.median(raw_strip, axis=0).astype(np.float32)  # (L, 3)
    length = profile.shape[0]
    dist = np.linalg.norm(profile - global_bg, axis=-1)
    valid = dist <= color_thresh

    valid_ratio = float(np.mean(valid))
    if valid_ratio < 0.15:
        # Subject fills almost the entire edge; fall back to global studio color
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

    # Paste original scaled image
    canvas[paste_y : paste_y + h, paste_x : paste_x + w, :] = arr

    # 1. Extend Top
    if paste_y > 0:
        top_profile, top_valid = _clean_edge_profile(top_strip, global_bg, color_thresh)
        # Immediate seam pixel matches raw top row where valid to eliminate micro-steps
        seam_row = np.where(top_valid[:, None], arr[0, :, :], top_profile)
        d = np.arange(paste_y - 1, -1, -1, dtype=np.float32)[:, None, None]  # (paste_y, 1, 1)
        decay_far = max(60.0, float(paste_y) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = top_profile[None, :, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        top_fill = seam_row[None, :, :] * w_seam + base * (1.0 - w_seam)
        canvas[:paste_y, paste_x : paste_x + w, :] = top_fill

    # 2. Extend Bottom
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

    # 3. Extend Left (including corners smoothly from already-filled column at paste_x)
    if paste_x > 0:
        # Transpose left_strip to (depth=strip, length=h, 3)
        left_profile, left_valid = _clean_edge_profile(
            np.transpose(left_strip, (1, 0, 2)), global_bg, color_thresh
        )
        full_col = canvas[:, paste_x, :].copy()  # (target_h, 3)
        full_col[paste_y : paste_y + h, :] = left_profile
        seam_col = full_col.copy()
        seam_col[paste_y : paste_y + h, :] = np.where(
            left_valid[:, None], arr[:, 0, :], left_profile
        )
        d = np.arange(paste_x - 1, -1, -1, dtype=np.float32)[None, :, None]  # (1, paste_x, 1)
        decay_far = max(60.0, float(paste_x) * 0.95)
        w_far = np.exp(-((d / decay_far) ** 1.4)) * 0.75 + 0.25 * np.exp(-(d / (decay_far * 2.5)))
        w_seam = np.exp(-(d / 3.0))
        base = full_col[:, None, :] * w_far + global_bg[None, None, :] * (1.0 - w_far)
        left_fill = seam_col[:, None, :] * w_seam + base * (1.0 - w_seam)
        canvas[:, :paste_x, :] = left_fill

    # 4. Extend Right (including corners smoothly from already-filled column at paste_x + w - 1)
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

    # transparent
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

    # Resolve target dimensions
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
            # Proportional (or single dimension provided)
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
        # No dimensions provided (allowed when remove_bg=True)
        result = image
        if remove_bg and fill_mode == "solid":
            bg_canvas = Image.new("RGBA", result.size, (*bg_rgb, 255))
            bg_canvas.alpha_composite(result.convert("RGBA"))
            result = bg_canvas.convert("RGB")

    # Flatten transparency if saving as JPEG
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
