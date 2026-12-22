// Only actual return-layer borders inside the canvas are compositing seams.
// A selection/overlap crop must not invent a border inside a larger return.
function deepEdgeSides(target, analysis, width, height) {
  const none={left:false,top:false,right:false,bottom:false};
  if(!target||!analysis||![width,height,...['left','top','right','bottom'].flatMap(k=>[target[k],analysis[k]])].every(Number.isFinite))return none;
  const close=(a,b)=>Math.abs(a-b)<=1e-6;
  return {
    left:target.left>0&&close(target.left,analysis.left),
    top:target.top>0&&close(target.top,analysis.top),
    right:target.right<width&&close(target.right,analysis.right),
    bottom:target.bottom<height&&close(target.bottom,analysis.bottom)
  };
}
module.exports={deepEdgeSides};
