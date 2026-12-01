"""Comfdex · 16-bit Lossless PNG I/O nodes for high-bit-depth Photoshop relighting."""
from __future__ import annotations

import hashlib
import os

import cv2
import numpy as np
import torch

try:
    import folder_paths
    from comfy_api.latest import io, ui
    _HAS_COMFY = True
except ImportError:  # pragma: no cover - standalone test path
    _HAS_COMFY = False
    folder_paths = None


def load_image_16(image_path: str) -> tuple[torch.Tensor, torch.Tensor]:
    """Read an 8-bit or 16-bit PNG/TIFF losslessly into ComfyUI (IMAGE, MASK) float32 tensors.
    Uses np.fromfile + cv2.imdecode so Unicode/Chinese Windows paths always succeed."""
    if not os.path.isfile(image_path):
        raise FileNotFoundError(f"16-bit image not found: {image_path}")
    raw_bytes = np.fromfile(image_path, dtype=np.uint8)
    arr = cv2.imdecode(raw_bytes, cv2.IMREAD_UNCHANGED)
    if arr is None:
        raise ValueError(f"Unable to decode image: {image_path}")

    if arr.dtype == np.uint16:
        scale = 65535.0
    elif arr.dtype == np.uint8:
        scale = 255.0
    else:
        arr = np.clip(arr.astype(np.float32), 0.0, 1.0)
        scale = 1.0

    if arr.ndim == 2:
        gray = arr.astype(np.float32) / scale if scale != 1.0 else arr
        rgb = np.repeat(gray[..., None], 3, axis=-1)
        alpha = None
    elif arr.shape[2] == 3:
        bgr = arr.astype(np.float32) / scale if scale != 1.0 else arr
        rgb = np.ascontiguousarray(bgr[..., 2::-1])
        alpha = None
    elif arr.shape[2] == 4:
        bgra = arr.astype(np.float32) / scale if scale != 1.0 else arr
        rgb = np.ascontiguousarray(bgra[..., 2::-1])
        alpha = np.ascontiguousarray(bgra[..., 3])
    else:
        raise ValueError(f"Unsupported channel count {arr.shape[2]} in {image_path}")

    H, W = rgb.shape[:2]
    image_tensor = torch.from_numpy(rgb).unsqueeze(0)
    if alpha is not None:
        mask_tensor = (1.0 - torch.from_numpy(alpha)).unsqueeze(0)
    else:
        mask_tensor = torch.zeros((1, H, W), dtype=torch.float32)
    return image_tensor, mask_tensor


def save_image_16_to_path(image_hwc: torch.Tensor, out_path: str, compression: int = 1) -> None:
    """Save a single (H, W, 3|4) float32 tensor in [0, 1] as a lossless 16-bit PNG.
    Automatically omits alpha channel when fully opaque (all 65535) to save 25% size & time."""
    arr = image_hwc.detach().cpu().float().numpy()
    u16 = np.rint(np.clip(arr, 0.0, 1.0) * 65535.0).astype(np.uint16)
    if u16.ndim != 3 or u16.shape[2] not in (3, 4):
        raise ValueError(f"Expected (H, W, 3|4) image tensor, got {tuple(u16.shape)}")

    if u16.shape[2] == 4:
        if bool((u16[..., 3] == 65535).all()):
            encoded_src = np.ascontiguousarray(u16[..., 2::-1])
        else:
            encoded_src = np.ascontiguousarray(u16[..., [2, 1, 0, 3]])
    else:
        encoded_src = np.ascontiguousarray(u16[..., 2::-1])

    ok, encoded = cv2.imencode(".png", encoded_src, [cv2.IMWRITE_PNG_COMPRESSION, int(compression)])
    if not ok:
        raise RuntimeError(f"Failed to encode 16-bit PNG: {out_path}")
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    encoded.tofile(out_path)


if _HAS_COMFY:

    class ComfdexLoadImage16(io.ComfyNode):
        @classmethod
        def define_schema(cls):
            return io.Schema(
                node_id="ComfdexLoadImage16",
                display_name="Comfdex · 16-bit 无损读图",
                category="Comfdex",
                inputs=[
                    io.String.Input("image", default=""),
                ],
                outputs=[
                    io.Image.Output(display_name="IMAGE"),
                    io.Mask.Output(display_name="MASK"),
                ],
            )

        @classmethod
        def validate_inputs(cls, image: str):
            if not folder_paths.exists_annotated_filepath(image):
                return f"Invalid image file: {image}"
            return True

        @classmethod
        def fingerprint_inputs(cls, image: str):
            image_path = folder_paths.get_annotated_filepath(image)
            m = hashlib.sha256()
            with open(image_path, "rb") as f:
                while chunk := f.read(1024 * 1024):
                    m.update(chunk)
            return m.digest().hex()

        @classmethod
        def execute(cls, image: str) -> io.NodeOutput:
            image_path = folder_paths.get_annotated_filepath(image)
            img, mask = load_image_16(image_path)
            return io.NodeOutput(img, mask)


    class ComfdexSaveImage16(io.ComfyNode):
        @classmethod
        def define_schema(cls):
            return io.Schema(
                node_id="ComfdexSaveImage16",
                display_name="Comfdex · 16-bit 无损存图",
                category="Comfdex",
                is_output_node=True,
                inputs=[
                    io.Image.Input("images"),
                    io.String.Input("filename_prefix", default="Comfdex/16bit"),
                ],
                outputs=[
                    io.Image.Output(display_name="images"),
                ],
            )

        @classmethod
        def execute(cls, images: torch.Tensor, filename_prefix: str = "Comfdex/16bit") -> io.NodeOutput:
            output_dir = folder_paths.get_output_directory()
            full_output_folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
                filename_prefix, output_dir, images[0].shape[1], images[0].shape[0]
            )
            results: list[ui.SavedResult] = []
            for batch_number, img in enumerate(images):
                name_part = filename.replace("%batch_num%", str(batch_number))
                file_name = f"{name_part}_{counter:05}_.png"
                save_image_16_to_path(img, os.path.join(full_output_folder, file_name))
                results.append(ui.SavedResult(file_name, subfolder, io.FolderType.output))
                counter += 1
            return io.NodeOutput(images, ui=ui.SavedImages(results))


def demo() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as td:
        # 1. Fine 16-bit gradient (1 LSB steps in 65535 that 8-bit would completely collapse!) + Chinese path
        H, W = 16, 64
        r = torch.arange(W, dtype=torch.float32).view(1, W).expand(H, W) / 65535.0 + 0.25
        g = torch.full((H, W), 32769.0 / 65535.0)
        b = torch.full((H, W), 12345.0 / 65535.0)
        a = torch.linspace(0.0, 1.0, W, dtype=torch.float32).view(1, W).expand(H, W)
        rgba = torch.stack([r, g, b, a], dim=-1)

        out_path = os.path.join(td, "中文路径_16bit测试", "成图_00001_.png")
        save_image_16_to_path(rgba, out_path)
        loaded_rgb, loaded_mask = load_image_16(out_path)
        assert loaded_rgb.shape == (1, H, W, 3)
        assert loaded_mask.shape == (1, H, W)
        # Verify exact 16-bit LSB precision (max error <= 0.5 / 65535)
        max_rgb_err = float((loaded_rgb[0] - rgba[..., :3]).abs().max())
        max_alpha_err = float(((1.0 - loaded_mask[0]) - a).abs().max())
        assert max_rgb_err <= 0.6 / 65535.0, max_rgb_err
        assert max_alpha_err <= 0.6 / 65535.0, max_alpha_err
        # Verify adjacent pixels differ by exact 1/65535 (impossible in 8-bit!)
        diffs = (loaded_rgb[0, 0, 1:, 0] - loaded_rgb[0, 0, :-1, 0]) * 65535.0
        assert torch.allclose(diffs, torch.ones_like(diffs), atol=1e-3), diffs[:5]

        # 2. Opaque RGBA writes compact 16-bit RGB and loads back with zero mask (fully opaque)
        opaque = rgba.clone()
        opaque[..., 3] = 1.0
        opaque_path = os.path.join(td, "opaque_16.png")
        save_image_16_to_path(opaque, opaque_path)
        o_rgb, o_mask = load_image_16(opaque_path)
        assert float(o_mask.abs().max()) == 0.0
        assert float((o_rgb[0] - opaque[..., :3]).abs().max()) <= 0.6 / 65535.0

    print("comfdex io16_nodes self-check OK")


if __name__ == "__main__":
    demo()
