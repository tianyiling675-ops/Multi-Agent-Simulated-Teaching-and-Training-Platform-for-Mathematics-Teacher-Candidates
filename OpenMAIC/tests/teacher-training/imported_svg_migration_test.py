import importlib.util
import io
import pathlib
import unittest
import zipfile

path = pathlib.Path(__file__).parents[2] / 'scripts' / 'migrate-imported-svg.py'
spec = importlib.util.spec_from_file_location('svg_migration', path)
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)


class SvgMigrationTests(unittest.TestCase):
    def test_matches_alternatives_on_the_same_picture_only(self):
        stream = io.BytesIO()
        svg = b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0H1"/></svg>'
        with zipfile.ZipFile(stream, 'w') as archive:
            archive.writestr('ppt/slides/slide1.xml', '''<sld xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><pic><blip r:embed="r1"><extLst><ext><svgBlip r:embed="r2"/></ext></extLst></blip></pic><pic><blip r:embed="r3"/></pic></sld>''')
            archive.writestr('ppt/slides/_rels/slide1.xml.rels', '<Relationships><Relationship Id="r1" Target="../media/a.png"/><Relationship Id="r2" Target="../media/a.svg"/><Relationship Id="r3" Target="../media/other.png"/></Relationships>')
            archive.writestr('ppt/media/a.png', b'original-preview')
            archive.writestr('ppt/media/other.png', b'other-picture')
            archive.writestr('ppt/media/a.svg', svg)
        mapping = migration.find_alternatives(stream.getvalue())
        self.assertEqual(set(mapping), {migration.sha(b'original-preview')})
        self.assertEqual(len(mapping[migration.sha(b'original-preview')]), 1)

    def test_preserves_geometry_and_can_be_run_again(self):
        preview = 'data:image/png;base64,YQ=='
        vector = 'data:image/svg+xml;base64,' + 'A' * 1200
        content = {'pages': [{'id': 'page', 'canvas': {'elements': [{'type': 'image', 'id': 'formula', 'src': {'__trainingAsset': 'preview'}, 'left': 10, 'top': 12, 'width': 211.6, 'height': 40.6, 'clip': {'range': [[0, 5], [100, 100]]}}, {'type': 'text', 'id': 'label', 'content': 'unchanged'}]}}]}
        mapping = {migration.sha(b'a'): {'svg': vector}}
        updated, assets, changes = migration.patch_pages(content, {'preview': preview}, mapping)
        self.assertEqual(len(changes), 1)
        before = content['pages'][0]['canvas']['elements'][0]
        after = updated['pages'][0]['canvas']['elements'][0]
        self.assertEqual({k: v for k, v in before.items() if k != 'src'}, {k: v for k, v in after.items() if k != 'src'})
        self.assertEqual(content['pages'][0]['canvas']['elements'][1], updated['pages'][0]['canvas']['elements'][1])
        again, _, changed = migration.patch_pages(updated, {'preview': preview, **assets}, mapping)
        self.assertEqual(changed, [])
        self.assertEqual(again, updated)
        self.assertEqual(before['src'], {'__trainingAsset': 'preview'})

    def test_skips_ambiguous_and_unmatched_previews(self):
        content = {'pages': [{'canvas': {'elements': [{'type': 'image', 'id': 'a', 'src': 'data:image/png;base64,YQ=='}]}}]}
        for mapping in [{}, {migration.sha(b'a'): {'one': 'svg1', 'two': 'svg2'}}]:
            updated, assets, changes = migration.patch_pages(content, {}, mapping)
            self.assertEqual(updated, content)
            self.assertEqual(assets, {})
            self.assertEqual(changes, [])

    def test_resolves_reused_preview_only_when_the_complete_slide_matches(self):
        content = {'pages': [{'canvas': {'elements': [{'type': 'image', 'id': 'a', 'src': 'data:image/png;base64,YQ=='}, {'type': 'image', 'id': 'b', 'src': 'data:image/png;base64,Yg=='}]}}]}
        a = migration.sha(b'a')
        mapping = {a: {'one': 'data:image/svg+xml;base64,b25l', 'two': 'data:image/svg+xml;base64,dHdv'}}
        slides = [
            {'fingerprints': sorted([a, migration.sha(b'b')]), 'alternatives': {a: {'one': mapping[a]['one']}}},
            {'fingerprints': sorted([a, migration.sha(b'c')]), 'alternatives': {a: {'two': mapping[a]['two']}}},
        ]
        updated, _, changes = migration.patch_pages(content, {}, mapping, slides)
        self.assertEqual(len(changes), 1)
        self.assertEqual(updated['pages'][0]['canvas']['elements'][0]['src'], mapping[a]['one'])


if __name__ == '__main__':
    unittest.main()
