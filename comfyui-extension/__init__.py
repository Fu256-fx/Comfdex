WEB_DIRECTORY = "./web"
from .selection_regions import ComfdexSelectionRegion, ComfdexSelectionOutput
from . import image_cache, task_control, runtime_bridge
from .image_nodes import ComfdexGridRepair, ComfdexBoundaryColorMatch
from .outpaint_color_probe import ComfdexOutpaintColorProbe

NODE_CLASS_MAPPINGS = {"ComfdexSelectionRegion": ComfdexSelectionRegion, "ComfdexSelectionOutput": ComfdexSelectionOutput}
NODE_CLASS_MAPPINGS.update(ComfdexGridRepair=ComfdexGridRepair, ComfdexBoundaryColorMatch=ComfdexBoundaryColorMatch)
NODE_CLASS_MAPPINGS['ComfdexOutpaintColorProbe'] = ComfdexOutpaintColorProbe
