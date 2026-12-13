"""Lossless master I/O; only the labelled browser thumbnail is 8 bit.

Quantization uses bounded row buffers. The first positional arguments of the
public helpers and nodes retain their original meaning and defaults.
"""
from __future__ import annotations
import hashlib
import logging
import os
import uuid
from pathlib import Path
import cv2
import numpy as np
import torch

try:
    import tifffile
except ImportError:
    tifffile = None
try:
    import folder_paths
    from comfy_api.latest import io, ui
    _HAS_COMFY = True
except ImportError:
    _HAS_COMFY = False
    folder_paths = None

log = logging.getLogger(__name__)


def load_image_16(image_path: str) -> tuple[torch.Tensor, torch.Tensor]:
    """Gray/RGB/RGBA uint8/uint16/float TIFF/PNG -> RGB and inverted alpha.

    Floating TIFF values, including HDR, are preserved without normalization.
    TIFF's RGB ordering and OpenCV's BGR ordering are handled separately.
    """
    if not os.path.isfile(image_path):
        raise FileNotFoundError(f"16-bit image not found: {image_path}")
    native_rgb, arr = False, None
    if Path(image_path).suffix.lower() in (".tif", ".tiff") and tifffile is not None:
        try:
            with tifffile.TiffFile(image_path) as tf:
                series = tf.series[0]
                arr = series.asarray()
                if arr.ndim == 3 and series.axes.startswith("S"):
                    arr = np.moveaxis(arr, 0, -1)
                native_rgb = True
        except (ValueError, RuntimeError, OSError) as exc:
            log.warning("TIFF decoder unavailable; trying OpenCV: %s", exc)
    if arr is None:
        arr = cv2.imdecode(np.fromfile(image_path, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    if arr is None:
        raise ValueError(f"Unable to decode image: {image_path}")
    if arr.dtype == np.uint16:
        divisor = 65535.0
    elif arr.dtype == np.uint8:
        divisor = 255.0
    elif np.issubdtype(arr.dtype, np.floating):
        divisor = 1.0
    else:
        raise ValueError(f"Unsupported image dtype: {arr.dtype}")
    if arr.ndim == 2:
        arr = arr[..., None]
    if arr.ndim != 3 or arr.shape[-1] not in (1, 2, 3, 4):
        raise ValueError(f"Expected a single gray/RGB/RGBA frame, got {arr.shape}")
    h, w, channels = arr.shape
    rgb, mask = np.empty((h, w, 3), np.float32), np.zeros((h, w), np.float32)
    order = (0, 0, 0) if channels <= 2 else (0, 1, 2) if native_rgb else (2, 1, 0)
    for y in range(0, h, 128):
        for c, src in enumerate(order):
            np.divide(arr[y:y+128, :, src], divisor, out=rgb[y:y+128, :, c], casting="unsafe")
        if channels in (2, 4):
            np.divide(arr[y:y+128, :, -1], divisor, out=mask[y:y+128], casting="unsafe")
            np.subtract(1.0, mask[y:y+128], out=mask[y:y+128])
    return torch.from_numpy(rgb)[None], torch.from_numpy(mask)[None]


def save_image_16_to_path(image_hwc: torch.Tensor, out_path: str, compression: int = 1,
                          output_format: str = "png16") -> None:
    """One uint16 frame plus bounded row scratch; no full float32 scratch.

    TIFF deflate is streamed in strips and needs no imagecodecs wheel. PNG's
    codec additionally needs its encoded byte buffer. HDR is quantized only here.
    """
    if output_format not in ("png16", "tiff16"):
        raise ValueError(f"Unknown master format: {output_format}")
    if image_hwc.ndim != 3 or image_hwc.shape[-1] not in (3, 4):
        raise ValueError(f"Expected (H,W,3|4), got {tuple(image_hwc.shape)}")
    h, w, channels = image_hwc.shape
    arr = image_hwc.detach().cpu().numpy()
    if channels == 4 and all(np.all(arr[y:y+128, :, 3] >= 1) for y in range(0, h, 128)):
        channels = 3
    order = ([2, 1, 0, 3] if channels == 4 else [2, 1, 0]) if output_format == "png16" else list(range(channels))
    u16 = np.empty((h, w, channels), dtype=np.uint16)
    for y in range(0, h, 128):
        block = np.array(arr[y:y+128][..., order], dtype=np.float32, copy=True)
        np.nan_to_num(block, copy=False, nan=0.0, posinf=1.0, neginf=0.0)
        np.clip(block, 0.0, 1.0, out=block)
        block *= 65535.0
        np.rint(block, out=block)
        u16[y:y+128] = block
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    if output_format == "tiff16":
        if tifffile is None:
            raise RuntimeError("tiff16 requires tifffile (deflate needs no imagecodecs)")
        tifffile.imwrite(out_path, u16, photometric="rgb", compression="deflate",
                         rowsperstrip=64, metadata=None,
                         extrasamples=["unassalpha"] if channels == 4 else None,
                         bigtiff=u16.nbytes > 4_000_000_000)
    else:
        ok, encoded = cv2.imencode(".png", u16, [cv2.IMWRITE_PNG_COMPRESSION, int(compression)])
        if not ok:
            raise RuntimeError(f"Failed to encode 16-bit PNG: {out_path}")
        encoded.tofile(out_path)


def _input_path(image: str, file_path: str = "") -> str:
    if file_path.strip():
        path = os.path.expanduser(file_path.strip().strip('"'))
        if not os.path.isfile(path):
            raise FileNotFoundError(f"Local image file does not exist: {path}")
        return path
    return folder_paths.get_annotated_filepath(image)


def direct_master_path(path: str, file_name: str, batch: int, count: int, output_format: str) -> str:
    p = Path(os.path.expanduser(path.strip().strip('"')))
    if p.is_dir() or not p.suffix:
        return str(p / file_name)
    allowed = (".png",) if output_format == "png16" else (".tif", ".tiff")
    if p.suffix.lower() not in allowed:
        raise ValueError(f"Direct output extension must match {output_format}: {p}")
    return str(p.with_name(f"{p.stem}_{batch:05}{p.suffix}")) if count > 1 else str(p)


if _HAS_COMFY:
    class ComfdexLoadImage16(io.ComfyNode):
        @classmethod
        def define_schema(cls):
            root = folder_paths.get_input_directory()
            files = sorted(f for f in os.listdir(root) if Path(f).suffix.lower() in
                           (".png", ".tif", ".tiff", ".jpg", ".jpeg", ".webp")) if os.path.isdir(root) else []
            return io.Schema(node_id="ComfdexLoadImage16", display_name="Comfdex · 16-bit 读图", category="Comfdex",
                inputs=[io.Combo.Input("image", options=[""] + files, default="", upload=io.UploadType.image),
                        io.String.Input("file_path", default="", optional=True)],
                outputs=[io.Image.Output("image", display_name="IMAGE"), io.Mask.Output("mask", display_name="MASK")])

        @classmethod
        def validate_inputs(cls, image: str, file_path: str = ""):
            try:
                return True if os.path.isfile(_input_path(image, file_path)) else f"Invalid image file: {image}"
            except (OSError, ValueError) as exc:
                return str(exc)

        @classmethod
        def fingerprint_inputs(cls, image: str, file_path: str = ""):
            m = hashlib.sha256()
            with open(_input_path(image, file_path), "rb") as f:
                while chunk := f.read(1024 * 1024):
                    m.update(chunk)
            return m.hexdigest()

        @classmethod
        def execute(cls, image: str = "", file_path: str = ""):
            return io.NodeOutput(*load_image_16(_input_path(image, file_path)))

    class ComfdexSaveImage16(io.ComfyNode):
        @classmethod
        def define_schema(cls):
            return io.Schema(node_id="ComfdexSaveImage16", display_name="Comfdex · 16-bit 存图", category="Comfdex",
                is_output_node=True,
                inputs=[io.Image.Input("images"), io.String.Input("filename_prefix", default="Comfdex/16bit"),
                        io.Combo.Input("output_format", options=["png16", "tiff16"], default="png16", optional=True),
                        io.String.Input("direct_output_path", default="", optional=True),
                        io.Int.Input("preview_max_edge", default=1600, min=64, max=4096, optional=True)],
                outputs=[io.Image.Output("images", display_name="images")])

        @classmethod
        def execute(cls, images: torch.Tensor, filename_prefix: str = "Comfdex/16bit",
                    output_format="png16", direct_output_path="", preview_max_edge=1600):
            from .cinematic_glow_engine import resize_float
            folder, filename, counter, subfolder, _ = folder_paths.get_save_image_path(
                filename_prefix, folder_paths.get_output_directory(), images.shape[2], images.shape[1])
            results, masters = [], []
            for batch, img in enumerate(images):
                ext = ".png" if output_format == "png16" else ".tif"
                name = f"{filename.replace('%batch_num%', str(batch))}_{counter:05}_{ext}"
                master = direct_master_path(direct_output_path, name, batch, len(images), output_format) if direct_output_path.strip() else os.path.join(folder, name)
                save_image_16_to_path(img, master, output_format=output_format)
                masters.append(os.path.abspath(master))
                if output_format == "png16" and not direct_output_path.strip():
                    results.append(ui.SavedResult(name, subfolder, io.FolderType.output))
                else:
                    h, w = img.shape[:2]
                    ratio = min(1.0, int(preview_max_edge) / max(h, w))
                    thumb = resize_float(img.detach().cpu().numpy(), (max(1, round(h*ratio)), max(1, round(w*ratio))))
                    thumb = np.rint(np.clip(thumb[..., :3], 0, 1)*255).astype(np.uint8)
                    temp = Path(folder_paths.get_temp_directory())
                    temp.mkdir(parents=True, exist_ok=True)
                    preview_name = f"comfdex-16bit-preview-{uuid.uuid4().hex}.png"
                    ok, encoded = cv2.imencode(".png", thumb[..., ::-1])
                    if not ok:
                        raise RuntimeError("Could not encode 8-bit browser thumbnail")
                    encoded.tofile(str(temp / preview_name))
                    results.append(ui.SavedResult(preview_name, "", io.FolderType.temp))
                counter += 1
            saved_ui = ui.SavedImages(results).as_dict()
            saved_ui["comfdex_masters"] = masters
            return io.NodeOutput(images, ui=saved_ui)
