"""Manage only images created by the Comfdex client."""
from pathlib import Path
import re

from aiohttp import web
import folder_paths
from server import PromptServer


def cached_images():
    input_root = Path(folder_paths.get_input_directory()).resolve()
    output_base = Path(folder_paths.get_output_directory()).resolve()
    output_folder = output_base / 'Comfdex'
    output_root = output_folder.resolve()
    inputs = [path for path in input_root.glob('comfdex-*.png')
              if re.fullmatch(r'comfdex-[0-9a-f-]{36}(?:-mask)?\.png', path.name)
              and path.is_file() and not path.is_symlink() and path.resolve().parent == input_root]
    outputs = []
    if output_root.is_dir() and not output_folder.is_symlink() and output_root.parent == output_base:
        outputs = [path for path in output_root.rglob('*.png')
                   if re.fullmatch(r'(?:cutout|outpaint|remove|upscale|image-edit)_\d+_\.png', path.name)
                   and path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(output_root)]
    return inputs + outputs


@PromptServer.instance.routes.post('/comfdex/cache/clear')
async def clear_cache(request):
    if request.remote not in ('127.0.0.1', '::1'):
        return web.json_response({'error': 'Local client required'}, status=403)
    data = await request.json()
    if data.get('action') != 'clear-comfdex-images':
        return web.json_response({'error': 'Invalid cache action'}, status=400)
    running, queued = PromptServer.instance.prompt_queue.get_current_queue()
    if running or queued:
        return web.json_response({'error': 'Queue is busy'}, status=409)
    removed = 0
    for path in cached_images():
        path.unlink(missing_ok=True)
        removed += 1
    return web.json_response({'removed': removed})
