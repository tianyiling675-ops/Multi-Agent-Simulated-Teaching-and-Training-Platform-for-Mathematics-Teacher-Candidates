"""Restore source-PPT click groups without replacing existing canvas objects.
Private originals are parsed on the deployment host. Dry-run by default.
Backups, owner locks, optimistic row guards and canonical hashes match SVG repair.
"""
import argparse, collections, copy, datetime, difflib, hashlib, html, importlib.util, json, os, pathlib, re, subprocess

spec=importlib.util.spec_from_file_location('svg_migration',pathlib.Path(__file__).with_name('migrate-imported-svg.py'))
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

def signature(element):
    def plain(text):
        return re.sub(r'\s+',' ',html.unescape(re.sub('<[^>]*>','',text or ''))).strip()
    value={k:round(element.get(k,0),3) for k in ['left','top','width','height','rotate']}
    value['type']=element['type']
    if element['type']=='image': value['image']=m.sha(m.raw_data(element['src'])) if element.get('src','').startswith('data:') else element.get('src','')
    elif element['type']=='text': value['text']=plain(element.get('content',''))
    elif element['type']=='shape':
        value['text']=plain(element.get('text',{}).get('content','')); value['path']=element.get('path')
    elif element['type']=='latex': value['latex']=element.get('latex')
    elif element['type']=='line': value['line']=[element.get('start'),element.get('end')]
    else: value['payload']={k:v for k,v in element.items() if k not in ['id','left','top','width','height','rotate']}
    return json.dumps(value,sort_keys=True,ensure_ascii=False)

def bind_page(old, fresh):
    before=old['elements']; after=fresh['elements']
    old_signatures=[signature(e) for e in before]; new_signatures=[signature(e) for e in after]
    if collections.Counter(old_signatures)!=collections.Counter(new_signatures):
        return None
    mapping={}
    if old_signatures==new_signatures:
        mapping={b['id']:a['id'] for a,b in zip(before,after)}
    else:
        by_signature=collections.defaultdict(list)
        for e,s in zip(before,old_signatures): by_signature[s].append(e['id'])
        if any(len(ids)!=1 for ids in by_signature.values()): return None
        mapping={e['id']:by_signature[s][0] for e,s in zip(after,new_signatures)}
    plan=copy.deepcopy(fresh.get('pptxPlayback') or {'version':1,'initial':[],'steps':[],'warnings':[],'sourceIds':{}})
    if plan:
        for group in [plan['initial'],*plan['steps']]:
            for effect in group: effect['elementId']=mapping[effect['elementId']]
        plan['sourceIds']={mapping[key]:value for key,value in plan.get('sourceIds',{}).items()}
    return plan

def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--anchor-material',required=True)
    parser.add_argument('--apply',action='store_true'); parser.add_argument('--backup-dir',type=pathlib.Path)
    parser.add_argument('--diagnose',action='store_true')
    parser.add_argument('--page',type=int,default=6)
    args=parser.parse_args()
    anchors=m.run_sql("SELECT json_build_object('owner',owner_id) FROM teacher_training_records WHERE kind='materials' AND record_id="+m.sql_string(args.anchor_material))
    if len(anchors)!=1: raise RuntimeError('Anchor must identify exactly one workspace')
    owner=anchors[0]['owner']
    records=m.run_sql("SELECT json_build_object('kind',kind,'id',record_id,'body',body) FROM teacher_training_records WHERE owner_id="+m.sql_string(owner)+" AND kind IN ('assets','materials','drafts')")
    assets={r['id']:r['body']['value'] for r in records if r['kind']=='assets'}
    sources={}
    for row in records:
        if row['kind']=='assets': continue
        for source in row['body']['content'].get('sources',[]):
            if source.get('format')!='pptx' or not source.get('originalData'): continue
            data=m.restore(source['originalData'],assets); key=m.sha(m.raw_data(data))
            if key in sources: continue
            result=subprocess.run(['sudo','docker','exec','-i','pedametri-app-1','node','/tmp/reimport-playback.mjs'],input=json.dumps(data),text=True,capture_output=True)
            if result.returncode:
                # Last stack lines contain code locations, never the private source input.
                raise RuntimeError('Source parser failed: '+result.stderr[-1800:])
            sources[key]=json.loads(result.stdout.split('PLAYBACK_RESULT:')[-1])
    if args.diagnose:
        old=next(r for r in records if r['kind']=='materials' and r['id']==args.anchor_material)['body']['content']['pages'][args.page-1]['canvas']
        old=m.restore(old,assets); fresh=next(iter(sources.values()))[args.page-1]
        def safe(e):
            s=json.loads(signature(e));
            for key in ['text','path','payload','latex']:
                if key in s: s[key]=m.sha(json.dumps(s[key]).encode())
            return s
        differences=[]
        for i,(a,b) in enumerate(zip(old['elements'],fresh['elements'])):
            sa,sb=json.loads(signature(a)),json.loads(signature(b))
            for k in sa:
                if sa[k]==sb.get(k): continue
                diff={'index':i,'field':k}
                if k=='text':
                    left,right=sa[k],sb[k]
                    diff.update(oldLength=len(left),freshLength=len(right),
                        whitespaceEqual=re.sub(r'\s+','',left)==re.sub(r'\s+','',right),
                        invisibleEqual=re.sub('[\u200b-\u200f\ufeff]','',left)==re.sub('[\u200b-\u200f\ufeff]','',right),
                        alphanumericEqual=re.sub(r'[^\w]','',left)==re.sub(r'[^\w]','',right))
                else: diff.update(equal=False,**({'old':sa[k],'fresh':sb.get(k)} if k in ['width','height','left','top','rotate','type'] else {}))
                differences.append(diff)
        print(json.dumps({'oldCount':len(old['elements']),'freshCount':len(fresh['elements']),'differences':differences},ensure_ascii=False))
        return
    rows=[]; skipped=[]
    for row in records:
        if row['kind']=='assets': continue
        after=copy.deepcopy(row['body']); changed=[]
        for index,page in enumerate(after['content'].get('pages',[])):
            if page.get('source')!='uploaded': continue
            old=m.restore(page['canvas'],assets)
            candidates=[]
            for slides in sources.values():
                for fresh in slides:
                    plan=bind_page(old,fresh)
                    if plan is not None: candidates.append(plan)
            unique={json.dumps(p,sort_keys=True):p for p in candidates}
            if len(unique)!=1:
                if not page['canvas'].get('pptxPlayback'): skipped.append({'kind':row['kind'],'page':index+1,'reason':'no unambiguous source match'})
                continue
            plan=next(iter(unique.values()))
            if page['canvas'].get('pptxPlayback')==plan: continue
            page['canvas']['pptxPlayback']=plan
            changed.append({'page':index+1,'steps':len(plan['steps']),'warnings':plan['warnings']})
        if not changed: continue
        if row['kind']=='drafts':
            after['revision']+=1
            if after.get('lastConfirmedRevision')==row['body']['revision']: after['lastConfirmedRevision']=after['revision']
        rows.append({'kind':row['kind'],'id':row['id'],'before':row['body'],'after':after,'changed':changed})
    materials=[r for r in rows if r['kind']=='materials']
    hashes=m.canonical_hashes([m.restore(r['before']['content'],assets) for r in materials]+[m.restore(r['after']['content'],assets) for r in materials]) if materials else []
    for i,row in enumerate(materials):
        if row['before'].get('hashAlgorithm')=='sha256-canonical-json-v1' and row['before']['contentHash']!=hashes[i]: raise RuntimeError('Material hash mismatch')
        row['after']['contentHash']=hashes[i+len(materials)]; row['after']['hashAlgorithm']='sha256-canonical-json-v1'
    summary={'mode':'apply' if args.apply else 'dry-run','sourceFiles':len(sources),'records':[{'kind':r['kind'],'id':r['id'],'pages':r['changed']} for r in rows],'skipped':skipped,'geometryAndIdsPreserved':True}
    if args.apply and rows:
        if not args.backup_dir: parser.error('--backup-dir required for apply')
        args.backup_dir.mkdir(parents=True,exist_ok=True,mode=0o700); os.chmod(args.backup_dir,0o700)
        backup=args.backup_dir/('playback-before-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.json')
        with backup.open('x',encoding='utf-8') as f:
            os.chmod(backup,0o600); json.dump({'owner':owner,'rows':rows},f,ensure_ascii=False)
        m.commit_rows(owner,rows,{})
        summary['backup']=str(backup)
    print(json.dumps(summary,ensure_ascii=False))

if __name__=='__main__': main()
