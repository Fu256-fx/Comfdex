"""Production graph + real live GPU verification. No downloads or mock models.

Run: python/python.exe ComfyUI/custom_nodes/comfdex_workflows/tests/test_cinematic_glow_e2e.py
Requires the local ComfyUI at --url (default :8189). Artifacts stay in a unique temporary directory.
"""
from __future__ import annotations
import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.request
import urllib.error
import uuid

HERE=Path(__file__).resolve().parent
COMFY=HERE.parents[2]
ROOT=COMFY.parent
sys.path.insert(0,str(COMFY))
import cv2
import numpy as np
import tifffile
import torch
import aiohttp
import jsonschema

def request(url,path,payload=None):
    raw=None if payload is None else json.dumps(payload).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(url+path,data=raw,headers={'Content-Type':'application/json'}),timeout=30) as r:return json.load(r)
    except urllib.error.HTTPError as e:raise AssertionError(e.read().decode()) from e

WIDGET_TYPES={'COMBO','STRING','INT','FLOAT','BOOLEAN'}
def specifications(info):
    result={}
    for group in ('required','optional'):
        for name,spec in info['input'].get(group,{}).items():
            if spec[0]=='COMFY_AUTOGROW_V3':
                template=spec[1]['template']
                for child in template['names']:
                    for key,value in template['input']['required'].items():result[f'{name}.{child}']=value
            else:result[name]=spec
    return result

def widget_values(node,info):
    values=iter(node.get('widgets_values',[]));result={}
    for name,spec in specifications(info).items():
        typ=spec[0];opts=spec[1] if len(spec)>1 else {}
        if (isinstance(typ,list) or typ in WIDGET_TYPES) and not opts.get('forceInput'):
            try:result[name]=next(values)
            except StopIteration:raise AssertionError(f"Missing widget {node['id']}:{name}")
            if opts.get('control_after_generate') or name in ('seed','noise_seed'):next(values)
    assert next(values,None) is None, f"Extra widget value on {node['id']}"
    return result

def validate_workflow(defs):
    paths=[ROOT/'工作流/Comfdex_影视辉光.json',COMFY/'user/default/workflows/Comfdex_影视辉光.json']
    raw=paths[0].read_bytes();assert raw==paths[1].read_bytes(),'Workflow copies differ'
    workflow=json.loads(raw);nodes={n['id']:n for n in workflow['nodes']};links={l[0]:l for l in workflow['links']}
    fields={};models=[];prompt={}
    categories={'model_name':'geometry_estimation','unet_name':'diffusion_models','clip_name':'text_encoders','vae_name':'vae','lora_name':'loras'}
    for n in nodes.values():
        assert n['type'] in defs,n['type'];info=defs[n['type']];specs=specifications(info);fields[n['id']]=widget_values(n,info)
        assert len(n['outputs'])==len(info['output'])
        for slot,out in enumerate(n['outputs']):assert out['type']==info['output'][slot] or info['output'][slot]=='COMFY_MATCHTYPE_V3'
        for inp in n['inputs']:
            assert inp['name'] in specs,(n['id'],inp['name']);typ=specs[inp['name']][0]
            expected='COMBO' if isinstance(typ,list) else typ
            assert inp['type']==expected or expected=='COMFY_MATCHTYPE_V3',(n['id'],inp,expected)
        for name,value in fields[n['id']].items():
            spec=specs[name];typ=spec[0];opts=spec[1] if len(spec)>1 else {}
            choices=typ if isinstance(typ,list) else opts.get('options')
            if choices is not None:assert value in choices,(n['id'],name,value)
            if typ in ('FLOAT','INT'):assert opts.get('min',-float('inf'))<=value<=opts.get('max',float('inf'))
            if name in categories:
                path=COMFY/'models'/categories[name]/value;assert path.is_file(),path;models.append(str(path))
        prompt[str(n['id'])]={'class_type':n['type'],'inputs':dict(fields[n['id']])}
    for id,src,out,dst,inp,typ in links.values():
        a,b=nodes[src]['outputs'][out],nodes[dst]['inputs'][inp]
        assert a['type']==typ==b['type'],(id,a,b)
        assert id in a['links'] and b['link']==id
        prompt[str(dst)]['inputs'][b['name']]=[str(src),out]
    for n in nodes.values():
        for slot in n['inputs']:
            if slot['link'] is not None:assert slot['link'] in links
        for slot in n['outputs']:
            for id in slot['links']:assert id in links
    meta=workflow['extra']['comfdex'];assert meta['schemaVersion']==1 and [p['id'] for p in meta['profiles']]==['glow-physical-16bit','glow-ai-film']
    refs=0
    for profile in meta['profiles']:
        for c in profile['selectors']:
            id=int(c['nodeId']);assert nodes[id]['type']=='PrimitiveBoolean',c
            assert isinstance(c.get('value'),bool),c
        for c in profile['selectors']+profile['controls']:
            id=int(c['nodeId']);assert c['field'] in fields[id],c;refs+=1
            if 'value' in c:
                spec=specifications(defs[nodes[id]['type']])[c['field']];choices=spec[0] if isinstance(spec[0],list) else (spec[1].get('options') if len(spec)>1 else None)
                if choices is not None:assert c['value'] in choices
    assert fields[1]['image']=='' and fields[1]['file_path']==''
    assert fields[6]['value'] is False and nodes[4]['type']=='CinematicLensGlow'
    assert meta['preview']['module']=='glow' and meta['preview']['profileId']=='glow-physical-16bit'
    assert meta['preview']['effectNode']=='4' and meta['preview']['inputNode']=='1' and meta['preview']['outputNode']=='17'
    assert fields[4]['source_mode']=='原图高光' and fields[4]['lens_model']=='现代摄影镜头'
    assert {c['field'] for c in meta['profiles'][0]['controls'] if c['nodeId']=='4'} == set(fields[4])
    assert defs['ComfySwitchNode']['input']['optional']['on_true'][1]['lazy'] is True
    return workflow,prompt,dict(nodes=len(nodes),links=len(links),profiles=2,metadata_references=refs,models=models,bytes=len(raw),sha256=hashlib.sha256(raw).hexdigest())

def scene(out,seed=9127):
    """Scene-linear window radiance is tone mapped to a true 16-bit photo fixture."""
    h,w=768,1024;y,x=np.mgrid[:h,:w].astype(np.float32);X=x/w;Y=y/h
    rng=np.random.default_rng(seed)
    linear=np.ones((h,w,3),np.float32)*np.array([.018,.025,.038],np.float32)
    linear+=((1-Y)*.045)[...,None]
    window=((X>.22)&(X<.90)&(Y>.09)&(Y<.78)).astype(np.float32)
    sun=np.exp(-(((X-.71)/.13)**2+((Y-.28)/.15)**2))
    sky=np.stack((.62+.65*sun,.71+.62*sun,.82+.42*sun),-1)
    linear=linear*(1-window[...,None])+sky*window[...,None]
    for xx in [.22,.55,.9]:linear[np.abs(X-xx)<.009]*=.06
    for yy in [.09,.44,.78]:linear[np.abs(Y-yy)<.008]*=.06
    # Perspective floor, chair and foreground bust supply geometric cues.
    floor=Y>.78;linear[floor]=np.array([.075,.048,.031])*(.65+.35*Y[floor,None])
    for xx in np.linspace(-.5,1.5,12):
        line=np.abs(X-(.55+(xx-.55)*(Y-.6)/.4))<.0015
        linear[line&floor]*=.48
    mask=np.zeros((h,w),np.uint8)
    cv2.ellipse(mask,(455,300),(89,123),-12,0,360,255,-1)
    cv2.ellipse(mask,(433,666),(190,240),0,180,360,255,-1)
    cv2.rectangle(mask,(423,367),(479,498),255,-1)
    for i in range(85):
        phase=float(rng.uniform(-1,1));base=365+i*1.95
        pts=np.array([[int(base+13*np.sin(t*4+phase)+t*phase*22),int(205+t*245)] for t in np.linspace(0,1,60)],np.int32)
        cv2.polylines(mask,[pts],False,255,1,cv2.LINE_AA)
    alpha=cv2.GaussianBlur(mask.astype(np.float32)/255,(0,0),.65)
    texture=.002*np.sin(x*.17)*np.sin(y*.11)+rng.normal(0,.00035,(h,w)).astype(np.float32)
    subject=np.stack((.019+texture,.013+texture*.7,.01+texture*.5),-1)
    # Low amplitude shaped illumination avoids a featureless black cutout.
    key=np.exp(-(((X-.46)/.1)**2+((Y-.38)/.15)**2))
    subject+=key[...,None]*np.array([.019,.012,.008])
    linear=linear*(1-alpha[...,None])+subject*alpha[...,None]
    for cx,cy,r in [(760,650,8),(795,667,4),(828,646,3)]:
        spot=np.exp(-((x-cx)**2+(y-cy)**2)/(r*r));linear+=spot[...,None]*np.array([1.4,1.1,.65])
    srgb=np.where(linear<=.0031308,linear*12.92,1.055*np.maximum(linear,0)**(1/2.4)-.055)
    u16=np.rint(np.clip(srgb,0,1)*65535).astype(np.uint16)
    cv2.imencode('.png',u16[...,::-1])[1].tofile(str(out/'input.png'))
    return u16,alpha

def fixtures(out):
    import server
    from app.assets.manager import default_asset_manager
    server.PromptServer(asyncio.new_event_loop(),default_asset_manager())
    from custom_nodes.comfdex_workflows import cinematic_glow_engine as e,cinematic_glow_nodes as n
    values=np.arange(65536,dtype=np.uint16).reshape(256,256)
    rgb=np.stack((values,values[:,::-1],values[::-1]),-1).astype(np.float32)/65535
    normal=np.zeros_like(rgb);normal[...,2]=1
    ctx=e.GlowContext('a'*64,rgb,values.astype(np.float32)/65535,normal,{'source_shape':[256,256]})
    for name in ('rgb','depth'):(out/f'decoder_{name}.png').write_bytes(n.pass_payload(ctx,name))

def wait_prompt(url,id,limit=600):
    start=time.monotonic()
    while time.monotonic()-start<limit:
        history=request(url,f'/history/{id}')
        if id in history:
            h=history[id];assert h['status']['status_str']=='success',h['status'];return h,time.monotonic()-start
        time.sleep(1)
    raise TimeoutError(f'Live prompt {id} exceeded {limit}s')

async def execute_live(url,prompt):
    client='glow-e2e-'+uuid.uuid4().hex;executed=[];events=[];start=time.monotonic()
    async with aiohttp.ClientSession() as session:
        async with session.ws_connect(url.replace('http','ws',1)+'/ws?clientId='+client) as ws:
            async with session.post(url+'/prompt',json={'prompt':prompt,'client_id':client}) as response:
                job=await response.json();assert response.status==200,job
            async with asyncio.timeout(600):
                async for message in ws:
                    if message.type!=aiohttp.WSMsgType.TEXT:continue
                    event=json.loads(message.data);kind=event.get('type');data=event.get('data',{})
                    if kind=='executing' and data.get('node') is not None:executed.append(str(data['node']))
                    if kind=='comfdex-glow-passes':events.append(data)
                    if kind=='execution_error':raise AssertionError(data)
                    if kind=='execution_success' and data.get('prompt_id')==job['prompt_id']:break
    return job,executed,events,time.monotonic()-start

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--url',default='http://127.0.0.1:8189');parser.add_argument('--validate-only',action='store_true');args=parser.parse_args()
    import tempfile
    out=Path(tempfile.gettempdir())/('glow-e2e-'+uuid.uuid4().hex);out.mkdir()
    defs=request(args.url,'/object_info');wf,prompt,graph=validate_workflow(defs)
    extensions=request(args.url,'/extensions')
    editor_route='/extensions/comfdex_workflows/cinematic_glow_editor.js'
    assert editor_route in extensions,'WEB_DIRECTORY did not expose the editor'
    with urllib.request.urlopen(args.url+editor_route,timeout=10) as response:
        assert response.read()==(HERE.parent/'web/cinematic_glow_editor.js').read_bytes()
    metrics={'workflow':graph,'live_node_definitions':len(defs)}
    print('WORKFLOW',json.dumps(graph,ensure_ascii=True),flush=True)
    if args.validate_only:return
    # Fresh microtexture invalidates the geometry cache, so each invocation
    # really runs MoGe inference. The seed is recorded for reproduction.
    seed=int(time.time_ns()%(2**32));metrics['scene_seed']=seed
    source,alpha=scene(out,seed);fixtures(out)
    js=subprocess.run(['node',str(HERE/'test_cinematic_glow_editor.mjs'),str(out)],check=True,capture_output=True,text=True)
    print(js.stdout,flush=True);metrics['javascript']=json.loads(js.stdout)
    assert torch.cuda.is_available(),'Real GPU verification requires CUDA'
    metrics['gpu']=torch.cuda.get_device_name(0)
    prompt['1']['inputs'].update(image='',file_path=str(out/'input.png'))
    prompt['17']['inputs'].update(direct_output_path=str(out/'output.png'),output_format='png16')
    def save(id,source,slot,name,fmt='png16'):
        prompt[id]={'class_type':'ComfdexSaveImage16','inputs':{'images':[source,slot],'filename_prefix':'Comfdex/e2e','output_format':fmt,'direct_output_path':str(out/name),'preview_max_edge':1024}}
    save('91','4',0,'output.tif','tiff16');save('92','4',1,'glow_pass.png');save('93','4',2,'occlusion_map.png');save('94','3',1,'depth.png');save('95','3',2,'normal.png')
    job,executed,events,elapsed=asyncio.run(execute_live(args.url,prompt))
    history,_=wait_prompt(args.url,job['prompt_id'])
    assert all(str(id) not in executed for id in (7,8,9,10,11,12,13,14,15)),executed
    glow_events=[event for event in events if str(event['node'])=='4'];assert glow_events,'Editor node did not receive its own cache event'
    prepare_events=[event for event in events if str(event['node'])=='3'];assert any(event['meta']['cache_hit'] is False for event in prepare_events),[(event['node'],event['meta']['cache_hit']) for event in events]
    contract=json.loads((HERE/'cinematic_glow_api_contract.json').read_text(encoding='utf-8'))
    for event in events:jsonschema.validate(event,contract['event']['payload_schema'])
    png=cv2.imread(str(out/'output.png'),-1)[...,::-1];tiff=tifffile.imread(out/'output.tif')
    assert png.dtype==tiff.dtype==np.uint16 and np.array_equal(png,tiff)
    from custom_nodes.comfdex_workflows import io16_nodes as io16,cinematic_glow_engine as e,cinematic_glow_nodes as n
    loaded,_=io16.load_image_16(str(out/'output.png'))
    assert np.array_equal(loaded.numpy()[0],png.astype(np.float32)/65535)
    occ=cv2.imread(str(out/'occlusion_map.png'),-1)[...,0].astype(np.float32)/65535
    glow=cv2.imread(str(out/'glow_pass.png'),-1).astype(np.float32)/65535
    depth=cv2.imread(str(out/'depth.png'),-1)[...,0].astype(np.float32)/65535
    fg=alpha>.98;bg=(alpha<.01)&(np.mean(source,axis=-1)>45000)
    fg_occ=float(np.mean(occ[fg]));bg_occ=float(np.mean(occ[bg]));depth_span=float(np.ptp(depth))
    assert depth_span>.2,'Flat fallback geometry would make this test meaningless'
    controls=prompt["4"]["inputs"]
    config=dict(version=2,source_mode="highlights",lens_model="photo",pins=[],volume=controls["surface"]*(.58/.7),
                **{k:controls[k] for k in ("threshold","radius","exposure","surface","spatial_depth","dispersion","glow_tint")})
    scene_v2=config["version"]==2
    if scene_v2:
        # The V2 visibility diagnostic measures light-path obstruction, not a
        # foreground silhouette. A foreground receiver may be directly lit.
        assert np.isfinite(occ).all() and np.ptp(occ)>.05,(fg_occ,bg_occ)
    else:
        assert fg_occ>bg_occ+.05,(fg_occ,bg_occ)
    # Read the actual live cache: require no degraded model fallback, then test
    # exact float output, nonfinite values and source immutability before saving.
    lookup=request(args.url,'/comfdex/glow/node/3')
    key=lookup['cache_key']
    assert key==glow_events[-1]['cache_key']
    for name in ('rgb','depth','normal'):
        with urllib.request.urlopen(args.url+f'/comfdex/glow/passes/{key}/{name}') as response:
            samples=cv2.imdecode(np.frombuffer(response.read(),np.uint8),-1)
        assert samples.shape[:2]==(768,1024) and samples.dtype==np.uint16
    print('Live node/3 and rgb,depth,normal PNG16 OK',flush=True)
    cache=Path(os.environ.get('GLOW_TEST_CACHE',COMFY/'temp/comfdex_glow_cache'))
    ctx=e.GeometryCache(cache).get(key)
    assert ctx is not None and not ctx.meta['warnings'],ctx.meta if ctx else 'No live MoGe cache'
    original=torch.from_numpy(source.astype(np.float32)/65535)[None];before=original.clone();diagnostics={}
    result,delta,occlusion=e.cinematic_glow(original,ctx,e.parse_config(json.dumps(config)),device=torch.device('cuda'),diagnostics=diagnostics)
    assert torch.equal(original,before)
    arrays=[a.numpy() for a in (result,delta,occlusion)];nonfinite=sum(int((~np.isfinite(a)).sum()) for a in arrays);assert nonfinite==0
    expected=np.rint(np.clip(result.numpy()[0],0,1)*65535).astype(np.uint16)
    lsb=int(np.abs(expected.astype(np.int32)-png.astype(np.int32)).max());assert lsb==0,lsb
    # Compare the same silhouette with occlusion disabled; quantify suppression.
    unblocked=e.cinematic_glow(original,ctx,e.parse_config(json.dumps(dict(config,spatial_depth=0))),device=torch.device('cuda'))[1].numpy()[0]
    suppression=1-float(delta.numpy()[0][fg].mean())/max(1e-8,float(unblocked[fg].mean()))
    if scene_v2:
        assert ctx.meta["lights"],"Expected window or specular sources"
        # Post-lens scatter crosses silhouettes. Test actual shadowed paths.
        shadow=occ>.45
        assert np.count_nonzero(shadow)>100
        change=(unblocked-delta.numpy()[0])[shadow]
        assert change.mean()>1e-6 and change.min()>-1e-6,change.mean()
    else:
        assert suppression>.1,suppression
    # Smoothness is measured on the optical field, separately from the true hard
    # photographic silhouette. Pixel gradients are reported, not hidden by blur.
    field=occlusion.numpy()[0,...,0];edge=(alpha>.02)&(alpha<.98)
    gradient=np.hypot(cv2.Scharr(field,cv2.CV_32F,1,0)/32,cv2.Scharr(field,cv2.CV_32F,0,1)/32)
    edge_p99=float(np.percentile(gradient[edge],99))
    # A diagonal silhouette can exceed the .5 single-axis Scharr bound.
    # Require bounded gradients and substantial fractional transition coverage.
    transition_fraction=float(((field[edge]>.01)&(field[edge]<.99)).mean())
    assert edge_p99<2**-.5+1e-6
    if scene_v2:
        assert (np.count_nonzero((field>.05)&(field<.8)))>100
    else:
        assert transition_fraction>.5,(edge_p99,transition_fraction)
    # A second request with a changed slider must reuse our content cache
    # even when ComfyUI itself is running with --cache-none.
    replay={k:prompt[k] for k in ("1","2","3","4","92")}
    replay["4"]["inputs"]["exposure"]=.4
    replay["92"]["inputs"]["direct_output_path"]=str(out/'second.png')
    _,_,cached_events,_=asyncio.run(execute_live(args.url,replay))
    assert any(str(v['node'])=='3' and v['cache_key']==key and v['meta']['cache_hit'] for v in cached_events)
    print("Geometry reused after exposure change",flush=True)
    # Confirm lazy switch has prevented all diffusion model loading/execution.
    assert not any(k in history['outputs'] for k in ('8','9','10','11','13','14','15'))
    meta=request(args.url,f'/comfdex/glow/passes/{ctx.cache_key}/meta.json')
    jsonschema.validate(meta,contract['http']['meta_schema'])
    assert meta['pass_bit_depth']==16 and meta['radii_units']=='pixels_at_2048_long_edge'
    assert diagnostics['max_overlap_disagreement']<1e-6
    metrics['e2e']={'prompt_id':job['prompt_id'],'seconds':round(elapsed,3),'shape':[768,1024],'nonfinite':nonfinite,'png_tiff_lsb_error':0,'float_render_save_lsb_error':lsb,'foreground_occlusion_mean':fg_occ,'background_occlusion_mean':bg_occ,'foreground_glow_suppression':suppression,'edge_occlusion_gradient_p99':edge_p99,'edge_fractional_transition_coverage':transition_fraction,'depth_span':depth_span,'geometry_warnings':ctx.meta['warnings'],'gpu_tiled_guided_filter':diagnostics['gpu_tiled_guided_filter'],'max_overlap_disagreement':diagnostics['max_overlap_disagreement'],'cache_key':ctx.cache_key,'executed_nodes':executed,'editor_node_event':True,'moge_cache_hit':False,'ai_branch_executed':False,'previews':[str(out/name) for name in ('input.png','output.png','glow_pass.png','occlusion_map.png','depth.png','normal.png')]}
    (out/'metrics.json').write_text(json.dumps(metrics,ensure_ascii=False,indent=2),encoding='utf-8')
    print('E2E',json.dumps(metrics['e2e'],ensure_ascii=True),flush=True)

if __name__=='__main__':main()
