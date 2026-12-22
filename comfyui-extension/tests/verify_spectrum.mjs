// RGB8 framebuffer readbacks from the shipped JS renderer on Chromium ANGLE.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const pixels=readFileSync(0), stride=256*256*3;
assert.equal(pixels.length,15*stride);
let offset=0;
for(const lens of ["photo","cine","vintage"]){
  const scores=[];
  for(const amount of [0,.3,.48,.75,1]){
    const rgb=pixels.subarray(offset,offset+stride);
    offset+=stride;
    let sum=0,warm=0,cool=0;
    for(let i=0;i<rgb.length;i+=3){
      const difference=rgb[i]-rgb[i+2];
      warm=Math.max(warm,difference);cool=Math.max(cool,-difference);sum+=Math.abs(difference);
    }
    const centre=(109*256+130)*3;
    assert.ok(rgb.subarray(centre,centre+3).every(v=>v===255));
    if(amount===0)assert.equal(sum,0);
    else {
      assert.ok(Math.min(warm,cool)>=(amount===1?30:amount>=.48?15:4),lens+" weak fringe "+amount);
      assert.ok(sum>scores.at(-1),lens+" non-monotonic spread "+amount);
    }
    scores.push(sum);
  }
  console.log("WebGL",lens,scores);
}
