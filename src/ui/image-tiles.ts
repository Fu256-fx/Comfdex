// The drawing buffer is viewport-sized. Only a reusable staging canvas needs
// to fit a single tile. Keep one texel of overlap for bilinear edge samples.
export type GL = WebGLRenderingContext | WebGL2RenderingContext;
export type PhotoTile = { texture: WebGLTexture; x:number; y:number; w:number; h:number;
  origin:number[]; extent:number[] };
export function uploadPhoto(gl:GL, photo:HTMLImageElement | ImageData): PhotoTile[] {
  const width = "naturalWidth" in photo ? photo.naturalWidth : photo.width;
  const height = "naturalHeight" in photo ? photo.naturalHeight : photo.height;
  const edge = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE)) - 2;
  if(edge < 1) throw Error("显卡纹理不可用。");
  const tiles:PhotoTile[]=[];
  const staging=document.createElement("canvas");
  const ctx=staging.getContext("2d");
  const webgl2="texStorage2D" in gl;
  try {
    for(let y=0;y<height;y+=edge) for(let x=0;x<width;x+=edge){
      const w=Math.min(width-x,edge),h=Math.min(height-y,edge);
      const left=Math.max(0,x-1),top=Math.max(0,y-1);
      const tw=Math.min(width,x+w+1)-left, th=Math.min(height,y+h+1)-top;
      const texture=gl.createTexture();
      if(!texture)throw Error("无法创建图像纹理。");
      tiles.push({texture,x,y,w,h,origin:[left/width,top/height],extent:[tw/width,th/height]});
      gl.bindTexture(gl.TEXTURE_2D,texture);
      let source:TexImageSource=photo;
      if(tw!==width || th!==height){
        if(!ctx)throw Error("无法读取图块。");
        staging.width=tw;staging.height=th;
        if("naturalWidth" in photo)ctx.drawImage(photo,left,top,tw,th,0,0,tw,th);
        else ctx.putImageData(photo,-left,-top,left,top,tw,th);
        source=staging;
      }
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,source);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
      if(webgl2)gl.generateMipmap(gl.TEXTURE_2D);
      if(gl.getError()!==gl.NO_ERROR)throw Error("显存不足，无法上传原图。");
    }
    return tiles;
  }catch(error){
    for(const t of tiles)gl.deleteTexture(t.texture);
    throw error;
  }finally{staging.width=staging.height=1;}
}

// Set both filters. A tiny derivative error at 1:1 can select MIN instead of MAG.
const filters=new WeakMap<WebGLTexture,number>();
export function configureTileFilter(gl:GL,tiles:PhotoTile[],scale:number){
  const mag=scale>=.999?gl.NEAREST:gl.LINEAR;
  const min=scale<.5 && "texStorage2D" in gl ? gl.LINEAR_MIPMAP_LINEAR : mag;
  for(const {texture} of tiles){
    if(filters.get(texture)===min) continue;
    gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,min);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,mag);
    filters.set(texture,min);
  }
}
export function pixelOrigin(x:number,scale:number){
  return Math.abs(scale-1)<1e-3 ? Math.round(x):x;
}
