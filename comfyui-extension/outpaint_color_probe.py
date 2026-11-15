"""Keep real generated overlap for Comfdex's editable outpaint correction."""
import cv2
import numpy as np
import torch
from comfy_api.latest import io


def build_probe(image, original, region, x, y, width, height):
    canvas_width, canvas_height = region['canvas']
    if image.shape[:2] != (canvas_height, canvas_width):
        raise ValueError('扩图校色参考与采样画布尺寸不一致。')
    left, top, content_width, content_height = region['content']
    generated = image[top:top+content_height, left:left+content_width, :3].copy()
    if region.get('noise_suppression'):
        gray = cv2.GaussianBlur(cv2.cvtColor(generated, cv2.COLOR_RGB2GRAY), (0, 0), .8)
        gradient = cv2.magnitude(cv2.Sobel(gray, cv2.CV_32F, 1, 0), cv2.Sobel(gray, cv2.CV_32F, 0, 1))
        flat = 1-cv2.dilate((gradient > .06).astype(np.float32), np.ones((9, 9), np.uint8))
        generated += (cv2.bilateralFilter(generated, 7, .035, 1.2)-generated)*(.9*flat[..., None])
    crop_x, crop_y, crop_width, crop_height = region['bounds']
    if generated.shape[:2] != (crop_height, crop_width):
        generated = cv2.resize(generated, (crop_width, crop_height), interpolation=cv2.INTER_LANCZOS4).clip(0, 1)
    reference = original[crop_y:crop_y+crop_height, crop_x:crop_x+crop_width, :3]
    mask = np.asarray(region['mask'], dtype=np.float32)
    if reference.shape != generated.shape or mask.shape != generated.shape[:2]:
        raise ValueError('扩图原图、生成重叠区和遮罩没有对齐。')
    local_x, local_y = x-crop_x, y-crop_y
    if local_x < 0 or local_y < 0 or width < 1 or height < 1 or local_x+width > crop_width or local_y+height > crop_height:
        raise ValueError('扩图校色回传范围超出模型上下文。')
    raw = np.concatenate((generated[local_y:local_y+height, local_x:local_x+width],
                          mask[local_y:local_y+height, local_x:local_x+width, None]), axis=2)
    scale = min(1., 360/max(crop_width, crop_height))
    sample_size = (max(1, round(crop_width*scale)), max(1, round(crop_height*scale)))
    ref = cv2.resize(reference, sample_size, interpolation=cv2.INTER_AREA)
    target = cv2.resize(generated, sample_size, interpolation=cv2.INTER_AREA)
    # Reject any downsample footprint touching new content; gray placeholders
    # and newly generated pixels cannot act as paired original evidence.
    valid = cv2.resize((mask <= 0).astype(np.float32), sample_size, interpolation=cv2.INTER_AREA) > .999
    alpha = valid.astype(np.float32)[..., None]
    pair = np.concatenate((np.concatenate((ref*alpha, alpha), axis=2),
                           np.concatenate((target*alpha, alpha), axis=2)), axis=1)
    return np.ascontiguousarray(raw.clip(0, 1)), np.ascontiguousarray(pair.clip(0, 1))


class ComfdexOutpaintColorProbe(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id='ComfdexOutpaintColorProbe', display_name='Comfdex · 扩图真实校色参考', category='Comfdex',
                         inputs=[io.Image.Input('image'), io.Image.Input('original'),
                                 io.Custom('LM_SELECTION_OUTPAINT').Input('region'),
                                 io.Int.Input('x', default=0, min=0), io.Int.Input('y', default=0, min=0),
                                 io.Int.Input('width', default=512, min=1), io.Int.Input('height', default=512, min=1)],
                         outputs=[io.Image.Output(display_name='未校色选区'), io.Image.Output(display_name='原图与生成重叠区')])

    @classmethod
    def execute(cls, image, original, region, x, y, width, height):
        if image.shape[0] != 1 or original.shape[0] != 1:
            raise ValueError('扩图校色参考需要单张图像。')
        raw, pair = build_probe(image[0].detach().cpu().float().numpy(),
                               original[0].detach().cpu().float().numpy(), region, x, y, width, height)
        return io.NodeOutput(torch.from_numpy(raw)[None], torch.from_numpy(pair)[None])
