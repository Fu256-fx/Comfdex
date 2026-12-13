from __future__ import annotations

import cv2
import numpy as np
import torch
from comfy_api.latest import io


_TILE = 768
_HALO = 24


def denoise_rgb(image: np.ndarray, strength: float) -> np.ndarray:
    if strength <= 0:
        return image

    height, width = image.shape[:2]
    result = np.empty_like(image, dtype=np.float32)
    for y in range(0, height, _TILE):
        top, bottom = max(0, y - _HALO), min(height, y + _TILE + _HALO)
        for x in range(0, width, _TILE):
            left, right = max(0, x - _HALO), min(width, x + _TILE + _HALO)
            patch = image[top:bottom, left:right]
            channels = cv2.cvtColor(patch, cv2.COLOR_RGB2YCrCb)
            proxy = np.rint(np.clip(channels, 0, 1) * 255).astype(np.uint8)
            luma = cv2.fastNlMeansDenoising(proxy[..., 0], None, strength, 7, 17)
            chroma = cv2.fastNlMeansDenoising(proxy[..., 1:], [1.4 * strength], None, 7, 17, cv2.NORM_L2)

            guide = cv2.GaussianBlur(channels[..., 0], (5, 5), 0.9)
            dx = cv2.Sobel(guide, cv2.CV_32F, 1, 0, scale=0.125)
            dy = cv2.Sobel(guide, cv2.CV_32F, 0, 1, scale=0.125)
            edge = np.clip((cv2.magnitude(dx, dy) - 0.007) / 0.026, 0, 1)

            # Apply the correction to the original float data so 16-bit gradients keep their precision.
            delta = np.empty_like(channels)
            delta[..., 0] = (luma.astype(np.float32) - proxy[..., 0]) * ((0.93 - 0.30 * edge) / 255)
            delta[..., 1:] = 0.5 + (chroma.astype(np.float32) - proxy[..., 1:]) * ((0.92 - 0.20 * edge[..., None]) / 255)
            filtered = np.clip(patch + cv2.cvtColor(delta, cv2.COLOR_YCrCb2RGB), 0, 1)
            y1, x1 = min(y + _TILE, height), min(x + _TILE, width)
            result[y:y1, x:x1] = filtered[y - top:y1 - top, x - left:x1 - left]
    return result


class ComfdexPhotoDenoise(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ComfdexPhotoDenoise",
            display_name="Comfdex · 整图降噪",
            category="Comfdex/image",
            inputs=[
                io.Image.Input("image"),
                io.Float.Input("strength", default=5.5, min=0.0, max=12.0, step=0.5),
            ],
            outputs=[io.Image.Output()],
        )

    @classmethod
    def execute(cls, image: torch.Tensor, strength: float) -> io.NodeOutput:
        if strength == 0:
            return io.NodeOutput(image)
        source = image.detach().cpu().float().numpy()
        result = np.empty_like(source)
        for index, frame in enumerate(source):
            result[index, ..., :3] = denoise_rgb(frame[..., :3], strength)
            result[index, ..., 3:] = frame[..., 3:]
        return io.NodeOutput(torch.from_numpy(result))
