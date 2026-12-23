// Opt-in long run. Uses real timers and in-process substitutes for image APIs and Photoshop.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "临时");
await mkdir(dir, { recursive: true });
const outfile = path.join(dir, "cloud-soak.cjs");
await build({
  entryPoints: [path.join(here, "../src/host/cloud-jobs.ts")],
  platform: "node", bundle: true, outfile, nodePaths: [path.join(here, "node_modules")],
});
const { CloudJobs } = createRequire(import.meta.url)(outfile);
const start = Date.now();
let submitted = 0, polled = 0, recovering = false, reads = 0, writes = 0;
const samples = [];
const makeBytes = n => {
  // Synthetic payload, no image decoder or GPU involved.
  const bytes = new Uint8Array(2 * 1024 * 1024);
  bytes.set([137,80,78,71,13,10,26,10]);
  new DataView(bytes.buffer).setUint32(8,n);
  return bytes;
};
const readNumber = bytes => new DataView(bytes.buffer,bytes.byteOffset).getUint32(8);
const success = n => ({id:String(n),status:"succeeded",results:[{url:"https://test.invalid/"+n}]});
const adapter = {
  baseUrl:"https://test.invalid",
  async startImage({prompt}) {
    submitted++;
    return prompt === "0" ? {id:"slow-remote",status:"running"} : success(Number(prompt));
  },
  async imageStatus(id) {
    assert.equal(id,"slow-remote");
    polled++;
    return recovering ? success(0) : {id,status:"running"};
  },
};
const pool = new CloudJobs({}, {
  async write(bytes,name) { return {name,n:readNumber(bytes)}; },
  async readFile(file) { reads++; return makeBytes(file.n); },
},async () => adapter,{
  async write(bytes) {
    writes++;
    return {layerId:readNumber(bytes),documentId:1,bounds:{x:0,y:0,width:1,height:1}};
  },
},4,async url => new Response(makeBytes(Number(new URL(url).pathname.slice(1)))));
const add = n => pool.start({requestId:"soak-"+n,serviceId:"stub",modelId:"test",prompt:String(n),aspectRatio:"1:1",imageSize:"1K"});
const slow = add(0);
const slowStatus = () => pool.list().find(j => j.id === slow.id);
const log = async () => {
  global.gc?.();
  const {heapUsed,arrayBuffers,rss} = process.memoryUsage();
  const sample = {seconds:Math.round((Date.now()-start)/1000),submitted,polled,reads,writes,
    status:slowStatus()?.status,entries:pool.list().length,heapUsed,arrayBuffers,rss};
  samples.push(sample);
  console.log(JSON.stringify(sample));
  await writeFile(path.join(dir,"cloud-soak.json"),JSON.stringify(samples,null,2));
};
let n = 0;
while (slowStatus()?.status === "running" || slowStatus()?.status === "validating") {
  assert.ok(Date.now()-start < 47*60*1000);
  const group = Array.from({length:4}, () => add(++n));
  await sleep(50);
  const oldest = group[0].id;
  const receipt = await pool.writeSelection(oldest,"write-"+n,"soak");
  assert.equal(receipt.layerId,n-3);
  await pool.writeSelection(oldest,"write-"+n,"soak");
  assert.equal(writes,n/4);
  assert.ok(pool.list().length <= 21);
  if (samples.length === 0 || Date.now()-start >= samples.length * 60000) await log();
  await sleep(9950);
}
assert.equal(slowStatus()?.status,"write-pending");
assert.equal(slowStatus().errorCode,"GRS_WAIT");
assert.equal(slowStatus().promptId,"slow-remote");
await log();
recovering = true;
await pool.retry(slow.id);
for (let i=0; i<100 && slowStatus()?.status!=="completed"; i++) await sleep(100);
assert.equal(slowStatus()?.status,"completed");
assert.equal(submitted,n+1);
assert.equal(readNumber((await pool.image(slow.id)).bytes),0);
await log();
console.log("Cloud queue soak passed.");
