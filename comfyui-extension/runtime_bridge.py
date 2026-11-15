"""Single-use loopback grants for Comfdex's embedded ComfyUI document."""
import ipaddress
import re
import time
from aiohttp import web
from server import PromptServer

_tokens = {}
_uuid = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)


def _local(request):
    try:
        return ipaddress.ip_address(request.remote).is_loopback
    except (ValueError, TypeError):
        return False


@PromptServer.instance.routes.post('/comfdex/runtime/authorize')
async def authorize(request):
    if not _local(request):
        raise web.HTTPForbidden()
    data = await request.json()
    token = data.get('token', '') if isinstance(data, dict) else ''
    if not isinstance(token, str) or not _uuid.fullmatch(token):
        raise web.HTTPBadRequest(text='Invalid runtime token')
    now = time.monotonic()
    for key, expiry in list(_tokens.items()):
        if expiry < now:
            del _tokens[key]
    if len(_tokens) >= 128:
        raise web.HTTPTooManyRequests()
    _tokens[token] = now + 30
    return web.json_response({'authorized': True, 'bridgeVersion': 1})


@web.middleware
async def runtime_navigation(request, handler):
    token = request.query.get('comfdex_sdppp', '')
    if (request.method == 'GET' and request.path == '/'
            and request.headers.get('Sec-Fetch-Dest') == 'iframe'
            and _local(request) and token in _tokens):
        expiry = _tokens.pop(token)
        if expiry >= time.monotonic():
            # Only this granted document navigation bypasses the cross-site
            # check. Its scripts, sockets and all queue APIs keep normal rules.
            headers = request.headers.copy()
            headers.popall('Sec-Fetch-Site', None)
            headers.popall('Origin', None)
            return await handler(request.clone(headers=headers))
    return await handler(request)


PromptServer.instance.app.middlewares.insert(0, runtime_navigation)
