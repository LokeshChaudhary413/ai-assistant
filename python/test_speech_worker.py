import json
import sys
import types
import unittest
from unittest.mock import patch
import speech_worker as worker


class SpeechTests(unittest.TestCase):
    def test_voice_language_bytes_and_hindi_selection(self):
        voices = [types.SimpleNamespace(id='en', languages=[b'\x05en-us']), types.SimpleNamespace(id='hi', languages=[b'\x02hi'])]
        self.assertEqual(worker.choose_voice(voices, 'hi-IN').id, 'hi')
        self.assertEqual(worker.choose_voice(voices, 'en-US').id, 'en')
        with self.assertRaisesRegex(ValueError, 'not found'):
            worker.choose_voice(voices, 'hi-IN', 'missing')
        with self.assertRaisesRegex(ValueError, 'No matching'):
            worker.choose_voice([], 'hi-IN')

    def test_invalid_language_and_missing_model(self):
        with self.assertRaisesRegex(ValueError, 'Hindi or English'):
            worker.dispatch({'action': 'listen', 'language': 'xx'})
        with self.assertRaisesRegex(ValueError, 'Vosk models'):
            worker.transcribe({'modelPath': ''})

    def test_local_recognition_keeps_intermediate_and_final_segments(self):
        calls = []
        class Microphone:
            def __init__(self, **kwargs): calls.append(kwargs)
            def __enter__(self): return self
            def __exit__(self, *args): pass
        class Recognizer:
            def adjust_for_ambient_noise(self, *args, **kwargs): pass
            def listen(self, *args, **kwargs): return types.SimpleNamespace(get_raw_data=lambda **kw: b'x' * 16000)
        class Decoder:
            def __init__(self, model, rate): self.count = 0
            def AcceptWaveform(self, data): self.count += 1; return self.count == 1
            def Result(self): return json.dumps({'text': 'पहला'})
            def FinalResult(self): return json.dumps({'text': 'दूसरा'})
        sr = types.SimpleNamespace(Recognizer=Recognizer, Microphone=Microphone, WaitTimeoutError=TimeoutError)
        vosk = types.SimpleNamespace(Model=lambda **kw: calls.append(kw), KaldiRecognizer=Decoder, SetLogLevel=lambda _: None)
        with patch.dict(sys.modules, {'speech_recognition': sr, 'vosk': vosk}), patch('os.path.isdir', return_value=True), patch.object(worker, 'capture_audio', return_value=types.SimpleNamespace(get_raw_data=lambda **kw: b'x' * 16000)):
            self.assertEqual(worker.transcribe({'modelPath': '/local/model'}), 'पहला दूसरा')
        self.assertEqual(calls[0], {'model_path': '/local/model'})

    def test_stop_preserves_pcm_and_native_sample_rate(self):
        stop = worker.threading.Event()
        events = []
        class Microphone:
            SAMPLE_RATE = 48000
            SAMPLE_WIDTH = 2
            CHUNK = 1024
            def __init__(self, **kwargs):
                self.stream = self
                self.kwargs = kwargs
                events.append(kwargs)
            def __enter__(self): return self
            def __exit__(self, *args): events.append('closed')
            def read(self, size):
                stop.set()
                return b'captured-pcm'
        sr = types.SimpleNamespace(Microphone=Microphone, AudioData=lambda *args: args)
        audio = worker.capture_audio(sr, {'microphoneIndex': 2}, stop, events.append)
        self.assertEqual(audio, (b'captured-pcm', 48000, 2))
        self.assertEqual(events, [{'device_index': 2}, 'recording', {'event': 'capture', 'bytes': 12, 'seconds': 0.0}, 'closed'])

    def test_stop_before_audio_is_actionable(self):
        stop = worker.threading.Event()
        stop.set()
        source = types.SimpleNamespace(SAMPLE_RATE=48000, SAMPLE_WIDTH=2)
        from contextlib import nullcontext
        sr = types.SimpleNamespace(Microphone=lambda **kwargs: nullcontext(source), AudioData=lambda *args: args)
        with self.assertRaisesRegex(ValueError, 'No audio captured'):
            worker.capture_audio(sr, {}, stop, lambda state: None)

    def test_worker_stop_protocol_and_clean_exit_with_open_stdin(self):
        import subprocess
        code = """
import speech_worker as worker
def transcribe(request, stop, progress):
    progress('recording')
    if not stop.wait(3):
        raise ValueError('Stop was not received')
    progress('processing')
    return 'नमस्ते'
worker.transcribe = transcribe
worker.main()
"""
        child = subprocess.Popen([sys.executable, '-u', '-c', code], cwd=__import__('os').path.dirname(worker.__file__), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            child.stdin.write(json.dumps({'action': 'listen', 'language': 'hi-IN'}) + '\n')
            child.stdin.flush()
            child.stdin.write('{"action":"stop"}\n')
            child.stdin.flush()
            child.wait(timeout=5)
            output = [json.loads(line) for line in child.stdout.read().splitlines()]
            self.assertEqual(output, [{'event': 'recording'}, {'event': 'processing'}, {'result': 'नमस्ते'}])
            self.assertEqual(child.returncode, 0, child.stderr.read())
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            child.stdin.close()
            child.stdout.close()
            child.stderr.close()

    def test_auto_language_selects_higher_confidence_transcript(self):
        class Decoder:
            def __init__(self, model, rate): self.model = model
            def SetWords(self, enabled): pass
            def AcceptWaveform(self, data): return False
            def FinalResult(self):
                hindi = self.model == '/hi'
                return json.dumps({'text': 'नमस्ते' if hindi else 'the', 'result': [{'conf': .9 if hindi else .2}]})
        vosk = types.SimpleNamespace(Model=lambda model_path: model_path, KaldiRecognizer=Decoder, SetLogLevel=lambda _: None)
        audio = types.SimpleNamespace(get_raw_data=lambda **kw: b'pcm')
        with patch.dict(sys.modules, {'speech_recognition': types.SimpleNamespace(), 'vosk': vosk}), patch('os.path.isdir', return_value=True), patch.object(worker, 'capture_audio', return_value=audio):
            self.assertEqual(worker.transcribe({'language': 'auto', 'englishModelPath': '/en', 'hindiModelPath': '/hi'}), {'text': 'नमस्ते', 'lang': 'hi-IN'})

    def test_pyttsx3_voice_rate_and_cleanup(self):
        events = []
        voice = types.SimpleNamespace(id='hi', languages=['hi-IN'])
        engine = types.SimpleNamespace(getProperty=lambda name: [voice], setProperty=lambda *args: events.append(args), say=lambda text: events.append(text), runAndWait=lambda: events.append('played'), stop=lambda: events.append('stopped'))
        with patch.dict(sys.modules, {'pyttsx3': types.SimpleNamespace(init=lambda: engine)}):
            worker.dispatch({'action': 'speak', 'language': 'hi-IN', 'text': 'नमस्ते', 'rate': 170})
        self.assertEqual(events, [('voice', 'hi'), ('rate', 170), ('volume', 1.0), 'नमस्ते', 'played', 'stopped'])

    def test_capture_returns_base64_wav(self):
        import base64
        audio = types.SimpleNamespace(get_wav_data=lambda **kw: b'RIFF....wav')
        events = []
        with patch.dict(sys.modules, {'speech_recognition': types.SimpleNamespace()}), patch.object(worker, 'capture_audio', return_value=audio):
            result = worker.capture_to_base64({'language': 'en-US'}, worker.threading.Event(), events.append)
        self.assertEqual(base64.b64decode(result), b'RIFF....wav')
        self.assertEqual(events, ['processing'])


if __name__ == '__main__':
    unittest.main()
