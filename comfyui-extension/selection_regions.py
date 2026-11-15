"""Comfdex selection input for the installed low-memory region engine."""
import sys
import torch
from comfy_api.latest import io
from .task_progress import attach_region_progress


class ComfdexSelectionRegion:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",), "clip": ("CLIP",), "vae": ("VAE",),
            "image": ("IMAGE",), "mask": ("MASK",),
            "operation": (["outpaint", "remove"],),
            "output_mode": ("STRING", {"forceInput": True}),
            "description": ("STRING", {"default": "", "multiline": True}),
            "seed": ("INT", {"default": 20261102, "min": 0, "max": 0xffffffffffffffff}),
            "schedule": (["Viggle Turbo 6步", "原版25步（需关闭Turbo LoRA）"],),
            "megapixels": ("FLOAT", {"default": 2.4, "min": .3, "max": 16}),
            "vae_tile": ("INT", {"default": 512, "min": 128, "max": 1024}),
            "color_strength": ("FLOAT", {"default": .35, "min": 0, "max": 1}),
        }, "optional": {"native_remove": ("BOOLEAN", {"default": False}),
                        "repair_grid": ("BOOLEAN", {"default": True})}}

    RETURN_TYPES = ("IMAGE", "IMAGE", "MASK", "LM_REGION")
    FUNCTION = "execute"
    CATEGORY = "Comfdex"

    def execute(self, model, clip, vae, image, mask, operation, output_mode,
                description, seed, schedule, megapixels, vae_tile, color_strength,
                native_remove=False, repair_grid=True):
        module = next((item for item in tuple(sys.modules.values())
                       if getattr(item, "__file__", "") and
                       str(item.__file__).replace("\\", "/").endswith("/low_memory_regions/__init__.py")), None)
        if module is None:
            raise RuntimeError("未加载 low_memory_regions，请检查本机节点安装。")
        engine = module.RegionEngine(vae_tile, megapixels, schedule,
                                     native_remove and operation == "remove")
        engine.repair_grid = repair_grid
        attach_region_progress(engine)
        args = (model, clip, vae, image, operation, output_mode, description, seed, color_strength)
        processing_mask = (mask > 0).to(mask.dtype)
        if engine.native_remove:
            with module.native_remove_budget():
                return engine.process(*args, explicit_mask=processing_mask, full_context=True)
        return engine.process(*args, explicit_mask=processing_mask, full_context=True)


class ComfdexSelectionOutput(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(node_id='ComfdexSelectionOutput', display_name='Comfdex · 选区透明输出', category='Comfdex',
            inputs=[io.Image.Input('image'), io.Mask.Input('mask'),
                    io.Int.Input('x', default=0, min=0, max=2147483647),
                    io.Int.Input('y', default=0, min=0, max=2147483647),
                    io.Int.Input('width', default=512, min=1, max=2147483647),
                    io.Int.Input('height', default=512, min=1, max=2147483647)],
            outputs=[io.Image.Output()])

    @classmethod
    def execute(cls, image, mask, x, y, width, height):
        h, w = image.shape[1:3]
        if mask.shape[1:] != (h, w) or x < 0 or y < 0 or width < 1 or height < 1 or x+width > w or y+height > h:
            raise ValueError('选区输出与原画布尺寸不一致，请检查区域回贴节点。')
        crop = image[:, y:y+height, x:x+width]
        alpha = mask[:, y:y+height, x:x+width].to(image).unsqueeze(-1)
        alpha = alpha.expand(image.shape[0], height, width, 1)
        if image.shape[-1] == 4:
            alpha = alpha * crop[..., 3:4]
        return io.NodeOutput(torch.cat((crop[..., :3], alpha), dim=-1))
