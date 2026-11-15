"""Targeted task cancellation for ComfyUI versions without the jobs cancel API."""
import asyncio
import re

from aiohttp import web
import nodes
from server import PromptServer

NODE_CLASS_MAPPINGS = {}


def cancel_owned(queue, prompt_id, client_id, interrupt):
    # Keep the identity check and interrupt in the same queue transaction. The
    # worker cannot advance to another person's job while this lock is held.
    with queue.mutex:
        running = next((item for item in queue.currently_running.values()
                        if item[1] == prompt_id), None)
        pending = next((item for item in queue.queue if item[1] == prompt_id), None)
        finished = queue.history.get(prompt_id)
        item = running or pending or (finished and finished.get('prompt'))
        if item and item[3].get('client_id') != client_id:
            return {'error': 'Task belongs to another client'}, 403
        if running:
            interrupt()
            return {'cancelled': True, 'state': 'running'}, 200
        if pending:
            queue.delete_queue_item(lambda entry: entry[1] == prompt_id
                                    and entry[3].get('client_id') == client_id)
            return {'cancelled': True, 'state': 'queued'}, 200
        return {'cancelled': False, 'state': 'finished' if finished else 'not_found'}, 200


def register_routes(server):
    if getattr(server, '_comfdex_task_control', False):
        return
    server._comfdex_task_control = True
    watchers = {}

    async def keep_interrupted(prompt_id, client_id):
        try:
            while True:
                await asyncio.sleep(0.1)
                result, _ = cancel_owned(server.prompt_queue, prompt_id, client_id,
                                         nodes.interrupt_processing)
                if result.get('state') != 'running':
                    return
        finally:
            watchers.pop(prompt_id, None)

    @server.routes.post('/comfdex/jobs/{prompt_id}/cancel')
    async def cancel(request):
        if request.remote not in ('127.0.0.1', '::1'):
            return web.json_response({'error': 'Local client required'}, status=403)
        prompt_id = request.match_info['prompt_id']
        try:
            data = await request.json()
        except (ValueError, TypeError):
            return web.json_response({'error': 'Invalid JSON'}, status=400)
        client_id = data.get('client_id') if isinstance(data, dict) else None
        if not re.fullmatch(r'[a-zA-Z0-9_-]{1,200}', prompt_id) or not isinstance(client_id, str) or not client_id:
            return web.json_response({'error': 'Task and client IDs required'}, status=400)
        result, status = cancel_owned(server.prompt_queue, prompt_id, client_id,
                                      nodes.interrupt_processing)
        if result.get('state') == 'running' and prompt_id not in watchers:
            # Older executors clear the interrupt flag at startup. Reassert the
            # owned intent until the worker finishes, checking ownership each time.
            watchers[prompt_id] = asyncio.create_task(keep_interrupted(prompt_id, client_id))
        return web.json_response(result, status=status)


register_routes(PromptServer.instance)
