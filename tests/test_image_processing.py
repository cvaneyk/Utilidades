import base64
import io
import sys
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

# Allow importing backend modules directly
BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import image_processing as ip


def _img_to_bytes(img: Image.Image, fmt: str = "PNG") -> bytes:
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _decode_result(res: dict) -> Image.Image:
    raw = base64.b64decode(res["img_base64"])
    return Image.open(io.BytesIO(raw))


def _make_studio_image(w: int = 1000, h: int = 500, bg=(242, 240, 238), gradient: bool = False) -> Image.Image:
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[:, :] = bg
    if gradient:
        # Horizontal studio lighting falloff (brighter in center, slightly darker on sides)
        x = np.linspace(-1.0, 1.0, w, dtype=np.float32)
        falloff = (-18.0 * (x ** 2))[None, :, None]
        arr = np.clip(arr.astype(np.float32) + falloff, 0, 255).astype(np.uint8)
    # Centered colored product rectangle
    arr[h // 4 : 3 * h // 4, w // 3 : 2 * w // 3] = (210, 40, 50)
    return Image.fromarray(arr, mode="RGB")


def test_contain_studio_edge_flat():
    img = _make_studio_image(1000, 500, bg=(242, 240, 238), gradient=False)
    res = ip.process_resize_image(
        _img_to_bytes(img),
        width=1000,
        height=1000,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="edge",
    )
    assert res["original_size"] == "1000x500"
    assert res["new_size"] == "1000x1000"

    out = _decode_result(res).convert("RGB")
    arr = np.asarray(out)
    # Top and bottom padded regions should match the studio background closely
    assert np.allclose(arr[10, 500], (242, 240, 238), atol=2)
    assert np.allclose(arr[990, 500], (242, 240, 238), atol=2)
    # Center product should remain intact
    assert np.allclose(arr[500, 500], (210, 40, 50), atol=2)


def test_contain_studio_edge_gradient_seamless():
    img = _make_studio_image(1000, 500, bg=(240, 240, 240), gradient=True)
    res = ip.process_resize_image(
        _img_to_bytes(img),
        width=1000,
        height=1000,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="edge",
    )
    out = np.asarray(_decode_result(res).convert("RGB"), dtype=np.float32)
    # Seam sits between row 249 (padded) and row 250 (original top edge)
    seam_diff = np.abs(out[249, :, :] - out[250, :, :]).mean()
    assert seam_diff < 2.0, f"Expected seamless transition at top seam, got mean diff {seam_diff}"


def test_contain_studio_edge_ignores_edge_touching_object():
    img = _make_studio_image(600, 300, bg=(245, 245, 245))
    arr = np.asarray(img).copy()
    # Dark object touching the bottom center edge
    arr[220:300, 260:340] = (20, 20, 20)
    res = ip.process_resize_image(
        _img_to_bytes(Image.fromarray(arr)),
        width=600,
        height=600,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="edge",
    )
    out = np.asarray(_decode_result(res).convert("RGB"))
    # Padded area directly below the dark object should NOT streak black; should stay near studio bg
    below_pixel = out[500, 300]
    assert np.all(below_pixel > 220), f"Unexpected streak below object: {below_pixel}"


def test_contain_studio_edge_with_padding():
    img = _make_studio_image(400, 200, bg=(235, 238, 240))
    res = ip.process_resize_image(
        _img_to_bytes(img),
        width=500,
        height=500,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="edge",
        padding_percent=10,
    )
    assert res["new_size"] == "500x500"
    out = np.asarray(_decode_result(res).convert("RGB"))
    for corner in (out[5, 5], out[5, 495], out[495, 5], out[495, 495]):
        assert np.allclose(corner, (235, 238, 240), atol=3)


def test_contain_blur_solid_transparent_and_jpeg_matte():
    img = _make_studio_image(400, 200, bg=(240, 240, 240))
    raw = _img_to_bytes(img)

    # Blur
    res_blur = ip.process_resize_image(
        raw, width=400, height=400, output_format="WEBP", fit_mode="contain", fill_mode="blur"
    )
    assert res_blur["new_size"] == "400x400"

    # Solid
    res_solid = ip.process_resize_image(
        raw,
        width=400,
        height=400,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="solid",
        bg_color="#123456",
    )
    solid_arr = np.asarray(_decode_result(res_solid).convert("RGB"))
    assert tuple(solid_arr[5, 5]) == (0x12, 0x34, 0x56)

    # Transparent PNG
    res_trans = ip.process_resize_image(
        raw,
        width=400,
        height=400,
        output_format="PNG",
        fit_mode="contain",
        fill_mode="transparent",
    )
    trans_img = _decode_result(res_trans)
    assert trans_img.mode == "RGBA"
    trans_arr = np.asarray(trans_img)
    assert trans_arr[5, 5, 3] == 0
    assert trans_arr[200, 200, 3] == 255

    # Transparent requested with JPEG falls back cleanly to bg_color
    res_jpeg = ip.process_resize_image(
        raw,
        width=400,
        height=400,
        output_format="JPEG",
        fit_mode="contain",
        fill_mode="transparent",
        bg_color="#FFFFFF",
    )
    jpeg_img = _decode_result(res_jpeg)
    assert jpeg_img.mode == "RGB"
    assert np.all(np.asarray(jpeg_img)[5, 5] > 250)


def test_cover_stretch_and_proportional():
    img = _make_studio_image(800, 400)
    raw = _img_to_bytes(img)

    res_cover = ip.process_resize_image(raw, width=400, height=400, output_format="PNG", fit_mode="cover")
    assert res_cover["new_size"] == "400x400"

    res_stretch = ip.process_resize_image(raw, width=400, height=400, output_format="PNG", fit_mode="stretch")
    assert res_stretch["new_size"] == "400x400"

    res_prop = ip.process_resize_image(raw, width=400, output_format="PNG", fit_mode="proportional")
    assert res_prop["new_size"] == "400x200"


def test_remove_bg_centers_trimmed_subject_with_padding():
    img = _make_studio_image(600, 300, bg=(250, 250, 250))

    def fake_remove_bg(pil_img: Image.Image) -> Image.Image:
        rgba = pil_img.convert("RGBA")
        w, h = rgba.size
        alpha = np.zeros((h, w), dtype=np.uint8)
        # Off-center foreground box
        alpha[50:200, 50:250] = 255
        rgba.putalpha(Image.fromarray(alpha, mode="L"))
        return rgba

    with patch.object(ip, "remove_background_ai", side_effect=fake_remove_bg):
        res = ip.process_resize_image(
            _img_to_bytes(img),
            width=400,
            height=400,
            output_format="PNG",
            fit_mode="contain",
            fill_mode="edge",  # Should automatically switch to transparent when remove_bg=True
            remove_bg=True,
            padding_percent=10,
        )
        out = _decode_result(res)
        assert out.size == (400, 400)
        assert out.mode == "RGBA"
        alpha = np.asarray(out.split()[-1])
        # Corners and 10% margin (~40px) must be transparent
        assert alpha[10, 10] == 0
        assert alpha[200, 10] == 0
        # Center must be opaque because subject was trimmed & centered!
        assert alpha[200, 200] == 255

        # Also test remove_bg without dimensions
        res_orig = ip.process_resize_image(
            _img_to_bytes(img),
            output_format="PNG",
            remove_bg=True,
        )
        assert res_orig["new_size"] == "600x300"


def test_validation_errors():
    raw = _img_to_bytes(_make_studio_image(100, 100))
    for kwargs in (
        {"width": 100, "output_format": "GIF"},
        {"width": 100, "fit_mode": "invalid"},
        {"width": 100, "fill_mode": "invalid"},
        {"width": 100, "bg_color": "not-a-color"},
        {"width": 100, "padding_percent": 50},
    ):
        try:
            ip.process_resize_image(raw, **kwargs)
            assert False, f"Expected ValueError for {kwargs}"
        except ValueError:
            pass


def _make_fake_cutout(pil_img: Image.Image) -> Image.Image:
    rgba = pil_img.convert("RGBA")
    w, h = rgba.size
    alpha = np.zeros((h, w), dtype=np.uint8)
    alpha[h // 4 : 3 * h // 4, w // 4 : 3 * w // 4] = 255
    rgba.putalpha(Image.fromarray(alpha, mode="L"))
    return rgba


def test_cutout_auto_hq_effects_and_autocrop():
    img = _make_studio_image(400, 300, bg=(240, 240, 240))
    raw = _img_to_bytes(img)

    # Auto mode (IS-Net) with auto_crop + outline + shadow
    with patch.object(ip, "remove_background_ai", side_effect=_make_fake_cutout):
        res = ip.process_subject_cutout(
            raw,
            mode="auto",
            auto_crop=True,
            padding_percent=10,
            bg_mode="transparent",
            add_outline=True,
            outline_color="#FF0000",
            outline_width=6,
            add_shadow=True,
            output_format="PNG",
        )
        assert res["mode"] == "auto"
        out = _decode_result(res)
        assert out.mode == "RGBA"
        # Trimmed subject is 200x150 + padding/effect room -> smaller than original 400x300
        assert out.width < 400 and out.height < 300
        alpha = np.asarray(out.split()[-1])
        # Center opaque, extreme corner transparent
        assert alpha[out.height // 2, out.width // 2] == 255
        assert alpha[0, 0] == 0

    # HQ mode (BiRefNet-lite) with solid background
    with patch.object(ip, "remove_background_hq", side_effect=_make_fake_cutout):
        res_hq = ip.process_subject_cutout(
            raw,
            mode="hq",
            bg_mode="solid",
            bg_color="#112233",
            output_format="WEBP",
        )
        assert res_hq["mode"] == "hq"
        assert res_hq["new_size"] == "400x300"
        arr = np.asarray(_decode_result(res_hq).convert("RGB"))
        assert np.allclose(arr[5, 5], (0x11, 0x22, 0x33), atol=4)


def test_cutout_interactive_sam_pipeline_and_embedding_cache():
    img = _make_studio_image(500, 250, bg=(230, 230, 230))
    raw = _img_to_bytes(img)

    class _FakeInput:
        def __init__(self, name):
            self.name = name

    encoder_calls = {"count": 0}
    decoder_calls = {"count": 0, "last_coords": None, "last_labels": None}

    class _FakeEncoder:
        def get_inputs(self):
            return [_FakeInput("input_image")]

        def run(self, _, feeds):
            encoder_calls["count"] += 1
            tensor = feeds["input_image"]
            assert tensor.shape == (684, 1024, 3)
            return [np.zeros((1, 256, 64, 64), dtype=np.float32)]

    class _FakeDecoder:
        def run(self, _, feeds):
            decoder_calls["count"] += 1
            decoder_calls["last_coords"] = feeds["point_coords"]
            decoder_calls["last_labels"] = feeds["point_labels"]
            mask = np.full((1, 1, 684, 1024), -5.0, dtype=np.float32)
            mask[0, 0, 100:400, 200:800] = 5.0
            iou = np.array([[0.95]], dtype=np.float32)
            return [mask, iou, np.zeros((1, 1, 256, 256), dtype=np.float32)]

    fake_pair = (_FakeEncoder(), _FakeDecoder())
    ip._sam_embeddings.clear()

    with patch.object(ip, "_get_model_group", return_value=fake_pair):
        # First click -> runs encoder + decoder
        res1 = ip.process_subject_cutout(
            raw,
            mode="interactive",
            points=[{"x": 250, "y": 125, "label": 1}],
            output_format="PNG",
        )
        assert res1["mode"] == "interactive"
        assert res1["new_size"] == "500x250"
        assert encoder_calls["count"] == 1
        assert decoder_calls["count"] == 1
        # Check padding point appended: N+1 = 2 points
        assert decoder_calls["last_coords"].shape == (1, 2, 2)
        assert list(decoder_calls["last_labels"][0]) == [1.0, -1.0]

        # Second refinement click on the SAME image -> reuses cached embedding!
        res2 = ip.process_subject_cutout(
            raw,
            mode="interactive",
            points=[{"x": 250, "y": 125, "label": 1}, {"x": 10, "y": 10, "label": 0}],
            output_format="PNG",
        )
        assert encoder_calls["count"] == 1, "Expected SAM encoder embedding cache hit!"
        assert decoder_calls["count"] == 2
        assert list(decoder_calls["last_labels"][0]) == [1.0, 0.0, -1.0]
        out2 = _decode_result(res2)
        assert out2.mode == "RGBA"
        alpha = np.asarray(out2.split()[-1])
        assert alpha[125, 250] > 200
        assert alpha[5, 5] == 0


def test_cutout_validation_errors():
    raw = _img_to_bytes(_make_studio_image(100, 100))
    for kwargs in (
        {"mode": "unknown"},
        {"bg_mode": "blur"},
        {"output_format": "BMP"},
        {"padding_percent": 40},
        {"outline_width": 0},
        {"bg_color": "invalid"},
    ):
        try:
            ip.process_subject_cutout(raw, **kwargs)
            assert False, f"Expected ValueError for {kwargs}"
        except ValueError:
            pass


if __name__ == "__main__":
    test_contain_studio_edge_flat()
    test_contain_studio_edge_gradient_seamless()
    test_contain_studio_edge_ignores_edge_touching_object()
    test_contain_studio_edge_with_padding()
    test_contain_blur_solid_transparent_and_jpeg_matte()
    test_cover_stretch_and_proportional()
    test_remove_bg_centers_trimmed_subject_with_padding()
    test_validation_errors()
    test_cutout_auto_hq_effects_and_autocrop()
    test_cutout_interactive_sam_pipeline_and_embedding_cache()
    test_cutout_validation_errors()
    print("ALL TESTS PASSED!")
