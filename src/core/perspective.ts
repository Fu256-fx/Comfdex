import type { Bounds } from "../types";
import type { XY } from "./retouch";
import type { RgbaImage } from "./image-result";
import { AppError } from "./errors";

export interface Perspective { source:Bounds; corners:XY[]; layerId?:number; name?:string }

export function perspectiveBounds(canvas:Pick<Bounds,"width"|"height">, args:Perspective) {
  const s=args.source, p=args.corners;
  if(s.x<0 || s.y<0 || s.width<1 || s.height<1 || s.x+s.width>canvas.width || s.y+s.height>canvas.height)
    throw new AppError("PS_BOUNDS","透视取样矩形超出画布。");
  if(!Array.isArray(p) || p.length!==4)
    throw new AppError("PS_BOUNDS","透视变形需要 4 个目标角点。");
  for(let i=0;i<4;i++){
    const a=p[i],b=p[(i+1)%4],c=p[(i+2)%4];
    if(a.x<0||a.y<0||a.x>canvas.width||a.y>canvas.height||
       (b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x)<=0)
      throw new AppError("PS_BOUNDS","四角须在画布内，按左上、右上、右下、左下顺序构成凸四边形。");
  }
  const xs=p.map(pt=>pt.x), ys=p.map(pt=>pt.y);
  const x=Math.floor(Math.min(...xs)), y=Math.floor(Math.min(...ys));
  const width=Math.ceil(Math.max(...xs))-x, height=Math.ceil(Math.max(...ys))-y;
  if(width<1||height<1)
    throw new AppError("PS_BOUNDS","透视目标区域为空。");
  if(Math.max(s.width*s.height,width*height)>4194304)
    throw new AppError("PS_BOUNDS","透视源或目标局部超过 419 万像素，请缩小范围。");
  return {x,y,width,height};
}

// Invert the projective map from the unit square to the destination quad.
// Interpolate premultiplied channels so transparent source edges leave no dark fringe.
export function projectPatch(image:RgbaImage, args:Perspective, area:Bounds):RgbaImage {
  const [a,b,c,d]=args.corners;
  const x1=b.x-c.x,x2=d.x-c.x,x3=a.x-b.x+c.x-d.x;
  const y1=b.y-c.y,y2=d.y-c.y,y3=a.y-b.y+c.y-d.y;
  const det=x1*y2-x2*y1;
  if(!Number.isFinite(det) || Math.abs(det)<1e-9)
    throw new AppError("PS_BOUNDS","四角退化，无法建立透视映射。");
  const g=(x3*y2-x2*y3)/det,h=(x1*y3-x3*y1)/det;
  const A=b.x-a.x+g*b.x,B=d.x-a.x+h*d.x,D=b.y-a.y+g*b.y,E=d.y-a.y+h*d.y;
  const {width:w,height:t}=image;
  const src=image.pixels16??image.pixels;
  const max=image.pixels16?65535:255;
  const clamp=(v:number)=>Math.min(max,Math.max(0,Math.round(v)));
  if(w!==args.source.width||t!==args.source.height||src.length!==w*t*4)
    throw new AppError("PS_PIXELS","透视取样尺寸不匹配。");
  const {width,height}=area;
  const out=image.pixels16?new Uint16Array(width*height*4):new Uint8Array(width*height*4);
  let visible=false;
  for(let j=0;j<height;j++)for(let i=0;i<width;i++){
    const x=area.x+i+.5,y=area.y+j+.5;
    const px=A-x*g,py=B-x*h,qx=D-y*g,qy=E-y*h;
    const div=px*qy-py*qx;
    if(!div)continue;
    const u=((x-a.x)*qy-(y-a.y)*py)/div, v=((y-a.y)*px-(x-a.x)*qx)/div;
    if(u<0||u>=1||v<0||v>=1)continue;
    const sx=Math.max(0,Math.min(w-1,u*w-.5)),sy=Math.max(0,Math.min(t-1,v*t-.5));
    const l=Math.floor(sx),top=Math.floor(sy),tx=sx-l,ty=sy-top;
    let alpha=0,r=0,green=0,blue=0;
    for(let n=0;n<4;n++){
      const ix=n%2,iy=n>>1;
      const k=(Math.min(t-1,top+iy)*w+Math.min(w-1,l+ix))*4;
      const weight=(ix?tx:1-tx)*(iy?ty:1-ty)*src[k+3];
      alpha+=weight;r+=weight*src[k];green+=weight*src[k+1];blue+=weight*src[k+2];
    }
    if(alpha<.5)continue;
    const at=4*(j*width+i);
    out[at]=clamp(r/alpha);out[at+1]=clamp(green/alpha);out[at+2]=clamp(blue/alpha);
    out[at+3]=clamp(alpha);visible=true;
  }
  if(!visible)throw new AppError("PS_PIXELS","透视结果为空，未创建图层。");
  return {width,height,pixels:out instanceof Uint8Array?out:Uint8Array.from(out,v=>Math.round(v/257)),
    ...(out instanceof Uint16Array && {pixels16:out})};
}
