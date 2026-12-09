// 场景板（P8）：把产品放进真实场景，边摆边出照片级效果。
// 定位见整体规划 6.4 第 5 阶段：左侧场景板，右侧实时帧，产品保护靠分区去噪。
//
// 这一层的原则是「保形交给合成，不交给提示词」：
// 产品像素先由 canvas 精确摆放、精确抠图，生成模型只负责重新打光和重画场景。
// 所以几何与抠图都写成纯函数，能被单测覆盖；只有真正的画图才碰 canvas。
(function () {
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
  const round = n => Math.round(n);

  // ── 预设 ────────────────────────────────────────────────────────
  // 光照预设决定「光从哪来、影子多硬」，是场景板里最影响真实感的一档。
  const lightingPresets = [
    { id: 'studio', label: '棚拍', prompt: 'studio product photography, large soft box from upper left, seamless neutral backdrop, even fill light, soft round contact shadow' },
    { id: 'daylight', label: '日光', prompt: 'outdoor natural daylight, soft sun from upper right, warm neutral white balance, crisp long cast shadow' },
    { id: 'night', label: '夜景', prompt: 'night time scene, warm practical light sources, deep shadows, cool blue ambient, gentle rim light on the subject edge' },
    { id: 'window', label: '窗光', prompt: 'diffused window light from the left, soft shadow falloff, bright airy interior' }
  ];

  // 内置场景：纯色块搭出来，不依赖外部图片。地块用 y 起点决定地平线高度。
  const sampleScenes = [
    { id: 'studio', label: '棚拍', backdrop: '#f0eeea', blocks: [
      { x: 0, y: .74, w: 1, h: .26, color: '#dedad2' }
    ] },
    { id: 'desk', label: '木桌面', backdrop: '#dcd4c6', blocks: [
      { x: 0, y: .6, w: 1, h: .4, color: '#b18a5f' },
      { x: 0, y: .56, w: 1, h: .05, color: '#8d6a47' }
    ] },
    { id: 'wall', label: '灰墙', backdrop: '#c9c6c0', blocks: [
      { x: 0, y: .7, w: 1, h: .3, color: '#a7a39c' }
    ] },
    { id: 'outdoor', label: '户外草地', backdrop: '#cfe0ea', blocks: [
      { x: 0, y: .64, w: 1, h: .36, color: '#a6bb8b' }
    ] }
  ];

  // 材质标签：只补一句材质描述，不改产品结构。
  const materialTags = [
    { id: 'matte', label: '磨砂塑料', prompt: 'matte injection-moulded plastic with fine grain' },
    { id: 'brushed', label: '拉丝金属', prompt: 'brushed aluminium with fine directional streaks' },
    { id: 'glass', label: '透明玻璃', prompt: 'clear glass with soft refraction and clean highlights' },
    { id: 'wood', label: '哑光木', prompt: 'matte lacquered wood with visible grain' },
    { id: 'fabric', label: '软织物', prompt: 'soft woven fabric with shallow folds' },
    { id: 'ceramic', label: '陶瓷釉面', prompt: 'glazed ceramic with a smooth satin surface' }
  ];

  // ── 数据模型 ────────────────────────────────────────────────────
  function emptyScene() {
    return {
      version: 1,
      backdrop: '#f0eeea',
      blocks: [],
      props: [],
      // 自由手绘色块笔迹（Krea 实时画笔）：points 存归一化 0..1 坐标，layer 为 'back'（地面/背景）或 'front'（前景/人物）。
      strokes: [],
      // 产品对象：x/y 是「底边中点」的归一化位置，缩放时产品始终站在这条地线上。
      product: null,
      prompt: '',
      lighting: 'studio',
      material: '',
      scene: 'studio',
      strength: .68,
      seed: 0
    };
  }

  function normalizeStroke(stroke) {
    if (!stroke || typeof stroke !== 'object' || !Array.isArray(stroke.points) || !stroke.points.length) return null;
    const points = stroke.points
      .filter(p => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
      .map(p => ({ x: clamp(Number(p.x), 0, 1), y: clamp(Number(p.y), 0, 1) }));
    if (!points.length) return null;
    return {
      id: typeof stroke.id === 'string' && stroke.id ? stroke.id : 'stroke-' + Math.random().toString(36).slice(2, 9),
      color: typeof stroke.color === 'string' && stroke.color ? stroke.color : '#d64538',
      size: clamp(Number(stroke.size) || .04, .004, .35),
      opacity: clamp(Number.isFinite(Number(stroke.opacity)) ? Number(stroke.opacity) : 1, .05, 1),
      erase: !!stroke.erase,
      layer: stroke.layer === 'back' ? 'back' : 'front',
      points
    };
  }

  function normalizeScene(input) {
    const base = emptyScene();
    if (!input || typeof input !== 'object') return base;
    return {
      ...base,
      ...input,
      backdrop: typeof input.backdrop === 'string' && input.backdrop ? input.backdrop : base.backdrop,
      strength: clamp(Number.isFinite(Number(input.strength)) ? Number(input.strength) : base.strength, .35, .92),
      blocks: Array.isArray(input.blocks) ? input.blocks.filter(block => block && block.color).map((block, idx) => ({
        ...block,
        id: typeof block.id === 'string' && block.id ? block.id : 'block-' + idx
      })) : [],
      props: Array.isArray(input.props) ? input.props.filter(prop => prop && prop.blobId) : [],
      strokes: Array.isArray(input.strokes) ? input.strokes.map(normalizeStroke).filter(Boolean) : [],
      product: input.product && input.product.blobId ? { ...input.product } : null
    };
  }

  function newProduct({ blobId, source = 'mold', x = .5, y = .78, scale = .55, rotate = 0, angle = null }) {
    return { blobId, source, x, y, scale, rotate, angle, shadow: true };
  }

  function newBlock({ color = '#b18a5f', x = 0, y = .62, w = 1, h = .38 } = {}) {
    return { id: 'block-' + Math.random().toString(36).slice(2, 9), color, x, y, w, h };
  }

  function newProp({ blobId, x = .32, y = .74, scale = .36, rotate = 0, name = '' }) {
    return { id: 'prop-' + Math.random().toString(36).slice(2, 9), blobId, x, y, scale, rotate, name, shadow: true };
  }

  function newStroke({ color = '#d64538', size = .04, opacity = 1, erase = false, layer = 'front', points = [] } = {}) {
    return {
      id: 'stroke-' + Math.random().toString(36).slice(2, 9),
      color,
      size: clamp(Number(size) || .04, .004, .35),
      opacity: clamp(Number.isFinite(Number(opacity)) ? Number(opacity) : 1, .05, 1),
      erase: !!erase,
      layer: layer === 'back' ? 'back' : 'front',
      points: Array.isArray(points) ? points.map(p => ({ x: clamp(Number(p.x), 0, 1), y: clamp(Number(p.y), 0, 1) })) : []
    };
  }

  // ── 纯几何 ──────────────────────────────────────────────────────
  // scale 是「产品高度占画布高度的比例」，所以换画幅时产品不变形。
  function productBox(product, canvasWidth, canvasHeight, imageWidth, imageHeight) {
    if (!product || !(imageWidth > 0) || !(imageHeight > 0)) return null;
    const height = clamp(product.scale, .02, 1.6) * canvasHeight;
    const width = height * (imageWidth / imageHeight);
    const centerX = clamp(product.x, 0, 1) * canvasWidth;
    const baseY = clamp(product.y, 0, 1) * canvasHeight;
    return {
      centerX,
      baseY,
      width,
      height,
      left: centerX - width / 2,
      top: baseY - height,
      right: centerX + width / 2,
      bottom: baseY
    };
  }

  // 自由手绘笔迹包围盒与平移/缩放纯函数（支持选择模式下拖动与四角缩放涂抹色块）
  function strokeBounds(stroke, canvasWidth, canvasHeight) {
    if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length || !(canvasWidth > 0) || !(canvasHeight > 0)) return null;
    const pad = Math.max(4, (Number(stroke.size) || .04) * Math.min(canvasWidth, canvasHeight) * 0.5);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of stroke.points) {
      const px = p.x * canvasWidth, py = p.y * canvasHeight;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const left = minX - pad, top = minY - pad, right = maxX + pad, bottom = maxY + pad;
    const width = Math.max(12, right - left), height = Math.max(12, bottom - top);
    return { left, top, right: left + width, bottom: top + height, width, height, centerX: left + width / 2, centerY: top + height / 2 };
  }

  function moveStroke(stroke, dxNorm, dyNorm) {
    if (!stroke || !Array.isArray(stroke.points)) return stroke;
    return {
      ...stroke,
      points: stroke.points.map(p => ({
        x: clamp(p.x + dxNorm, 0, 1),
        y: clamp(p.y + dyNorm, 0, 1)
      }))
    };
  }

  function scaleStroke(stroke, scaleX, scaleY, centerXNorm, centerYNorm) {
    if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length) return stroke;
    const sx = clamp(Number(scaleX) || 1, .15, 4);
    const sy = clamp(Number(scaleY) || 1, .15, 4);
    const sizeScale = Math.sqrt(sx * sy);
    return {
      ...stroke,
      size: clamp((Number(stroke.size) || .04) * sizeScale, .004, .35),
      points: stroke.points.map(p => ({
        x: clamp(centerXNorm + (p.x - centerXNorm) * sx, 0, 1),
        y: clamp(centerYNorm + (p.y - centerYNorm) * sy, 0, 1)
      }))
    };
  }

  // 归一化包围盒：给分区去噪算「产品占多少画面」用，和画布尺寸无关。
  function boxRatio(box, canvasWidth, canvasHeight) {
    if (!box) return { x: 0, y: 0, w: 0, h: 0, area: 0 };
    const x = clamp(box.left / canvasWidth, 0, 1);
    const y = clamp(box.top / canvasHeight, 0, 1);
    const w = clamp((box.right - box.left) / canvasWidth, 0, 1);
    const h = clamp((box.bottom - box.top) / canvasHeight, 0, 1);
    return { x, y, w, h, area: w * h };
  }

  // ── 白底抠图（纯函数）─────────────────────────────────────────────
  // 白模和棚拍稿都是「浅色背景 + 有明暗的产品」，从四边做连通填充比按亮度阈值稳：
  // 产品暗面不会被误判成背景，背景里的小亮点也不会被误判成产品。
  function whiteBackdropAlpha(data, width, height, options = {}) {
    const tolerance = options.tolerance ?? 30;
    const alpha = new Uint8ClampedArray(width * height);
    if (!width || !height) return alpha;

    // 背景色取四边像素的中位数，避免某个角被产品压住时整体跑偏。
    const edgeSamples = [];
    for (let x = 0; x < width; x += Math.max(1, round(width / 64))) {
      edgeSamples.push((0 * width + x) * 4, ((height - 1) * width + x) * 4);
    }
    for (let y = 0; y < height; y += Math.max(1, round(height / 64))) {
      edgeSamples.push((y * width + 0) * 4, (y * width + width - 1) * 4);
    }
    const median = channel => {
      const values = edgeSamples.map(index => data[index + channel]).sort((a, b) => a - b);
      return values[values.length >> 1] || 0;
    };
    const seed = [median(0), median(1), median(2)];
    const rowColors=Array.from({length:height},(_,y)=>{
      const l=(y*width)*4,r=(y*width+width-1)*4;
      const left=[data[l],data[l+1],data[l+2]],right=[data[r],data[r+1],data[r+2]];
      return left.every((v,i)=>Math.abs(v-right[i])<=22)?left.map((v,i)=>(v+right[i])/2):seed;
    });
    const near = index => {
      const row=rowColors[Math.floor(index/(4*width))];
      const dr = data[index] - row[0], dg = data[index + 1] - row[1], db = data[index + 2] - row[2];
      // 加权距离：人眼对绿更敏感，白底产品通常偏暖或偏冷，加权后不容易漏抠。
      return (.3 * dr * dr + .59 * dg * dg + .11 * db * db) <= tolerance * tolerance;
    };

    // 先从四边把连通的背景点灌满。
    const background = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    let tail = 0;
    const push = index => {
      if (background[index] || !near(index * 4)) return;
      background[index] = 1;
      queue[tail++] = index;
    };
    for (let x = 0; x < width; x += 1) { push(x); push((height - 1) * width + x); }
    for (let y = 0; y < height; y += 1) { push(y * width); push(y * width + width - 1); }
    for (let head = 0; head < tail; head += 1) {
      const index = queue[head];
      const x = index % width, y = (index - x) / width;
      if (x > 0) push(index - 1);
      if (x < width - 1) push(index + 1);
      if (y > 0) push(index - width);
      if (y < height - 1) push(index + width);
    }

    for (let index = 0; index < width * height; index += 1) alpha[index] = background[index] ? 0 : 255;

    // 边缘一圈做羽化，贴进场景后才不会有硬边。
    const feathered = new Uint8ClampedArray(alpha);
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const index = y * width + x;
        let sum = 0;
        for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) sum += alpha[index + dy * width + dx];
        // 只柔化边界（周围 9 点里既有前景又有背景），内部和外部保持原值。
        const average = sum / 9;
        feathered[index] = (average > 4 && average < 251) ? average : alpha[index];
      }
    }
    return feathered;
  }

  // 遮罩是「产品区域 + 外扩」：外扩给生成模型留出重新打光、落影的空间。
  function dilateMask(alpha, width, height, radius = 6) {
    const out = new Uint8ClampedArray(alpha);
    if (radius <= 0) return out;
    const step = Math.max(1, round(radius / 2));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (alpha[y * width + x] > 8) continue;
        let found = false;
        for (let dy = -radius; dy <= radius && !found; dy += step) {
          for (let dx = -radius; dx <= radius; dx += step) {
            const ny = y + dy, nx = x + dx;
            if (ny < 0 || ny >= height || nx < 0 || nx >= width) continue;
            if (alpha[ny * width + nx] > 200) { found = true; break; }
          }
        }
        if (found) out[y * width + x] = 255;
      }
    }
    return out;
  }

  function invertMask(alpha, length) {
    const out = new Uint8ClampedArray(length);
    for (let index = 0; index < length; index += 1) out[index] = 255 - alpha[index];
    return out;
  }

  // 轮廓：遮罩的梯度。生成时作 ControlNet 条件，保证场景怎么重画产品边缘都不跑。
  function outlineFromMask(alpha, width, height, threshold = 60) {
    const out = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        const right = x < width - 1 ? alpha[index + 1] : alpha[index];
        const down = y < height - 1 ? alpha[index + width] : alpha[index];
        const edge = Math.abs(alpha[index] - right) + Math.abs(alpha[index] - down) > threshold;
        const value = edge ? 0 : 255;
        out[index * 4] = value;
        out[index * 4 + 1] = value;
        out[index * 4 + 2] = value;
        out[index * 4 + 3] = 255;
      }
    }
    return out;
  }

  // ── 提示词编译（纯函数）─────────────────────────────────────────
  const lightingPrompt = id => (lightingPresets.find(item => item.id === id) || lightingPresets[0]).prompt;
  const materialPrompt = id => (materialTags.find(item => item.id === id) || {}).prompt || '';

  function scenePrompt(scene, extra = '') {
    const state = normalizeScene(scene);
    const light = lightingPrompt(state.lighting);
    const material = materialPrompt(state.material);
    const isClayProxy = state.product?.source === 'block' || state.product?.source === 'mold';
    const finishDirective = isClayProxy
      ? (material
        ? 'Transform the gray/white 3D block proxy into a complete, finished, photorealistic manufactured physical product with smooth solid surfaces, crisp bevels and no wireframe seams.'
        : 'Transform the 3D block proxy into a smooth, clean matte white industrial design clay model with refined bevels, continuous solid surfaces and studio AO shading, eliminating any wireframe lines or faceted paper-craft seams.')
      : 'Keep its silhouette, proportions and parts exactly as in the reference placement.';
    const strokeDirective = state.strokes.length
      ? 'Treat any rough hand-drawn brush strokes and flat color blocks strictly as loose placement and color cues—do NOT trace their crude blob outlines; creatively reimagine them into natural, full, physically realistic real-world objects (e.g. naturally draped fabric, foliage, surfaces) integrated into a rich, complete photographed environment with natural depth, sky/background bokeh, and realistic textures.'
      : 'Replace flat background color blocks with a rich, deeply detailed, natural real-world photographed environment with realistic textures, atmosphere, and soft cinematic depth of field.';
    return [
      'A single real physical product placed naturally in a rich, complete photographed real-world scene.',
      finishDirective,
      strokeDirective,
      'Match the scene lighting direction, perspective, contact shadow and colour temperature.',
      light,
      material,
      String(state.prompt || '').trim(),
      String(extra || '').trim(),
      'Editorial commercial product photography, rich natural environment details, realistic depth of field, sharp focus on the product.'
    ].filter(Boolean).join(' ');
  }

  // 负向词要盯住「产品变形」「多出物体」与「照描涂鸦笔触」。
  const sceneNegative = 'extra products, duplicate object, second copy of the product, distorted silhouette, ' +
    'warped shape, melted edges, floating object, missing shadow, wrong scale, deformed parts, wireframe lines, origami paper model, cracked facets, ' +
    'literal brush stroke, painted blob shape, crude doodle outline, flat solid color background, display case, box around product, artificial frame, shelving around product, ' +
    'text, watermark, signature, lowres, worst quality, low quality, jpeg artifacts, blurry, clutter';

  function sceneQwenPrompt(scene, extra = '') {
    const state = normalizeScene(scene);
    const lightingMap = {
      studio: '柔和专业影棚自然光，真实细腻的接触阴影与层次丰富的漫反射光影',
      daylight: '明亮自然的户外日光，柔和云层与通透大气光感，清晰自然的投影与景深虚化',
      night: '夜晚柔和环境光与温暖实用灯光，层次分明的暗部、环境光晕与轮廓高光',
      window: '柔和明亮的室内自然窗光，空气感通透，细腻光斑与柔和衰减阴影'
    };
    const materialLabel = (materialTags.find(t => t.id === state.material) || {}).label || '';
    const sceneLabel = (sampleScenes.find(s => s.id === state.scene) || {}).label || '';
    const userDesc = [state.prompt, extra].map(t => String(t || '').trim()).filter(Boolean).join('，');
    const isClayProxy = state.product?.source === 'block' || state.product?.source === 'mold';
    const strength = clamp(Number.isFinite(Number(state.strength)) ? Number(state.strength) : .68, .35, .92);
    const envRichness = strength >= 0.75
      ? '请大胆丰满整个周围环境与景深层次，补充自然远景虚化、真实材质肌理、环境光反射与富有电影感的实景细节，彻底摆脱平涂背景板和粗糙草图感。'
      : strength <= 0.52
        ? '在保持大致构图与色调分区的前提下，消除粗糙笔刷边缘与平涂色块感，转化为自然细腻的真实材质与光影。'
        : '请将平涂背景与粗略草图全面升维为完整、自然、富有景深层次的真实实景摄影环境，补充真实的天空/背景虚化、细腻地面肌理与自然环境细节，绝不要停留在平涂色块或粗糙涂抹的观感。';
    const parts = [
      '以图1作为场景构图与主色调参考，生成一张高度真实、画面完整、富有氛围感的商业级实景摄影作品（不要机械照搬平涂背景与粗糙手绘边缘）。',
      userDesc ? '场景与环境：' + userDesc + '。' : (sceneLabel ? '场景与环境：' + sceneLabel + '真实实景环境。' : '场景与环境：真实自然的摄影环境。'),
      envRichness,
      '光照氛围：' + (lightingMap[state.lighting] || lightingMap.studio) + '。'
    ];
    if (isClayProxy) {
      if (materialLabel) {
        parts.push('将图1中的产品体块完整渲染为成品级真实工业产品，主产品表面材质呈现真实的' + materialLabel + '质感，曲面平滑饱满、倒角利落，彻底消除体块拼缝黑线、多边形折面与折纸/线框感。');
      } else {
        parts.push('将图1中的产品体块转化为极高精度的工业设计实心哑光纯白油泥白模（White Clay Model）：通体细腻均匀的哑光白/暖白雕塑油泥质感，曲面平滑完整、边缘倒角精致，带自然缝隙环境光遮蔽（AO），彻底消除黑线框、碎面与纸模拼贴感。');
      }
    } else if (materialLabel) {
      parts.push('主产品表面材质呈现真实的' + materialLabel + '质感。');
    }
    if (state.strokes.length) {
      const hasBack = state.strokes.some(s => !s.erase && s.layer === 'back');
      const hasFront = state.strokes.some(s => !s.erase && s.layer !== 'back');
      const layerHint = hasBack && !hasFront
        ? '图1中的手绘色块位于产品下方/背景层，请让产品完整稳稳摆放在其上方，严禁让毛毯、地面或背景元素遮挡产品主体。'
        : hasFront && !hasBack
          ? '严格遵守图1的前后遮挡层级关系：位于产品前方的手绘元素保持在前景，未被遮挡的产品区域保持完整。'
          : '严格遵守图1的前后遮挡层级关系：垫在产品下方的色块作为承托面/背景不遮挡产品，盖在产品前方的色块位于前景。';
      parts.push('将图1中的手绘彩色笔触仅作为大致的区域位置与主色调灵感参考——切勿死板照描粗糙的笔刷形状或怪异团块边缘，请将其自然重构为形态舒展、褶皱或结构合乎物理规律的真实物体与环境元素（例如自然铺展垂落的织物毛毯、自然生长的草木纹理或完整真实的道具），与整幅真实环境无缝融为一体。' + layerHint);
    }
    if (state.product || state.props.length) {
      parts.push('严格锁定图1中所有已摆放产品与素材物体的精确位置、尺寸比例、旋转朝向、拍摄视角、轮廓造型与部件结构，不偏移、不缩放、不镜像、不翻转朝向，仅将其与地面、背景和真实环境元素自然融合，补齐真实物理光照、环境反射与贴地接触阴影。');
    }
    parts.push('真实相机实拍质感，前景背景自然景深虚化，产品边缘锐利清晰，色彩高级和谐，无拼贴割裂感，无涂鸦笔刷痕迹，无文字水印。');
    return parts.join(' ');
  }

  // 稳定签名：用于实时渲染去重，防止重复事件或无效微抖动触发冗余 GPU 采样。
  function sceneSignature(scene, size = {}, extra = '') {
    const state = normalizeScene(scene);
    const r = n => Math.round((Number(n) || 0) * 1000) / 1000;
    const payload = {
      w: Math.round(Number(size?.width) || 0),
      h: Math.round(Number(size?.height) || 0),
      bg: state.backdrop,
      sc: state.scene,
      lt: state.lighting,
      mt: state.material,
      pr: String(state.prompt || '').trim(),
      ex: String(extra || '').trim(),
      st: r(state.strength),
      sd: Number(state.seed) || 0,
      p: state.product ? [
        state.product.cutoutBlobId || state.product.blobId,
        r(state.product.x), r(state.product.y), r(state.product.scale), r(state.product.rotate),
        state.product.shadow !== false ? 1 : 0
      ] : null,
      b: state.blocks.map(b => [b.color, r(b.x), r(b.y), r(b.w), r(b.h)]),
      o: state.props.map(p => [p.blobId, r(p.x), r(p.y), r(p.scale), r(p.rotate)]),
      k: state.strokes.map(s => [
        s.id, s.color, r(s.size), r(s.opacity), s.erase ? 1 : 0, s.layer,
        s.points.length,
        r(s.points[0]?.x), r(s.points[0]?.y),
        r(s.points[s.points.length - 1]?.x), r(s.points[s.points.length - 1]?.y)
      ])
    };
    return JSON.stringify(payload);
  }

  let sharedStrokeScratch = null;
  function renderStrokes(context, strokes, width, height, layerFilter = null) {
    const list = (Array.isArray(strokes) ? strokes : []).filter(stroke => {
      if (!stroke || !Array.isArray(stroke.points) || !stroke.points.length) return false;
      if (layerFilter && (stroke.layer || 'front') !== layerFilter) return false;
      return true;
    });
    if (!list.length) return;
    const w = Math.max(1, round(width)), h = Math.max(1, round(height));
    if (!sharedStrokeScratch) sharedStrokeScratch = canvasOf(w, h);
    if (sharedStrokeScratch.width !== w || sharedStrokeScratch.height !== h) {
      sharedStrokeScratch.width = w;
      sharedStrokeScratch.height = h;
    }
    const ctx = sharedStrokeScratch.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const unit = Math.min(w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const stroke of list) {
      const pts = stroke.points;
      const radius = Math.max(2, (Number(stroke.size) || .04) * unit);
      ctx.save();
      ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
      ctx.globalAlpha = stroke.erase ? 1 : clamp(Number.isFinite(Number(stroke.opacity)) ? Number(stroke.opacity) : 1, .05, 1);
      ctx.strokeStyle = stroke.color || '#d64538';
      ctx.fillStyle = stroke.color || '#d64538';
      ctx.lineWidth = radius;
      if (pts.length === 1) {
        ctx.beginPath();
        ctx.arc(pts[0].x * w, pts[0].y * h, radius / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, pts[0].y * h);
        for (let i = 1; i < pts.length - 1; i += 1) {
          const mx = (pts[i].x + pts[i + 1].x) * .5 * w;
          const my = (pts[i].y + pts[i + 1].y) * .5 * h;
          ctx.quadraticCurveTo(pts[i].x * w, pts[i].y * h, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last.x * w, last.y * h);
        ctx.stroke();
      }
      ctx.restore();
    }
    context.drawImage(sharedStrokeScratch, 0, 0);
  }

  // ── canvas 工具 ────────────────────────────────────────────────
  function canvasOf(width, height) {
    const element = document.createElement('canvas');
    element.width = Math.max(1, round(width));
    element.height = Math.max(1, round(height));
    return element;
  }
  const toPng = element => new Promise((resolve, reject) => {
    element.toBlob(blob => blob ? resolve(blob) : reject(new Error('画布无法导出。')), 'image/png');
  });

  function alphaBounds(alpha,width,height){
    let left=width,top=height,right=-1,bottom=-1;
    for(let i=0;i<alpha.length;i++){
      if(alpha[i]<128) continue;
      const x=i%width,y=Math.floor(i/width);
      left=Math.min(left,x);right=Math.max(right,x);
      top=Math.min(top,y);bottom=Math.max(bottom,y);
    }
    return right<0?null:{left,top,right:right+1,bottom:bottom+1};
  }

  // 解码 + 抠图 LRU 缓存（上限 16 项）：拖动/画笔高频合成时避免每帧重复解码和全图 BFS 抠图。
  const PREPARED_CACHE_LIMIT = 16;
  const preparedCache = new Map();
  function releaseCanvas(el) {
    if (!el) return;
    el.width = 0;
    el.height = 0;
  }
  function clearPreparedCache() {
    for (const entry of preparedCache.values()) releaseCanvas(entry?.canvas);
    preparedCache.clear();
    if (sharedStrokeScratch) { releaseCanvas(sharedStrokeScratch); sharedStrokeScratch = null; }
  }
  function getCachedPrepared(cacheKey) {
    if (!cacheKey || !preparedCache.has(cacheKey)) return null;
    const hit = preparedCache.get(cacheKey);
    preparedCache.delete(cacheKey);
    preparedCache.set(cacheKey, hit);
    return hit;
  }
  function setCachedPrepared(cacheKey, value) {
    if (!cacheKey || !value) return;
    if (preparedCache.has(cacheKey)) preparedCache.delete(cacheKey);
    preparedCache.set(cacheKey, value);
    while (preparedCache.size > PREPARED_CACHE_LIMIT) {
      const oldestKey = preparedCache.keys().next().value;
      const oldest = preparedCache.get(oldestKey);
      preparedCache.delete(oldestKey);
      releaseCanvas(oldest?.canvas);
    }
  }

  // 解码 + 抠图：已经有 alpha 的图直接用，白底图走连通填充。
  async function prepareProduct(blob, options = {}) {
    const cacheKey = options.cacheKey ? String(options.cacheKey) : '';
    const cached = getCachedPrepared(cacheKey);
    if (cached) return cached;
    const bitmap = await createImageBitmap(blob);
    try {
      const width = bitmap.width, height = bitmap.height;
      const element = canvasOf(width, height);
      const context = element.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, 0, 0);
      const pixels = context.getImageData(0, 0, width, height);
      const corners = [0, (width - 1) * 4, (height - 1) * width * 4, ((height - 1) * width + width - 1) * 4];
      const transparent = corners.every(index => pixels.data[index + 3] < 12);
      let alpha;
      if (transparent) {
        alpha = new Uint8ClampedArray(width * height);
        for (let index = 0; index < width * height; index += 1) alpha[index] = pixels.data[index * 4 + 3];
      } else {
        alpha = whiteBackdropAlpha(pixels.data, width, height, options);
        for (let index = 0; index < width * height; index += 1) pixels.data[index * 4 + 3] = alpha[index];
      }
      context.putImageData(pixels, 0, 0);
      const result = { canvas: element, alpha, width, height, bounds: alphaBounds(alpha, width, height), cutout: !transparent };
      if (cacheKey) setCachedPrepared(cacheKey, result);
      return result;
    } finally { bitmap.close(); }
  }

  // ── 合成 ────────────────────────────────────────────────────────
  // 返回：底图（产品已就位）、产品遮罩、场景遮罩、产品轮廓、产品包围盒。
  async function compose(scene, size, resolve, options = {}) {
    const width = Math.max(64, round(size.width)), height = Math.max(64, round(size.height));
    const state = normalizeScene(scene);
    const base = canvasOf(width, height);
    const context = base.getContext('2d', { willReadFrequently: true });
    context.fillStyle = state.backdrop;
    context.fillRect(0, 0, width, height);

    // 色块：按 y 从大到小画，近处的地块压住远处的。
    for (const block of [...state.blocks].sort((a, b) => b.y - a.y)) {
      context.fillStyle = block.color;
      context.fillRect(round(block.x * width), round(block.y * height),
        Math.max(1, round(block.w * width)), Math.max(1, round(block.h * height)));
    }

    // 背景手绘笔迹（如地面毯子、路径、草地色块），垫在物体下方。
    if (state.strokes.length) renderStrokes(context, state.strokes, width, height, 'back');

    const cutoutOpts = options.cutout || {};
    const cutoutSig = cutoutOpts.threshold || cutoutOpts.feather ? JSON.stringify(cutoutOpts) : '';
    for (const prop of state.props) {
      if (!resolve) continue;
      const propKey = 'prop:' + prop.blobId + ':' + cutoutSig;
      let preparedProp = getCachedPrepared(propKey);
      if (!preparedProp) {
        const blob = await resolve(prop.blobId).catch(() => null);
        if (!blob) continue;
        preparedProp = await prepareProduct(blob, { ...cutoutOpts, cacheKey: propKey }).catch(() => null);
      }
      if (!preparedProp) continue;
      const propBox = productBox({ ...prop, scale: clamp(prop.scale, .02, 1.4) }, width, height, preparedProp.width, preparedProp.height);
      if (!propBox) continue;
      if (prop.shadow !== false && preparedProp.bounds) {
        const bounds = preparedProp.bounds, angle = (Number(prop.rotate) || 0) * Math.PI / 180;
        const dx = ((bounds.left + bounds.right) / 2 / preparedProp.width - .5) * propBox.width;
        const dy = (bounds.bottom / preparedProp.height - 1) * propBox.height;
        const sx = propBox.centerX + dx * Math.cos(angle) - dy * Math.sin(angle);
        const sy = propBox.baseY + dx * Math.sin(angle) + dy * Math.cos(angle);
        const radius = Math.max(2, (bounds.right - bounds.left) / preparedProp.width * propBox.width * .56);
        const gradient = context.createRadialGradient(sx, sy, 1, sx, sy, radius);
        gradient.addColorStop(0, 'rgba(0,0,0,.22)');
        gradient.addColorStop(.6, 'rgba(0,0,0,.08)');
        gradient.addColorStop(1, 'rgba(0,0,0,0)');
        context.save();
        context.beginPath();
        context.ellipse(sx, sy, radius, radius * .17, 0, 0, Math.PI * 2);
        context.fillStyle = gradient;
        context.fill();
        context.restore();
      }
      context.save();
      context.translate(propBox.centerX, propBox.baseY);
      context.rotate((Number(prop.rotate) || 0) * Math.PI / 180);
      context.drawImage(preparedProp.canvas, -propBox.width / 2, -propBox.height, propBox.width, propBox.height);
      context.restore();
    }

    let prepared = null, box = null, useExactMask = false;
    if (state.product && resolve) {
      const targetId = state.product.cutoutBlobId || state.product.blobId;
      const prodKey = 'prod:' + targetId + ':' + cutoutSig;
      prepared = getCachedPrepared(prodKey);
      if (prepared) {
        useExactMask = !!state.product.cutoutBlobId && options.exactMasks;
      } else {
        const cutout = state.product.cutoutBlobId ? await resolve(state.product.cutoutBlobId).catch(() => null) : null;
        const blob = cutout || await resolve(state.product.blobId).catch(() => null);
        useExactMask = !!cutout && options.exactMasks;
        if (blob) {
          const actualKey = 'prod:' + (cutout ? state.product.cutoutBlobId : state.product.blobId) + ':' + cutoutSig;
          prepared = await prepareProduct(blob, { ...cutoutOpts, cacheKey: actualKey });
        }
      }
      if (prepared) {
        box = productBox(state.product, width, height, prepared.width, prepared.height);
        if (box) {
          // 接触阴影：产品脚下压一层径向渐变，生成模型不必从零猜落影位置。
          if (state.product.shadow !== false && prepared.bounds) {
            const bounds=prepared.bounds,angle=(Number(state.product.rotate)||0)*Math.PI/180;
            const dx=((bounds.left+bounds.right)/2/prepared.width-.5)*box.width;
            const dy=(bounds.bottom/prepared.height-1)*box.height;
            const x=box.centerX+dx*Math.cos(angle)-dy*Math.sin(angle);
            const y=box.baseY+dx*Math.sin(angle)+dy*Math.cos(angle);
            const radius=Math.max(2,(bounds.right-bounds.left)/prepared.width*box.width*.62);
            const gradient = context.createRadialGradient(x, y, 1, x, y, radius);
            gradient.addColorStop(0, 'rgba(0,0,0,.26)');
            gradient.addColorStop(.6, 'rgba(0,0,0,.10)');
            gradient.addColorStop(1, 'rgba(0,0,0,0)');
            context.save();
            context.beginPath();
            context.ellipse(x, y, radius, radius * .17, 0, 0, Math.PI * 2);
            context.fillStyle = gradient;
            context.fill();
            context.restore();
          }
          context.save();
          context.translate(box.centerX, box.baseY);
          context.rotate((Number(state.product.rotate) || 0) * Math.PI / 180);
          context.drawImage(prepared.canvas, -box.width / 2, -box.height, box.width, box.height);
          context.restore();
        }
      }
    }

    // 前景手绘笔迹（如坐在沙发上的人物轮廓、前景装饰物），盖在物体之上。
    if (state.strokes.length) renderStrokes(context, state.strokes, width, height, 'front');

    const needMasks = options.masks !== false;
    if (!needMasks) {
      const image = await toPng(base);
      releaseCanvas(base);
      return {
        image,
        cleanCutout: !!prepared,
        productMask: null,
        silhouetteMask: null,
        sceneMask: null,
        outline: null,
        box,
        ratio: boxRatio(box, width, height),
        cutout: prepared ? prepared.cutout : false,
        width,
        height
      };
    }

    // 从合成结果反推产品遮罩：只在产品包围盒内取原始 alpha，旋转后依然准确。
    let outlineCanvas = null, silhouetteMask = null;
    const maskCanvas = canvasOf(width, height);
    const maskContext = maskCanvas.getContext('2d', { willReadFrequently: true });
    maskContext.fillStyle = '#000';
    maskContext.fillRect(0, 0, width, height);
    if (prepared && box) {
      const layer = canvasOf(width, height);
      const layerContext = layer.getContext('2d');
      layerContext.translate(box.centerX, box.baseY);
      layerContext.rotate((Number(state.product.rotate) || 0) * Math.PI / 180);
      layerContext.drawImage(prepared.canvas, -box.width / 2, -box.height, box.width, box.height);
      const layerPixels = layerContext.getImageData(0, 0, width, height).data;
      releaseCanvas(layer);
      const alpha = new Uint8ClampedArray(width * height);
      for (let index = 0; index < width * height; index += 1) alpha[index] = layerPixels[index * 4 + 3];
      const grown = dilateMask(alpha, width, height, Math.max(3, round(Math.min(width, height) * .012)));
      if(useExactMask){
        silhouetteMask=canvasOf(width,height);
        const ctx=silhouetteMask.getContext('2d'),mask=ctx.createImageData(width,height);
        for(let i=0;i<alpha.length;i++){
          const j=4*i;
          mask.data[j]=mask.data[j+1]=mask.data[j+2]=alpha[i];
          mask.data[j+3]=255;
        }
        ctx.putImageData(mask,0,0);
      }
      const maskPixels = maskContext.getImageData(0, 0, width, height);
      for (let index = 0; index < width * height; index += 1) {
        const value = grown[index];
        maskPixels.data[index * 4] = value;
        maskPixels.data[index * 4 + 1] = value;
        maskPixels.data[index * 4 + 2] = value;
        maskPixels.data[index * 4 + 3] = 255;
      }
      maskContext.putImageData(maskPixels, 0, 0);
      // 轮廓用未外扩的 alpha，外扩后边缘会偏粗、ControlNet 会锁到阴影上。
      const outline = outlineFromMask(alpha, width, height);
      outlineCanvas = canvasOf(width, height);
      outlineCanvas.getContext('2d').putImageData(new ImageData(outline, width, height), 0, 0);
    }

    const sceneMaskCanvas = canvasOf(width, height);
    const sceneMaskContext = sceneMaskCanvas.getContext('2d');
    sceneMaskContext.drawImage(silhouetteMask||maskCanvas, 0, 0);
    sceneMaskContext.globalCompositeOperation = 'difference';
    sceneMaskContext.fillStyle = '#fff';
    sceneMaskContext.fillRect(0, 0, width, height);

    const hasOpaqueBorder=prepared?.alpha.some((a,i)=>{
      if(a<180) return false;
      const x=i%prepared.width,y=Math.floor(i/prepared.width);
      return x===0||y===0||x===prepared.width-1||y===prepared.height-1;
    });
    const [image, productMask, silhouetteMaskPng, sceneMask, outlinePng] = await Promise.all([
      toPng(base),
      toPng(maskCanvas),
      silhouetteMask ? toPng(silhouetteMask) : Promise.resolve(null),
      toPng(sceneMaskCanvas),
      outlineCanvas ? toPng(outlineCanvas) : Promise.resolve(null)
    ]);
    releaseCanvas(base);
    releaseCanvas(maskCanvas);
    releaseCanvas(silhouetteMask);
    releaseCanvas(sceneMaskCanvas);
    releaseCanvas(outlineCanvas);
    return {
      image,
      cleanCutout:!!prepared&&!hasOpaqueBorder,
      productMask,
      silhouetteMask: silhouetteMaskPng,
      sceneMask,
      outline: outlinePng,
      box,
      ratio: boxRatio(box, width, height),
      cutout: prepared ? prepared.cutout : false,
      width,
      height
    };
  }

  async function mergeRegion(base,patch,mask,width,height) {
    const bitmaps=[];
    try {
      for(const blob of [base,patch,mask]) bitmaps.push(await createImageBitmap(blob));
      const [background,foreground,selection]=bitmaps;
      const result=canvasOf(width,height),layer=canvasOf(width,height),alpha=canvasOf(width,height);
      const maskContext=alpha.getContext('2d',{willReadFrequently:true});
      maskContext.drawImage(selection,0,0,width,height);
      const pixels=maskContext.getImageData(0,0,width,height);
      for(let i=0;i<pixels.data.length;i+=4) pixels.data[i+3]=pixels.data[i];
      maskContext.putImageData(pixels,0,0);
      const paint=layer.getContext('2d');
      paint.drawImage(foreground,0,0,width,height);
      paint.globalCompositeOperation='destination-in';
      paint.drawImage(alpha,0,0);
      const ctx=result.getContext('2d');
      ctx.drawImage(background,0,0,width,height);
      ctx.drawImage(layer,0,0);
      return await toPng(result);
    } finally { for(const bitmap of bitmaps) bitmap.close(); }
  }

  window.WuyingSceneBoard = {
    emptyScene, normalizeScene, newProduct, newBlock, newProp, newStroke,
    productBox, boxRatio, strokeBounds, moveStroke, scaleStroke,
    whiteBackdropAlpha, dilateMask, invertMask, outlineFromMask,
    lightingPresets, sampleScenes, materialTags,
    lightingPrompt, materialPrompt, scenePrompt, sceneQwenPrompt, sceneNegative,
    sceneSignature, renderStrokes, prepareProduct, clearPreparedCache, compose, mergeRegion
  };
})();
