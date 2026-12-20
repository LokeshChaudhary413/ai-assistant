"""Download official small Vosk models once; no third-party Python dependencies."""
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import urllib.request
import zipfile

MODELS = {
    'small': {
        'speech.englishModelPath': 'vosk-model-small-en-us-0.15',
        'speech.hindiModelPath': 'vosk-model-small-hi-0.22',
    },
    'large': {
        'speech.englishModelPath': 'vosk-model-en-us-0.42-gigaspeech',
        'speech.hindiModelPath': 'vosk-model-hi-0.22',
    },
}


def valid_model(path):
    return (Path(path) / 'am/final.mdl').is_file() and (Path(path) / 'conf/model.conf').is_file()


def extract_model(archive, destination, name):
    with zipfile.ZipFile(archive) as zipped:
        if sum(item.file_size for item in zipped.infolist()) > 600 * 1024 * 1024:
            raise ValueError('Model archive is too large.')
        for item in zipped.infolist():
            parts = Path(item.filename).parts
            if not parts or parts[0] != name or '..' in parts or '\\' in item.filename or ':' in item.filename or (item.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError('Unsafe model archive entry.')
        zipped.extractall(destination)
    if not valid_model(Path(destination) / name):
        raise ValueError('Downloaded model is incomplete.')


def setup(request):
    root = Path(request['root'])
    root.mkdir(parents=True, exist_ok=True)
    result = {}
    size = request.get('voskModelSize', 'small')
    if size not in MODELS:
        raise ValueError('Invalid voskModelSize: ' + str(size) + '. Use small or large.')
    model_map = MODELS[size]
    for setting, name in model_map.items():
        configured = request.get(setting)
        if configured:
            configured = os.path.expanduser(configured)
            if not valid_model(configured):
                raise ValueError('Invalid configured ' + setting + '. Clear it to use automatic download.')
            result[setting] = configured
            continue
        target = root / name
        if not valid_model(target):
            with tempfile.TemporaryDirectory(prefix='download-', dir=root) as temp:
                archive = Path(temp) / 'model.zip'
                url = 'https://alphacephei.com/vosk/models/' + name + '.zip'
                with urllib.request.urlopen(url, timeout=45) as response, archive.open('wb') as output:
                    total = 0
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > 150 * 1024 * 1024:
                            raise ValueError('Model download exceeds size limit.')
                        output.write(chunk)
                extract_model(archive, temp, name)
                if not valid_model(target):
                    if target.exists():
                        shutil.rmtree(target)
                    (Path(temp) / name).rename(target)
        result[setting] = str(target)
    return result


if __name__ == '__main__':
    try:
        print(json.dumps({'result': setup(json.loads(sys.stdin.read()))}))
    except Exception as error:
        print(json.dumps({'error': 'Offline model setup failed: ' + str(error)}))
        sys.exit(1)
