import cv2
import numpy as np
import torch
from comfy_api.latest import io
from .image_finish import repair_grid, match_seam


class ComfdexGridRepair(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id='ComfdexGridRepair', display_name='Comfdex · 局部网纹修复', category='Comfdex',
            inputs=[io.Image.Input('image'), io.Boolean.Input('enabled', default=True)],
            outputs=[io.Image.Output()])

    @classmethod
    def execute(cls, image, enabled=True):
        if not enabled:
            return io.NodeOutput(image)
        frames = image.detach().cpu().float().numpy().copy()
        for frame in frames:
            frame[..., :3] = repair_grid(frame[..., :3])
        return io.NodeOutput(torch.from_numpy(frames))


class ComfdexBoundaryColorMatch(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id='ComfdexBoundaryColorMatch', display_name='Comfdex · 接缝曝光匹配', category='Comfdex',
            inputs=[io.Image.Input('image'), io.Image.Input('reference'), io.Mask.Input('mask'),
                    io.Float.Input('strength', default=.35, min=0, max=1)],
            outputs=[io.Image.Output()])

    @classmethod
    def execute(cls, image, reference, mask, strength=.35):
        frames = image.detach().cpu().float().numpy().copy()
        refs = reference.detach().cpu().float().numpy()
        masks = mask.detach().cpu().float().numpy()
        height, width = frames.shape[1:3]
        for index, frame in enumerate(frames):
            ref = refs[min(index, len(refs)-1), ..., :3]
            selected = masks[min(index, len(masks)-1)]
            if ref.shape[:2] != (height, width):
                ref = cv2.resize(ref, (width, height), interpolation=cv2.INTER_LANCZOS4).clip(0, 1)
            if selected.shape != (height, width):
                selected = cv2.resize(selected, (width, height), interpolation=cv2.INTER_NEAREST)
            frame[..., :3] = match_seam(frame[..., :3], ref, selected, strength)
        return io.NodeOutput(torch.from_numpy(np.ascontiguousarray(frames)))
