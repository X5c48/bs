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

  function canUseLocalProxy() {
    try {
      if (typeof window === 'undefined' || !window.location) return false;
      return window.location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(window.location.hostname);
    } catch {
      return false;
    }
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
    const { image = false, empty = false, ...init } = options;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const allowProxy = canUseLocalProxy();

    const isProxyHandled = res => !!res && (res.headers?.get?.('x-comfy-proxied') === '1'
      || res.headers?.get?.('x-comfy-proxy-error') === '1'
      || res.status !== 404);

    const executeFetch = async () => {
      if (allowProxy && proxyPreferred.has(base)) {
        const proxied = await fetchViaProxy(base, path, requestSignal, init).catch(() => null);
        if (isProxyHandled(proxied)) return { response: proxied, viaProxy: true };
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
    // 分体式 Qwen-Image-2.1（diffusion + Qwen3VL 编码器 + VAE）合并进基础模型下拉。
    const qwen = (Array.isArray(diffusion) ? diffusion : [])
      .filter(name => typeof name === 'string' && /^qwen[_ ]?image[_ ]?2\.?1/i.test(name.split(/[\\/]/).at(-1)));
    return { checkpoints: [...checkpoints, ...qwen], controlnets, qwen };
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

  function liveWorkflow({input,quality,checkpoint,controlnet,strength,prompt,negative='',inputImage,colorGuide,seed,latentWidth=640,latentHeight=512,finalWidth=1280,finalHeight=1024,tier='balanced',endPercent,controlStrength,denoiseOverride,sketchPreview}) {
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
      if(lineControl)graph[14]=node('LoadImage',{image:colorGuide||inputImage});
      graph[scaleId]=node('ImageScale',{
        image:[lineControl?'14':'4',0],width:latentWidth,height:latentHeight,upscale_method:'lanczos',crop:'disabled'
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
      : cyberRealistic ? (tier === 'speed' ? (sketchPreview ? 10 : 8) : tier === 'quality' ? 20 : sketchPreview ? 14 : 12)
      : sketchPreview ? (tier === 'speed' ? 10 : tier === 'quality' ? 18 : 14)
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
    if(quality==='final'){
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
    graph[10]=node('VAEDecode',{samples:[quality==='final'?'13':'9',0],vae:['1',2]});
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
  // P9 升级：支持持续逐帧推送 TAESD 采样预览（不再发完第一帧就截断）并透传采样步数进度。
  // 首次直连遇 Comfy Desktop 403/CORS 拦截时自动切换同源 /api/comfy-proxy/ws，确保首帧即可看到实时采样预览。
  function openSamplingPreview(base, onPreview, signal, onProgress) {
    if ((!onPreview && !onProgress) || typeof WebSocket === 'undefined') return null;
    const targetUrl = new URL(base + '/ws');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(targetUrl.hostname)) return null;
    const clientId = crypto.randomUUID();
    const allowProxy = canUseLocalProxy();
    const buildUrl = viaProxy => {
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

    let socket = null, ready = false, closed = false, lastEmit = 0, settled = false;
    let resolveOpened;
    const opened = new Promise(resolve => { resolveOpened = resolve; });
    const finishOpen = () => { if (!settled) { settled = true; resolveOpened(); } };

    const handleMessage = event => {
      if (signal.aborted || closed) return;
      const bytes = event.data;
      if (typeof bytes === 'string') {
        if (!onProgress) return;
        try {
          const msg = JSON.parse(bytes);
          if (msg?.type === 'progress' && Number.isFinite(msg.data?.value) && Number.isFinite(msg.data?.max) && msg.data.max > 0) {
            onProgress(msg.data.value, msg.data.max);
          }
        } catch {}
        return;
      }
      if (!onPreview || !(bytes instanceof ArrayBuffer) || bytes.byteLength <= 8) return;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - lastEmit < 45) return;
      const header = new DataView(bytes), type = header.getUint32(0);
      let offset = 8, mime;
      if (type === 1) mime = header.getUint32(4) === 2 ? 'image/png' : 'image/jpeg';
      else if (type === 4) {
        offset += header.getUint32(4);
        if (offset >= bytes.byteLength) return;
        try { mime = JSON.parse(new TextDecoder().decode(bytes.slice(8, offset))).image_type; } catch { return; }
      }
      if (!['image/jpeg', 'image/png'].includes(mime)) return;
      lastEmit = now;
      onPreview(new Blob([bytes.slice(offset)], { type: mime }));
    };

    const connect = (viaProxy, allowFallback) => {
      if (closed || signal.aborted) { finishOpen(); return false; }
      let ws;
      try { ws = new WebSocket(buildUrl(viaProxy)); } catch {
        if (allowFallback) return connect(true, false);
        finishOpen();
        return false;
      }
      socket = ws;
      ws.binaryType = 'arraybuffer';
      ws.addEventListener('message', handleMessage);
      let failed = false;
      const onFail = () => {
        if (failed || ready) return;
        failed = true;
        if (allowFallback && !closed && !signal.aborted) {
          connect(true, false);
        } else {
          finishOpen();
        }
      };
      ws.addEventListener('open', () => {
        if (closed) { try { ws.close(); } catch {} return; }
        ready = true;
        if (viaProxy) rememberProxy(base);
        finishOpen();
      }, { once: true });
      ws.addEventListener('error', onFail, { once: true });
      ws.addEventListener('close', onFail, { once: true });
      return true;
    };

    const startProxy = allowProxy && proxyPreferred.has(base);
    if (!connect(startProxy, allowProxy && !startProxy)) return null;

    return {
      clientId,
      async ready() {
        await Promise.race([opened, delay(signal, 350)]);
        return ready && !!socket && socket.readyState === 1;
      },
      close() {
        closed = true;
        finishOpen();
        try { socket?.close(); } catch {}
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
      const name=liveSlot?'wuying-'+slot+'-'+label+'.png'
        :'wuying-'+label+'-'+random[0]+'-'+random[1]+'.png';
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
      // 在上传完成后再建 WS 预览连接：既能复用上传阶段已探测出的同源代理首选项，也避免上传期占用空闲连接。
      const progressCb=(onPreview||onProgress)?(step,total)=>{
        onProgress?.(step,total);
        onStatus?.('采样中 '+step+'/'+total+' 步…');
      }:null;
      sampling=openSamplingPreview(base,onPreview,generationSignal,progressCb);
      // Let an already submitted live request return its ID so Stop can cancel it.
      const preview=await sampling?.ready();
      const queued=await request(base,'/prompt',cancelPending?deadline:generationSignal,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:build(inputImage,colorGuide,maskImage),
          ...(preview?{client_id:sampling.clientId,extra_data:{preview_method:previewMethod}}:{})})
      });
      promptId=queued?.prompt_id;
      if(typeof promptId!=='string'||!promptId)throw new Error('ComfyUI 未返回任务编号。'+serverError(queued));
      generationSignal.throwIfAborted();
      onStatus?.('正在生成…');
      const output=await waitForImage(base,promptId,generationSignal,pollInterval);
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
    if(input!=='text'&&(!(sourceImage instanceof Blob)||!sourceImage.size||sourceImage.type!=='image/png')){
      throw new Error('画面输入需要有效的 PNG 数据。');
    }
    if(colorGuideImage&&(!(colorGuideImage instanceof Blob)||!colorGuideImage.size||colorGuideImage.type!=='image/png'
      ||input!=='sketch'||!controlnet))throw new Error('配色参考需为与草图控形图对齐的 PNG。');
    // 实时滑块上限 95%，不受 1.5 影响；出图链路的影响力可到 1.5，经 endPercent 提前截断。
    const strength=Math.min(1.5,Math.max(0,Number(options.strength)||0));
    const seed=Number.isInteger(options.seed)&&options.seed>=0?options.seed:crypto.getRandomValues(new Uint32Array(1))[0];
    return runWorkflow({endpoint,inputBlob:input==='text'?null:sourceImage,guideBlob:colorGuideImage,slot,signal,onStatus,onProgress:options.onProgress,
      cancelPending:true,pollInterval:quality==='live'?180:600,onPreview:quality==='live'?options.onPreview:undefined,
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
  function qwenWorkflow({ checkpoint, clip = 'qwen3vl_8b_int8_convrot.safetensors', vae = 'qwen_image_2.1_vae_bf16.safetensors', prompt, negative = '', reference, reference2, seed = 0, resolution = 1024, steps = 8 }) {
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
      '11': node('SaveImage', { images: ['12', 0], filename_prefix: 'Wuying/qwen21' })
    };
    if (reference) {
      graph['14'] = node('LoadImage', { image: reference });
      graph['5'].inputs['images.image_1'] = ['14', 0];
    }
    if (reference2) {
      graph['15'] = node('LoadImage', { image: reference2 });
      graph['5'].inputs[reference ? 'images.image_2' : 'images.image_1'] = ['15', 0];
    }
    return graph;
  }

  async function renderQwen(options) {
    const { endpoint, checkpoint, prompt, negative = '', sourceImage, guideImage, images, slot, signal, onStatus } = options;
    const primaryBlob = sourceImage || images?.image_1 || null;
    const secondaryBlob = guideImage || images?.image_2 || null;
    if (typeof endpoint !== 'string' || !endpoint.trim()) throw new Error('请先连接 ComfyUI。');
    if (typeof checkpoint !== 'string' || !/^qwen[_ ]?image[_ ]?2\.?1/i.test(checkpoint.trim())) {
      throw new Error('请选择 Qwen-Image-2.1 系列模型。');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('请先输入画面描述。');
    if (primaryBlob && (!(primaryBlob instanceof Blob) || !primaryBlob.size || primaryBlob.type !== 'image/png')) {
      throw new Error('参考图需要有效的 PNG 数据。');
    }
    if (secondaryBlob && (!(secondaryBlob instanceof Blob) || !secondaryBlob.size || secondaryBlob.type !== 'image/png')) {
      throw new Error('第二张结构参考图需要有效的 PNG 数据。');
    }
    const resolution = Number.isInteger(options.resolution) && options.resolution >= 256 && options.resolution <= 4096
      ? options.resolution : 1024;
    const seed = Number.isInteger(options.seed) && options.seed >= 0
      ? options.seed : crypto.getRandomValues(new Uint32Array(1))[0];
    // 质量档加步是唯一还能挖的画质余量（Turbo 默认 8 步）；实时帧固定 8 步保响应。
    const steps = Number.isInteger(options.steps) && options.steps >= 4 && options.steps <= 24 ? options.steps : 8;
    return runWorkflow({
      endpoint, inputBlob: primaryBlob, guideBlob: secondaryBlob, slot, signal, onStatus, onProgress: options.onProgress, pollInterval: options.cancelPending ? 300 : 600,
      onPreview: options.onPreview,
      previewMethod: options.previewMethod || 'latent2rgb',
      timeoutMs: options.timeoutMs || (options.cancelPending ? LIVE_TIMEOUT_MS : undefined),
      // 实时通道（Qwen 慢速预览）需要取消挂起任务；默认保持旧行为。
      cancelPending: options.cancelPending === true,
      build: (reference, reference2) => qwenWorkflow({ checkpoint: checkpoint.trim(), prompt, negative, reference, reference2, seed, resolution, steps })
    });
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
      onPreview: liveTier ? onPreview : undefined,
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

  const api = { endpointBase, requestJson, testConnection, testKreaConnection, generate, renderLive, renderQwen, renderKrea, renderRegion, liveWorkflow, distilledProfile, liveLatentSize, qwenWorkflow, kreaWorkflow, runImageTool, workflow };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.WuyingComfy = api;
}());
