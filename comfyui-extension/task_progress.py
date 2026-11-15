from comfy_execution.progress import ProgressHandler, get_progress_state
from comfy_execution.utils import get_executing_context
from server import PromptServer


class RegionProgress(ProgressHandler):
    def __init__(self, engine, context):
        super().__init__('comfdex-region-progress')
        self.engine = engine
        self.context = context

    def update_handler(self, node_id, value, max_value, state, prompt_id, image=None):
        if prompt_id == self.context.prompt_id and node_id == self.context.node_id and max_value > 0:
            self.engine.update_progress(value / max_value)


def attach_region_progress(engine):
    context = get_executing_context()
    if context is None:
        return
    server = PromptServer.instance

    def report(fraction, phase):
        server.send_sync('comfdex_progress', {'prompt_id': context.prompt_id,
            'fraction': fraction, 'phase': phase, 'node': context.node_id}, server.client_id)

    engine.on_progress = report
    get_progress_state().register_handler(RegionProgress(engine, context))
