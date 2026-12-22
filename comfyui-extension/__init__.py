WEB_DIRECTORY = "./web"
from .selection_regions import ComfdexSelectionRegion, ComfdexSelectionOutput
from . import image_cache, task_control, runtime_bridge
from .image_nodes import ComfdexGridRepair, ComfdexBoundaryColorMatch
from .outpaint_color_probe import ComfdexOutpaintColorProbe
from .relight_node import ComfdexRelight, ComfdexGaussianGeometry
from .io16_nodes import ComfdexLoadImage16, ComfdexSaveImage16
from .photo_denoise import ComfdexPhotoDenoise
from .skin_polish import ComfdexSkinPolish, ComfdexAutoVRAMProfile
from .cinematic_glow_nodes import (ComfdexFloatDownscale, ComfdexGlowPrepare,
    ComfdexCinematicGlow, ComfdexGlowAIBlend, CinematicLensGlow)

NODE_CLASS_MAPPINGS = {"ComfdexSelectionRegion": ComfdexSelectionRegion, "ComfdexSelectionOutput": ComfdexSelectionOutput}
NODE_CLASS_MAPPINGS.update(ComfdexGridRepair=ComfdexGridRepair, ComfdexBoundaryColorMatch=ComfdexBoundaryColorMatch)
NODE_CLASS_MAPPINGS['ComfdexOutpaintColorProbe'] = ComfdexOutpaintColorProbe
NODE_CLASS_MAPPINGS['ComfdexRelight'] = ComfdexRelight
NODE_CLASS_MAPPINGS['ComfdexGaussianGeometry'] = ComfdexGaussianGeometry
NODE_CLASS_MAPPINGS['ComfdexLoadImage16'] = ComfdexLoadImage16
NODE_CLASS_MAPPINGS['ComfdexSaveImage16'] = ComfdexSaveImage16
NODE_CLASS_MAPPINGS['ComfdexPhotoDenoise'] = ComfdexPhotoDenoise
NODE_CLASS_MAPPINGS['ComfdexSkinPolish'] = ComfdexSkinPolish
NODE_CLASS_MAPPINGS['ComfdexAutoVRAMProfile'] = ComfdexAutoVRAMProfile
NODE_CLASS_MAPPINGS.update(CinematicLensGlow=CinematicLensGlow, ComfdexFloatDownscale=ComfdexFloatDownscale,
    ComfdexGlowPrepare=ComfdexGlowPrepare, ComfdexCinematicGlow=ComfdexCinematicGlow,
    ComfdexGlowAIBlend=ComfdexGlowAIBlend)
