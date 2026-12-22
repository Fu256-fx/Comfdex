"""Compare the same frame and light with and without projected Gaussian geometry."""
import json, sys
from pathlib import Path
import torch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import relight_node as r

@torch.inference_mode()
def check():
    torch.set_num_threads(4)
    h,w=72,128
    y,x=torch.meshgrid(torch.arange(h),torch.arange(w),indexing="ij")
    t=x.float()-63.5
    def rgb(q):
        return q[None,:,:,None].repeat(1,1,1,3)
    color=rgb(.31+.17*torch.sigmoid(t/3.2))
    depth=rgb(torch.where(t<0,.82,.28))
    points=torch.stack([(x-w/2)/w,(y-h/2)/w,torch.ones_like(t)],-1)[None]*(1.5-depth)
    k=torch.tensor([[[1.,0,.5],[0,w/h,.5],[0,0,1.]]])
    # A defocused edge with an erroneous band of side-facing normals.
    normals=torch.zeros_like(color)
    normals[...,2]=1
    normals[:,:,62:66]=torch.tensor([.99,0.,.141067])
    normals=normals*.5+.5
    n,d,c=r._splat_geometry(color,normals,depth,points,k)
    assert c[:,:,61:67].mean()<c[:,:,88:].mean() and torch.isfinite(n).all()
    frame=torch.nn.functional.interpolate(color.permute(0,3,1,2),size=(227,397),mode="bilinear",align_corners=False).permute(0,2,3,1)
    frame=torch.cat((frame,torch.full_like(frame[...,:1],.7)),dim=-1)
    def apply(mode,light=None,tile=128):
        conf=c if mode=="splat" else None
        cfg=json.dumps(dict(lights=[light] if light else [],ambientIntensity=.32 if light else 1,shadowStrength=.85))
        return r._relight(frame,n if mode=="splat" else normals,d if mode=="splat" else depth,cfg,tile_size=tile,confidence=conf)
    assert torch.equal(frame,apply("splat"))
    for az in (0,80):
        light=dict(type="directional",azimuth=az,elevation=0,intensity=1.2)
        a,b=apply("legacy",light),apply("splat",light)
        assert torch.equal(b[...,3],frame[...,3]) and torch.isfinite(b).all()
        assert (b-apply("splat",light,512)).abs().max()<2.e-6
        def stats(img):
            v=img[0,:,150:248,0].mean(0)
            return [float(k) for k in ((torch.minimum(v[0],v[-1])-v.min()).relu(),(v.max()-torch.maximum(v[0],v[-1])).relu(),v.diff().abs().max())]
        before,after=stats(a),stats(b)
        print("azimuth",az,"dip,overshoot,max_step",before,after)
        assert after[2]<before[2] and after[int(az>0)]<before[int(az>0)]
    light=dict(type="point",x=.2,y=.46,z=1.1,intensity=1.2)
    assert torch.isfinite(apply("splat",light)).all()
if __name__=="__main__":
    check()
