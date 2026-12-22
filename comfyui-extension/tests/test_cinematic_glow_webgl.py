"""Execute shipped JS renderer calls on Chromium ANGLE, without a browser UI.

Requires libEGL.dll/libGLESv2.dll from an existing Chromium installation.
Set ANGLE_DLL_DIR if they are not in the local Playwright cache. No downloads.
Run the E2E test once to generate the decoder fixtures first.
"""
import ctypes as C,json,os,subprocess
from pathlib import Path
HERE=Path(__file__).resolve().parent
directory=Path(os.environ['ANGLE_DLL_DIR']) if 'ANGLE_DLL_DIR' in os.environ else next((Path(os.environ['LOCALAPPDATA'])/'ms-playwright').glob('chromium_headless_shell-*/chrome-headless-shell-win64'))
subprocess.run(['node',str(HERE/'test_cinematic_glow_editor.mjs'),str(HERE/'e2e_preview'),'--emit-shaders'],check=True)
subprocess.run(['node',str(HERE/'record_cinematic_glow_webgl.mjs')],check=True)
handle=os.add_dll_directory(str(directory))
egl=C.CDLL(str(directory/'libEGL.dll'));gl=C.CDLL(str(directory/'libGLESv2.dll'))
def api(lib,name,result,args):
    f=getattr(lib,name);f.restype=result;f.argtypes=args;return f
ptr=C.c_void_p;I=C.c_int;U=C.c_uint;F=C.c_float
getDisplay=api(egl,'eglGetDisplay',ptr,[ptr]);initialize=api(egl,'eglInitialize',U,[ptr,ptr,ptr]);getError=api(egl,'eglGetError',I,[])
d=getDisplay(None);major=I();minor=I()
if not initialize(d,C.byref(major),C.byref(minor)):raise RuntimeError(hex(getError()))
choose=api(egl,'eglChooseConfig',U,[ptr,ptr,ptr,I,ptr]);config=ptr();count=I()
attrs=(I*15)(0x3033,1,0x3040,0x40,0x3024,8,0x3023,8,0x3022,8,0x3021,8,0x3025,0,0x3038)
assert choose(d,attrs,C.byref(config),1,C.byref(count)) and count.value
assert api(egl,'eglBindAPI',U,[U])(0x30A0)
ctx=api(egl,'eglCreateContext',ptr,[ptr,ptr,ptr,ptr])(d,config,None,(I*3)(0x3098,3,0x3038))
surface=api(egl,'eglCreatePbufferSurface',ptr,[ptr,ptr,ptr])(d,config,(I*5)(0x3057,256,0x3056,256,0x3038))
assert ctx and surface and api(egl,'eglMakeCurrent',U,[ptr,ptr,ptr,ptr])(d,surface,surface,ctx),hex(getError())
getString=api(gl,'glGetString',C.c_char_p,[U]);print(getString(0x1F02).decode(),getString(0x1F01).decode())
shader=api(gl,'glCreateShader',U,[U]);shaderSource=api(gl,'glShaderSource',None,[U,I,ptr,ptr]);compileShader=api(gl,'glCompileShader',None,[U]);getiv=api(gl,'glGetShaderiv',None,[U,U,ptr]);getlog=api(gl,'glGetShaderInfoLog',None,[U,I,ptr,ptr])
def compile(src,kind):
    s=shader(kind);text=C.c_char_p(src.encode());shaderSource(s,1,C.byref(text),None);compileShader(s);ok=I();getiv(s,0x8B81,C.byref(ok))
    if not ok.value:
        buf=C.create_string_buffer(16000);getlog(s,16000,None,buf);raise RuntimeError(buf.value.decode())
    return s
sources=json.loads((HERE/'e2e_preview/shader_sources.json').read_text());v=compile(sources['vertex'],0x8B31)
programs={}
for name,src in sources['fragments'].items():
    try:
        f=compile(src,0x8B30);p=api(gl,'glCreateProgram',U,[])();api(gl,'glAttachShader',None,[U,U])(p,v);api(gl,'glAttachShader',None,[U,U])(p,f);api(gl,'glLinkProgram',None,[U])(p);ok=I();api(gl,'glGetProgramiv',None,[U,U,ptr])(p,0x8B82,C.byref(ok))
        if not ok.value:
            buf=C.create_string_buffer(16000);api(gl,'glGetProgramInfoLog',None,[U,I,ptr,ptr])(p,16000,None,buf);raise RuntimeError(buf.value.decode())
        programs[name]=p;print(name,'PASS')
    except Exception as e:raise RuntimeError(name+': '+str(e))
(HERE/'e2e_preview/egl_metrics.json').write_text(json.dumps({'shader_programs':len(programs),'compiled':True,'renderer':getString(0x1F01).decode()},indent=2))

# Replay calls recorded from the *shipped JS renderer*, rather than maintaining
# a second implementation of its ping-pong/pyramid orchestration in Python.
import base64,time,numpy as np,cv2
record=json.loads((HERE/'e2e_preview/webgl_commands.json').read_text());objects={};images={};draws=0;errors=[];timings={}
signatures={
 'bindTexture':(None,[U,U]),'texImage2D':(None,[U,I,I,I,I,I,U,U,ptr]),'texImage3D':(None,[U,I,I,I,I,I,I,U,U,ptr]),'texParameteri':(None,[U,U,I]),
 'bindFramebuffer':(None,[U,U]),'framebufferTexture2D':(None,[U,U,U,U,I]),'bindVertexArray':(None,[U]),'deleteTexture':None,'deleteShader':(None,[U]),'deleteProgram':(None,[U]),'deleteFramebuffer':None,'deleteVertexArray':None,
 'attachShader':(None,[U,U]),'linkProgram':(None,[U]),'compileShader':(None,[U]),'useProgram':(None,[U]),'viewport':(None,[I,I,I,I]),'clearColor':(None,[F,F,F,F]),'clear':(None,[U]),'activeTexture':(None,[U]),
 'uniform1f':(None,[I,F]),'uniform1i':(None,[I,I]),'uniform2fv':(None,[I,I,ptr]),'uniform3fv':(None,[I,I,ptr]),'uniform4fv':(None,[I,I,ptr]),'drawArrays':(None,[U,I,I]),'copyTexSubImage3D':(None,[U,I,I,I,I,I,I,I,I])}
handles={'bindTexture':[1],'bindFramebuffer':[1],'framebufferTexture2D':[3],'bindVertexArray':[0],'attachShader':[0,1],'linkProgram':[0],'compileShader':[0],'useProgram':[0],'deleteShader':[0],'deleteProgram':[0]}
finish=api(gl,'glFinish',None,[]);error=api(gl,'glGetError',U,[]);location=api(gl,'glGetUniformLocation',I,[U,C.c_char_p])
for index,call in enumerate(record['calls']):
    name=call[0];args=call[1] if len(call)>1 else []
    if name.startswith('__'):
        finish()
        if name=='__start':timings['rebuild_start']=time.perf_counter()
        elif name=='__rebuildDone':timings['rebuild_ms']=(time.perf_counter()-timings['rebuild_start'])*1000
        elif name=='__framesStart':timings['frames_start']=time.perf_counter()
        elif name=='__framesEnd':timings['cached_frame_ms']=(time.perf_counter()-timings['frames_start'])*1000/60
        elif name=='__read':
            image=np.zeros((256,256,4),np.uint8);api(gl,'glReadPixels',None,[I,I,I,I,U,U,ptr])(0,0,256,256,0x1908,0x1401,image.ctypes.data);images[args[0]]=image[::-1,:,:3].copy();cv2.imwrite(str(HERE/f'e2e_preview/webgl_{args[0]}.png'),images[args[0]][...,::-1])
        continue
    if name.startswith('create'):
        if name=='createShader':value=api(gl,'glCreateShader',U,[U])(*args)
        elif name=='createProgram':value=api(gl,'glCreateProgram',U,[])()
        else:
            suffix={'createTexture':'Textures','createFramebuffer':'Framebuffers','createVertexArray':'VertexArrays'}[name];v=U();api(gl,'glGen'+suffix,None,[I,ptr])(1,C.byref(v));value=v.value
        objects[call[2]]=value;continue
    if name=='shaderSource':
        text=C.c_char_p(args[1].encode());shaderSource(objects[args[0]],1,C.byref(text),None);continue
    if name in ('deleteTexture','deleteFramebuffer','deleteVertexArray'):
        suffix={'deleteTexture':'Textures','deleteFramebuffer':'Framebuffers','deleteVertexArray':'VertexArrays'}[name];v=U(objects[args[0]]);api(gl,'glDelete'+suffix,None,[I,ptr])(1,C.byref(v));continue
    for i in handles.get(name,[]):args[i]=objects.get(args[i],0) if args[i] is not None else 0
    storage=[]
    if name.startswith('uniform'):
        loc=args[0];args[0]=location(objects[loc['program']],loc['name'].encode())
        if name.endswith('fv'):
            arr=np.asarray(args[1],np.float32);storage.append(arr);args=[args[0],1,arr.ctypes.data]
    if name in ('texImage2D','texImage3D'):
        data=args[-1]
        if isinstance(data,dict):buf=C.create_string_buffer(base64.b64decode(data['float']));storage.append(buf);args[-1]=C.cast(buf,ptr)
    try:
        restype,argtypes=signatures[name];api(gl,'gl'+name[0].upper()+name[1:],restype,argtypes)(*args)
        if name=='drawArrays':draws+=1
        code=error()
        if code:errors.append([index,name,hex(code)])
    except Exception as exc:raise RuntimeError((index,name,args,str(exc))) from exc
assert not errors,errors[:10]
assert len({int(im.sum()) for key,im in images.items() if not key.startswith("prism_")})>=6
subprocess.run(['node',str(HERE/'verify_spectrum.mjs')],input=b''.join(im.tobytes() for key,im in images.items() if key.startswith('prism_')),check=True)
assert all(np.isfinite(im).all() for im in images.values())
metrics={'shader_programs':len(programs),'compiled':True,'renderer':getString(0x1F01).decode(),'replayed_js_calls':len(record['calls']),'draws':draws,'gl_errors':errors,'modes':list(images),'image_sums':{k:int(v.sum()) for k,v in images.items()},**{k:v for k,v in timings.items() if k.endswith('_ms')}}
import importlib.util,sys,torch
sys.path.insert(0,str(HERE.parents[2]));spec=importlib.util.spec_from_file_location('glow_preview_reference',HERE.parent/'cinematic_glow_engine.py');e=importlib.util.module_from_spec(spec);sys.modules[spec.name]=e;spec.loader.exec_module(e)
torch.set_num_threads(8)
rgb=cv2.imread(str(HERE/'e2e_preview/decoder_rgb.png'),-1)[...,::-1].astype(np.float32)/65535
depth=cv2.imread(str(HERE/'e2e_preview/decoder_depth.png'),-1).astype(np.float32)/65535
normal=np.zeros_like(rgb);normal[...,2]=1
reference_context=e.GlowContext('a'*64,rgb,depth,normal,{'source_shape':[256,256],'matte_active':False})
ref=e.cinematic_glow(torch.from_numpy(rgb)[None],reference_context,e.SCENE_CONFIG,device=torch.device('cpu'))[0].numpy()[0]
err=np.abs(images['final'].astype(np.float32)/255-np.clip(ref,0,1))
metrics.update(preview_backend_srgb_mae=float(err.mean()),preview_backend_srgb_p99=float(np.percentile(err,99)),original_u8_error=int(np.abs(images['original'].astype(np.int32)-np.rint(rgb*255).astype(np.int32)).max()))
assert metrics['original_u8_error']<=1,metrics
assert metrics['preview_backend_srgb_mae']<.01 and metrics['preview_backend_srgb_p99']<.03,metrics
assert np.array_equal(images['split'][:,:126],images['original'][:,:126])
assert np.array_equal(images['split'][:,130:],images['final'][:,130:])
(HERE/'e2e_preview/egl_metrics.json').write_text(json.dumps(metrics,indent=2));print(json.dumps(metrics,indent=2))
for name in ('shader_sources.json','webgl_commands.json'):(HERE/'e2e_preview'/name).unlink()
api(egl,'eglMakeCurrent',U,[ptr,ptr,ptr,ptr])(d,None,None,None)
api(egl,'eglDestroySurface',U,[ptr,ptr])(d,surface);api(egl,'eglDestroyContext',U,[ptr,ptr])(d,ctx);api(egl,'eglTerminate',U,[ptr])(d)
