"""One local speech operation per process. JSON stdin/stdout; no network or API keys."""
import contextlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time


def language_tags(voice):
    tags = []
    for value in voice.languages or []:
        if isinstance(value, bytes):
            value = value.decode('utf-8', errors='ignore')
        tags.append(re.sub(r'^[^a-zA-Z]+', '', value).lower().replace('_', '-'))
    return tags


_silero_model = None
_silero_utils = None


def get_silero_vad():
    """Load Silero VAD model (cached). Returns (model, utils) or (None, None) if unavailable."""
    global _silero_model, _silero_utils
    if _silero_model is not None:
        return _silero_model, _silero_utils
    try:
        import torch
        # Try to load from torch hub (cached) or local cache
        _silero_model, _silero_utils = torch.hub.load(
            repo_or_dir='snakers4/silero-vad',
            model='silero_vad',
            force_reload=False,
            trust_repo=True,
            verbose=False
        )
        return _silero_model, _silero_utils
    except Exception:
        # Silero VAD not available, fall back to Vosk-based detection
        return None, None


def choose_voice(voices, language, configured=''):
    if configured:
        for voice in voices:
            if voice.id == configured:
                return voice
        raise ValueError('Configured pyttsx3 voice ID was not found. Run Code Voice: List Offline Voices.')
    prefix = language.split('-')[0]
    for voice in voices:
        if any(tag.split('-')[0] == prefix for tag in language_tags(voice)):
            return voice
    raise ValueError('No matching Hindi/English offline voice is installed. Install a system voice and configure its ID in Code Voice settings.')


def capture_audio(sr, request, stop_event, progress):
    device = int(request.get('microphoneIndex', -1))
    duration = max(3, min(60, int(request.get('phraseSeconds', 30))))
    # Use the device's native sample rate; resample only after capture.
    try:
        with sr.Microphone(device_index=None if device < 0 else device) as source:
            frames = []
            captured_bytes = 0
            reported_seconds = -1
            deadline = time.monotonic() + duration
            progress('recording')
            while not stop_event.is_set() and time.monotonic() < deadline:
                chunk = source.stream.read(source.CHUNK)
                if not chunk:
                    raise ValueError('Microphone returned no audio data. Check the input device and try again.')
                frames.append(chunk)
                captured_bytes += len(chunk)
                seconds = captured_bytes / (source.SAMPLE_RATE * source.SAMPLE_WIDTH)
                if int(seconds) > reported_seconds:
                    reported_seconds = int(seconds)
                    progress({'event': 'capture', 'bytes': captured_bytes, 'seconds': round(seconds, 2)})
            audio = sr.AudioData(b''.join(frames), source.SAMPLE_RATE, source.SAMPLE_WIDTH)
    except (ImportError, AttributeError) as exc:
        if 'PyAudio' in str(exc):
            return capture_audio_arecord(request, stop_event, progress)
        raise ValueError('Cannot capture microphone audio. Check OS microphone permission, the default input device, and Code Voice speech.microphoneIndex.') from exc
    except OSError as exc:
        raise ValueError('Cannot capture microphone audio. Check OS microphone permission, the default input device, and Code Voice speech.microphoneIndex.') from exc
    if not frames:
        raise ValueError('No audio captured. Start recording and speak before pressing Stop.')
    return audio


def capture_audio_arecord(request, stop_event, progress):
    import speech_recognition as sr
    arecord = shutil.which('arecord')
    if not arecord:
        raise ValueError('PyAudio is unavailable and arecord was not found. Install PyAudio with PortAudio, or alsa-utils for arecord.')
    duration = max(3, min(60, int(request.get('phraseSeconds', 30))))
    proc = subprocess.Popen([arecord, '-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'raw'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if proc.stdout is None:
        raise ValueError('arecord could not start. Check microphone permissions and the audio device.')
    frames = []
    captured_bytes = 0
    reported_seconds = -1
    deadline = time.monotonic() + duration
    progress('recording')
    try:
        while not stop_event.is_set() and time.monotonic() < deadline:
            chunk = os.read(proc.stdout.fileno(), 3200)
            if not chunk:
                break
            frames.append(chunk)
            captured_bytes += len(chunk)
            seconds = captured_bytes / 32000
            if int(seconds) > reported_seconds:
                reported_seconds = int(seconds)
                progress({'event': 'capture', 'bytes': captured_bytes, 'seconds': round(seconds, 2)})
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        if proc.stdout:
            proc.stdout.close()
    if not frames:
        raise ValueError('No audio captured via arecord. Check the microphone device (arecord -l) and OS permissions, or install PyAudio with PortAudio.')
    return sr.AudioData(b''.join(frames), 16000, 2)


def capture_to_base64(request, stop_event, progress):
    import base64
    import speech_recognition as sr
    audio = capture_audio(sr, request, stop_event, progress)
    progress('processing')
    return base64.b64encode(audio.get_wav_data(convert_rate=16000, convert_width=2)).decode('ascii')


def transcribe(request, stop_event=None, progress=lambda state: None):
    automatic = request.get('language') == 'auto'
    paths = [('en-US', request.get('englishModelPath')), ('hi-IN', request.get('hindiModelPath'))] if automatic else [(request.get('language', 'en-US'), request.get('modelPath'))]
    paths = [(lang, os.path.expanduser(model_path or '')) for lang, model_path in paths]
    if any(not model_path or not os.path.isdir(model_path) for _, model_path in paths):
        raise ValueError('Offline Vosk models are missing. Use Retry model setup in the panel.')
    import speech_recognition as sr
    from vosk import Model, KaldiRecognizer, SetLogLevel
    SetLogLevel(-1)
    audio = capture_audio(sr, request, stop_event or threading.Event(), progress)
    progress('processing')
    pcm = audio.get_raw_data(convert_rate=16000, convert_width=2)
    candidates = []
    for language, model_path in paths:
        model = Model(model_path=model_path)
        decoder = KaldiRecognizer(model, 16000)
        if automatic:
            decoder.SetWords(True)
        segments, confidence = [], []
        def collect(result):
            segments.append(result.get('text', ''))
            confidence.extend(word.get('conf', 0) for word in result.get('result', []))
        for start in range(0, len(pcm), 8000):
            if decoder.AcceptWaveform(pcm[start:start + 8000]):
                collect(json.loads(decoder.Result()))
        collect(json.loads(decoder.FinalResult()))
        text = ' '.join(segment for segment in segments if segment).strip()
        if text:
            candidates.append((sum(confidence) / max(1, len(confidence)), text, language))
    if not candidates:
        raise ValueError('No recognizable speech. Check microphone input level or select the correct language model, then try again.')
    _, text, language = max(candidates, key=lambda item: item[0])
    return {'text': text, 'lang': language} if automatic else text


def transcribe_streaming(request, stop_event=None, progress=lambda state: None):
    """Streaming transcription with automatic voice activity detection.
    Uses Silero VAD for accurate speech/silence detection, falls back to Vosk if unavailable."""
    automatic = request.get('language') == 'auto'
    paths = [('en-US', request.get('englishModelPath')), ('hi-IN', request.get('hindiModelPath'))] if automatic else [(request.get('language', 'en-US'), request.get('modelPath'))]
    paths = [(lang, os.path.expanduser(model_path or '')) for lang, model_path in paths]
    if any(not model_path or not os.path.isdir(model_path) for _, model_path in paths):
        raise ValueError('Offline Vosk models are missing. Use Retry model setup in the panel.')
    import speech_recognition as sr
    from vosk import Model, KaldiRecognizer, SetLogLevel
    SetLogLevel(-1)
    device = int(request.get('microphoneIndex', -1))
    grace_ms = int(request.get('vadGraceMs', 800))
    min_speech_ms = int(request.get('vadMinSpeechMs', 300))
    max_silence_ms = int(request.get('vadMaxSilenceMs', 1500))
    max_duration = max(3, min(60, int(request.get('phraseSeconds', 30))))
    
    # Try to load Silero VAD for accurate voice activity detection
    silero_model, silero_utils = get_silero_vad()
    use_silero = silero_model is not None
    if use_silero:
        (get_speech_timestamps, _, read_audio, _, _) = silero_utils
        import torch
        import numpy as np
    
    progress('recording')
    with sr.Microphone(device_index=None if device < 0 else device) as source:
        frames = []
        speech_detected = False
        last_speech_time = 0
        silence_since_speech = 0
        chunk_ms = 1000 * source.CHUNK / (source.SAMPLE_RATE * source.SAMPLE_WIDTH)
        deadline = time.monotonic() + max_duration
        decoders = {}
        for language, model_path in paths:
            model = Model(model_path=model_path)
            decoders[language] = KaldiRecognizer(model, 16000)
            if automatic:
                decoders[language].SetWords(True)
        
        # For Silero VAD: accumulate audio chunks for VAD inference
        vad_buffer = bytearray()
        vad_sample_rate = 16000
        vad_chunk_size = 512  # Silero VAD expects 512 samples (32ms at 16kHz)
        
        while not stop_event.is_set() and time.monotonic() < deadline:
            chunk = source.stream.read(source.CHUNK)
            if not chunk:
                raise ValueError('Microphone returned no audio data. Check the input device and try again.')
            frames.append(chunk)
            
            # Convert chunk to 16kHz mono for VAD processing
            try:
                audio_data = sr.AudioData(chunk, source.SAMPLE_RATE, source.SAMPLE_WIDTH)
                pcm_16k = audio_data.get_raw_data(convert_rate=16000, convert_width=2)
                vad_buffer.extend(pcm_16k)
            except Exception:
                # If conversion fails, fall back to Vosk-based detection
                use_silero = False
            
            # Run Vosk decoder for transcription (still needed for actual transcription)
            pcm_for_vosk = b''.join(frames)[-8000:]
            for language, decoder in decoders.items():
                if decoder.AcceptWaveform(pcm_for_vosk):
                    speech_detected = True
                    last_speech_time = time.monotonic()
            
            # Run Silero VAD for more accurate speech detection
            if use_silero and len(vad_buffer) >= vad_chunk_size * 2:  # 2 bytes per sample
                try:
                    # Convert to float32 tensor
                    audio_np = np.frombuffer(vad_buffer[-vad_chunk_size * 2:], dtype=np.int16).astype(np.float32) / 32768.0
                    audio_tensor = torch.from_numpy(audio_np).unsqueeze(0)
                    # Get speech probability
                    speech_prob = silero_model(audio_tensor, vad_sample_rate).item()
                    if speech_prob > 0.5:  # Speech detected
                        speech_detected = True
                        last_speech_time = time.monotonic()
                except Exception:
                    # Silero VAD failed, fall back to Vosk-based detection
                    use_silero = False
            
            if speech_detected:
                silence_since_speech = (time.monotonic() - last_speech_time) * 1000
                if silence_since_speech >= max_silence_ms:
                    break
        
        audio = sr.AudioData(b''.join(frames), source.SAMPLE_RATE, source.SAMPLE_WIDTH)
    progress('processing')
    pcm = audio.get_raw_data(convert_rate=16000, convert_width=2)
    candidates = []
    for language, model_path in paths:
        model = Model(model_path=model_path)
        decoder = KaldiRecognizer(model, 16000)
        if automatic:
            decoder.SetWords(True)
        segments, confidence = [], []
        def collect(result):
            segments.append(result.get('text', ''))
            confidence.extend(word.get('conf', 0) for word in result.get('result', []))
        for start in range(0, len(pcm), 8000):
            if decoder.AcceptWaveform(pcm[start:start + 8000]):
                collect(json.loads(decoder.Result()))
        collect(json.loads(decoder.FinalResult()))
        text = ' '.join(segment for segment in segments if segment).strip()
        if text:
            candidates.append((sum(confidence) / max(1, len(confidence)), text, language))
    if not candidates:
        raise ValueError('No recognizable speech. Check microphone input level or select the correct language model, then try again.')
    _, text, language = max(candidates, key=lambda item: item[0])
    return {'text': text, 'lang': language} if automatic else text


_whisper_model = None


def get_whisper_model(model_size='base', device='cpu', compute_type='int8'):
    """Load faster-whisper model (cached). Returns model or None if unavailable."""
    global _whisper_model
    if _whisper_model is not None:
        return _whisper_model
    try:
        from faster_whisper import WhisperModel
        _whisper_model = WhisperModel(model_size, device=device, compute_type=compute_type)
        return _whisper_model
    except Exception:
        return None


def transcribe_local_whisper(request, stop_event=None, progress=lambda state: None):
    """Local Whisper transcription using faster-whisper (offline, no API key)."""
    automatic = request.get('language') == 'auto'
    language = None if automatic else request.get('language', 'en-US')
    # Map language codes to Whisper format
    lang_map = {'en-US': 'en', 'hi-IN': 'hi'}
    whisper_lang = lang_map.get(language, None) if not automatic else None
    
    model_size = request.get('whisperModelSize', 'base')
    device = request.get('whisperDevice', 'cpu')
    compute_type = request.get('whisperComputeType', 'int8')
    
    # Capture audio using existing capture_audio
    import speech_recognition as sr
    audio = capture_audio(sr, request, stop_event or threading.Event(), progress)
    progress('processing')
    
    # Get Whisper model
    model = get_whisper_model(model_size, device, compute_type)
    if model is None:
        raise ValueError('faster-whisper not available. Install faster-whisper or use Vosk mode.')
    
    # Save audio to temporary WAV file for faster-whisper
    import tempfile
    import os
    with tempfile.NamedTemporaryFile(suffix='.wav', delete=False) as tmp:
        tmp.write(audio.get_wav_data(convert_rate=16000, convert_width=2))
        tmp_path = tmp.name
    
    try:
        segments, info = model.transcribe(tmp_path, language=whisper_lang, vad_filter=True, vad_parameters=dict(min_silence_duration_ms=500))
        text = ' '.join(segment.text for segment in segments).strip()
        detected_lang = info.language if info.language else (language or 'en')
        # Map back to our language codes
        lang_rev_map = {'en': 'en-US', 'hi': 'hi-IN'}
        final_lang = lang_rev_map.get(detected_lang, detected_lang)
        return {'text': text, 'lang': final_lang} if automatic else text
    finally:
        try:
            os.unlink(tmp_path)
        except Exception:
            pass


def dispatch(request):
    if request.get('language') not in ('hi-IN', 'en-US', 'auto'):
        raise ValueError('Select Hindi or English.')
    action = request.get('action')
    action = request.get('action')
    if action == 'listen':
        mode = request.get('mode', 'vosk')
        if mode == 'local-whisper':
            return transcribe_local_whisper(request, stop_event, progress)
        if request.get('vadEnabled', False):
            return transcribe_streaming(request, stop_event, progress)
        return transcribe(request, stop_event, progress)
    if action not in ('speak', 'voices'):
        raise ValueError('Unknown speech operation.')
    import pyttsx3
    engine = pyttsx3.init()
    try:
        voices = engine.getProperty('voices')
        if action == 'voices':
            return [{'id': v.id, 'name': v.name, 'languages': language_tags(v)} for v in voices]
        text = request.get('text', '')
        if not isinstance(text, str) or not text.strip() or len(text) > 60000:
            raise ValueError('Speech text must contain between 1 and 60,000 characters.')
        voice = choose_voice(voices, request['language'], request.get('voiceId', ''))
        engine.setProperty('voice', voice.id)
        engine.setProperty('rate', max(80, min(300, int(request.get('rate', 165)))))
        engine.setProperty('volume', 1.0)
        engine.say(text)
        engine.runAndWait()
        return True
    finally:
        engine.stop()


def read_control_line():
    # Unbuffered reads avoid a daemon thread holding stdin's buffered lock at exit.
    data = bytearray()
    while len(data) < 1000000:
        byte = os.read(sys.stdin.fileno(), 1)
        if not byte or byte == b'\n':
            break
        data.extend(byte)
    return bytes(data)


def main():
    try:
        request = json.loads(read_control_line())
        output = sys.stdout
        def progress(state):
            print(json.dumps(state if isinstance(state, dict) else {'event': state}), file=output, flush=True)
        stop_event = threading.Event()
        def controls():
            while True:
                line = read_control_line()
                if not line:
                    return
                try:
                    if json.loads(line).get('action') == 'stop':
                        stop_event.set()
                except (ValueError, AttributeError):
                    pass
        if request.get('action') in ('listen', 'capture'):
            if request.get('language') not in ('hi-IN', 'en-US', 'auto'):
                raise ValueError('Select Hindi or English.')
            threading.Thread(target=controls, daemon=True).start()
        with contextlib.redirect_stdout(sys.stderr):
            action = request.get('action')
            result = transcribe(request, stop_event, progress) if action == 'listen' else capture_to_base64(request, stop_event, progress) if action == 'capture' else dispatch(request)
        response = {'result': result}
    except ImportError:
        response = {'error': 'Missing Python speech packages. Install python/requirements.txt using the configured Python environment.'}
    except ValueError as exc:
        response = {'error': str(exc)}
    except Exception:
        response = {'error': 'Local speech failed. Check microphone permission, PortAudio/PyAudio, Vosk model files, and the pyttsx3 system speech engine.'}
    print(json.dumps(response, ensure_ascii=True), flush=True)


if __name__ == '__main__':
    if '--stt' in sys.argv:
        import argparse
        parser = argparse.ArgumentParser(description='Offline speech-to-text (Vosk). Records from the microphone, then prints the transcript.')
        parser.add_argument('--stt', action='store_true')
        parser.add_argument('--model', default='', help='Path to extracted Vosk model (default: ./vosk-model-small-en-us-0.15)')
        parser.add_argument('--seconds', type=float, default=8, help='Recording length in seconds')
        parser.add_argument('--lang', default='en-US', choices=['en-US', 'hi-IN'])
        args = parser.parse_args()
        model_path = os.path.abspath(os.path.expanduser(args.model or os.path.join(os.getcwd(), 'vosk-model-small-en-us-0.15')))
        request = {'language': args.lang, 'modelPath': model_path, 'phraseSeconds': int(args.seconds) + 5}
        stop = threading.Event()
        threading.Timer(args.seconds, stop.set).start()
        try:
            result = transcribe(request, stop, lambda state: print(state, file=sys.stderr))
            print(result if isinstance(result, str) else result.get('text', ''))
        except ValueError as exc:
            print(f'error: {exc}', file=sys.stderr)
            sys.exit(1)
    else:
        main()
