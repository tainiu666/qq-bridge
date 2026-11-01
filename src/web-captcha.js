// 滑块验证码自动过（字节系 verifycenter / 抖音「验证码中间页」）。
//
// 实测结论（2026-10-30 多轮真机抓包 + 离线度量）：
//   1) 抖音搜索页会被重定向到 title「验证码中间页」，里面塞一个跨域 OOPIF：
//      https://rmc.bytedance.com/verifycenter/captcha/v2?…&subtype=slide
//   2) iframe 内 DOM：
//        #captcha_verify_image      .captcha-verify-image        552x344 背景（显示 340x212）
//        #captcha-verify_img_slide  .captcha-verify-image-slide  110x110 拼图块（显示 68x68，带 alpha）
//        .captcha-slider-btn                                     滑块按钮（显示 64x40）
//        .vc-captcha-refresh                                     刷新
//        .verify-image .dragger-item                             拼图块的 translateX
//   3) 背景上有**两个**形状一样的洞：真洞里的画面 = 拼图块内容被压暗，假洞颜色更暗但画面
//      跟拼图块无关（专门钓「找最暗」的算法）。所以判据必须是**内容相关**，不是暗度：
//      边缘加权的 Pearson 相关（亮度不变），真洞能到 0.75+，假洞只有 0.2。
//      暗度只用来过滤「根本不是洞」的位置（比如天空里恰好相关也有 0.70，但那里不暗）。
//   4) 判定在服务器：POST https://verify.zijieapi.com/captcha/verify
//      成功 {"code":200,...}；失败 {"code":500,"data":{"msg":"VerifyErr"}}。
//      所以答案对不对、轨迹像不像人，都能直接从接口响应看出来 —— 用它当反馈闭环。
//   5) 拖动必须走 CDP Input.dispatchMouseEvent（isTrusted=true），轨迹要真人化：
//      先慢慢起手、中途加速、到点前减速并微调；垂直方向带抖动。
//
// 给调用方的接口：createCaptchaSolver({ send(sessionId, method, params), evaluate(expr, sessionId?),
//   getTargets(), log, onEvent(cb) -> unsubscribe, pageSessionId }).solve({ tries })

const IFRAME_RE = /rmc\.bytedance\.com|verifycenter|captcha|verify\.zijieapi\.com|verify\.snssdk\.com/i;

// ── 在验证码 iframe 里算缺口（内容相关 NCC + 阴影过滤）──────────────────
const GAP_EXPR = `(function(){
  try{
    var bgImg = document.getElementById('captcha_verify_image') || document.querySelector('img.captcha-verify-image[alt="basicImg"]') || document.querySelector('img.captcha-verify-image');
    var pcImg = document.getElementById('captcha-verify_img_slide') || document.querySelector('img.captcha-verify-image-slide');
    if(!bgImg || !pcImg) return {ok:false, err:'no-image-node'};
    if(!bgImg.complete || !pcImg.complete) return {ok:false, err:'image-pending'};
    var bw = bgImg.naturalWidth|0, bh = bgImg.naturalHeight|0;
    var pw = pcImg.naturalWidth|0, ph = pcImg.naturalHeight|0;
    if(!bw || !bh || !pw || !ph) return {ok:false, err:'image-no-size'};

    var c = document.createElement('canvas'); c.width = bw; c.height = bh;
    var cx = c.getContext('2d', {willReadFrequently:true});
    cx.drawImage(bgImg, 0, 0, bw, bh);
    var bd = cx.getImageData(0, 0, bw, bh).data;
    var c2 = document.createElement('canvas'); c2.width = pw; c2.height = ph;
    var cx2 = c2.getContext('2d', {willReadFrequently:true});
    cx2.drawImage(pcImg, 0, 0, pw, ph);
    var pd = cx2.getImageData(0, 0, pw, ph).data;

    var N = bw*bh;
    var lum = new Float32Array(N);
    for(var i=0;i<N;i++){ var j=i*4; lum[i] = bd[j]*0.299 + bd[j+1]*0.587 + bd[j+2]*0.114; }

    var pl = new Float32Array(pw*ph), al = new Uint8Array(pw*ph);
    for(var q=0;q<pw*ph;q++){
      var j2=q*4;
      pl[q] = pd[j2]*0.299 + pd[j2+1]*0.587 + pd[j2+2]*0.114;
      al[q] = pd[j2+3] > 200 ? 1 : 0;
    }
    var asum = 0; for(var q2=0;q2<pw*ph;q2++) asum += al[q2];
    if(asum < 150) return {ok:false, err:'piece-alpha-empty'};

    // 边缘权重：拼图块梯度越强越可信（平坦区域的相关是巧合）
    var grad = new Float32Array(pw*ph), gmax = 1;
    for(var y=0;y<ph;y++){
      for(var x=0;x<pw;x++){
        var idx=y*pw+x;
        if(!al[idx]) continue;
        var gx = (x>0 && x<pw-1) ? Math.abs(pl[idx+1]-pl[idx-1]) : 0;
        var gy = (y>0 && y<ph-1) ? Math.abs(pl[idx+pw]-pl[idx-pw]) : 0;
        var g = gx+gy;
        grad[idx] = g;
        if(g > gmax) gmax = g;
      }
    }

    // 3 次盒式模糊（半径 25 ≈ sigma 25）算局部背景，用来找「被压暗的块」
    function hblur(src,w,h,r){
      var out=new Float32Array(w*h), div=2*r+1;
      for(var yy=0;yy<h;yy++){
        var base=yy*w, sum=0;
        for(var k=-r;k<=r;k++){ var xx=k<0?0:(k>=w?w-1:k); sum+=src[base+xx]; }
        for(var x3=0;x3<w;x3++){
          out[base+x3]=sum/div;
          var add=x3+r+1, sub=x3-r;
          if(add>=w) add=w-1; if(sub<0) sub=0;
          sum += src[base+add] - src[base+sub];
        }
      }
      return out;
    }
    function vblur(src,w,h,r){
      var out=new Float32Array(w*h), div=2*r+1;
      for(var x4=0;x4<w;x4++){
        var sum2=0;
        for(var k2=-r;k2<=r;k2++){ var yy2=k2<0?0:(k2>=h?h-1:k2); sum2+=src[yy2*w+x4]; }
        for(var y4=0;y4<h;y4++){
          out[y4*w+x4]=sum2/div;
          var add2=y4+r+1, sub2=y4-r;
          if(add2>=h) add2=h-1; if(sub2<0) sub2=0;
          sum2 += src[add2*w+x4] - src[sub2*w+x4];
        }
      }
      return out;
    }
    var bl = lum;
    for(var it=0; it<3; it++){ bl = vblur(hblur(bl, bw, bh, 25), bw, bh, 25); }
    var sh = new Float32Array(N);
    for(var i2=0;i2<N;i2++){
      var d = bl[i2] - lum[i2] - 12;
      sh[i2] = d <= 0 ? 0 : (d > 40 ? 1 : d/40);
    }

    // 掩码点表（x, y, 灰度, 权重）
    function points(stride){
      var pts = [];
      for(var yy=0;yy<ph;yy+=stride){
        for(var xx=0;xx<pw;xx+=stride){
          var k3=yy*pw+xx;
          if(!al[k3]) continue;
          pts.push(xx, yy, pl[k3], 1.0 + 3.0*(grad[k3]/gmax));
        }
      }
      return pts;
    }
    var ptsCoarse = points(3);
    var ptsFine = points(1);
    var nC = ptsCoarse.length/4, nF = ptsFine.length/4;
    if(nC < 40 || nF < 150) return {ok:false, err:'too-few-points'};

    function evalAt(u, v, pts, n){
      var sw=0, sy=0, syy=0, sxy=0, sp=0, spp=0;
      for(var t=0;t<n;t++){
        var o=t*4, px=pts[o], py=pts[o+1], pv=pts[o+2], wv=pts[o+3];
        var bv = lum[(v+py)*bw + (u+px)];
        sw += wv; sy += bv*wv; syy += bv*bv*wv; sxy += bv*pv*wv; sp += pv*wv; spp += pv*pv*wv;
      }
      var varY = syy - sy*sy/sw;
      var varP = spp - sp*sp/sw;
      var ncc = (varY <= 1e-6 || varP <= 1e-6) ? -1 : (sxy - sy*sp/sw)/Math.sqrt(varY*varP);
      var ins=0, cnt=0;
      for(var t2=0;t2<n;t2++){
        var o2=t2*4;
        var sx = u+pts[o2], sy2 = v+pts[o2+1];
        if(sx>=0 && sy2>=0 && sx<bw && sy2<bh){ ins += sh[sy2*bw+sx]; cnt++; }
      }
      return { ncc: ncc, shadow: cnt ? ins/cnt : 0 };
    }

    // 粗扫（步长 3）
    var cands = [];
    for(var v0=0; v0<=bh-ph; v0+=3){
      for(var u0=0; u0<=bw-pw; u0+=3){
        var r0 = evalAt(u0, v0, ptsCoarse, nC);
        if(r0.ncc > 0.45) cands.push({ u:u0, v:v0, ncc:r0.ncc, shadow:r0.shadow });
      }
    }
    if(!cands.length) return {ok:false, err:'no-content-match'};
    cands.sort(function(a,b){ return b.ncc - a.ncc; });
    var picked = [];
    for(var k4=0;k4<cands.length && picked.length<6;k4++){
      var cd = cands[k4], far = true;
      for(var m=0;m<picked.length;m++){
        if(Math.abs(cd.u-picked[m].u) < pw*0.5 && Math.abs(cd.v-picked[m].v) < ph*0.5){ far=false; break; }
      }
      if(far) picked.push(cd);
    }

    // 精修（步长 1，±3）
    var fines = [];
    for(var k5=0;k5<picked.length;k5++){
      var seed = picked[k5], best = null;
      for(var dv=-3; dv<=3; dv++){
        for(var du=-3; du<=3; du++){
          var uu = seed.u+du, vv = seed.v+dv;
          if(uu<0 || vv<0 || uu>bw-pw || vv>bh-ph) continue;
          var rf = evalAt(uu, vv, ptsFine, nF);
          if(!best || rf.ncc > best.ncc) best = { u:uu, v:vv, ncc:rf.ncc, shadow:rf.shadow };
        }
      }
      if(best) fines.push(best);
    }
    if(!fines.length) return {ok:false, err:'refine-failed'};
    fines.sort(function(a,b){ return b.ncc - a.ncc; });
    // 真洞 = 内容像 + 那一块确实被压暗；都不暗就退回纯最高分
    var holes = fines.filter(function(f){ return f.shadow >= 0.12 && f.ncc >= 0.5; });
    var pool = holes.length ? holes : fines;
    var bestF = pool[0];
    var secondF = pool.length > 1 ? pool[1] : (fines.length > 1 ? fines[1] : null);

    var r = bgImg.getBoundingClientRect();
    var text = (document.body ? document.body.innerText : '').replace(/\\s+/g,' ').slice(0,140);
    var pieceBox = document.querySelector('.verify-image .dragger-item');
    var pieceTx = 0, pieceTop = 0;
    if(pieceBox){
      var tf = getComputedStyle(pieceBox).transform;
      if(tf && tf !== 'none'){ var mm = tf.match(/matrix\\(([^)]+)\\)/); if(mm) pieceTx = parseFloat(mm[1].split(',')[4]) || 0; }
      pieceTop = pieceBox.getBoundingClientRect().top;
    }
    var btn = document.querySelector('.captcha-slider-btn') || document.querySelector('.captcha-slider .dragger-item');
    var btnRect = btn ? btn.getBoundingClientRect() : null;

    return {
      ok: true,
      dxN: bestF.u, dyN: bestF.v,
      dxCss: bestF.u * (r.width / bw),
      score: bestF.ncc, shadow: bestF.shadow,
      second: secondF ? secondF.ncc : 0,
      secondDxN: secondF ? secondF.u : -1,
      secondDxCss: secondF ? secondF.u * (r.width / bw) : -1,
      secondShadow: secondF ? secondF.shadow : 0,
      holes: holes.length,
      cands: fines.slice(0,4).map(function(f){ return { dxN:f.u, ncc:+f.ncc.toFixed(3), shadow:+f.shadow.toFixed(3) }; }),
      bgW: bw, bgH: bh, cssW: r.width, cssH: r.height, bgX: r.left, bgY: r.top,
      pieceW: pw, pieceH: ph, pieceTx: pieceTx, pieceTop: pieceTop,
      expectPieceTop: r.top + bestF.v * (r.height / bh),
      btn: btnRect ? { x: btnRect.left, y: btnRect.top, w: btnRect.width, h: btnRect.height } : null,
      text: text
    };
  }catch(e){ return { ok:false, err: 'exception:' + (e && e.message ? e.message : String(e)) }; }
})()`;

// ── 小工具 ───────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rand(min, max) { return min + Math.random() * (max - min); }
function rint(min, max) { return Math.round(rand(min, max)); }

export function createCaptchaSolver(ctx) {
  const send = ctx.send;
  const ev = ctx.evaluate;
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const nap = typeof ctx.sleep === 'function' ? ctx.sleep : sleep;
  const state = { attempts: 0, seen: false, solved: false, note: '', kind: 'slide', calib: 1 };

  async function findFrame() {
    let frames = [];
    try {
      const raw = await ev(`JSON.stringify(Array.from(document.querySelectorAll('iframe')).map(function(f){var r=f.getBoundingClientRect();return {src:String(f.src||''),x:r.left,y:r.top,w:r.width,h:r.height};}))`);
      frames = JSON.parse(String(raw || '[]'));
    } catch {}
    let targets = [];
    try { targets = (await ctx.getTargets()) || []; } catch {}
    const cands = targets
      .filter((t) => t && IFRAME_RE.test(String(t.url)) && t.type !== 'service_worker' && t.type !== 'browser')
      .map((t) => {
        const url = String(t.url);
        let vis = 0;
        for (const f of frames) {
          if (!f || !f.src) continue;
          const a = f.src.slice(0, 70);
          const b = url.slice(0, 70);
          if (a === b || url.indexOf(a) === 0 || f.src.indexOf(b) === 0) {
            if (Number(f.w) > 40 && Number(f.h) > 40) vis = 1;
          }
        }
        return { targetId: t.targetId, url, vis, type: String(t.type || '') };
      });
    cands.sort((a, b) => b.vis - a.vis);
    if (cands.length) return { targetId: cands[0].targetId, url: cands[0].url, vis: cands[0].vis, cands };
    const f = frames.find((x) => IFRAME_RE.test(String(x.src)));
    if (f) return { target: f, url: f.src };
    return null;
  }

  async function frameAlive(sessionId) {
    if (!sessionId) return false;
    try { return (await ev('1', sessionId)) === 1; } catch { return false; }
  }

  async function translateX(sessionId) {
    try {
      const v = await ev(`(function(){var e=document.querySelector('.verify-image .dragger-item');if(!e)return -1;var t=getComputedStyle(e).transform;if(!t||t==='none')return 0;var m=t.match(/matrix\\(([^)]+)\\)/);return m?parseFloat(m[1].split(',')[4])||0:0;})()`, sessionId);
      return Number(v);
    } catch { return -1; }
  }

  // 真人化移动：余弦 ease-in-out（慢起手→加速→到点减速）+ 噪声 + 到点微调
  async function humanDrag(session, ox, oy, tx, ty) {
    const steps = rint(28, 42);
    const pts = [];
    const pre = rand(1, 3);
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      let s = 0.5 - 0.5 * Math.cos(Math.PI * Math.pow(t, 1.08));
      s += (Math.random() - 0.5) * 0.01;
      s = Math.max(0, Math.min(1, s));
      let x = (tx - ox) * s;
      let y = (ty - oy) * s;
      if (i <= 2) x = Math.min(x, pre);
      y += Math.sin(t * Math.PI * 2.6) * rand(0.4, 1.6);
      x += rand(-0.6, 0.6);
      if (i > steps * 0.55 && i < steps - 1 && Math.random() < 0.10) x -= rand(0.8, 2.0);
      pts.push({ x: ox + x, y: oy + y });
    }
    for (let k = 0; k < rint(2, 4); k += 1) {
      pts.push({ x: tx + rand(-1.4, 1.4), y: ty + rand(-1.2, 1.2) });
    }
    pts.push({ x: tx, y: ty });
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      await send(session, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: Math.round(p.x), y: Math.round(p.y),
        button: 'left', buttons: 1, force: rand(0.45, 0.85)
      });
      await nap(i < 3 ? rint(22, 40) : rint(14, 30));
    }
  }

  async function approachAndPress(session, x, y) {
    await send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x + rand(-7, 7)), y: Math.round(y + rand(-6, 6)) });
    await nap(rint(70, 170));
    await send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x + rand(-1.2, 1.2)), y: Math.round(y + rand(-1, 1)) });
    await nap(rint(55, 120));
    await send(session, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(x), y: Math.round(y), button: 'left', buttons: 1, clickCount: 1, force: rand(0.6, 0.95) });
    await nap(rint(45, 95));
    await send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x + rand(0.6, 1.8)), y: Math.round(y + rand(-0.8, 0.8)), button: 'left', buttons: 1 });
    await nap(rint(30, 70));
  }

  async function dragSlider(sessionId, pageSessionId, gap, want) {
    const btn = gap.btn;
    if (!btn) return { ok: false, err: 'no-slider' };
    const startX = btn.x + btn.w * rand(0.4, 0.6);
    const startY = btn.y + btn.h * rand(0.42, 0.58);
    const total = Math.max(4, Math.round(want));

    const runOnce = async (session, ox, oy) => {
      await approachAndPress(session, ox, oy);
      await humanDrag(session, ox, oy, ox + total, oy + rand(-0.6, 0.6));
      await nap(rint(90, 220));
      await send(session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(ox + total), y: Math.round(oy), button: 'left', buttons: 1 });
      await send(session, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(ox + total), y: Math.round(oy), button: 'left', buttons: 0, clickCount: 1, force: 0.5 });
    };

    await runOnce(sessionId, startX, startY);
    await nap(rint(200, 320));
    const moved = await translateX(sessionId);
    if (moved > 2) return { ok: true, where: 'iframe', moved, total };

    const off = gap.frameOffset || { x: 0, y: 0 };
    await runOnce(pageSessionId, startX + off.x, startY + off.y);
    await nap(rint(200, 320));
    const moved2 = await translateX(sessionId);
    return { ok: moved2 > 2, where: 'page', moved: moved2, total };
  }

  // 等服务器判定：优先读 /captcha/verify 的响应体
  async function waitVerdict(sessionId, ms) {
    if (typeof ctx.onEvent !== 'function') return { state: 'nodata' };
    let done = null;
    const wait = new Promise((resolve) => { done = resolve; });
    const un = ctx.onEvent((msg) => {
      if (!msg || msg.method !== 'Network.responseReceived') return;
      const res = msg.params && msg.params.response;
      if (!res || !/captcha\/verify/i.test(String(res.url || ''))) return;
      done({ requestId: msg.params.requestId, sid: msg.sessionId || null, url: res.url, status: res.status });
    });
    const timer = setTimeout(() => done(null), ms || 9000);
    const hit = await wait;
    clearTimeout(timer);
    try { if (typeof un === 'function') un(); } catch {}
    if (!hit) return { state: 'nodata' };
    await nap(150);
    let raw = '';
    try {
      const got = await send(hit.sid, 'Network.getResponseBody', { requestId: hit.requestId });
      raw = got ? (got.base64Encoded ? Buffer.from(got.body, 'base64').toString('utf8') : String(got.body)) : '';
    } catch (e) { return { state: 'nodata', raw: String((e && e.message) || e) }; }
    let code = null;
    let msg = '';
    try { const j = JSON.parse(raw); code = j.code; msg = j.message || (j.data && j.data.msg) || ''; } catch {}
    if (code === 200) return { state: 'pass', code, msg, raw };
    return { state: 'fail', code, msg, raw };
  }

  async function clickInFrame(sessionId, x, y) {
    await send(sessionId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) });
    await nap(rint(50, 110));
    await send(sessionId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(x), y: Math.round(y), button: 'left', buttons: 1, clickCount: 1 });
    await nap(rint(45, 95));
    await send(sessionId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(x), y: Math.round(y), button: 'left', buttons: 0, clickCount: 1 });
  }

  async function refreshCaptcha(sessionId) {
    try { await clickInFrame(sessionId, 20 + 25, 345 + 10); } catch {}
    await nap(rint(900, 1600));
  }

  async function solve(opts = {}) {
    const maxTries = Math.max(1, Math.min(6, Number(opts.tries) || 4));
    const frameInfo = await findFrame();
    if (!frameInfo) return { seen: false, solved: false, attempts: 0, note: '没找到验证码弹窗' };
    state.seen = true;
    let sessionId = '';
    let attachErr = '';
    if (frameInfo.targetId) {
      const r = await send(null, 'Target.attachToTarget', { targetId: frameInfo.targetId, flatten: true }).catch((e) => { attachErr = String((e && e.message) || e); return null; });
      sessionId = r && r.sessionId ? r.sessionId : '';
    } else if (ctx.pageSessionId !== undefined && ctx.pageSessionId !== null) {
      sessionId = ctx.pageSessionId;
    }
    if (!sessionId) return { seen: true, solved: false, attempts: 0, note: '挂不上验证码 iframe' + (attachErr ? '（' + attachErr + '）' : '') + ' 目标=' + (frameInfo.targetId || '无') };
    try { await send(sessionId, 'Runtime.enable', {}); } catch {}
    try { await send(sessionId, 'Network.enable', {}); } catch {}

    let frameOffset = { x: 0, y: 0 };
    try {
      const pos = await ev(`(function(){var f=Array.from(document.querySelectorAll('iframe')).find(function(x){return /rmc\\.bytedance\\.com|verifycenter|captcha/i.test(x.src||'');});if(!f)return null;var r=f.getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height};})()`);
      if (pos) frameOffset = { x: Number(pos.x) || 0, y: Number(pos.y) || 0 };
    } catch {}

    let lastNote = '';
    for (let attempt = 1; attempt <= maxTries; attempt += 1) {
      state.attempts = attempt;
      let gap = null;
      for (let w = 0; w < 12; w += 1) {
        const r = await ev(GAP_EXPR, sessionId).catch((e) => ({ ok: false, err: String((e && e.message) || e) }));
        if (r && r.ok) { gap = r; break; }
        lastNote = (r && r.err) || '算不出缺口';
        if (r && /no-image-node/.test(String(r.err)) && w >= 3) break;
        await nap(400);
      }
      if (!gap) {
        let txt = '';
        try { txt = String(await ev('document.body ? document.body.innerText : ""', sessionId) || ''); } catch {}
        if (txt && !/拖动|滑动/.test(txt)) return { seen: true, solved: false, attempts: attempt, note: '不是滑块题：' + txt.replace(/\s+/g, ' ').slice(0, 60) };
        if (attempt === maxTries) return { seen: true, solved: false, attempts: attempt, note: lastNote };
        await refreshCaptcha(sessionId);
        continue;
      }
      gap.frameOffset = frameOffset;
      state.kind = 'slide';
      const want = Math.max(4, Math.round(gap.dxCss * state.calib));
      log(`[captcha] 第${attempt}次 缺口 dxN=${gap.dxN} 目标=${want}px 相关=${Number(gap.score).toFixed(3)} 次优=${Number(gap.second).toFixed(3)} 暗度=${Number(gap.shadow).toFixed(2)} 洞数=${gap.holes}`);
      log(`[captcha] 候选 ${JSON.stringify(gap.cands)}`);
      if (gap.pieceTop && Math.abs(Number(gap.pieceTop) - Number(gap.expectPieceTop)) > 12) {
        log(`[captcha] 纵向不自洽：拼图块在 ${Math.round(gap.pieceTop)}，缺口推 ${Math.round(gap.expectPieceTop)}`);
      }

      const pending = waitVerdict(sessionId, 9000);
      // 别一上来就拖：太快会被判「操作过快」（code 502 / 5014）
      await nap(rint(900, 1900));
      const drag = await dragSlider(sessionId, ctx.pageSessionId, gap, want);
      if (!drag.ok) {
        lastNote = '滑块拖不动（事件没落到验证码 iframe 上）';
        log('[captcha] ' + lastNote + ' 自检=' + JSON.stringify(drag));
        try { await Promise.race([pending, nap(2000)]); } catch {}
        if (attempt === maxTries) return { seen: true, solved: false, attempts: attempt, note: lastNote };
        await refreshCaptcha(sessionId);
        continue;
      }
      if (drag.moved > 3) {
        const ratio = Number(drag.moved) / Number(drag.total);
        if (ratio > 0.5 && Math.abs(ratio - 1) > 0.04) state.calib = Math.min(1.6, Math.max(0.4, state.calib / ratio));
      }
      const vd = await pending;
      log(`[captcha] 拖 ${drag.total}px（实际位移 ${Math.round(drag.moved)}）→ ${vd.state}${vd.code ? ' code=' + vd.code : ''}${vd.msg ? ' ' + vd.msg : ''}`);
      if (vd.state === 'pass') return { seen: true, solved: true, attempts: attempt, note: '滑块过了（服务器 code=200）', moved: drag.moved, want };
      if (vd.state === 'fail') {
        if (Number(vd.code) === 502 || /操作过快/.test(String(vd.msg || ''))) {
          // 不是答错，是嫌我们太快：题目不变，缓一下重拖
          lastNote = '服务器嫌操作过快（' + (vd.code || '?') + '），缓一下重试';
          log('[captcha] 502/操作过快 → 等 2.5~4s 原地重拖（不换题）');
          await nap(rint(2500, 4000));
          continue;
        }
        lastNote = '服务器判不过（' + (vd.code || '?') + ' ' + (vd.msg || '') + '），答案=' + want + 'px';
        if (attempt < maxTries) await refreshCaptcha(sessionId);
        continue;
      }
      let st = 'timeout';
      for (let i = 0; i < 14; i += 1) {
        await nap(500);
        if (!(await frameAlive(sessionId))) { st = 'gone'; break; }
        let txt = '';
        try { txt = String(await ev('document.body ? document.body.innerText : ""', sessionId) || ''); } catch { continue; }
        if (/验证成功|校验通过|安全验证成功/.test(txt)) { st = 'pass'; break; }
        if (/验证失败|重试|操作过于频繁/.test(txt) && !/按住左边按钮拖动/.test(txt)) { st = 'fail'; break; }
      }
      log('[captcha] DOM 判定=' + st);
      if (st === 'pass' || st === 'gone') return { seen: true, solved: true, attempts: attempt, note: '滑块过了（DOM ' + st + '）' };
      lastNote = '拖到位但没通过（' + st + '）';
      if (attempt < maxTries) await refreshCaptcha(sessionId);
    }
    return { seen: true, solved: false, attempts: maxTries, note: lastNote || '多次尝试都没过' };
  }

  return { solve, findFrame, state, GAP_EXPR };
}
