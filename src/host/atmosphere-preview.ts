import type {ComfyClient} from "../services/comfy-client";
import type {CapturedInput} from "../types";
import {prepareGlowPreview} from "./glow-preview";

// Same model, loader, and analysis budget as the final graph: a content-keyed
// ComfdexGlowPrepare hit reuses the geometry even across prompt IDs.
export async function prepareAtmosphere(client:ComfyClient,capture:CapturedInput,analysisMp=2){
  const {depth,cacheKey,warnings}=await prepareGlowPreview(client,capture.image,capture.bitDepth,
    {analysisMp,maxEdge:3072,depthOnly:true});
  if(warnings.length)throw Error(warnings.join(" · "));
  return {depth,cacheKey};
}
export function atmosphereAux(client:ComfyClient,name:string){
  if(typeof name!=="string"||!/^([^\\/]+)\.(png|jpg|jpeg|webp|tiff?)$/i.test(name))
    throw Error("请选择 ComfyUI/input 中的辅助图。");
  return client.inputImage(name);
}
