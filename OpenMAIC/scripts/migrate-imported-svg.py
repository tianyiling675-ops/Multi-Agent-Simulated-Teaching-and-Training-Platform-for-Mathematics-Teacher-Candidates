"""Restore packaged SVG alternatives for one owner's imported courseware.

Run on the deployment host. Originals stay in PostgreSQL; only metadata is
printed. Default is a dry run. Apply saves protected, reversible row backups
and uses the same owner lock as TrainingStore plus optimistic row checks.
"""
import argparse
import base64
import collections
import copy
import datetime
import hashlib
import io
import json
import os
import pathlib
import posixpath
import re
import subprocess
import zipfile
import xml.etree.ElementTree as ET


def sql_string(value):
    return "'" + value.replace("'", "''") + "'"


def run_sql(sql):
    result = subprocess.run(
        ['sudo', 'docker', 'exec', '-i', 'pedametri-postgres-1', 'psql',
         '-U', 'pedametri', '-d', 'pedametri', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'],
        input=sql, text=True, capture_output=True, check=True)
    return [json.loads(line) for line in result.stdout.splitlines() if line.startswith('{')]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def restore(value, assets):
    if isinstance(value, list):
        return [restore(item, assets) for item in value]
    if isinstance(value, dict):
        if '__trainingAsset' in value:
            return assets[value['__trainingAsset']]
        return {key: restore(item, assets) for key, item in value.items()}
    return value


def raw_data(value):
    return base64.b64decode(value.split(',', 1)[1])


def find_alternatives(pptx, slides=None):
    """Match each Office raster preview to its SVG in the very same p:pic."""
    mapping = collections.defaultdict(dict)
    embed = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed'
    local = lambda element: element.tag.split('}')[-1]
    with zipfile.ZipFile(io.BytesIO(pptx)) as archive:
        names = set(archive.namelist())
        for name in sorted(names):
            if not re.fullmatch(r'ppt/(slides|slideLayouts|slideMasters)/[^/]+\.xml', name):
                continue
            folder, filename = posixpath.split(name)
            rel_path = folder + '/_rels/' + filename + '.rels'
            if rel_path not in names:
                continue
            rels = {item.attrib['Id']: item.attrib.get('Target', '')
                    for item in ET.fromstring(archive.read(rel_path))
                    if item.attrib.get('TargetMode') != 'External'}
            fingerprints = []
            slide_mapping = collections.defaultdict(dict)
            for pic in ET.fromstring(archive.read(name)).iter():
                if local(pic) != 'pic':
                    continue
                preview = next((item for item in pic.iter() if local(item) == 'blip'), None)
                vector = next((item for item in pic.iter() if local(item) == 'svgBlip'), None)
                if preview is None:
                    continue
                preview_path = posixpath.normpath(posixpath.join(folder, rels.get(preview.attrib.get(embed), '')))
                if preview_path not in names:
                    continue
                preview_hash = sha(archive.read(preview_path))
                fingerprints.append(preview_hash)
                if vector is None:
                    continue
                paths = [preview_path, posixpath.normpath(posixpath.join(folder, rels.get(vector.attrib.get(embed), '')))]
                if any(path not in names for path in paths) or not paths[1].lower().endswith('.svg'):
                    continue
                svg = archive.read(paths[1])
                if ET.fromstring(svg).tag != '{http://www.w3.org/2000/svg}svg':
                    continue
                value = 'data:image/svg+xml;base64,' + base64.b64encode(svg).decode()
                mapping[preview_hash][sha(svg)] = value
                slide_mapping[preview_hash][sha(svg)] = value
            if slides is not None and re.fullmatch(r'ppt/slides/slide\d+\.xml', name):
                slides.append({'fingerprints': sorted(fingerprints), 'alternatives': slide_mapping})
    return mapping


def patch_pages(content, assets, alternatives, slides=()):
    updated = copy.deepcopy(content)
    new_assets = {}
    changed = []
    for page_index, page in enumerate(updated.get('pages', [])):
        fingerprints = []
        for element in page['canvas']['elements']:
            if element.get('type') == 'image' and element.get('src'):
                value = restore(element['src'], assets)
                if isinstance(value, str) and value.startswith('data:image/'):
                    fingerprints.append(sha(raw_data(value)))
        exact_alternatives = collections.defaultdict(dict)
        for slide in slides:
            if slide['fingerprints'] == sorted(fingerprints):
                for key, candidates in slide['alternatives'].items():
                    exact_alternatives[key].update(candidates)
        for element in page['canvas']['elements']:
            if element.get('type') != 'image' or not element.get('src'):
                continue
            source = restore(element['src'], assets)
            if not isinstance(source, str) or not source.startswith('data:image/') or source.startswith('data:image/svg+xml'):
                continue
            source_hash = sha(raw_data(source))
            candidates = exact_alternatives.get(source_hash, alternatives.get(source_hash, {}))
            if len(candidates) != 1:
                continue
            svg = next(iter(candidates.values()))
            if len(svg) >= 1024:
                asset_id = sha(svg.encode())
                element['src'] = {'__trainingAsset': asset_id}
                new_assets[asset_id] = svg
            else:
                element['src'] = svg
            changed.append({'page': page_index + 1, 'elementId': element['id']})
    return updated, new_assets, changed


def canonical_hashes(contents):
    # Use JavaScript's exact JSON/number/key semantics, matching serializeMaterial.
    script = """const fs=require('fs'),crypto=require('crypto');
const contents=JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify(contents.map(c=>crypto.createHash('sha256').update(JSON.stringify(c,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)).digest('hex'))));"""
    result = subprocess.run(['sudo', 'docker', 'exec', '-i', 'pedametri-app-1', 'node', '-e', script],
                            input=json.dumps(contents, ensure_ascii=False), capture_output=True, text=True, check=True)
    return json.loads(result.stdout)


def commit_rows(owner, rows, new_assets, rollback=False):
    statements = ['BEGIN;', 'SET LOCAL lock_timeout = \'10s\';',
                  'SELECT 1 FROM teacher_training_owners WHERE owner_id=' + sql_string(owner) + ' FOR UPDATE;']
    for row in rows:
        before = row['after'] if rollback else row['before']
        after = row['before'] if rollback else row['after']
        where = 'owner_id=' + sql_string(owner) + ' AND kind=' + sql_string(row['kind']) + ' AND record_id=' + sql_string(row['id'])
        old_json = sql_string(json.dumps(before, ensure_ascii=False)) + '::jsonb'
        new_json = sql_string(json.dumps(after, ensure_ascii=False)) + '::jsonb'
        statements.append("DO $guard$ BEGIN IF NOT EXISTS (SELECT 1 FROM teacher_training_records WHERE " + where + ' AND body=' + old_json + ") THEN RAISE EXCEPTION 'Courseware changed; migration aborted'; END IF; END; $guard$;")
        statements.append('UPDATE teacher_training_records SET body=' + new_json + ' WHERE ' + where + ';')
    for asset_id, value in new_assets.items():
        statements.append('INSERT INTO teacher_training_records(owner_id,kind,record_id,body) VALUES (' + sql_string(owner) + ",'assets'," + sql_string(asset_id) + ',' + sql_string(json.dumps({'value': value})) + '::jsonb) ON CONFLICT DO NOTHING;')
    statements.append('COMMIT;')
    run_sql('\n'.join(statements))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--anchor-material')
    parser.add_argument('--backup-dir', type=pathlib.Path)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--rollback', type=pathlib.Path)
    args = parser.parse_args()
    if args.rollback:
        backup = json.loads(args.rollback.read_text(encoding='utf-8'))
        commit_rows(backup['owner'], backup['rows'], {}, rollback=True)
        print(json.dumps({'rolledBackRows': len(backup['rows'])}))
        return
    if not args.anchor_material or not re.fullmatch(r'[a-zA-Z0-9_-]+', args.anchor_material):
        parser.error('--anchor-material is required')
    anchors = run_sql("SELECT json_build_object('owner',owner_id) FROM teacher_training_records WHERE kind='materials' AND record_id=" + sql_string(args.anchor_material))
    if len(anchors) != 1:
        raise RuntimeError('Anchor material must identify exactly one workspace')
    owner = anchors[0]['owner']
    records = run_sql("SELECT json_build_object('kind',kind,'id',record_id,'body',body) FROM teacher_training_records WHERE owner_id=" + sql_string(owner) + " AND kind IN ('assets','materials','drafts')")
    assets = {row['id']: row['body']['value'] for row in records if row['kind'] == 'assets'}
    alternatives = collections.defaultdict(dict)
    slides = []
    seen = set()
    for row in records:
        if row['kind'] not in ['materials', 'drafts']:
            continue
        for source in row['body']['content'].get('sources', []):
            if source.get('format') != 'pptx' or not source.get('originalData'):
                continue
            data = raw_data(restore(source['originalData'], assets))
            key = sha(data)
            if key in seen:
                continue
            seen.add(key)
            for key, candidates in find_alternatives(data, slides).items():
                alternatives[key].update(candidates)
    rows = []
    new_assets = {}
    for row in records:
        if row['kind'] not in ['materials', 'drafts']:
            continue
        content, added, changed = patch_pages(row['body']['content'], assets, alternatives, slides)
        if not changed:
            continue
        after = copy.deepcopy(row['body'])
        after['content'] = content
        if row['kind'] == 'drafts':
            after['revision'] += 1
            if after.get('lastConfirmedRevision') == row['body']['revision']:
                after['lastConfirmedRevision'] = after['revision']
        rows.append({'kind': row['kind'], 'id': row['id'], 'before': row['body'], 'after': after, 'changed': changed})
        new_assets.update(added)
    all_assets = {**assets, **new_assets}
    materials = [row for row in rows if row['kind'] == 'materials']
    hashes = canonical_hashes([restore(row['before']['content'], assets) for row in materials] +
                              [restore(row['after']['content'], all_assets) for row in materials]) if materials else []
    for index, row in enumerate(materials):
        if row['before'].get('hashAlgorithm') == 'sha256-canonical-json-v1' and row['before']['contentHash'] != hashes[index]:
            raise RuntimeError('Existing material hash mismatch; no records changed')
        row['after']['contentHash'] = hashes[index + len(materials)]
        row['after']['hashAlgorithm'] = 'sha256-canonical-json-v1'
    summary = {'mode': 'apply' if args.apply else 'dry-run', 'originalFiles': len(seen),
               'unambiguousAlternatives': sum(len(candidates) == 1 for candidates in alternatives.values()),
               'ambiguousAlternatives': sum(len(candidates) > 1 for candidates in alternatives.values()),
               'newAssets': len(new_assets), 'geometryPreserved': True,
               'records': [{'kind': row['kind'], 'id': row['id'], 'images': len(row['changed']), 'pages': sorted({item['page'] for item in row['changed']})} for row in rows]}
    if args.apply and rows:
        if not args.backup_dir:
            parser.error('--backup-dir is required for --apply')
        args.backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(args.backup_dir, 0o700)
        name = 'svg-before-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ') + '.json'
        path = args.backup_dir / name
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as file:
            json.dump({'owner': owner, 'rows': rows, 'newAssetIds': list(new_assets)}, file, ensure_ascii=False)
        commit_rows(owner, rows, new_assets)
        summary['backup'] = str(path)
    print(json.dumps(summary, ensure_ascii=True))


if __name__ == '__main__':
    main()
