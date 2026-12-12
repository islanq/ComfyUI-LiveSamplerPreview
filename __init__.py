import logging
import nodes
import torch
from .capture import store, get
from server import PromptServer

WEB_DIRECTORY = './js'
ENDPOINT = 'LiveSamplerPreviewExecutionEndpoint'
PREFIX = '__lsp_source__:'

class LiveSamplerPreviewExecutionEndpoint:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'samples': ('LATENT',), 'source_id': ('STRING',)}}
    RETURN_TYPES = ()
    FUNCTION = 'execute'
    OUTPUT_NODE = True
    CATEGORY = '_internal'
    def execute(self, samples, source_id):
        store(source_id, samples, final=True)
        return ()

class LiveSamplerPreview(nodes.PreviewImage):
    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'source': ('STRING', {'default': ''})},
                'optional': {'vae': ('VAE',)},
                'hidden': {'prompt': 'PROMPT', 'extra_pnginfo': 'EXTRA_PNGINFO'}}
    RETURN_TYPES = ('LATENT', 'IMAGE')
    RETURN_NAMES = ('LATENT', 'IMAGE')
    FUNCTION = 'execute'
    CATEGORY = 'utils'
    OUTPUT_NODE = True

    @classmethod
    def IS_CHANGED(cls, source, vae=None, **kwargs):
        entry = get(source)
        return entry[0] if entry else float('nan')

    def execute(self, source, vae=None, prompt=None, extra_pnginfo=None):
        entry = get(source)
        if entry is None:
            raise RuntimeError('Live Sampler Preview: run the source sampler first.')
        latent = dict(entry[1])
        if vae is None:
            from comfy_execution.graph import ExecutionBlocker
            return (latent, ExecutionBlocker(None))
        with torch.inference_mode():
            image = vae.decode(latent['samples'])
        # Match ComfyUI VAEDecode: flatten batch/frame dimensions.
        if image.ndim == 5:
            image = image.reshape(-1, image.shape[-3], image.shape[-2], image.shape[-1])
        if image.ndim != 4 or image.shape[-1] not in (1, 3, 4):
            raise ValueError(f'Live Sampler Preview: unexpected decoded image shape {tuple(image.shape)}')
        ui = self.save_images(image, filename_prefix='LiveSamplerPreview', prompt=prompt, extra_pnginfo=extra_pnginfo)['ui']
        return {'ui': ui, 'result': (latent, image)}

NODE_CLASS_MAPPINGS = {ENDPOINT: LiveSamplerPreviewExecutionEndpoint, "LiveSamplerPreview": LiveSamplerPreview}
NODE_DISPLAY_NAME_MAPPINGS = {ENDPOINT: 'Live Preview Internal Endpoint', 'LiveSamplerPreview': 'Live Sampler Preview'}

def prepare_remote_execution(body):
    targets = body.get('partial_execution_targets')
    if not isinstance(targets, list) or len(targets) != 1 or not isinstance(targets[0], str) or not targets[0].startswith(PREFIX):
        return body
    source = targets[0][len(PREFIX):]
    prompt = body.get('prompt', {})
    # Fail closed: leave the nonexistent marker as target if resolution fails.
    try:
        definition = prompt[source]
        cls = nodes.NODE_CLASS_MAPPINGS[definition['class_type']]
        outputs = list(cls.RETURN_TYPES)
        index = outputs.index('LATENT')
        endpoint = '__lsp_endpoint__'
        while endpoint in prompt:
            endpoint += '_'
        prompt[endpoint] = {'class_type': ENDPOINT, 'inputs': {'samples': [source, index], 'source_id': source}}
        body['partial_execution_targets'] = [endpoint]
        logging.info('[LiveSamplerPreview] Source %s (%s), LATENT output %s -> %s', source, definition['class_type'], index, endpoint)
    except Exception:
        logging.exception('[LiveSamplerPreview] Cannot resolve source %s; rejecting remote target', source)
    return body

PromptServer.instance.add_on_prompt_handler(prepare_remote_execution)
