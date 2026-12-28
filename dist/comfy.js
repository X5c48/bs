(function () {
  'use strict';

  const REQUEST_TIMEOUT_MS = 50_000;
  const GENERATION_TIMEOUT_MS = 300_000;
  const LIVE_TIMEOUT_MS = 90_000;
  const POLL_INTERVAL_MS = 1_500;
  const SAVE_NODE_ID = '11';
  const PROXY_CACHE_KEY = 'wuying-comfy-proxy-v1';
  const proxyPreferred = new Set();

  function loadProxyPreferred() {
    try {
      const raw = typeof window !== 'undefined' && window.sessionStorage?.getItem?.(PROXY_CACHE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      if (Array.isArray(list)) for (const item of list) if (typeof item === 'string' && item) proxyPreferred.add(item);
    } catch {}
  }
  function saveProxyPreferred() {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage?.setItem) {
        window.sessionStorage.setItem(PROXY_CACHE_KEY, JSON.stringify([...proxyPreferred]));
      }
    } catch {}
  }
  function rememberProxy(base) {
    if (!proxyPreferred.has(base)) {
      proxyPreferred.add(base);
      saveProxyPreferred();
    }
  }
  function forgetProxy(base) {
    if (proxyPreferred.delete(base)) saveProxyPreferred();
  }
  loadProxyPreferred();

  function isLoopbackPage() {
    try {
      if (typeof window === 'undefined' || !window.location) return false;
      return ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
    } catch {
      return false;
    }
  }

  function canUseLocalProxy() {
    try {
      if (typeof window === 'undefined' || !window.location) return false;
      return window.location.protocol === 'http:' || window.location.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function isLoopbackTarget(base) {
    try {
      const u = new URL(base);
      return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    } catch {
      return false;
    }
  }

  function shouldPreferProxy(base) {
    if (!canUseLocalProxy()) return false;
    return proxyPreferred.has(base) || (isLoopbackPage() && isLoopbackTarget(base) && base !== window.location.origin);
  }

  function mustUseProxy(base) {
    if (!canUseLocalProxy() || isLoopbackPage()) return false;
    return isLoopbackTarget(base);
  }

  function endpointBase(endpoint) {
    const trimmed = typeof endpoint === 'string' ? endpoint.trim() : '';
    let url;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('请输入完整的 ComfyUI 地址，例如 http://127.0.0.1:8188。');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('请输入完整的 ComfyUI 地址，例如 http://127.0.0.1:8188。');
    }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
      throw new Error('远程 ComfyUI 地址必须使用 HTTPS，本机可使用 HTTP。');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('ComfyUI 地址请勿包含登录凭据、查询参数或片段。');
    }
    return url.origin + url.pathname.replace(/\/+$/, '');
  }

  function serverError(payload) {
    const node = Object.values(payload?.node_errors || {})[0];
    const detail = node?.errors?.[0];
    const message = detail?.details || detail?.message || payload?.error?.message;
    return typeof message === 'string' ? message.slice(0, 280) : '';
  }

  async function fetchViaProxy(base, path, requestSignal, init) {
    const headers = new Headers(init.headers || {});
    headers.set('X-Comfy-Target', base);
    return fetch('/api/comfy-proxy' + path, {
      ...init,
      headers,
      signal: requestSignal,
      credentials: 'same-origin',
      mode: 'same-origin',
      redirect: 'error',
      cache: 'no-store'
    });
  }

  async function request(base, path, signal, options = {}) {
    const { image = false, binary = false, empty = false, ...init } = options;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const allowProxy = canUseLocalProxy();

    const isProxyHandled = res => !!res && (res.headers?.get?.('x-comfy-proxied') === '1'
      || res.headers?.get?.('x-comfy-proxy-error') === '1'
      || res.status !== 404);

    const executeFetch = async () => {
      const forceProxy = mustUseProxy(base);
      if (forceProxy) {
        const proxied = await fetchViaProxy(base, path, requestSignal, init);
        return { response: proxied, viaProxy: true };
      }
      const preferLocalProxy = shouldPreferProxy(base);
      if (preferLocalProxy) {
        const proxied = await fetchViaProxy(base, path, requestSignal, init).catch(() => null);
        if (isProxyHandled(proxied)) {
          if (proxied.headers?.get?.('x-comfy-proxy-error') !== '1') rememberProxy(base);
          return { response: proxied, viaProxy: true };
        }
        forgetProxy(base);
      }
      try {
        const direct = await fetch(base + path, {
          ...init,
          signal: requestSignal,
          credentials: 'omit',
          mode: 'cors',
          redirect: 'error',
          cache: 'no-store'
        });
        // Comfy Desktop 默认未开 --enable-cors-header，跨域带 Origin 时会返回 403；自动切到工作台同源代理。
        if (allowProxy && direct.status === 403) {
          const proxied = await fetchViaProxy(base, path, requestSignal, init);
          if (isProxyHandled(proxied)) {
            if (proxied.headers?.get?.('x-comfy-proxy-error') !== '1') rememberProxy(base);
            return { response: proxied, viaProxy: true };
          }
        }
        return { response: direct, viaProxy: false };
      } catch (error) {
        if (allowProxy && (error instanceof TypeError || error?.name === 'TypeError') && !requestSignal.aborted) {
          const proxied = await fetchViaProxy(base, path, requestSignal, init).catch(() => null);
          if (isProxyHandled(proxied)) {
            if (proxied.headers?.get?.('x-comfy-proxy-error') !== '1') rememberProxy(base);
            return { response: proxied, viaProxy: true };
          }
        }
        throw error;
      }
    };

    try {
      const { response, viaProxy } = await executeFetch();
      if (viaProxy && response.headers?.get?.('x-comfy-proxy-error') === '1') {
        const payload = await response.json().catch(() => null);
        requestSignal.throwIfAborted();
        const code = payload?.error?.code;
        if (response.status === 504 || code === 'UPSTREAM_TIMEOUT') {
          throw new Error('连接 ComfyUI 超时，请检查服务是否可用。');
        }
        throw new Error('无法连接 ComfyUI（' + base + '）。请确认 ComfyUI 服务已启动且端口监听正常。');
      }
      if (!response.ok) {
        const rawText = await response.text().catch(() => '');
        requestSignal.throwIfAborted();
        let payload = null;
        if (rawText) {
          try { payload = JSON.parse(rawText); } catch {}
        }
        const detail = serverError(payload) || (rawText ? rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '');
        throw Object.assign(
          new Error('ComfyUI 返回 HTTP ' + response.status + (detail ? '。' + detail : '。')),
          { status: response.status }
        );
      }
      if (empty) return;
      if (binary) {
        const buf = await response.arrayBuffer();
        if (!buf.byteLength) throw new Error('ComfyUI 返回的二进制文件为空。');
        return buf;
      }
      if (image) {
        const blob = await response.blob();
        if (!blob.size || !blob.type.startsWith('image/')) {
          throw new Error('ComfyUI 返回的文件无法识别为图像。');
        }
        return blob;
      }
      return await response.json();
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw new Error('连接 ComfyUI 超时，请检查服务是否可用。');
      if (error instanceof SyntaxError || error?.name === 'SyntaxError') throw new Error('ComfyUI 返回了无效响应，请检查服务地址。');
      if (error instanceof TypeError || error?.name === 'TypeError') {
        throw new Error('无法连接 ComfyUI。请检查服务地址、CORS 设置和浏览器的本地网络访问权限。');
      }
      throw error;
    }
  }

  async function requestJson(endpoint, path, { signal } = {}) {
    const base = endpointBase(endpoint);
    return request(base, path, signal);
  }

  async function testConnection(endpoint, { signal } = {}) {
    const base = endpointBase(endpoint);
    const [checkpoints, controlnets, diffusion] = await Promise.all([
      request(base, '/models/checkpoints', signal),
      request(base, '/models/controlnet', signal).catch(error => {
        if (error.status === 404) return [];
        throw error;
      }),
      request(base, '/models/diffusion_models', signal).catch(error => {
        if (error.status === 404) return [];
        throw error;
      })
    ]);
    if (!Array.isArray(checkpoints) || !Array.isArray(controlnets)
        || [...checkpoints, ...controlnets].some((name) => typeof name !== 'string')) {
      throw new Error('ComfyUI 返回了无效的模型列表。');
    }
    // 分体式 Qwen-Image-2.1 与 FLUX.2-Klein（diffusion + 编码器 + VAE）合并进基础模型下拉。
    const qwen = (Array.isArray(diffusion) ? diffusion : [])
      .filter(name => typeof name === 'string' && /^qwen[_ ]?image[_ ]?2\.?1/i.test(name.split(/[\\/]/).at(-1)));
    const flux2 = (Array.isArray(diffusion) ? diffusion : [])
      .filter(name => typeof name === 'string' && /^flux[-_ ]?2[-_ ]?klein/i.test(name.split(/[\\/]/).at(-1)));
    return { checkpoints: [...checkpoints, ...qwen, ...flux2], controlnets, qwen, flux2 };
  }

  async function testKreaConnection(endpoint, { signal } = {}) {
    const base = endpointBase(endpoint);
    const types = ['UNETLoader', 'CLIPLoader', 'VAELoader'];
    const schemas = await Promise.all(types.map(type => request(base, '/object_info/' + type, signal)));
    const [unetFields, clipFields, vaeFields] = schemas.map((schema, i) => schema?.[types[i]]?.input?.required);
    if (!clipFields?.type?.[0]?.includes('krea2')) {
      throw new Error('此 ComfyUI 版本缺少 Krea 2 支持。');
    }
    const find = (field, pattern) => {
      const names = Array.isArray(field?.[0]) ? field[0] : [];
      const matches = names.filter(name => typeof name === 'string' && pattern.test(name.split(/[\\/]/).at(-1)));
      return matches.find(name => /fp8_scaled/i.test(name)) || matches[0];
    };
    const unet = find(unetFields?.unet_name, /^krea[-_ ]?2[_ -]*turbo.*\.safetensors$/i);
    const clip = find(clipFields?.clip_name, /^qwen3[-_ ]?vl[_ -]*4b.*\.safetensors$/i);
    const vae = find(vaeFields?.vae_name, /^qwen[_ -]image[_ -]vae.*\.safetensors$/i);
    if (!unet || !clip || !vae) {
      throw new Error('请在 ComfyUI 安装 Krea 2 Turbo、Qwen3VL 4B 文本编码器和 Qwen Image VAE。');
    }
    return { unet, clip, vae };
  }

  // endPercent：草图影响力联动（<1 时提前截断 ControlNet），不传则全程控制，兼容旧调用与实时链路。
  function workflow({ checkpoint, controlnet, strength, prompt, negative, image, seed, endPercent }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    return {
      1: node('CheckpointLoaderSimple', { ckpt_name: checkpoint }),
      2: node('CLIPTextEncode', { clip: ['1', 1], text: prompt }),
      3: node('CLIPTextEncode', { clip: ['1', 1], text: negative }),
      4: node('LoadImage', { image }),
      5: node('ImageInvert', { image: ['4', 0] }),
      6: node('ControlNetLoader', { control_net_name: controlnet }),
      7: node('ControlNetApplyAdvanced', {
        positive: ['2', 0], negative: ['3', 0], control_net: ['6', 0], image: ['5', 0],
        strength, start_percent: 0, end_percent: endPercent ?? 1
      }),
      8: node('EmptyLatentImage', { width: 640, height: 512, batch_size: 1 }),
      9: node('KSampler', {
        model: ['1', 0], positive: ['7', 0], negative: ['7', 1], latent_image: ['8', 0],
        seed, steps: 24, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1
      }),
      10: node('VAEDecode', { samples: ['9', 0], vae: ['1', 2] }),
      [SAVE_NODE_ID]: node('SaveImage', { images: ['10', 0], filename_prefix: 'Wuying/render' })
    };
  }

  // latentWidth/latentHeight：实时档分辨率，须为 modelWidth/modelHeight 的等比缩放且 8 对齐，
  // 这样 cropResult 仍按同一坐标系裁切，比例不会变形。tier 决定步数与画质。
  // SD1.5 / SDXL 的 CLIP 一次只吃 77 token，超长提示词的后半段会被静默丢弃。
  // 表现就是：写了「马克笔灰模、白底无场景」，出图却是照片级白模——风格词根本没进模型。
  // 按逗号语义切成若干块分别编码，再用 ConditioningCombine 拼起来。
  function splitPrompt(text, maxWords = 55) {
    const clean = String(text || '').trim();
    if (!clean) return [''];
    const words = clean.split(/\s+/).filter(Boolean);
    if (words.length <= maxWords) return [clean];
    const pieces = clean.split(/\s*,\s*/).filter(Boolean);
    if (pieces.length < 2) {
      const chunks = [];
      for (let i = 0; i < words.length; i += maxWords) chunks.push(words.slice(i, i + maxWords).join(' '));
      return chunks;
    }
    const chunks = [];
    let current = [], count = 0;
    for (const piece of pieces) {
      const size = piece.split(/\s+/).filter(Boolean).length;
      if (count && count + size > maxWords) {
        chunks.push(current.join(', '));
        current = [piece];
        count = size;
      } else {
        current.push(piece);
        count += size;
      }
    }
    if (current.length) chunks.push(current.join(', '));
    return chunks;
  }

  // 长提示词分块编码：CLIP 一次只吃 77 token，超出的部分会被静默丢弃。
  // 单块时仍落在传入的 firstId 上，短提示词的图结构完全不变。
  function encodeText(graph, node, text, firstId, extraBase, combineBase) {
    const chunks = splitPrompt(text);
    if (chunks.length <= 1) {
      graph[firstId] = node('CLIPTextEncode', { clip: ['1', 1], text: chunks[0] || '' });
      return [String(firstId), 0];
    }
    let previous = null;
    chunks.forEach((chunk, index) => {
      const id = index === 0 ? firstId : extraBase + (index - 1);
      graph[id] = node('CLIPTextEncode', { clip: ['1', 1], text: chunk });
      if (!previous) { previous = [String(id), 0]; return; }
      const combineId = String(combineBase + index - 1);
      graph[combineId] = node('ConditioningCombine', { conditioning_1: previous, conditioning_2: [String(id), 0] });
      previous = [combineId, 0];
    });
    return previous;
  }

  // P9 蒸馏少步数底模自动识别：兼容 FLUX.2-klein-4B、SDXL-Lightning、Hyper-SD、SDXL/SD-Turbo、LCM 与标准 SD1.5。
  function distilledProfile(checkpoint) {
    const name = String(checkpoint || '');
    if (/(?:^|[._ -])(?:flux|klein)(?:[._ -]|$)/i.test(name)) {
      return {
        family: 'flux', distilled: true,
        steps: { speed: 4, balanced: 4, quality: 6, final: 8 },
        cfg: 1, sampler: 'euler', scheduler: 'simple',
        longEdge: { speed: 768, balanced: 896, quality: 1024 }
      };
    }
    if (/(?:^|[._ -])lightning(?:[._ -]|$)/i.test(name)) {
      return {
        family: 'lightning', distilled: true,
        steps: { speed: 4, balanced: 4, quality: 8, final: 8 },
        cfg: 1.5, sampler: 'euler', scheduler: 'sgm_uniform',
        longEdge: { speed: 768, balanced: 896, quality: 1024 }
      };
    }
    if (/(?:^|[._ -])hyper(?:[._ -]|$)/i.test(name)) {
      return {
        family: 'hyper', distilled: true,
        steps: { speed: 4, balanced: 4, quality: 8, final: 8 },
        cfg: 1.5, sampler: 'euler', scheduler: 'sgm_uniform',
        longEdge: { speed: 640, balanced: 768, quality: 896 }
      };
    }
    if (/(?:^|[._ -])turbo(?:[._ -]|$)/i.test(name)) {
      return {
        family: 'turbo', distilled: true,
        steps: { speed: 4, balanced: 4, quality: 6, final: 6 },
        cfg: 1, sampler: 'euler', scheduler: 'sgm_uniform',
        longEdge: { speed: 512, balanced: 640, quality: 768 }
      };
    }
    if (/(?:^|[._ -])lcm(?:[._ -]|$)/i.test(name)) {
      return {
        family: 'lcm', distilled: true,
        steps: { speed: 4, balanced: 5, quality: 8, final: 8 },
        cfg: 1.8, sampler: 'lcm', scheduler: 'normal',
        longEdge: { speed: 512, balanced: 640, quality: 768 }
      };
    }
    return {
      family: /cyberrealistic/i.test(name) ? 'cyberrealistic' : 'sd15',
      distilled: false,
      steps: { speed: 6, balanced: 10, quality: 16, final: 12 },
      cfg: 6.3, sampler: 'dpmpp_2m', scheduler: 'karras',
      longEdge: { speed: 512, balanced: 576, quality: 640 }
    };
  }

  // P9 实时 latent 分辨率计算：蒸馏 SDXL/FLUX 底模优先使用其原生清晰长边（768/896/1024），
  // 普通 SD1.5 保持与原 0.5 / 0.625 / 0.75 比例兼容，所有输出均严格 8 对齐。
  function liveLatentSize(checkpoint, frame = { width: 1280, height: 1024 }, tier = 'balanced') {
    const t = ['speed', 'balanced', 'quality'].includes(tier) ? tier : 'balanced';
    const fw = Math.max(64, Number(frame?.width) || 1280);
    const fh = Math.max(64, Number(frame?.height) || 1024);
    const align8 = v => Math.max(64, Math.round(v / 8) * 8);
    const profile = distilledProfile(checkpoint);
    if (profile.distilled && profile.longEdge?.[t]) {
      const targetLong = profile.longEdge[t];
      const scale = targetLong / Math.max(fw, fh);
      return { width: align8(fw * scale), height: align8(fh * scale) };
    }
    const latentScale = t === 'speed' ? .5 : t === 'quality' ? .75 : .625;
    return { width: align8(fw * latentScale), height: align8(fh * latentScale) };
  }

  function liveWorkflow({input,quality,checkpoint,controlnet,strength,prompt,negative='',inputImage,colorGuide,seed,latentWidth=640,latentHeight=512,finalWidth=1280,finalHeight=1024,tier='balanced',endPercent,controlStrength,denoiseOverride,sketchPreview,refinePreview=false}) {
    const node=(class_type,inputs)=>({class_type,inputs});
    const graph={
      1:node('CheckpointLoaderSimple',{ckpt_name:checkpoint})
    };
    const encode = (text, firstId, extraBase, combineBase) => encodeText(graph, node, text, firstId, extraBase, combineBase);
    let positive = encode(prompt, 2, 40, 70);
    let negativeInput = encode(negative, 3, 50, 80);
    // 探索幅度档位会单独给条件强度与重画力度：条件强度和 img2img 力度是两个旋钮，
    // 贴线档需要「条件锁死 + 重画很浅」，只用 strength 反推达不到这个组合。
    const conditionStrength=Number.isFinite(controlStrength)?Math.min(1.5,Math.max(0,controlStrength)):strength;
    const lineControl=input==='sketch'&&!!controlnet;
    let denoise=1;
    if(input!=='text')graph[4]=node('LoadImage',{image:inputImage});
    if(lineControl){
      if(/canny/i.test(controlnet)){
        graph[5]=node('Canny',{image:['4',0],low_threshold:.2,high_threshold:.5});
      }else if(!/misto[ _-]?line|depth/i.test(controlnet)){
        graph[5]=node('ImageInvert',{image:['4',0]});
      }
      graph[6]=node('ControlNetLoader',{control_net_name:controlnet});
      graph[7]=node('ControlNetApplyAdvanced',{
        positive,negative:negativeInput,control_net:['6',0],image:[graph[5]?'5':'4',0],
        strength:conditionStrength,start_percent:0,end_percent:endPercent??1,vae:['1',2]
      });
      positive=['7',0];negativeInput=['7',1];
    }
    // 造型探索档位需要以草图本身作 latent 起点，denoise 才有意义。
    // 平时「sketch + ControlNet」走空 latent 全重画（靠条件图控形），贴线档要保留线条就不能这么做。
    const seedFromSketch=lineControl&&!colorGuide&&Number.isFinite(denoiseOverride);
    if(input==='text'||(lineControl&&!colorGuide&&!seedFromSketch)){
      graph[8]=node('EmptyLatentImage',{width:latentWidth,height:latentHeight,batch_size:1});
    }else{
      const scaleId=lineControl?'15':'5';
      const srcNode=lineControl&&colorGuide?(graph[14]=node('LoadImage',{image:colorGuide}),'14'):'4';
      graph[scaleId]=node('ImageScale',{
        image:[srcNode,0],width:latentWidth,height:latentHeight,upscale_method:'lanczos',crop:'disabled'
      });
      graph[8]=node('VAEEncode',{pixels:[scaleId,0],vae:['1',2]});
      // Higher shape strength retains more of the incoming form in img2img.
      denoise=input==='sketch'?(lineControl?.85-strength*.14:.80-strength*.23):.62-strength*.30;
      // 档位显式给的力度优先：贴线档要低到 .4 左右，公式下限是 .58，达不到。
      if(Number.isFinite(denoiseOverride))denoise=Math.min(.95,Math.max(.15,denoiseOverride));
    }
    const profile = distilledProfile(checkpoint);
    const turbo = profile.family === 'turbo';
    const lcm = profile.family === 'lcm';
    const fastDistilled = profile.distilled && !turbo && !lcm;
    const cyberRealistic = profile.family === 'cyberrealistic';
    // live 三档：speed 抢时间、balanced 默认、quality 堆细节；蒸馏模型（Flux/Lightning/Hyper/Turbo/LCM）自动走少步数与低 CFG。
    const liveSteps = fastDistilled ? (profile.steps[tier] || profile.steps.balanced)
      : turbo ? (tier === 'quality' ? 6 : 4)
      : lcm ? (tier === 'quality' ? 8 : tier === 'speed' ? 4 : 5)
      : cyberRealistic ? (tier === 'speed' ? (sketchPreview ? 8 : 8) : tier === 'quality' ? (sketchPreview ? 16 : 20) : sketchPreview ? 11 : 12)
      : sketchPreview ? (tier === 'speed' ? 8 : tier === 'quality' ? 15 : 11)
      : (tier === 'speed' ? 6 : tier === 'quality' ? 16 : 10);
    const liveSample = quality === 'live';
    const sample = {
      model: ['1', 0], positive, negative: negativeInput, seed,
      steps: liveSample ? liveSteps : fastDistilled ? profile.steps.final : turbo ? 6 : lcm ? 8 : cyberRealistic && quality === 'final' ? 26 : 12,
      cfg: fastDistilled ? profile.cfg : turbo ? 1 : lcm ? 1.8 : cyberRealistic ? (sketchPreview ? 6.5 : 7) : 6.3,
      sampler_name: fastDistilled ? profile.sampler : lcm ? 'lcm' : (cyberRealistic || liveSample || (!turbo && !lcm)) ? 'dpmpp_2m' : 'euler',
      scheduler: fastDistilled ? profile.scheduler : turbo ? 'sgm_uniform' : (cyberRealistic || liveSample || (!turbo && !lcm)) ? 'karras' : 'normal'
    };
    graph[9]=node('KSampler',{...sample,latent_image:['8',0],denoise});
    if(quality==='final'&&!refinePreview){
      const outW=Number.isFinite(finalWidth)&&finalWidth>=64?Math.max(64,Math.round(finalWidth/8)*8):1280;
      const outH=Number.isFinite(finalHeight)&&finalHeight>=64?Math.max(64,Math.round(finalHeight/8)*8):1024;
      if(cyberRealistic){
        graph[16]=node('VAEDecode',{samples:['9',0],vae:['1',2]});
        graph[17]=node('ImageScale',{image:['16',0],upscale_method:'lanczos',width:outW,height:outH,crop:'disabled'});
        graph[12]=node('VAEEncode',{pixels:['17',0],vae:['1',2]});
      }else{
        graph[12]=node('LatentUpscale',{samples:['9',0],upscale_method:'bilinear',width:outW,height:outH,crop:'disabled'});
      }
      graph[13]=node('KSampler',{...sample,latent_image:['12',0],steps:turbo?10:lcm?12:24,denoise:cyberRealistic?.34:.32});
    }
    graph[10]=node('VAEDecode',{samples:[quality==='final'&&!refinePreview?'13':'9',0],vae:['1',2]});
    graph[SAVE_NODE_ID]=quality==='final'
      ?node('SaveImage',{images:['10',0],filename_prefix:'Wuying/hd'})
      :node('PreviewImage',{images:['10',0]});
    return graph;
  }


  function kreaWorkflow({ quality, prompt, seed, krea }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const final = quality === 'final';
    return {
      1: node('UNETLoader', { unet_name: krea.unet, weight_dtype: 'default' }),
      2: node('CLIPLoader', { clip_name: krea.clip, type: 'krea2', device: 'default' }),
      3: node('VAELoader', { vae_name: krea.vae }),
      4: node('CLIPTextEncode', { clip: ['2', 0], text: prompt }),
      5: node('ConditioningZeroOut', { conditioning: ['4', 0] }),
      8: node('EmptyLatentImage', { width: final ? 1280 : 1024, height: 1024, batch_size: 1 }),
      9: node('KSampler', { model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['8', 0],
        seed, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 }),
      10: node('VAEDecode', { samples: ['9', 0], vae: ['3', 0] }),
      [SAVE_NODE_ID]: final
        ? node('SaveImage', { images: ['10', 0], filename_prefix: 'Wuying/krea2' })
        : node('PreviewImage', { images: ['10', 0] })
    };
  }

  function delay(signal,interval) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, interval);
      function cancel() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async function waitForImage(base, promptId, signal, interval) {
    const path = '/history/' + encodeURIComponent(promptId);
    while (true) {
      const history = await request(base, path, signal);
      const job = Object.hasOwn(history || {}, promptId) ? history[promptId] : null;
      if (job?.status?.status_str === 'error') {
        const failure = job.status.messages?.find(([event]) => event === 'execution_error'
          || event === 'execution_interrupted');
        const detail = failure?.[1]?.exception_message;
        throw new Error('ComfyUI 生成失败。' + (typeof detail === 'string' ? detail.slice(0, 280) : ''));
      }
      const image = job?.outputs?.[SAVE_NODE_ID]?.images?.[0];
      if (typeof image?.filename === 'string' && image.filename) return image;
      if (job?.status?.completed) throw new Error('ComfyUI 已完成任务，但没有返回图像。');
      await delay(signal,interval);
    }
  }

  // A separate client ID isolates preview traffic from other ComfyUI jobs.
  // P9 升级：支持持续逐帧推送 TAESD 采样预览并透传采样步数进度；
  // 实时优化：按 endpoint 复用持久 WebSocket 连接（空闲 90s 自动释放），消除每帧 150~350ms 的 SSH 隧道 WS 握手开销。
  const sharedPreviewSockets = new Map();
  const canPoolPreviewSockets = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  if (canPoolPreviewSockets) {
    window.addEventListener('pagehide', () => {
      for (const pool of [...sharedPreviewSockets.values()]) pool.cleanup();
    });
  }
  function openSamplingPreview(base, onPreview, signal, onProgress, onExecuted) {
    if ((!onPreview && !onProgress && !onExecuted) || typeof WebSocket === 'undefined') return null;
    const targetUrl = new URL(base + '/ws');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(targetUrl.hostname)) return null;
    const allowProxy = canUseLocalProxy();
    const buildUrl = (viaProxy, clientId) => {
      if (viaProxy) {
        const u = new URL('/api/comfy-proxy/ws', window.location.origin);
        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
        u.searchParams.set('target', base);
        u.searchParams.set('clientId', clientId);
        return u;
      }
      const u = new URL(targetUrl.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.searchParams.set('clientId', clientId);
      return u;
    };

    let entry = canPoolPreviewSockets ? sharedPreviewSockets.get(base) : null;
    if (entry && entry.closed) entry = null;
    if (!entry) {
      const clientId = crypto.randomUUID();
      let resolveOpened;
      const opened = new Promise(resolve => { resolveOpened = resolve; });
      const pool = {
        clientId,
        socket: null,
        ready: false,
        closed: false,
        settled: false,
        idleTimer: null,
        listeners: new Set(),
        opened,
        finishOpen() { if (!pool.settled) { pool.settled = true; resolveOpened(); } },
        cleanup() {
          pool.closed = true;
          if (pool.idleTimer) { clearTimeout(pool.idleTimer); pool.idleTimer = null; }
          pool.finishOpen();
          if (sharedPreviewSockets.get(base) === pool) sharedPreviewSockets.delete(base);
          try { pool.socket?.close(); } catch {}
          pool.socket = null;
        },
        scheduleIdleClose() {
          if (pool.idleTimer) clearTimeout(pool.idleTimer);
          if (pool.listeners.size > 0 || pool.closed) return;
          if (!canPoolPreviewSockets) { pool.cleanup(); return; }
          pool.idleTimer = setTimeout(() => {
            if (pool.listeners.size === 0) pool.cleanup();
          }, 90_000);
          pool.idleTimer.unref?.();
        }
      };

      const dispatchMessage = event => {
        if (pool.closed || pool.listeners.size === 0) return;
        const bytes = event.data;
        if (typeof bytes === 'string') {
          let msg;
          try { msg = JSON.parse(bytes); } catch { return; }
          for (const listener of pool.listeners) listener.onJson(msg);
          return;
        }
        if (!(bytes instanceof ArrayBuffer) || bytes.byteLength <= 8) return;
        const header = new DataView(bytes), type = header.getUint32(0);
        let offset = 8, mime;
        if (type === 1) mime = header.getUint32(4) === 2 ? 'image/png' : 'image/jpeg';
        else if (type === 4) {
          offset += header.getUint32(4);
          if (offset >= bytes.byteLength) return;
          try { mime = JSON.parse(new TextDecoder().decode(bytes.slice(8, offset))).image_type; } catch { return; }
        }
        if (!['image/jpeg', 'image/png'].includes(mime)) return;
        const blob = new Blob([bytes.slice(offset)], { type: mime });
        for (const listener of pool.listeners) listener.onBinary(blob);
      };

      const connect = (viaProxy, allowFallback) => {
        if (pool.closed) { pool.finishOpen(); return false; }
        let ws;
        try { ws = new WebSocket(buildUrl(viaProxy, clientId)); } catch {
          if (allowFallback) return connect(true, false);
          pool.cleanup();
          return false;
        }
        pool.socket = ws;
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('message', dispatchMessage);
        let failed = false;
        const onFail = () => {
          if (failed) return;
          failed = true;
          if (!pool.ready && allowFallback && !pool.closed) {
            connect(true, false);
          } else {
            pool.cleanup();
          }
        };
        ws.addEventListener('open', () => {
          if (pool.closed) { try { ws.close(); } catch {} return; }
          pool.ready = true;
          if (viaProxy) rememberProxy(base);
          pool.finishOpen();
        }, { once: true });
        ws.addEventListener('error', onFail, { once: true });
        ws.addEventListener('close', onFail, { once: true });
        return true;
      };

      const forceProxy = mustUseProxy(base);
      const startProxy = forceProxy || shouldPreferProxy(base);
      if (!connect(startProxy, !forceProxy && allowProxy && !startProxy)) return null;
      sharedPreviewSockets.set(base, pool);
      entry = pool;
    }

    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    let closed = false, lastEmit = 0;
    const listener = {
      onJson(msg) {
        if (closed || signal.aborted) return;
        if (onProgress && msg?.type === 'progress' && Number.isFinite(msg.data?.value) && Number.isFinite(msg.data?.max) && msg.data.max > 0) {
          onProgress(msg.data.value, msg.data.max);
        } else if (onExecuted && msg?.type === 'executed' && String(msg.data?.node || '') === SAVE_NODE_ID) {
          const img = msg.data?.output?.images?.[0];
          if (typeof msg.data?.prompt_id === 'string' && typeof img?.filename === 'string' && img.filename) {
            onExecuted(msg.data.prompt_id, img);
          }
        }
      },
      onBinary(blob) {
        if (closed || signal.aborted || !onPreview) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastEmit < 45) return;
        lastEmit = now;
        onPreview(blob);
      }
    };
    entry.listeners.add(listener);

    return {
      clientId: entry.clientId,
      async ready() {
        if (entry.ready && entry.socket && entry.socket.readyState === 1) return true;
        await Promise.race([entry.opened, delay(signal, 350)]);
        return entry.ready && !!entry.socket && entry.socket.readyState === 1;
      },
      close() {
        if (closed) return;
        closed = true;
        entry.listeners.delete(listener);
        entry.scheduleIdleClose();
      }
    };
  }

  async function runWorkflow({
    endpoint,inputBlob,guideBlob,maskBlob,signal,onStatus,onProgress,build,slot,cancelPending=false,pollInterval=POLL_INTERVAL_MS,onPreview,previewMethod='auto',timeoutMs
  }){
    signal?.throwIfAborted();
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GENERATION_TIMEOUT_MS;
    const base=endpointBase(endpoint),deadline=AbortSignal.timeout(effectiveTimeout);
    const generationSignal=signal?AbortSignal.any([signal,deadline]):deadline;
    const liveSlot=typeof slot==='string'&&/^[a-z0-9-]{1,100}$/i.test(slot);
    let promptId, sampling = null;
    async function uploadImage(blob,label){
      // 实时帧（liveSlot）用固定文件名 + overwrite：每帧一个随机名会让 temp 无限增长，
      // 攒到一定数量会触发 ComfyUI 的批量删除确认闸门并直接退出（历史上出现过整机渲染全挂）。
      const random=crypto.getRandomValues(new Uint32Array(2));
      const ext=blob?.type==='image/webp'?'.webp':blob?.type==='image/jpeg'?'.jpg':'.png';
      const name=liveSlot?'wuying-'+slot+'-'+label+ext
        :'wuying-'+label+'-'+random[0]+'-'+random[1]+ext;
      const upload=new FormData();
      upload.set('image',blob,name);
      upload.set('type',liveSlot?'temp':'input');
      upload.set('overwrite',liveSlot?'true':'false');
      if(liveSlot)upload.set('subfolder','wuying-live');
      const uploaded=await request(base,'/upload/image',generationSignal,{method:'POST',body:upload});
      if(typeof uploaded?.name!=='string'||!uploaded.name)throw new Error('ComfyUI 未返回上传后的文件名。');
      const path=uploaded.subfolder?uploaded.subfolder+'/'+uploaded.name:uploaded.name;
      return path+(uploaded.type==='temp'?' [temp]':'');
    }
    try{
      // 与上传并行提前复用/预热 WS 连接，消除上传后串行等待 WS 握手的额外往返。
      const progressCb=(onPreview||onProgress)?(step,total)=>{
        onProgress?.(step,total);
        onStatus?.('采样中 '+step+'/'+total+' 步…');
      }:null;
      const wsOutputs=new Map();
      let resolveWsOutput=null;
      const wsExecutedCb=(pid,img)=>{
        wsOutputs.set(pid,img);
        if(promptId&&pid===promptId&&resolveWsOutput){
          const done=resolveWsOutput;
          resolveWsOutput=null;
          done(img);
        }
      };
      sampling=openSamplingPreview(base,onPreview,generationSignal,progressCb,wsExecutedCb);
      const previewReadyPromise=sampling?sampling.ready():Promise.resolve(false);
      let inputImage,colorGuide,maskImage;
      if(inputBlob){
        onStatus?.('正在上传画面…');
        inputImage=await uploadImage(inputBlob,'input');
      }
      if(guideBlob){
        onStatus?.('正在上传配色参考…');
        colorGuide=await uploadImage(guideBlob,'color');
      }
      if(maskBlob){
        onStatus?.('正在上传编辑选区…');
        maskImage=await uploadImage(maskBlob,'mask');
      }
      onStatus?.('正在提交生成任务…');
      generationSignal.throwIfAborted();
      // Let an already submitted live request return its ID so Stop can cancel it.
      const preview=await previewReadyPromise;
      const queued=await request(base,'/prompt',cancelPending?deadline:generationSignal,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:build(inputImage,colorGuide,maskImage),
          ...(preview?{client_id:sampling.clientId,extra_data:{preview_method:previewMethod}}:{})})
      });
      promptId=queued?.prompt_id;
      if(typeof promptId!=='string'||!promptId)throw new Error('ComfyUI 未返回任务编号。'+serverError(queued));
      generationSignal.throwIfAborted();
      onStatus?.('正在生成…');
      let output=wsOutputs.get(promptId)||null;
      if(!output){
        if(preview&&typeof AbortController==='function'){
          const pollCtrl=new AbortController();
          const pollSignal=AbortSignal.any([generationSignal,pollCtrl.signal]);
          const pollPromise=waitForImage(base,promptId,pollSignal,pollInterval);
          pollPromise.catch(()=>{});
          const wsWait=new Promise(resolve=>{resolveWsOutput=resolve;});
          try{
            output=await Promise.race([pollPromise,wsWait]);
          }finally{
            resolveWsOutput=null;
            pollCtrl.abort();
          }
        }else{
          output=await waitForImage(base,promptId,generationSignal,pollInterval);
        }
      }
      const params=new URLSearchParams({filename:output.filename,subfolder:output.subfolder||'',type:output.type||'output'});
      onStatus?.('正在下载生成结果…');
      const blob=await request(base,'/view?'+params,generationSignal,{image:true});
      return {blob,promptId};
    }catch(error){
      if(cancelPending&&promptId&&generationSignal.aborted){
        // Stop this job only. Older servers can only remove it while queued.
        void request(base,'/api/jobs/'+encodeURIComponent(promptId)+'/cancel',AbortSignal.timeout(3_000),{
          method:'POST',empty:true
        }).catch(error=>{
          if(error.status!==404&&error.status!==405)return;
          return request(base,'/queue',AbortSignal.timeout(3_000),{
            method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({delete:[promptId]}),empty:true
          });
        }).catch(()=>{});
      }
      signal?.throwIfAborted();
      if(deadline.aborted){
        const secs=Math.round(effectiveTimeout/1000);
        throw new Error(secs<=120
          ? 'ComfyUI 响应超时（超过 '+secs+' 秒），服务可能卡住，请检查后端后重试。'
          : 'ComfyUI 生成等待超过 5 分钟，请在后端查看队列。');
      }
      throw error;
    }finally{sampling?.close();}
  }

  async function generate({endpoint,checkpoint,controlnet,strength,prompt,negative='',sketch,signal,onStatus,endPercent}){
    signal?.throwIfAborted();
    if(typeof checkpoint!=='string'||!checkpoint.trim()||typeof controlnet!=='string'||!controlnet.trim()){
      throw new Error('请先选择 SD1.5 主模型与匹配的 Scribble ControlNet。');
    }
    if(typeof prompt!=='string'||!prompt.trim()||typeof negative!=='string')throw new Error('请填写生成提示词。');
    if(!Number.isFinite(strength)||strength<0||strength>1.5)throw new Error('草图影响力须在 0 到 1.5 之间。');
    if(!(sketch instanceof Blob)||!sketch.size||sketch.type!=='image/png')throw new Error('控形草图必须为 PNG 图像。');
    const seed=crypto.getRandomValues(new Uint32Array(1))[0];
    return runWorkflow({endpoint,inputBlob:sketch,signal,onStatus,
      build:image=>workflow({checkpoint,controlnet,strength,prompt,negative,image,seed,endPercent})});
  }

  async function renderLive(options){
    const {endpoint,input,quality,checkpoint,controlnet,prompt,sourceImage,colorGuideImage,slot,signal,onStatus}=options;
    if(!['sketch','image','text'].includes(input)||!['live','preview','final'].includes(quality))throw new Error('无法识别当前渲染模式。');
    if(typeof checkpoint!=='string'||!checkpoint.trim())throw new Error('请先选择一个支持 SD 1.5 或 SDXL 的基础模型。');
    // Qwen 是分体式 diffusion（没有 CLIP/VAE 打包），CheckpointLoaderSimple 必然 400。
    // 这里提前拦住并给出可执行提示，避免用户看到一长串 ckpt_name 报错。
    if(/^qwen[_ ]?image/i.test(checkpoint.trim())){
      throw new Error('Qwen-Image-2.1 不能走 SD 实时通道，请用 Qwen 高质量预览（或换回 SD1.5 模型）。');
    }
    if(typeof prompt!=='string'||!prompt.trim())throw new Error('请先输入画面描述。');
    const validInputBlob=blob=>blob instanceof Blob&&blob.size>0&&['image/png','image/webp','image/jpeg'].includes(blob.type);
    if(input!=='text'&&!validInputBlob(sourceImage)){
      throw new Error('画面输入需要有效的图像数据（PNG/WebP/JPEG）。');
    }
    if(colorGuideImage&&(!validInputBlob(colorGuideImage)
      ||input!=='sketch'||!controlnet))throw new Error('配色参考需为与草图控形图对齐的图像。');
    // 实时滑块上限 95%，不受 1.5 影响；出图链路的影响力可到 1.5，经 endPercent 提前截断。
    const strength=Math.min(1.5,Math.max(0,Number(options.strength)||0));
    const seed=Number.isInteger(options.seed)&&options.seed>=0?options.seed:crypto.getRandomValues(new Uint32Array(1))[0];
    return runWorkflow({endpoint,inputBlob:input==='text'?null:sourceImage,guideBlob:colorGuideImage,slot,signal,onStatus,onProgress:options.onProgress,
      cancelPending:true,pollInterval:quality==='live'?180:600,onPreview:options.onPreview,
      previewMethod:options.previewMethod||'auto',
      timeoutMs:options.timeoutMs||(quality==='live'?LIVE_TIMEOUT_MS:undefined),
      build:(inputImage,colorGuide)=>liveWorkflow({...options,inputImage,colorGuide,strength,seed})});
  }

  async function renderKrea(options) {
    const { endpoint, krea, input, quality, prompt, seed, signal, onStatus } = options;
    if (input !== 'text' || !prompt?.trim()) throw new Error('Krea 2 需要文字输入。');
    if (!krea?.unet || !krea.clip || !krea.vae) throw new Error('请先连接 Krea 2 Turbo 模型。');
    return runWorkflow({ endpoint, signal, onStatus, cancelPending:true, pollInterval: 1000,
      build: () => kreaWorkflow({ quality, prompt, seed, krea }) });
  }

  // Qwen-Image-2.1（分体式 diffusion + Qwen3VL 编码器 + VAE，Turbo 8 级 sigma，CFG 1）。
  // 参考图接线（关键）：TextEncodeQwenImage21 的 images 是 Autogrow 动态输入，API 里必须用
  // 扁平键 `images.image_1` 下发，写成 {images:{image_1:[...]}} 会被静默忽略（模型退化成纯文生图）；
  // 同时必须接 vae，否则只做视觉塔编码、不拼参考 latent，造型依然锁不住。
  const QWEN_SIGMAS = '1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0';
  // 8 步是 Turbo 的默认档；步数更多时按原曲线分段线性插值，保持同样的下降形状（不改变最后一步归零）。
  function qwenSigmas(steps) {
    const base = QWEN_SIGMAS.split(',').map(Number);
    if (!Number.isInteger(steps) || steps < 4 || steps === 8) return QWEN_SIGMAS;
    const out = [];
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * (base.length - 1);
      const low = Math.floor(t), high = Math.min(base.length - 1, low + 1);
      out.push(base[low] + (base[high] - base[low]) * (t - low));
    }
    out[out.length - 1] = 0;
    return out.map(value => Math.round(value * 1e6) / 1e6).join(', ');
  }
  function qwenWorkflow({ checkpoint, clip = 'qwen3vl_8b_int8_convrot.safetensors', vae = 'qwen_image_2.1_vae_bf16.safetensors', prompt, negative = '', reference, reference2, maskReference, seed = 0, resolution = 1024, steps = 8, live = false, fittedSize }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const graph = {
      '1': node('UNETLoader', { unet_name: checkpoint, weight_dtype: 'default' }),
      '2': node('QwenImage21Cache', { model: ['1', 0], device: 'auto', dtype: 'default' }),
      '3': node('CLIPLoader', { clip_name: clip, type: 'qwen_image', device: 'default' }),
      '4': node('VAELoader', { vae_name: vae }),
      '5': node('TextEncodeQwenImage21', { clip: ['3', 0], vae: ['4', 0], prompt, negative_prompt: negative, resolution }),
      '6': node('KSamplerSelect', { sampler_name: 'euler' }),
      '7': node('RandomNoise', { noise_seed: seed, noise_mode: 'fixed' }),
      '8': node('CFGGuider', { model: ['2', 0], cfg: 1, positive: ['5', 0], negative: ['5', 1] }),
      '9': node('ManualSigmas', { sigmas: qwenSigmas(steps) }),
      '10': node('SamplerCustomAdvanced', { noise: ['7', 0], guider: ['8', 0], sampler: ['6', 0], sigmas: ['9', 0], latent_image: ['5', 2] }),
      '12': node('VAEDecode', { samples: ['10', 0], vae: ['4', 0] }),
      '11': live
        ? node('PreviewImage', { images: ['12', 0] })
        : node('SaveImage', { images: ['12', 0], filename_prefix: 'Wuying/qwen21' })
    };
    if (reference) {
      graph['14'] = node('LoadImage', { image: reference });
      graph['5'].inputs['images.image_1'] = ['14', 0];
      const hasFittedSize = [fittedSize?.width, fittedSize?.height].every(n => Number.isFinite(n) && n > 0);
      // The encoder's third output is empty. Start from the same aligned
      // RGB image used for vision conditioning on fitted product views or front local edits.
      if (!live && !reference2 && (maskReference || hasFittedSize)) {
        const refW = hasFittedSize ? fittedSize.width : resolution;
        const refH = hasFittedSize ? fittedSize.height : resolution;
        const scale = Math.min(1, resolution / Math.sqrt(refW * refH));
        const align = n => Math.max(32, Math.min(4096, Math.round(n * scale / 32) * 32));
        const w = align(refW), h = align(refH);
        graph['16'] = node('ImageScale', { image: ['14', 0], width: w, height: h, upscale_method: 'lanczos', crop: 'disabled' });
        graph['5'].inputs.resolution = 0;
        graph['5'].inputs['images.image_1'] = ['16', 0];
        graph['17'] = node('VAEEncode', { pixels: ['16', 0], vae: ['4', 0] });
        if (maskReference) {
          graph['18'] = node('LoadImage', { image: maskReference });
          graph['19'] = node('ImageScale', { image: ['18', 0], width: w, height: h, upscale_method: 'bilinear', crop: 'disabled' });
          graph['20'] = node('ImageToMask', { image: ['19', 0], channel: 'red' });
          graph['21'] = node('SetLatentNoiseMask', { samples: ['17', 0], mask: ['20', 0] });
          graph['10'].inputs.latent_image = ['21', 0];
        } else {
          graph['10'].inputs.latent_image = ['17', 0];
          graph['9'].inputs.sigmas = '0.32, 0.24, 0.16, 0.08, 0';
        }
      }
    }
    if (reference2) {
      graph['15'] = node('LoadImage', { image: reference2 });
      graph['5'].inputs[reference ? 'images.image_2' : 'images.image_1'] = ['15', 0];
    }
    return graph;
  }

  async function renderQwen(options) {
    const { endpoint, checkpoint, prompt, negative = '', sourceImage, guideImage, maskImage, images, slot, signal, onStatus } = options;
    const primaryBlob = sourceImage || images?.image_1 || null;
    const secondaryBlob = guideImage || images?.image_2 || null;
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('请先连接 ComfyUI。');
    if (typeof checkpoint !== 'string' || !/^qwen[_ ]?image[_ ]?2\.?1/i.test(checkpoint.trim())) {
      throw new Error('请选择 Qwen-Image-2.1 系列模型。');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请先输入画面描述。');
    const validQwenBlob = blob => blob instanceof Blob && blob.size > 0 && ['image/png', 'image/webp', 'image/jpeg'].includes(blob.type);
    if (primaryBlob && !validQwenBlob(primaryBlob)) {
      throw new Error('参考图需要有效的图像数据（PNG/WebP/JPEG）。');
    }
    if (secondaryBlob && !validQwenBlob(secondaryBlob)) {
      throw new Error('第二张结构参考图需要有效的图像数据（PNG/WebP/JPEG）。');
    }
    if (maskImage && !validQwenBlob(maskImage)) {
      throw new Error('局部编辑蒙版需要有效的图像数据（PNG/WebP/JPEG）。');
    }
    const resolution = Number.isInteger(options.resolution) && options.resolution >= 256 && options.resolution <= 4096
      ? options.resolution : 1024;
    const seed = Number.isInteger(options.seed) && options.seed >= 0
      ? options.seed : crypto.getRandomValues(new Uint32Array(1))[0];
    // 质量档加步是唯一还能挖的画质余量（Turbo 默认 8 步）；实时帧固定 8 步保响应。
    const steps = Number.isInteger(options.steps) && options.steps >= 4 && options.steps <= 24 ? options.steps : 8;
    return runWorkflow({
      endpoint, inputBlob: primaryBlob, guideBlob: secondaryBlob, maskBlob: maskImage || null, slot, signal, onStatus, onProgress: options.onProgress, pollInterval: options.cancelPending ? 300 : 600,
      onPreview: options.onPreview,
      previewMethod: options.previewMethod || 'latent2rgb',
      timeoutMs: options.timeoutMs || (options.cancelPending ? LIVE_TIMEOUT_MS : undefined),
      // 实时通道（Qwen 慢速预览）需要取消挂起任务；默认保持旧行为。
      cancelPending: options.cancelPending === true,
      build: (reference, reference2, maskReference) => qwenWorkflow({ checkpoint: checkpoint.trim(), prompt, negative, reference, reference2, maskReference, seed, resolution, steps, fittedSize:options.fittedSize, live: options.live === true || options.cancelPending === true })
    });
  }

  // FLUX.2 Klein 4B / 9B（分体式 diffusion + Qwen3-4B/8B 编码器 + flux2-vae，4 步蒸馏，CFG 1，极速实时预览）
  function defaultFlux2KleinClip(checkpoint) {
    return /(?:^|[._ -])9b(?:[._ -]|$)/i.test(String(checkpoint || ''))
      ? 'qwen_3_8b_fp8mixed.safetensors'
      : 'qwen_3_4b_fp8_flux2.safetensors';
  }
  function flux2KleinWorkflow({
    checkpoint,
    clip,
    vae = 'flux2-vae.safetensors',
    prompt,
    reference,
    guideReference,
    maskReference,
    seed = 0,
    width = 768,
    height = 576,
    steps = 4,
    anchorSketch = false,
    grip = false,
    fittedView = grip,
    live = false
  }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const w = Math.max(256, Math.round(Number(width || 768) / 16) * 16);
    const h = Math.max(256, Math.round(Number(height || 576) / 16) * 16);
    const clipName = clip || defaultFlux2KleinClip(checkpoint);
    const graph = {
      '1': node('UNETLoader', { unet_name: checkpoint, weight_dtype: 'default' }),
      '2': node('CLIPLoader', { clip_name: clipName, type: 'flux2', device: 'default' }),
      '3': node('VAELoader', { vae_name: vae }),
      '4': node('CLIPTextEncode', { text: prompt, clip: ['2', 0] }),
      '5': node('ConditioningZeroOut', { conditioning: ['4', 0] }),
      '6': node('EmptyFlux2LatentImage', { width: w, height: h, batch_size: 1 }),
      '7': node('CFGGuider', { model: ['1', 0], cfg: 1, positive: ['4', 0], negative: ['5', 0] }),
      '8': node('KSamplerSelect', { sampler_name: 'euler' }),
      '9': node('Flux2Scheduler', { steps, width: w, height: h }),
      '10': node('RandomNoise', { noise_seed: seed }),
      '12': node('SamplerCustomAdvanced', { noise: ['10', 0], guider: ['7', 0], sampler: ['8', 0], sigmas: ['9', 0], latent_image: ['6', 0] }),
      '13': node('VAEDecode', { samples: ['12', 0], vae: ['3', 0] }),
      '11': live
        ? node('PreviewImage', { images: ['13', 0] })
        : node('SaveImage', { images: ['13', 0], filename_prefix: 'Wuying/flux2klein' })
    };
    if (reference) {
      graph['14'] = node('LoadImage', { image: reference });
      graph['15'] = node('ImageScale', { image: ['14', 0], width: w, height: h, upscale_method: 'lanczos', crop: (maskReference||(fittedView&&anchorSketch&&!guideReference))?'disabled':'center' });
      graph['16'] = node('VAEEncode', { pixels: ['15', 0], vae: ['3', 0] });
      graph['17'] = node('ReferenceLatent', { conditioning: ['4', 0], latent: ['16', 0] });
      graph['18'] = node('ReferenceLatent', { conditioning: ['5', 0], latent: ['16', 0] });
      graph['7'].inputs.positive = ['17', 0];
      graph['7'].inputs.negative = ['18', 0];
      let guideLatentId = '16';
      if (guideReference) {
        graph['20'] = node('LoadImage', { image: guideReference });
        graph['21'] = node('ImageScale', { image: ['20', 0], width: w, height: h, upscale_method: 'lanczos', crop: 'center' });
        graph['22'] = node('VAEEncode', { pixels: ['21', 0], vae: ['3', 0] });
        graph['23'] = node('ReferenceLatent', { conditioning: ['17', 0], latent: ['22', 0] });
        graph['24'] = node('ReferenceLatent', { conditioning: ['18', 0], latent: ['22', 0] });
        graph['7'].inputs.positive = ['23', 0];
        graph['7'].inputs.negative = ['24', 0];
        guideLatentId = '22';
      }
      if (maskReference) {
        graph['30'] = node('LoadImage', { image: maskReference });
        graph['31'] = node('ImageScale', { image: ['30', 0], width: w, height: h, upscale_method: 'bilinear', crop: 'disabled' });
        graph['32'] = node('ImageToMask', { image: ['31', 0], channel: 'red' });
        graph['33'] = node('SetLatentNoiseMask', { samples: [guideLatentId, 0], mask: ['32', 0] });
        graph['12'].inputs.latent_image = ['33', 0];
      } else if(anchorSketch){
        // A fitted product already has its camera and finishes. Keep the low-noise tail only.
        // 3D 灰白模引导（guideReference && !anchorSketch）仅走双 ReferenceLatent 控形与视角，从纯噪声起步去噪，避免低饱和产品残留灰白模底色。
        const skip=fittedView&&!guideReference?steps*3:1;
        graph['9'].inputs.steps=steps+skip;
        graph['19']=node('SplitSigmas',{sigmas:['9',0],step:skip});
        graph['12'].inputs.sigmas=['19',1];
        graph['12'].inputs.latent_image=[guideLatentId,0];
      }
    }
    return graph;
  }

  // 运行时按 ComfyUI 实际已安装的 text_encoders 自动匹配 Qwen3-4B / Qwen3-8B（兼容 fp8 / fp4 / bf16）。
  const flux2ClipCache = new Map();
  async function resolveFlux2KleinClip(endpoint, checkpoint, signal) {
    const fallback = defaultFlux2KleinClip(checkpoint);
    const is9b = /(?:^|[._ -])9b(?:[._ -]|$)/i.test(String(checkpoint || ''));
    const base = endpointBase(endpoint);
    let encoders = flux2ClipCache.get(base);
    if (!encoders) {
      try {
        const list = await requestJson(base, '/models/text_encoders', { signal });
        if (Array.isArray(list) && list.length) {
          encoders = list.filter(x => typeof x === 'string');
          flux2ClipCache.set(base, encoders);
        }
      } catch { signal?.throwIfAborted(); }
    }
    if (!encoders?.length) return fallback;
    if (encoders.includes(fallback)) return fallback;
    const prefs = is9b
      ? [/^qwen[_ -]?3[_ -]?8b.*fp8/i, /^qwen[_ -]?3[_ -]?8b/i]
      : [/^qwen[_ -]?3[_ -]?4b.*fp8/i, /^qwen[_ -]?3[_ -]?4b.*fp4/i, /^qwen[_ -]?3[_ -]?4b/i];
    for (const re of prefs) {
      const hit = encoders.find(n => re.test(n.split(/[\\/]/).at(-1)));
      if (hit) return hit;
    }
    throw new Error('当前 ComfyUI 缺少 FLUX.2 Klein 对应的 Qwen 3 '+(is9b?'8B':'4B')+' 文本编码器，请检查 text_encoders 后重新加载页面。');
  }

  async function renderFlux2Klein(options) {
    const { endpoint, checkpoint, prompt, sourceImage, guideImage, maskImage, slot, signal, onStatus } = options;
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('请先连接 ComfyUI。');
    if (typeof checkpoint !== 'string' || !/^flux[-_ ]?2[-_ ]?klein/i.test(checkpoint.trim())) {
      throw new Error('请选择 FLUX.2 Klein 系列模型。');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请先输入画面描述。');
    const validBlob = blob => blob instanceof Blob && blob.size > 0 && ['image/png', 'image/webp', 'image/jpeg'].includes(blob.type);
    if (sourceImage && !validBlob(sourceImage)) throw new Error('参考图需要有效的图像数据（PNG/WebP/JPEG）。');
    if (guideImage && !validBlob(guideImage)) throw new Error('机位白模引导图需要有效的图像数据（PNG/WebP/JPEG）。');
    if (maskImage && !validBlob(maskImage)) throw new Error('局部编辑蒙版需要有效的图像数据（PNG/WebP/JPEG）。');
    const width = Number.isInteger(options.width) && options.width >= 256 ? options.width : 768;
    const height = Number.isInteger(options.height) && options.height >= 256 ? options.height : 576;
    const seed = Number.isInteger(options.seed) && options.seed >= 0 ? options.seed : crypto.getRandomValues(new Uint32Array(1))[0];
    const steps = Number.isInteger(options.steps) && options.steps >= 2 && options.steps <= 16 ? options.steps : 4;
    const resolvedClip = options.clip || await resolveFlux2KleinClip(endpoint, checkpoint, signal);
    return runWorkflow({
      endpoint,
      inputBlob: sourceImage || null,
      guideBlob: guideImage || null,
      maskBlob: maskImage || null,
      slot,
      signal,
      onStatus,
      onProgress: options.onProgress,
      onPreview: options.onPreview,
      previewMethod: options.previewMethod || 'latent2rgb',
      pollInterval: options.cancelPending ? 180 : 450,
      timeoutMs: options.timeoutMs || (options.cancelPending ? LIVE_TIMEOUT_MS : undefined),
      cancelPending: options.cancelPending === true,
      build: (reference, guideReference, maskReference) => flux2KleinWorkflow({
        checkpoint: checkpoint.trim(),
        clip: resolvedClip,
        ...(options.vae ? { vae: options.vae } : {}),
        prompt, reference, guideReference, maskReference, seed, width, height, steps, anchorSketch: options.anchorSketch === true, fittedView: options.fittedView === true || options.grip === true,
        live: options.live === true || options.cancelPending === true
      })
    });
  }

  function hunyuan3dWorkflow({ checkpoint, image, bgModel = '', seed = 42, steps = 16, cfg = 5.5, octreeResolution = 256 }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const graph = {
      '1': node('ImageOnlyCheckpointLoader', { ckpt_name: checkpoint }),
      '2': node('LoadImage', { image }),
      // 等比缩放并白底居中留白到 1024×1024（Lanczos 清晰放大低分图），严格保持原产品长宽比与弧度，避免非方形图被拉伸或边缘部件被裁切。
      '24': node('ResizeAndPadImage', { image: ['2', 0], target_width: 1024, target_height: 1024, padding_color: 'white', interpolation: 'lanczos' }),
      '3': node('CLIPVisionEncode', { clip_vision: ['1', 1], image: ['24', 0], crop: 'none' }),
      '4': node('Hunyuan3Dv2Conditioning', { clip_vision_output: ['3', 0] }),
      '5': node('EmptyLatentHunyuan3Dv2', { resolution: 3072, batch_size: 1 }),
      '6': node('ModelSamplingAuraFlow', { model: ['1', 0], shift: 1.0 }),
      '7': node('KSampler', {
        model: ['6', 0], positive: ['4', 0], negative: ['4', 1], latent_image: ['5', 0],
        seed, steps, cfg, sampler_name: 'euler', scheduler: 'normal', denoise: 1.0
      }),
      '8': node('VAEDecodeHunyuan3D', { samples: ['7', 0], vae: ['1', 2], num_chunks: 8000, octree_resolution: octreeResolution }),
      '9': node('VoxelToMesh', { voxel: ['8', 0], algorithm: 'surface net', threshold: 0.6 }),
      '10': node('SaveGLB', { mesh: ['9', 0], filename_prefix: 'Wuying/mesh3d' })
    };
    if (bgModel) {
      // 先用 BiRefNet 抠出主体并铺在纯白 1024×1024 底上（resize_source=false 严格保比例），消除影棚地面投影被 3D 建出薄片残影的问题。
      graph['20'] = node('LoadBackgroundRemovalModel', { bg_removal_name: bgModel });
      graph['21'] = node('RemoveBackground', { image: ['24', 0], bg_removal_model: ['20', 0] });
      graph['22'] = node('EmptyImage', { width: 1024, height: 1024, batch_size: 1, color: 16777215 });
      graph['23'] = node('ImageCompositeMasked', { destination: ['22', 0], source: ['24', 0], x: 0, y: 0, resize_source: false, mask: ['21', 0] });
      graph['3'].inputs.image = ['23', 0];
    }
    return graph;
  }

  async function detectBgRemovalModel(endpoint, signal) {
    const base = endpointBase(endpoint);
    const list = await requestJson(base, '/models/background_removal', { signal }).catch(() => []);
    if (!Array.isArray(list)) return '';
    return list.find(n => typeof n === 'string' && /birefnet/i.test(n)) || list.find(n => typeof n === 'string' && n.trim()) || '';
  }

  async function detectHunyuan3DCheckpoint(endpoint, signal) {
    const base = endpointBase(endpoint);
    const list = await requestJson(base, '/models/checkpoints', { signal }).catch(() => []);
    if (!Array.isArray(list)) return null;
    const prefs = [/hunyuan3d.*v2.*fp16/i, /hunyuan_3d_v2\.1/i, /hunyuan3d/i];
    for (const re of prefs) {
      const hit = list.find(n => typeof n === 'string' && re.test(n));
      if (hit) return hit;
    }
    return null;
  }

  // Keep the product large in the vision encoder, regardless of the
  // photograph's margins. Weak mask edges still count towards the crop.
  function foregroundFrame(data,width,height){
    let x0=width,y0=height,x1=-1,y1=-1,count=0;
    for(let i=3;i<data.length;i+=4){
      if(data[i]<48)continue;
      const index=(i-3)/4,x=index%width,y=Math.floor(index/width);
      x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
      if(data[i]>=128)count++;
    }
    if(count<width*height*.015||count>width*height*.94)return null;
    const side=Math.ceil(Math.max(x1-x0+1,y1-y0+1)/.86);
    return {x:Math.round((x0+x1+1-side)/2),y:Math.round((y0+y1+1-side)/2),side};
  }

  async function frameProduct(sourceImage,endpoint,signal,foreground){
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
    async function load(blob,limit){
      const image=await createImageBitmap(blob);
      try{
        const scale=Math.min(1,limit/Math.max(image.width,image.height));
        canvas.width=Math.max(1,Math.round(image.width*scale));
        canvas.height=Math.max(1,Math.round(image.height*scale));
        ctx.drawImage(image,0,0,canvas.width,canvas.height);
      }finally{image.close()}
      return foregroundFrame(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
    }
    const png=c=>new Promise(resolve=>c.toBlob(resolve,'image/png'));
    let frame=await load(foreground||sourceImage,1536);
    if(!frame&&!foreground){
      const {blob}=await runImageTool({kind:'cutout',endpoint,sourceImage:await png(canvas),
        signal,slot:'reconstruct-mask-'+crypto.randomUUID()});
      frame=await load(blob,1536);
    }
    if(!frame)return null;
    const square=document.createElement('canvas');
    square.width=square.height=frame.side;
    const dst=square.getContext('2d');
    dst.fillStyle='#fff';dst.fillRect(0,0,frame.side,frame.side);
    dst.drawImage(canvas,-frame.x,-frame.y);
    const sample=document.createElement('canvas');
    sample.width=sample.height=256;
    const thumb=sample.getContext('2d');
    thumb.drawImage(canvas,-frame.x*256/frame.side,-frame.y*256/frame.side,
      canvas.width*256/frame.side,canvas.height*256/frame.side);
    const blob=await png(square);
    return blob?{blob,mask:thumb.getImageData(0,0,256,256)}:null;
  }

  async function reconstructHunyuan3D(options) {
    const { endpoint, sourceImage, checkpoint, seed = 42, steps = 16, cfg = 5.5, octreeResolution = 256, signal, onStatus } = options || {};
    signal?.throwIfAborted();
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('请先连接 ComfyUI。');
    if (!(sourceImage instanceof Blob) || !sourceImage.size) throw new Error('缺少可用于 3D 重建的图像。');
    const base = endpointBase(endpoint);
    const ckpt = checkpoint || await detectHunyuan3DCheckpoint(endpoint, signal);
    if (!ckpt) throw new Error('本机 ComfyUI 未安装 Hunyuan3D-2 单图 3D 重建模型。');
    const deadline = AbortSignal.timeout(180000);
    const genSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let framed=null;
    if(options.removeBg!==false&&typeof document!=='undefined'&&typeof createImageBitmap==='function'){
      onStatus?.('正在核对前景并居中主体，保留边缘细节…');
      framed=await frameProduct(sourceImage,endpoint,genSignal,options.foreground).catch(()=>null);
      genSignal.throwIfAborted();
    }
    onStatus?.('正在上传产品图进行单图 3D 重建…');
    const random = crypto.getRandomValues(new Uint32Array(2));
    const ext = framed ? '.png' : sourceImage.type === 'image/jpeg' ? '.jpg' : sourceImage.type === 'image/webp' ? '.webp' : '.png';
    const upload = new FormData();
    upload.set('image', framed?.blob||sourceImage, 'wuying-3d-' + random[0] + '-' + random[1] + ext);
    upload.set('type', 'input');
    upload.set('overwrite', 'false');
    const uploaded = await request(base, '/upload/image', genSignal, { method: 'POST', body: upload });
    if (typeof uploaded?.name !== 'string' || !uploaded.name) throw new Error('上传 3D 重建图像失败。');
    const imageName = uploaded.subfolder ? uploaded.subfolder + '/' + uploaded.name : uploaded.name;
    const bgModel = framed||options.removeBg === false ? '' : await detectBgRemovalModel(endpoint, genSignal).catch(() => '');
    onStatus?.(bgModel ? '正在 BiRefNet 抠图并运行 Hunyuan3D-2 生成真实 3D 白模…' : '正在运行 Hunyuan3D-2 生成真实 3D 白模…');
    const graph = hunyuan3dWorkflow({ checkpoint: ckpt, image: imageName, bgModel, seed, steps, cfg, octreeResolution });
    const queued = await request(base, '/prompt', genSignal, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph })
    });
    const promptId = queued?.prompt_id;
    if (typeof promptId !== 'string' || !promptId) throw new Error('提交 3D 重建任务失败。');
    let glbMeta = null;
    while (!glbMeta) {
      genSignal.throwIfAborted();
      await new Promise(r => setTimeout(r, 700));
      const hist = await requestJson(base, '/history/' + encodeURIComponent(promptId), { signal: genSignal }).catch(() => null);
      const entry = hist?.[promptId];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') {
        throw new Error('Hunyuan3D-2 3D 重建执行失败。');
      }
      const outs = entry.outputs || {};
      for (const nodeOut of Object.values(outs)) {
        if (!nodeOut || typeof nodeOut !== 'object') continue;
        for (const val of Object.values(nodeOut)) {
          if (Array.isArray(val)) {
            const hit = val.find(item => item && typeof item.filename === 'string' && /\.glb$/i.test(item.filename));
            if (hit) { glbMeta = hit; break; }
          }
        }
        if (glbMeta) break;
      }
      if (!glbMeta && entry.status?.completed) {
        throw new Error('Hunyuan3D-2 未输出 GLB 网格文件。');
      }
    }
    onStatus?.('正在载入真实 3D 网格…');
    const viewPath = '/view?filename=' + encodeURIComponent(glbMeta.filename)
      + '&subfolder=' + encodeURIComponent(glbMeta.subfolder || '')
      + '&type=' + encodeURIComponent(glbMeta.type || 'output');
    const glb = await request(base, viewPath, genSignal, { binary: true });
    if (!glb?.byteLength) throw new Error('3D 网格文件为空。');
    if(framed?.mask){
      onStatus?.('正在比对原图轮廓与模型朝向…');
      const {orientReconstruction}=await import('./product-glb.js');
      return {glb:orientReconstruction(glb,framed.mask),checkpoint:ckpt,filename:glbMeta.filename};
    }
    return { glb, checkpoint: ckpt, filename: glbMeta.filename };
  }

  // guide + controlnet：情境渲染时用草图约束选区内的造型（Scribble 需黑底白线，故反相）。
  function regionWorkflow({ checkpoint, prompt, negative, denoise, seed, image, mask, guide, controlnet, liveTier, controlStrength = .9 }) {
    const node = (class_type, inputs) => ({ class_type, inputs });
    const profile = distilledProfile(checkpoint);
    const turbo = profile.family === 'turbo';
    const lcm = profile.family === 'lcm';
    const fastDistilled = profile.distilled && !turbo && !lcm;
    const graph = {
      1: node('CheckpointLoaderSimple', { ckpt_name: checkpoint })
    };
    // 场景板的提示词比改图长得多，同样要分块编码，否则环境描述会被 77 token 截掉。
    const encode = (text, firstId, extraBase, combineBase) => encodeText(graph, node, text, firstId, extraBase, combineBase);
    const positive = encode(prompt, 2, 40, 70);
    const negativeInput = encode(negative || 'blurry, low quality, distorted edges, extra objects, text, watermark', 3, 50, 80);
    graph[4] = node('LoadImage', { image });
    graph[5] = node('LoadImage', { image: mask });
    graph[6] = node('ImageToMask', { image: ['5', 0], channel: 'red' });
    graph[7] = node('VAEEncode', { pixels: ['4', 0], vae: ['1', 2] });
    graph[8] = node('SetLatentNoiseMask', { samples: ['7', 0], mask: ['6', 0] });
    graph[9] = node('KSampler', {
      model: ['1', 0], positive, negative: negativeInput, latent_image: ['8', 0], seed, denoise,
      steps: liveTier
        ? (fastDistilled ? (profile.steps[liveTier] || profile.steps.balanced) : (turbo || lcm ? 5 : liveTier === 'speed' ? 6 : 12))
        : (fastDistilled ? profile.steps.final : turbo ? 9 : lcm ? 10 : 26),
      cfg: fastDistilled ? profile.cfg : turbo ? 1 : lcm ? 1.8 : 6.5,
      sampler_name: fastDistilled ? profile.sampler : lcm ? 'lcm' : 'dpmpp_2m',
      scheduler: fastDistilled ? profile.scheduler : turbo ? 'sgm_uniform' : 'karras'
    });
    graph[10] = node('VAEDecode', { samples: ['9', 0], vae: ['1', 2] });
    graph[SAVE_NODE_ID] = node('PreviewImage', { images: ['10', 0] });
    if (guide && controlnet) {
      graph[21] = node('LoadImage', { image: guide });
      const lineart = /line[ _-]?art|misto[ _-]?line/i.test(controlnet), canny = /canny/i.test(controlnet);
      if (canny) graph[22] = node('Canny', { image: ['21', 0], low_threshold: .2, high_threshold: .5 });
      else if (!lineart) graph[22] = node('ImageInvert', { image: ['21', 0] });
      graph[23] = node('ControlNetLoader', { control_net_name: controlnet });
      graph[24] = node('ControlNetApplyAdvanced', {
        positive, negative: negativeInput, control_net: ['23', 0], image: [graph[22] ? '22' : '21', 0],
        strength: controlStrength, start_percent: 0, end_percent: 1, vae: ['1', 2]
      });
      graph[9].inputs.positive = ['24', 0];
      graph[9].inputs.negative = ['24', 1];
    }
    return graph;
  }

  async function renderRegion({ endpoint, checkpoint, prompt, negative, denoise, sourceImage, maskImage, guideImage, controlnet, controlStrength, liveTier, slot, signal, onStatus, onProgress, onPreview, previewMethod, seed }) {
    signal?.throwIfAborted();
    if (!checkpoint?.trim() || !prompt?.trim()) throw new Error('请选择基础模型，并说明选区里要改什么。');
    if (!Number.isFinite(denoise) || denoise < .25 || denoise > .95) throw new Error('选区改动强度须在 25% 到 95% 之间。');
    if (![sourceImage, maskImage].every(blob => blob instanceof Blob && blob.type === 'image/png' && blob.size)) {
      throw new Error('改图需要 PNG 原图和同尺寸的选区遮罩。');
    }
    if (guideImage && !(guideImage instanceof Blob && guideImage.size)) throw new Error('草图控形图无效。');
    const control = guideImage && typeof controlnet === 'string' && controlnet.trim() ? controlnet.trim() : '';
    const samplingSeed = Number.isInteger(seed) && seed >= 0 ? seed : crypto.getRandomValues(new Uint32Array(1))[0];
    return runWorkflow({
      endpoint, inputBlob: sourceImage, maskBlob: maskImage, guideBlob: control ? guideImage : null, slot, signal, onStatus, onProgress,
      onPreview,
      previewMethod: previewMethod || 'auto',
      cancelPending: true, pollInterval: liveTier?180:600,
      build: (image, guide, mask) => regionWorkflow({ checkpoint, prompt, negative, denoise, seed: samplingSeed, image, mask, guide, controlnet: control, controlStrength, liveTier })
    });
  }

  // Adapted from ComfyArt's MIT-licensed cutout-birefnet and upscale-ultrasharp-4x workflows.
  function imageToolWorkflow({kind, image, model, size}) {
    const node=(class_type,inputs)=>({class_type,inputs});
    if(kind==='cutout'){
      return {
        '17':node('LoadImage',{image}),
        '19:14':node('LoadBackgroundRemovalModel',{bg_removal_name:model}),
        '19:13':node('RemoveBackground',{image:['17',0],bg_removal_model:['19:14',0]}),
        '19:15':node('InvertMask',{mask:['19:13',0]}),
        '19:16':node('JoinImageWithAlpha',{image:['17',0],alpha:['19:15',0]}),
        [SAVE_NODE_ID]:node('SaveImage',{filename_prefix:'wuying/cutout',images:['19:16',0]})
      };
    }
    const graph={'1':node('LoadImage',{image})};
    if(model){
      graph['2']=node('UpscaleModelLoader',{model_name:model});
      graph['3']=node('ImageUpscaleWithModel',{upscale_model:['2',0],image:['1',0]});
    }
    const scale=image=>node('ImageScale',{image,...size,upscale_method:'lanczos',crop:'disabled'});
    graph['4']=scale([model?'3':'1',0]);
    graph['5']=node('MaskToImage',{mask:['1',1]});
    graph['6']=scale(['5',0]);
    graph['7']=node('ImageToMask',{image:['6',0],channel:'red'});
    // LoadImage and JoinImageWithAlpha both use a mask whose 1 means transparent.
    graph['9']=node('JoinImageWithAlpha',{image:['4',0],alpha:['7',0]});
    graph[SAVE_NODE_ID]=node('SaveImage',{filename_prefix:'wuying/upscale',images:['9',0]});
    return graph;
  }

  async function runImageTool({kind,endpoint,sourceImage,size,slot,signal,onStatus}) {
    if(kind!=='cutout'&&kind!=='upscale') throw new Error('未知的本机图像工具。');
    if(!(sourceImage instanceof Blob)||!sourceImage.size||sourceImage.type!=='image/png'){
      throw new Error('图像工具需要有效的 PNG 源图。');
    }
    if(kind==='upscale'&&![size?.width,size?.height].every(value=>Number.isSafeInteger(value)&&value>0&&value<=4096)){
      throw new Error('放大后的长边须在 4096 像素以内。');
    }
    const cutout=kind==='cutout';
    const loader=cutout?'LoadBackgroundRemovalModel':'UpscaleModelLoader';
    const field=cutout?'bg_removal_name':'model_name';
    const pattern=cutout?/birefnet/i:/4x[-_ ]?ultrasharp/i;
    const schema=await request(endpointBase(endpoint),'/object_info/'+loader,signal).catch(error=>{
      if(error.status===404) return {};
      throw error;
    });
    const input=schema?.[loader]?.input?.required?.[field];
    const models=Array.isArray(input?.[0])?input[0]:input?.[1]?.options;
    const model=Array.isArray(models)?models.find(name=>typeof name==='string'&&pattern.test(name)):undefined;
    if(cutout&&!model) throw new Error('去除背景需要本机 ComfyUI 的 BiRefNet 模型与背景移除节点。');
    onStatus?.(cutout?'使用 BiRefNet 去除背景…':model?'使用 UltraSharp 放大…':'使用 Lanczos 放大…');
    return runWorkflow({endpoint,inputBlob:sourceImage,signal,onStatus,slot:slot||'image-tool',cancelPending:true,
      pollInterval:600,build:image=>imageToolWorkflow({kind,image,model,size})});
  }

  const api = { foregroundFrame, endpointBase, requestJson, testConnection, testKreaConnection, generate, renderLive, renderQwen, renderFlux2Klein, renderKrea, renderRegion, liveWorkflow, distilledProfile, liveLatentSize, qwenWorkflow, flux2KleinWorkflow, hunyuan3dWorkflow, detectHunyuan3DCheckpoint, reconstructHunyuan3D, kreaWorkflow, runImageTool, workflow };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.WuyingComfy = api;
}());
