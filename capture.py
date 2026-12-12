import logging
import threading
import torch
import latent_preview
from server import PromptServer

# Single-user experimental cache, bounded by number of sources.
CACHE = {}
LOCK = threading.RLock()
LIMIT = 16
REV = 0

def store(source, samples, step=None, total=None, final=False):
    global REV
    if source is None:
        return
    source = str(source)
    value = dict(samples)
    value = {k: v.detach().to('cpu', copy=True) if torch.is_tensor(v) else v for k,v in value.items()}
    with LOCK:
        REV += 1
        CACHE.pop(source, None)
        CACHE[source] = (REV, value)
        while len(CACHE) > LIMIT:
            CACHE.pop(next(iter(CACHE)))
    PromptServer.instance.send_sync('lsp.capture', {'source': source, 'step': step, 'total': total, 'final': final})

def get(source):
    with LOCK:
        return CACHE.get(str(source))

original = latent_preview.prepare_callback

def prepare_callback(model, steps, x0_output_dict=None):
    callback = original(model, steps, x0_output_dict)
    source = getattr(PromptServer.instance, 'last_node_id', None)
    def wrapped(step, x0, x, total_steps):
        try:
            with torch.no_grad():
                store(source, {'samples': model.model.process_latent_out(x0.detach())}, step+1, total_steps)
        except Exception:
            logging.exception('[LiveSamplerPreview] Capture failed')
        return callback(step, x0, x, total_steps)
    return wrapped

latent_preview.prepare_callback = prepare_callback
