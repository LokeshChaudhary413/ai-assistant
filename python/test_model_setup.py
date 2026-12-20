import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
import model_setup


class ModelSetupTests(unittest.TestCase):
    def _create_cached_models(self, root, size):
        for setting, name in model_setup.MODELS[size].items():
            for relative in ['am/final.mdl', 'conf/model.conf']:
                file = Path(root) / name / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('test')

    def test_cached_models_need_no_network(self):
        with tempfile.TemporaryDirectory() as root:
            self._create_cached_models(root, 'small')
            with patch('urllib.request.urlopen', side_effect=AssertionError('No download expected')):
                result = model_setup.setup({'root': root, 'voskModelSize': 'small'})
                self.assertEqual(len(result), 2)
                self.assertIn('speech.englishModelPath', result)
                self.assertIn('speech.hindiModelPath', result)

    def test_large_models_need_no_network(self):
        with tempfile.TemporaryDirectory() as root:
            self._create_cached_models(root, 'large')
            with patch('urllib.request.urlopen', side_effect=AssertionError('No download expected')):
                result = model_setup.setup({'root': root, 'voskModelSize': 'large'})
                self.assertEqual(len(result), 2)

    def test_invalid_vosk_model_size(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(ValueError, 'Invalid voskModelSize'):
                model_setup.setup({'root': root, 'voskModelSize': 'invalid'})

    def test_default_model_size_is_small(self):
        with tempfile.TemporaryDirectory() as root:
            self._create_cached_models(root, 'small')
            with patch('urllib.request.urlopen', side_effect=AssertionError('No download expected')):
                result = model_setup.setup({'root': root})
                self.assertEqual(len(result), 2)

    def test_archive_validation(self):
        with tempfile.TemporaryDirectory() as root:
            archive = Path(root) / 'test.zip'
            with zipfile.ZipFile(archive, 'w') as zipped:
                zipped.writestr('model/../../escape', 'bad')
            with self.assertRaisesRegex(ValueError, 'Unsafe'):
                model_setup.extract_model(archive, root, 'model')
            with zipfile.ZipFile(archive, 'w') as zipped:
                zipped.writestr('model/am/final.mdl', 'test')
                zipped.writestr('model/conf/model.conf', 'test')
            model_setup.extract_model(archive, root, 'model')
            self.assertTrue(model_setup.valid_model(Path(root) / 'model'))
