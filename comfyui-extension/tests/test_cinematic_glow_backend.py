"""Self-contained backend verification; no models/downloads or live server needed.

Run with the workspace python.exe. --benchmark runs the real 10000x10000
optical pipeline in a fresh process and reports process RSS and CUDA peaks.
Temporary files are confined to a unique temporary directory and removed on success.
"""
from __future__ import annotations
import argparse
import asyncio
import gc
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch
import uuid

HERE = Path(__file__).resolve().parent
COMFY = HERE.parents[2]
sys.path.insert(0, str(COMFY))
import cv2
import numpy as np
import psutil
import tifffile
import torch
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
import folder_paths
import server

EVENTS = []
server.PromptServer.instance = types.SimpleNamespace(routes=web.RouteTableDef(), app=web.Application(),
    client_id=None, send_sync=lambda *a: EVENTS.append(a))
from custom_nodes import comfdex_workflows as package
from custom_nodes.comfdex_workflows import cinematic_glow_engine as e
from custom_nodes.comfdex_workflows import cinematic_glow_nodes as n
from custom_nodes.comfdex_workflows import io16_nodes as io16

torch.set_num_threads(min(8, os.cpu_count() or 4))
cv2.setNumThreads(min(8, os.cpu_count() or 4))
METRICS = {}
import tempfile
WORK = Path(tempfile.gettempdir()) / (".glow-verification-"+uuid.uuid4().hex)
WORK.mkdir()
for name in ("input", "output", "temp"):
    (WORK/name).mkdir()
folder_paths.input_directory = str(WORK/"input")
folder_paths.output_directory = str(WORK/"output")
folder_paths.temp_directory = str(WORK/"temp")


def context(rgb, depth=None):
    h,w=rgb.shape[:2]
    normal=np.zeros_like(rgb)
    normal[...,2]=1
    return e.GlowContext("a"*64, rgb, np.zeros((h,w),np.float32) if depth is None else depth,
                         normal, {"cache_version": e.CACHE_VERSION, "source_shape":[h,w],
                                  "analysis_shape":[h,w], "source_fingerprint":e.fingerprint(rgb,{})})


class BackendTests(unittest.TestCase):
    def test_01_registration_schema_config(self):
        names = ("CinematicLensGlow", "ComfdexFloatDownscale", "ComfdexGlowPrepare", "ComfdexCinematicGlow", "ComfdexGlowAIBlend",
                 "ComfdexLoadImage16", "ComfdexSaveImage16", "ComfdexRelight")
        for name in names:
            cls = package.NODE_CLASS_MAPPINGS[name]
            schema = cls.define_schema() if hasattr(cls, "define_schema") else cls.INPUT_TYPES()
            self.assertIsNotNone(schema)
            if hasattr(schema, "validate"):
                schema.validate()
        self.assertIn(("GET", "/comfdex/glow/passes/{cache_key}/{pass_name}"),
                      [(r.method, r.path) for r in server.PromptServer.instance.routes])
        c = e.parse_config('{"exposure":0.1}', "interactive_json", exposure=3.)
        self.assertEqual(c["exposure"], .1)
        self.assertEqual(e.parse_config('invalid JSON', "panel_sliders", exposure=.7)["exposure"], .7)
        for bad in ('{"version":2}', '{"exposure":99}', '{"typo":1}', '{"exposure":true}', '{"exposure":NaN}'):
            with self.assertRaises(ValueError):
                e.parse_config(bad)
        z = torch.linspace(0, 1, 257).reshape(1, 257)
        weights = e.soft_depth_weights(z)
        self.assertLess(float((weights.sum(0)-1).abs().max()), 2e-7)
        self.assertTrue(bool((weights[:, :, 1:-1].max(0).values < 1).any()))
        values = np.array([-.1, 0, .0031308, .02, .18, .5, 1., 2., 5.], np.float32)
        error = float(np.max(np.abs(e.srgb_to_linear(e.linear_to_srgb(values))-values)))
        self.assertLess(error, 2e-6)
        METRICS["color_roundtrip_max_error"] = error

    def test_02_all_uint16_levels_and_direct_nodes(self):
        values = np.arange(65536, dtype=np.uint16).reshape(256, 256)
        source = np.stack((values, values[:, ::-1], values[::-1]), -1).astype(np.float32)/65535
        tensor = torch.from_numpy(source)[None]
        for fmt, ext in (("png16", ".png"), ("tiff16", ".tif")):
            path = WORK/("全部65536级"+ext)
            result = io16.ComfdexSaveImage16.execute(tensor, output_format=fmt, direct_output_path=str(path), preview_max_edge=128)
            loaded = io16.ComfdexLoadImage16.execute("", str(path))
            rgb, mask = loaded.result
            raw = cv2.imdecode(np.fromfile(path, np.uint8), -1)[..., ::-1] if fmt == "png16" else tifffile.imread(path)
            error = float(torch.max(torch.abs(rgb-tensor)))
            lsb_error = int(np.max(np.abs(raw.astype(np.int32)-np.rint(source*65535).astype(np.int32))))
            levels = len(np.unique(raw[..., 0]))
            self.assertEqual(levels, 65536); self.assertEqual(lsb_error, 0); self.assertEqual(error, 0.)
            self.assertEqual(float(mask.max()), 0)
            preview = result.ui["images"][0]
            preview_arr = cv2.imread(str(WORK/"temp"/preview["filename"]), -1)
            self.assertEqual(preview_arr.dtype, np.uint8)
            self.assertEqual(max(preview_arr.shape[:2]), 128)
            METRICS[fmt] = {"levels": levels, "max_lsb_error": lsb_error, "float_error": error,
                            "bytes": path.stat().st_size, "preview_max_edge": 128}
            # Direct directory and old positional helper signature also work.
            target = io16.direct_master_path(str(WORK), "directory"+ext, 0, 1, fmt)
            io16.save_image_16_to_path(tensor[0], target, 1, fmt)
        rgba = torch.cat((tensor, torch.from_numpy(values.astype(np.float32)/65535)[None, ..., None]), -1)
        for fmt, ext in (("png16", ".png"), ("tiff16", ".tif")):
            path = WORK/("alpha"+ext)
            io16.save_image_16_to_path(rgba[0], str(path), output_format=fmt)
            rgb, mask = io16.load_image_16(str(path))
            self.assertTrue(torch.equal(rgb, tensor))
            self.assertLess(float(torch.max(torch.abs(1-mask-rgba[..., 3]))), 6e-8)
        # TIFF gray/gray+alpha/planar RGB and float HDR are not truncated.
        for dtype in (np.uint8, np.uint16, np.float32):
            gray = np.arange(100, dtype=dtype).reshape(10, 10)
            tifffile.imwrite(WORK/"gray.tif", gray)
            rgb, _ = io16.load_image_16(str(WORK/"gray.tif"))
            expected = gray.astype(np.float32)/(255 if dtype == np.uint8 else 65535 if dtype == np.uint16 else 1)
            self.assertTrue(np.array_equal(rgb.numpy()[0, ..., 0], expected))
        compression = {}
        for comp in (None, "zlib", "deflate"):
            path = WORK/(str(comp)+".tif")
            tifffile.imwrite(path, values, compression=comp)
            self.assertTrue(np.array_equal(tifffile.imread(path), values))
            compression[str(comp)] = path.stat().st_size
        cv = WORK/"opencv.tif"
        self.assertTrue(cv2.imwrite(str(cv), values))
        self.assertTrue(np.array_equal(cv2.imread(str(cv), -1), values))
        METRICS["tiff_compression_bytes"] = compression

    def test_03_float_proxy(self):
        rgb = np.full((1200, 1600, 3), .123456, np.float32)
        rgb[..., 1] = 1.25
        result = n.ComfdexFloatDownscale().execute(torch.from_numpy(rgb)[None], .5)[0]
        self.assertEqual(result.dtype, torch.float32)
        self.assertAlmostEqual(float(result[0, 0, 0, 1]), 1.25, places=5)
        self.assertLess(abs(result.shape[1]*result.shape[2]-500000), 1500)
        self.assertLess(abs(float(result[..., 0].mean())-.123456), 1e-6)
        self.assertEqual(e.proxy_shape(20000, 10000, 2), (2000, 1000))

    def test_04_blurred_depth_hair(self):
        # One megapixel monocular map, 2x finer photographic samples.
        h, w = 2000, 2000
        x = np.arange(w, dtype=np.float32)
        tau = np.clip((x-998)/5, 0, 1)
        tau[1005:1010] = [.8, .25, 0., .3, .9]
        tau[995] = .93  # a single-pixel gap
        linear = .012+tau[:, None]*np.array([.86, .93, .98], np.float32)
        rgb = np.broadcast_to(e.linear_to_srgb(linear), (h,w,3)).copy()
        coarse = cv2.GaussianBlur((np.arange(1000)<500).astype(np.float32)[None], (13,1), 1.6)
        ctx = context(e.resize_float(rgb, (1000,1000)), np.repeat(coarse,1000,axis=0))
        ctx.meta['source_shape'] = [h,w]
        device = e.work_device()
        renderer = e.OpticalRenderer(rgb, ctx, e.parse_config('{"spatial_depth":1}'), device)
        _, light, _, pair = renderer.surface(rgb[960:1040,940:1060], (960,1040,940,1060))
        near, far = e.attribute(light, pair, renderer.cfg)
        core = float(near[0,:3,40,67].max())
        leak = float(far[0,:3,40,67].max())
        self.assertEqual(core, 0)
        self.assertLess(leak, .001)
        self.assertGreater(float(far[0,:3,40,55].mean()), .15)
        self.assertLess(float(near[0,:3,40,58:64].max()), 1e-6)
        renderer.prepare(None)
        bounds = (920,1080,860,1140)
        patch = rgb[920:1080,860:1140]
        master, delta, _ = renderer.render(patch,bounds,(h,w))
        renderer.cfg['spatial_depth']=0
        renderer.prepare(None)
        flat = renderer.render(patch,bounds,(h,w))[1]
        suppression = 1-float(delta[80,90:110].mean()/flat[80,90:110].mean())
        self.assertGreater(suppression,.90)
        edge = master[80,137:145].mean(-1)
        self.assertTrue(np.all(np.diff(edge)>=-1e-6),edge)
        self.assertTrue(np.all(np.diff(delta[80,137:144].mean(-1))>=-1e-6))
        strand = master[80,144:151].mean(-1)
        self.assertTrue(np.all(np.diff(strand[:4])<=1e-6),strand)
        self.assertTrue(np.all(np.diff(strand[3:])>=-1e-6),strand)
        METRICS['hair'] = dict(strand=strand.tolist(),near_core=core,far_core=leak,suppression=suppression,
            min_edge_step=float(np.min(np.diff(edge))),edge=edge.tolist())

    def test_05_direction_and_depth(self):
        metric = torch.tensor([[[1.,1.,1.02,2.,4.,8.]]])
        u = n._log_depth(metric,(1,6))[0]
        np.testing.assert_allclose(2**(3*(u[0]-u)), metric[0,0].numpy(),rtol=1e-5)
        h,w=224,384
        rgb = np.full((h,w,3),.1,np.float32)
        rgb[:,210:] = 1.
        ctx = context(rgb, np.repeat((np.arange(w)<210)[None],h,0).astype(np.float32))
        # Two curved cylinders sampled at the same distance from the window.
        x = np.clip((np.arange(w)-173)/32,-.998,.998)
        ctx.normal[:112,:,0] = x
        ctx.normal[112:,:,0] = -x
        ctx.normal[:,:,2] = np.sqrt(1-x*x)
        config = dict(spatial_depth=1, radius=440)
        result = e.cinematic_glow(rgb,ctx,config)[1][0].numpy()
        ratio = float(result[60,205].mean()/result[160,205].mean())
        self.assertGreater(ratio,3)
        METRICS['right_to_left_rim_ratio']=ratio
        values = []
        for s in (0,.001,.25,.5,.75,.999,1):
            delta = e.cinematic_glow(rgb,ctx,dict(spatial_depth=s))[1]
            values.append(float(delta[0,160,190].mean()))
        self.assertTrue(np.all(np.diff(values)<=0),values)
        self.assertLess(max(values[0]-values[1],values[-2]-values[-1]),.002*values[0])
        self.assertLess(values[-1],values[0]*.07)
        METRICS['spatial_response']=values

    def test_06_tiles_and_identity(self):
        rng=np.random.default_rng(82)
        rgb = rng.random((534,717,3),dtype=np.float32)
        depth = cv2.GaussianBlur((rgb[...,0]>.6).astype(np.float32),(9,9),2)
        ctx = context(rgb,depth)
        stats={}
        a = e.cinematic_glow(rgb,ctx,tile_size=256,diagnostics=stats)
        b = e.cinematic_glow(rgb,ctx,tile_size=768)
        err = max(float((x-y).abs().max()) for x,y in zip(a,b))
        self.assertLess(err,1e-6)
        self.assertLess(stats['max_overlap_disagreement'],1e-6)
        self.assertTrue(np.array_equal(e.cinematic_glow(rgb,ctx,dict(threshold=2),256)[0][0].numpy(),rgb))
        METRICS['tiles'] = dict(stats,max_output_error=err)

    def test_07_ai_high_frequency_preservation(self):
        h, w = 384, 512
        yy, xx = np.ogrid[:h, :w]
        checker = ((xx+yy) % 2*2-1).astype(np.float32)*.012
        illumination = .13+.04*(xx/w)+.02*(yy/h)
        linear = np.repeat((illumination+checker)[..., None], 3, -1).astype(np.float32)
        original = e.linear_to_srgb(linear)
        ai_low = illumination*1.18+.025*np.exp(-((xx-w*.7)**2+(yy-h*.3)**2)/(w*.3)**2)
        # Large invented AI stripe must not survive the low-frequency transfer.
        ai_linear = np.repeat((ai_low+.04*((xx//2)%2*2-1))[..., None], 3, -1).astype(np.float32)
        ai = e.linear_to_srgb(ai_linear)
        result = e.ai_blend(torch.from_numpy(original)[None], torch.from_numpy(ai)[None],
            blend_strength=.55, lowpass_sigma=32, color_match_strength=0, tile_size=256)[0].numpy()
        outlin = e.srgb_to_linear(result)
        hp_in = linear-cv2.GaussianBlur(linear, (0, 0), 2)
        hp_out = outlin-cv2.GaussianBlur(outlin, (0, 0), 2)
        roi = np.s_[20:-20, 20:-20, :]
        corr = float(np.corrcoef(hp_in[roi].ravel(), hp_out[roi].ravel())[0, 1])
        # Regress source texture, then check for transferred AI high frequencies.
        gain = float(np.sum(hp_in[roi]*hp_out[roi])/np.sum(hp_in[roi]**2))
        residual = float(np.sqrt(np.mean((hp_out[roi]-gain*hp_in[roi])**2)))
        change = float(np.mean(outlin-linear))
        self.assertGreater(corr, .995); self.assertLess(residual, .001); self.assertGreater(change, .005)
        zero = e.ai_blend(torch.from_numpy(original)[None], torch.from_numpy(ai)[None], blend_strength=0, tile_size=256)
        self.assertLess(float((zero-torch.from_numpy(original)[None]).abs().max()), 3e-7)
        METRICS["ai_transfer"] = {"texture_correlation": corr, "texture_gain": gain,
            "unexplained_hf_rms": residual, "mean_linear_illumination_change": change}

    def test_08_cache_survives_execution_cache_and_http(self):
        image = torch.full((1, 80, 120, 3), .35)
        calls = []
        def model(rgb, _):
            calls.append(1)
            return np.zeros(rgb.shape[:2], np.float32), np.broadcast_to(np.array([0, 0, 1], np.float32), rgb.shape).copy(), [1.,1.5]
        with patch.object(n, "_moge", model):
            first, hit = n.prepare_context(image)
            self.assertFalse(hit)
            second, hit = n.prepare_context(image.clone())
            self.assertTrue(hit)
            n.geometry_cache().ram.clear()
            third, hit = n.prepare_context(image)
            self.assertTrue(hit)
            self.assertEqual(len(calls), 1)
            self.assertTrue(np.array_equal(first.depth, third.depth))
            changed = image.clone(); changed[0, 0, 0, 0] += .01
            fourth, hit = n.prepare_context(changed)
            self.assertFalse(hit); self.assertNotEqual(first.cache_key, fourth.cache_key)
        n._emit(third, "test-node", True)
        self.assertEqual(EVENTS[-1][0], "comfdex-glow-passes")
        async def check():
            app = web.Application()
            app.router.add_get("/comfdex/glow/passes/{cache_key}/{pass_name}", n.glow_passes)
            async with TestClient(TestServer(app)) as client:
                for name in ("rgb", "depth", "normal", "matte", "meta.json"):
                    response = await client.get(f"/comfdex/glow/passes/{third.cache_key}/{name}")
                    self.assertEqual(response.status, 200)
                    if name == "meta.json":
                        meta = await response.json()
                        self.assertEqual(meta["config_schema"], e.CONFIG_SCHEMA)
                    else:
                        data = cv2.imdecode(np.frombuffer(await response.read(), np.uint8), -1)
                        self.assertEqual(data.dtype, np.uint16)
                        if name == "matte": self.assertFalse(data.any())
                        self.assertLessEqual(max(data.shape[:2]), 1600)
                        etag = response.headers["ETag"]
                        cached = await client.get(f"/comfdex/glow/passes/{third.cache_key}/{name}", headers={"If-None-Match": etag})
                        self.assertEqual(cached.status, 304)
                invalid = await client.get("/comfdex/glow/passes/not-a-key/rgb")
                self.assertEqual(invalid.status, 404)
        asyncio.run(check())
        METRICS["cache"] = {"model_calls_for_three_executions_including_disk_reload": 1, "http_passes": 5}

    def test_09_cpu_fallback_and_cancellation(self):
        rgb = np.full((64, 80, 3), .75, np.float32)
        image, ctx = torch.from_numpy(rgb)[None], context(rgb)
        cpu = e.cinematic_glow(image, ctx, device=torch.device("cpu"))[0]
        if torch.cuda.is_available():
            gpu = e.cinematic_glow(image, ctx, device=torch.device("cuda"))[0]
            self.assertLess(float((cpu-gpu).abs().max()), 3e-5)
            real = e.OpticalRenderer.render
            count = [0]
            def oom(*args, **kwargs):
                count[0] += 1
                if count[0] == 1: raise torch.cuda.OutOfMemoryError("verification")
                return real(*args, **kwargs)
            with patch.object(e.OpticalRenderer, "render", oom):
                shrunk = e.cinematic_glow(image, ctx, device=torch.device("cuda"))[0]
            self.assertLess(float((gpu-shrunk).abs().max()), 2e-6)
        with patch.object(e, "check_interrupted", side_effect=RuntimeError("cancelled")):
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                e.cinematic_glow(image, ctx)

    def test_10_js_syntax_and_profile_compatibility(self):
        js = HERE.parent/"web"/"workflows.js"
        subprocess.run(["node", "--check", str(js)], check=True, capture_output=True)
        # Execute the real profile-pruning function without loading the browser.
        script = r'''
const fs=require('fs'), vm=require('vm');
const src=fs.readFileSync(process.argv[1],'utf8');
const start=src.indexOf('function selectWorkflowProfile(');
const end=src.indexOf('\nfunction ',start+10);
const fn=src.slice(start,end);
const sandbox={parseWorkflow:JSON.parse, AppError:Error};
vm.createContext(sandbox); vm.runInContext(fn,sandbox);
for(const [load,save] of [['LoadImage','SaveImage'],['ComfdexLoadImage16','ComfdexSaveImage16']]){
 const workflow={a:{class_type:load,inputs:{image:'x.png'}},b:{class_type:save,inputs:{images:['a',0]}},unused:{class_type:'Other',inputs:{}}};
 const out=sandbox.selectWorkflowProfile(workflow,{selectors:[]});
 if(!out.a||!out.b||out.unused)throw Error('profile pruning failed');
}
console.log('profile pruning OK');
'''
        subprocess.run(["node", "-e", script, str(js)], check=True, capture_output=True)
        METRICS["js"] = {"syntax": "pass", "legacy_and_16bit_profile_pruning": "pass"}

    def test_11_mapped_auxiliary_lifetime_and_cancellation(self):
        src = np.full((256, 384, 3), .2, np.float32)
        def processor(tile, bounds, shape):
            return tile*1.1, tile*.1, np.full(tile.shape[:2], .25, np.float32)
        with patch.object(e, "_AUX_RAM_ELEMENTS", 1000):
            master, delta, occlusion = e.tiled_apply(src, processor, tile_size=256)
            self.assertIsInstance(delta, np.memmap)
            self.assertIsInstance(occlusion, np.memmap)
            tensor = torch.from_numpy(delta)[None]
            occ_tensor = torch.from_numpy(occlusion)[None].expand(-1, -1, -1, 3)
            mapped_error = max(float(np.max(np.abs(master-.22))), float((tensor-.02).abs().max()),
                               float((occ_tensor-.25).abs().max()))
            self.assertLess(mapped_error, 1e-7)
            delta = occlusion = None
            gc.collect()
            self.assertEqual(len(list((WORK/"temp"/"comfdex_glow_work").glob("aux-*.bin"))), 2)
            # Tensor owns the mapped numpy storage; data survive local array GC.
            self.assertAlmostEqual(float(tensor[0, 100, 100, 0]), .02, places=7)
            tensor = occ_tensor = None
            gc.collect()
            self.assertEqual(len(list((WORK/"temp"/"comfdex_glow_work").glob("aux-*.bin"))), 0)
            with patch.object(e, "check_interrupted", side_effect=RuntimeError("cancelled")):
                with self.assertRaisesRegex(RuntimeError, "cancelled"):
                    e.tiled_apply(src, processor, tile_size=256)
            gc.collect()
            self.assertEqual(len(list((WORK/"temp"/"comfdex_glow_work").glob("aux-*.bin"))), 0)
        METRICS["mapped_auxiliary"] = {"max_abs_error": mapped_error, "tensor_lifetime": "pass", "cancel_cleanup": "pass"}

    def test_12_real_prompt_server_import_and_contract(self):
        code = r'''
import sys, asyncio, json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import folder_paths
from comfy.cli_args import args
root=Path(sys.argv[2]); root.mkdir()
folder_paths.user_directory=str(root)
args.front_end_root=sys.argv[1]
from app.assets.manager import NoAssets
from server import PromptServer
loop=asyncio.new_event_loop()
ps=PromptServer(loop,NoAssets(args))
import custom_nodes.comfdex_workflows as package
names=['ComfdexLoadImage16','ComfdexSaveImage16','ComfdexFloatDownscale','ComfdexGlowPrepare','ComfdexCinematicGlow','ComfdexGlowAIBlend','ComfdexRelight']
for name in names:
 cls=package.NODE_CLASS_MAPPINGS[name]
 if hasattr(cls,'define_schema'): cls.define_schema().validate()
 cls.INPUT_TYPES()
routes=sorted(r.path for r in ps.routes if r.path.startswith('/comfdex/glow/'))
assert routes==['/comfdex/glow/node/{node_id}','/comfdex/glow/passes/{cache_key}/{pass_name}'], routes
loop.run_until_complete(ps.app.cleanup()); loop.close()
print(json.dumps({'real_PromptServer_import':'pass','node_schemas':len(names),'routes':routes}))
'''
        completed = subprocess.run([sys.executable, "-c", code, str(COMFY), str(WORK/"real-server")],
                                   check=True, capture_output=True, text=True)
        METRICS["comfy_import"] = json.loads(completed.stdout.splitlines()[-1])
        image = torch.full((1, 40, 60, 3), .2)
        depth = torch.zeros_like(image)
        normal = torch.zeros_like(image); normal[..., :2] = .5; normal[..., 2] = 1
        ctx, _ = n.prepare_context(image, depth_map=depth, normal_map=normal)
        meta = n.pass_payload(ctx, "meta.json")
        contract = api_contract()
        self.assertEqual(set(meta), set(contract["http"]["meta_schema"]["required"]))
        n._emit(ctx, "contract-test", False)
        payload = EVENTS[-1][1]
        self.assertEqual(set(payload), set(contract["event"]["payload_schema"]["required"]))
        self.assertEqual(set(payload["meta"]), set(contract["event"]["payload_schema"]["properties"]["meta"]["required"]))
        self.assertEqual(meta["config_schema"], contract["glow_config_schema"])
        self.assertEqual(set(e.DEFAULT_CONFIG), set(e.CONFIG_SCHEMA["properties"]))
        METRICS["api_contract"] = "pass"


    def test_13_scene_transport(self):
        h,w = 240,400
        rgb = np.full((h,w,3),.15,np.float32)
        rgb[104:136,72:104]=.97
        ctx = context(rgb,np.full((h,w),.3,np.float32))
        ctx.normal[:] = [-1,0,0]
        ctx.meta["lights"] = e.scene_sources(rgb,ctx.depth)
        self.assertEqual(len(ctx.meta["lights"]),1)
        cfg = e.parse_config(json.dumps(dict(e.SCENE_CONFIG,spatial_depth=1,source_mode="lamps")))
        def read():
            return e.scene_transport(ctx,cfg,e.work_device())[0,:,120,224].cpu().numpy()
        open_path=read()
        self.assertGreater(open_path[0],.05)
        self.assertGreater(open_path[3],.001)
        ctx.depth[:,153:171]=.77
        shadow=read()
        self.assertLess(shadow[0],open_path[0]*.1)
        self.assertLess(shadow[3],open_path[3]*.1)
        ctx.depth[:,153:171]=.3
        ctx.normal[:]=[1,0,0]
        back=read()
        self.assertLess(back[0],open_path[0]*.1)
        self.assertAlmostEqual(back[3],open_path[3],places=6)
        self.assertFalse(list(e.active_lights(ctx,dict(cfg,pins=[[.22,.46,-1]]))))
        for bad in (dict(volume=2),dict(pins=[[2,1,1]]),dict(surface=True)):
            with self.assertRaises(ValueError):
                e.parse_config(json.dumps(dict(cfg,**bad)))
        self.assertTrue(np.array_equal(e.cinematic_glow(rgb,ctx,dict(cfg,exposure=0))[0][0].numpy(),rgb))
        self.assertFalse(torch.equal(e.cinematic_glow(rgb,ctx,dict(cfg,dispersion=0))[0],
                                     e.cinematic_glow(rgb,ctx,dict(cfg,dispersion=1))[0]))


    def test_14_highlights_are_independent_of_lamp_detection(self):
        rgb=np.full((144,256,3),.13,np.float32)
        rgb[42:92,65:99]=.84
        ctx=context(rgb,np.full(rgb.shape[:2],.23,np.float32))
        ctx.depth[:,103:118]=.88
        cfg=e.parse_config(json.dumps(e.SCENE_CONFIG))
        self.assertEqual(cfg["source_mode"],"highlights")
        def render(**kwargs):
            return e.cinematic_glow(rgb,ctx,dict(cfg,**kwargs))[0]
        ctx.meta["lights"]=[]
        full=render()
        ctx.meta["lights"]=e.scene_sources(rgb,ctx.depth)
        self.assertTrue(ctx.meta["lights"])
        self.assertTrue(torch.equal(render(pins=[[.33,.45,-1]]),full))
        self.assertTrue(torch.equal(render(exposure=0),torch.from_numpy(rgb)[None]))
        self.assertGreater(float((full-render(threshold=.98)).abs().mean()),1e-4)
        self.assertFalse(torch.equal(full,render(source_mode="lamps")))
        self.assertGreater(float((render(spatial_depth=0)-full)[0,:,103:118].mean()),1e-4)
        with self.assertRaises(ValueError):
            e.parse_config(json.dumps(dict(cfg,source_mode="auto")))


    def test_15_lens_defocus_and_magnification(self):
        cfg = dict(e.SCENE_CONFIG,dispersion=1.)
        rgb=torch.zeros((1,3,129,129))
        rgb[:,:,64,64]=1.
        def spread(z, model):
            data=e._axial_psf(rgb,torch.full_like(rgb[:,:1],z),dict(cfg,lens_model=model),2048)
            energy=data[0,:3].sum((1,2))
            self.assertLess(float((energy-1).abs().max()),2.e-6)
            return 1-data[0,:3,64,64]
        near=spread(.78,"photo")
        far=spread(.22,"photo")
        self.assertGreater(min(near[0],near[2]),near[1])
        self.assertGreater(far[1],max(far[0],far[2]))
        self.assertLess(float(spread(.5,"cine").sum()),float(spread(.5,"photo").sum()))
        uv=e._uv(129,129,torch.device("cpu"))
        ramp=uv[:,:1].expand(-1,3,-1,-1)
        def sample(model):
            v=e._radial_psf(ramp,uv,(129,129),dict(cfg,lens_model=model))
            self.assertGreater(float(v[0,:,64,64].std()),.008)
            self.assertGreater(float(v[0,:,64,120].std()),float(v[0,:,64,88].std()))
            return float(v[0,:,64,120].std())
        self.assertGreater(sample("cine"),.02)
        self.assertLess(sample("photo"),sample("vintage"))
        with self.assertRaises(ValueError):
            e.parse_config(json.dumps(dict(cfg,lens_model="unknown")))

    def test_spectral_separation(self):
        # Backlit window on a mid-gray wall with a bright vertical gradient.
        rgb=np.broadcast_to(np.linspace(.38,.64,256,dtype=np.float32)[:,None,None],(256,256,3)).copy()
        rgb[92:164,115:145]=1
        rgb[126:130,115:145]=.52
        ctx=context(rgb)
        for model in e.LENS_MODELS:
            scores=[]
            for amount in (0,.3,.48,.75,1):
                cfg=dict(e.SCENE_CONFIG,lens_model=model,dispersion=amount)
                result=e.cinematic_glow(rgb,ctx,cfg,device="cpu")[0][0].numpy()
                code=np.rint(result*65535).astype(np.int32)
                fringe=(code[...,0]-code[...,2])/257
                self.assertTrue((code[109,130]>=65534).all())
                scores.append(round(float(np.abs(fringe).sum()),2))
                if amount>=.48:
                    threshold = 30 if amount == 1 else 15
                    self.assertGreater(fringe.max(),threshold)
                    self.assertLess(fringe.min(),-threshold)
                    self.assertGreater((np.abs(fringe)>threshold).sum(),60)
            print("RGB16",model,scores)
            self.assertEqual(scores[0],0)
            self.assertTrue(all(a<b for a,b in zip(scores,scores[1:])))

    def test_16_low_key_and_no_halation(self):
        rgb=torch.tensor([0.,.00005,.0005,.002,.01]).view(1,1,1,5).repeat(1,3,1,1)
        self.assertTrue(torch.equal(e.scene_emit(rgb,0),rgb))
        self.assertTrue(torch.equal(e.scene_emit(rgb,.04),torch.zeros_like(rgb)))
        low=e.scene_emit(rgb,.0005)
        self.assertEqual(float(low[0,0,0,1]),0)
        self.assertGreater(float(low[0,0,0,3]),.001)
        self.assertEqual(e.parse_config(json.dumps(dict(e.SCENE_CONFIG,halation=1)))["halation"],0)
        cfg=dict(e.SCENE_CONFIG,dispersion=0,halation=1)
        image=np.zeros((96,192,3),np.float32)
        image[25:64,42:55]=1.
        result=e.cinematic_glow(image,context(image),cfg)[0]
        self.assertTrue(torch.equal(result[...,0],result[...,2]))

    def test_17_shadow_strength_and_scene_scale(self):
        image=np.full((192,384,3),.12,np.float32)
        image[74:114,122:160]=1.
        depth=np.full(image.shape[:2],.32,np.float32)
        depth[:,164:171]=.8
        ctx=context(image,depth)
        ctx.meta["lights"]=[]
        def fields(strength,radius=190):
            cfg=dict(e.SCENE_CONFIG,radius=radius,spatial_depth=strength)
            r=e.SceneRenderer(image,ctx,cfg,torch.device("cpu"))
            r.prepare(None)
            return r
        off=fields(0)
        mid=fields(.35)
        full=fields(1)
        self.assertTrue(torch.equal(full.scene,fields(1,500).scene))
        # Equal depth on both sides of the blocker. A receiver-only depth
        # comparison would miss the cast shadow beyond the foreground strip.
        self.assertGreater(float(full.scene[0,6,94,178]),.7)
        def light(r):
            return r.render(image,(0,192,0,384),image.shape[:2])[1][90:105,164:171].mean()
        # Existing lens photons cannot be intercepted again after capture.
        # Test direct light, scattering and optical spread independently.
        self.assertTrue(torch.equal(off.lens, full.lens))
        self.assertTrue(torch.equal(mid.lens, full.lens))
        def behind(r, start):
            return float(r.scene[0,start:start+3,90:105,176:181].mean())
        for start in (0,3):
            self.assertGreater(behind(off,start),behind(mid,start))
            self.assertGreater(behind(mid,start),behind(full,start))
        self.assertLess(behind(full,0),behind(off,0)*.3)
        self.assertGreater(behind(full,3),0)
        self.assertLess(light(full),light(mid))
        self.assertLess(light(mid),light(off))
        self.assertGreater(light(full),0)
        for r in (off,full):
            r.cfg.update(surface=0.,volume=0.)
        # The raw PSF is invariant (above), but the photographic shadow
        # response limits broad veiling glare on a dark receiver.
        self.assertGreater(light(full),0)
        self.assertLess(light(full),light(off)*.30)
        self.assertGreater(light(full),light(off)*.025)
        METRICS["scene_occlusion"]=[behind(r,0) for r in (off,mid,full)]
        METRICS["air_occlusion"]=[behind(r,3) for r in (off,mid,full)]

    def test_18_dark_receivers_near_a_window(self):
        rgb=np.full((144,240,3),.085,np.float32)
        rgb[:,124:]=.96
        ctx=context(rgb,np.full(rgb.shape[:2],.22,np.float32))
        cfg=dict(e.SCENE_CONFIG,radius=330,threshold=.28,dispersion=0,
                 exposure=1.3,surface=0.,volume=0.)
        def render(strength):
            return e.cinematic_glow(rgb,ctx,dict(cfg,spatial_depth=strength),device="cpu")[1][0].numpy()
        flat=render(1)
        ctx.depth[20:124,90:116]=.84
        off,mid,full=[render(x) for x in (0,.5,1)]
        patch=np.s_[40:104,96:111]
        self.assertTrue(np.isfinite(full).all())
        self.assertTrue((full>=0).all())
        self.assertLess(full[patch].mean(),flat[patch].mean()*.6)
        self.assertLess(full[patch].mean(),mid[patch].mean())
        self.assertLess(mid[patch].mean(),off[patch].mean())
        self.assertGreater(full[:,150:].mean(),off[:,150:].mean()*.92)
        # No displaced character silhouette in post-lens scatter.
        np.testing.assert_allclose(flat[:,:78],full[:,:78],atol=1.e-6)
        np.testing.assert_allclose(flat[:,130:],full[:,130:],atol=1.e-6)

def api_contract():
    """Export node definitions and event/HTTP schemas."""
    nodes = {}
    for name in ("CinematicLensGlow", "ComfdexLoadImage16", "ComfdexSaveImage16", "ComfdexFloatDownscale", "ComfdexGlowPrepare", "ComfdexCinematicGlow", "ComfdexGlowAIBlend"):
        cls = package.NODE_CLASS_MAPPINGS[name]
        if hasattr(cls, "define_schema"):
            schema = cls.define_schema()
            nodes[name] = {"inputs": [{"name": item.id, "type": item.get_io_type(), **item.as_dict()} for item in schema.inputs],
                "outputs": [{"name": item.id or item.display_name, "label": item.display_name,
                             "type": item.get_io_type()} for item in schema.outputs]}
        else:
            nodes[name] = {"inputs": cls.INPUT_TYPES(), "outputs": [dict(name=name, type=type_) for name, type_ in zip(cls.RETURN_NAMES, cls.RETURN_TYPES)]}
    sha = {"type": "string", "pattern": "^[0-9a-f]{64}$"}
    dimensions = {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 2, "maxItems": 2}
    properties = {"cache_version": {"const": e.CACHE_VERSION}, "cache_key": sha, "source_fingerprint": sha,
        "source_shape": dimensions, "analysis_shape": dimensions,
        "focal":{"type":"array","minItems":2,"maxItems":2,"items":{"type":"number","exclusiveMinimum":0}},
        "lights":{"type":"array","maxItems":8,"items":{"type":"array","minItems":8,"maxItems":8,"items":{"type":"number"}}},
        "scene_version":{"const":2},"scene_schema":{"const":e.SCENE_SCHEMA},"scene_defaults":{"const":e.SCENE_CONFIG},
        **{key: {"type": "integer", "minimum": 1} for key in ("width", "height", "pass_width", "pass_height")},
        "pass_bit_depth": {"const": 16}, "depth_convention": {"const": "log2_inverse_z_3_stops_near_1_far_0"},
        "normal_convention": {"const": "signed_opengl_Y_up_Z_toward_viewer"},
        "warnings": {"type": "array", "items": {"type": "string"}},
        "passes": {"type": "object", "required": ["rgb", "depth", "normal"], "additionalProperties": False,
            "properties": {key: {"type": "string", "pattern": "^/comfdex/glow/passes/[0-9a-f]{64}/"+key+"$"} for key in ("rgb", "depth", "normal")}},
        "rgb_encoding": {"const": "srgb_display_clipped"}, "normal_png_encoding": {"const": "opengl_signed_times_0.5_plus_0.5"},
        "radii_units": {"const": "pixels_at_2048_long_edge"}, "config_schema": {"const": e.CONFIG_SCHEMA},
        "default_config": {"const": e.DEFAULT_CONFIG}, "presets": {"const": e.PRESETS},
        "priority": {"const": {"interactive_json": "preset then JSON; sliders ignored", "panel_sliders": "preset then sliders; JSON ignored"}}}
    meta_schema = {"type": "object", "additionalProperties": False, "required": list(properties), "properties": properties}
    event_meta = {**meta_schema, "required": [*properties, "cache_hit"], "properties": {**properties, "cache_hit": {"type": "boolean"}}}
    event_schema = {"type": "object", "additionalProperties": False,
        "required": ["node", "cache_key", "width", "height", "meta"], "properties": {
            "node": {"type": ["string", "null"]}, "cache_key": sha,
            "width": {"type": "integer", "minimum": 1}, "height": {"type": "integer", "minimum": 1}, "meta": event_meta}}
    return {"version": 1, "nodes": nodes, "glow_config_schema": e.CONFIG_SCHEMA, "default_config": e.DEFAULT_CONFIG,
        "presets": e.PRESETS, "config_priority": properties["priority"]["const"],
        "http": {"node_route": "/comfdex/glow/node/{node_id}", "method": "GET", "route": "/comfdex/glow/passes/{cache_key}/{pass_name}",
            "pass_name": ["rgb", "depth", "normal", "matte", "meta.json"],
            "png": {"rgb": "RGB uint16 sRGB", "normal": "RGB uint16 signed OpenGL encoded 0.5*n+0.5",
                    "depth": "gray uint16 log inverse Z (3 stops), near=1", "matte": "gray uint16 zero compatibility pass",
                    "max_edge": 1600, "gamma_chunks": False, "browser_note": "Use a 16-bit PNG decoder; canvas/image bitmap paths can truncate to 8 bits"},
            "meta_schema": meta_schema, "status_codes": [200, 304, 404]},
        "event": {"name": "comfdex-glow-passes", "payload_schema": event_schema},
        "glow_pass_encoding": "unclipped received scene-linear RGB delta, before filmic shoulder",
        "master_encoding": "CPU float32 BHWC sRGB, input unchanged; 16-bit quantization happens only when saving"}


def benchmark():
    process = psutil.Process()
    peak = [process.memory_info().rss]
    stop = threading.Event()
    def monitor():
        while not stop.wait(.02):
            peak[0] = max(peak[0], process.memory_info().rss)
    thread = threading.Thread(target=monitor, daemon=True); thread.start()
    try:
        h = w = 10000
        rgb = np.empty((h, w, 3), np.float32)
        x = np.arange(w, dtype=np.float32)/w
        # Nonconstant 100MP master: smooth HDR windows, texture and an occluder.
        for y in range(h):
            row = .12+.18*x+.05*(y/h)+.004*np.sin(x*900)
            row += 1.1*np.exp(-((x-.72)/.04)**2-((y/h-.35)/.1)**2)
            rgb[y] = row[:, None]*np.array([1., .96, .88], np.float32)
            if 1500 < y < 8500:
                rgb[y, 4000:5500] *= .17
        shape = e.proxy_shape(h, w, 2)
        low = e.resize_float(rgb, shape)
        depth = np.zeros(shape, np.float32)
        depth[round(shape[0]*.15):round(shape[0]*.85), round(shape[1]*.4):round(shape[1]*.55)] = 1
        ctx = context(low, depth)
        ctx.meta["source_shape"] = [h, w]
        image = torch.from_numpy(rgb)[None]
        sample_before = e.fingerprint(image, {})
        if torch.cuda.is_available():
            torch.cuda.empty_cache(); torch.cuda.reset_peak_memory_stats(); torch.cuda.synchronize()
        baseline = process.memory_info().rss
        stats = {}
        last = [-1]
        def progress(fraction, phase):
            step = int(fraction*10)
            if step != last[0]:
                print(f"BENCHMARK {fraction:.0%} {phase}", flush=True); last[0] = step
        start = time.perf_counter()
        output, delta, occ = e.cinematic_glow(image, ctx, tile_size=1024, progress=progress, diagnostics=stats)
        if torch.cuda.is_available(): torch.cuda.synchronize()
        elapsed = time.perf_counter()-start
        peak[0] = max(peak[0], process.memory_info().rss)
        assert tuple(output.shape) == (1, h, w, 3)
        assert sample_before == e.fingerprint(image, {}), "input was mutated"
        finite = True
        for y in range(0, h, 256):
            finite &= bool(torch.isfinite(output[:, y:y+256]).all())
        assert finite
        # Overlap disagreement compares the same pixels from independent tiles.
        assert stats["max_overlap_disagreement"] < 1e-6, stats
        seam_adjacent = 0.
        for border in e._tile_starts(w, 1024, 128)[1:]:
            seam_adjacent = max(seam_adjacent, float((output[0, :, border]-output[0, :, border-1]).abs().max()),
                                float((output[0, border]-output[0, border-1]).abs().max()))
        metrics = {"shape": [h, w], "wall_seconds": elapsed,
            "cpu_rss_baseline_bytes": baseline, "peak_cpu_rss_bytes": peak[0],
            "peak_cuda_allocated_bytes": torch.cuda.max_memory_allocated() if torch.cuda.is_available() else 0,
            "peak_cuda_reserved_bytes": torch.cuda.max_memory_reserved() if torch.cuda.is_available() else 0,
            "gpu": torch.cuda.get_device_name() if torch.cuda.is_available() else "CPU",
            "tile_size": 1024, "overlap": 128, "tiles": stats["tiles"],
            "max_seam_error": stats["max_overlap_disagreement"],
            "gpu_tiled_guided_filter": stats["gpu_tiled_guided_filter"],
            "auxiliary_storage": stats["auxiliary_storage"],
            "max_adjacent_difference_at_grid_including_scene_edges": seam_adjacent,
            "input_unchanged": True, "all_finite": finite,
            "fullres_output_bytes": output.numel()*4+delta.numel()*4+h*w*4}
        assert metrics["peak_cuda_allocated_bytes"] <= 4*1024**3, metrics
        assert metrics["peak_cpu_rss_bytes"] <= 5*1024**3, metrics
        return metrics
    finally:
        stop.set(); thread.join()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", action="store_true")
    parser.add_argument("--benchmark-only", action="store_true")
    parser.add_argument("--report", type=Path)
    parser.add_argument("--contract", type=Path)
    args = parser.parse_args()
    ok = False
    try:
        if args.benchmark_only:
            METRICS["100mp"] = benchmark()
            ok = True
        else:
            suite_start = time.perf_counter()
            result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(BackendTests))
            METRICS["unit_tests"] = {"passed": result.testsRun-len(result.failures)-len(result.errors),
                "failed": len(result.failures), "errors": len(result.errors), "wall_seconds": time.perf_counter()-suite_start}
            ok = result.wasSuccessful()
            if args.benchmark and ok:
                report = WORK/"benchmark.json"
                subprocess.run([sys.executable, str(Path(__file__).resolve()), "--benchmark-only", "--report", str(report)], check=True)
                METRICS.update(json.loads(report.read_text()))
        print("METRICS "+json.dumps(METRICS, sort_keys=True), flush=True)
        if args.report:
            args.report.write_text(json.dumps(METRICS, indent=2), encoding="utf-8")
        if args.contract:
            args.contract.write_text(json.dumps(api_contract(), indent=2, ensure_ascii=False), encoding="utf-8")
        return 0 if ok else 1
    finally:
        n._CACHE = None
        gc.collect()
        shutil.rmtree(WORK)


if __name__ == "__main__":
    raise SystemExit(main())
