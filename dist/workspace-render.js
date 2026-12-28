(() => {
  'use strict';

  const modelWidth = 1280, modelHeight = 1024;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const intents = {
    instant: 'Follow the requested finish stage. Preserve the source silhouette, proportions, parts and camera angle with sharp edges and clean details.',
    render: 'Ultra-sharp industrial product design rendering from the supplied reference. Follow its outlines, structural geometry, proportions and camera viewpoint accurately. Define crisp chamfers, clean panel seams, physically accurate materials, studio lighting and cohesive visual identity.',
    modify: 'Apply the requested change cleanly. Strictly preserve all unmentioned details, structural geometry, proportions, camera angle and lighting.',
    color: 'Product colorway study. Change colors while retaining the exact geometry, panel seams, surface sharpness, camera angle and background.',
    form: 'Product form exploration. Vary the requested geometry while retaining the product category, scale, function, sharp detailing and presentation.',
    view: 'Re-render the exact same industrial product from the requested spherical camera angle. Strictly match the target azimuth, elevation pitch, facing orientation and perspective while preserving identical geometry, proportions, materials, surface details and visual consistency.',
    studio: 'High-end commercial studio product photography. Razor-sharp focus, crisp edges, physically accurate surface textures, clean softbox reflections, and exact identity/proportion preservation.',
    scene: 'A single real physical product placed naturally in this photographed scene, built exactly from the sketched outline with no extra parts. Keep the surrounding wall, surfaces and edges continuous. Match the scene lighting, perspective, contact shadows and color temperature. Photorealistic.'
  };
  // renderLive exposes image-to-image strength as preservation, inverse to edit intensity.
  const preservation = {
    render: [0.86, 0.36],
    modify: [0.95, 0.25],
    color: [0.95, 0.68],
    form: [0.72, 0.25],
    view: [0.58, 0.25],
    studio: [0.9, 0.3]
  };
  const referenceLabels = {
    color: 'Color reference palette',
    material: 'Material reference tones',
    style: 'Style reference palette'
  };
  let sharedControlnetCache = null;
  const sketchControls = new Map();

  // 视角预设 → 结构投影角度（方位角/俯仰角，度）。与 WuyingAngleSphere 的扇区一致；
  // 角度球单视角时会用球上的精确角度覆盖这里的规范值。
  const canonicalViewAngles = {
    front: { azimuth: 0, elevation: 0 }, 'front-right': { azimuth: 45, elevation: 0 },
    right: { azimuth: 90, elevation: 0 }, 'rear-right': { azimuth: 135, elevation: 0 },
    rear: { azimuth: 180, elevation: 0 }, 'rear-left': { azimuth: 225, elevation: 0 },
    left: { azimuth: 270, elevation: 0 }, 'front-left': { azimuth: 315, elevation: 0 },
    elevated: { azimuth: 0, elevation: 38 }, top: { azimuth: 0, elevation: 85 },
    bottom: { azimuth: 0, elevation: -85 }
  };
  function resolveViewAngle(view, custom) {
    if (custom && Number.isFinite(custom.azimuth) && Number.isFinite(custom.elevation)) {
      return { azimuth: ((custom.azimuth % 360) + 360) % 360, elevation: Math.max(-85, Math.min(85, custom.elevation)) };
    }
    return { ...(canonicalViewAngles[view] || canonicalViewAngles.front) };
  }

  function cameraAnglePrompt(angle, { lang = 'zh' } = {}) {
    if (!angle || !Number.isFinite(angle.azimuth) || !Number.isFinite(angle.elevation)) return '';
    if (window.WuyingAngleSphere?.describeCameraAngle) {
      return window.WuyingAngleSphere.describeCameraAngle(angle.azimuth, angle.elevation, { lang });
    }
    const az = Math.round(((angle.azimuth % 360) + 360) % 360);
    const el = Math.max(-85, Math.min(85, Math.round(angle.elevation)));
    const elText = el >= 0 ? '+' + el : String(el);
    return lang === 'en'
      ? `Strict camera match: azimuth ${az} deg, elevation ${elText} deg, zero camera roll, exact perspective and subject orientation.`
      : `严格匹配目标相机角度：水平方位 ${az}°，俯仰角 ${elText}°，零滚转倾斜，主体朝向与透视关系必须完全一致。`;
  }

  function buildQwenViewPrompt({ userPrompt = '', angle = null, hasStructureGuide = false, isMold = false } = {}) {
    const camZh = angle ? cameraAnglePrompt(angle, { lang: 'zh' }) : '';
    const extra = String(userPrompt || '').trim();
    const lead = hasStructureGuide
      ? '请严格按照目标三维机位重新渲染图1中的同一件工业设计产品。图1提供产品的外观设计语言、结构特征、部件比例与细节；图2是严格按角度球目标机位投影生成的三维结构与透视引导图。必须完全遵循图2的相机视角、俯仰角度、旋转朝向、左右方位与透视关系（严禁偏离图2视角或左右镜像翻转），同时忠实保留图1的部件细节与整体视觉一致性。'
      : '请保持图1中这件工业设计产品的全部结构特征、部件比例、造型细节与整体视觉一致性不变，将拍摄相机精确旋转到指定的三维球面视角进行重新拍摄。严禁忽略视角指令而直接照搬图1的原角度，严禁左右镜像翻转或改变产品结构。';
    const qualityDesc = isMold
      ? '输出为极高清晰度的工业设计专业油泥白模影棚渲染图：通体细腻均匀的哑光浅灰雕塑油泥质感，利落精准的倒角与分模接缝，柔和的三点软箱主光、轮廓光与缝隙环境光遮蔽（AO），干净的浅灰无缝影棚背景与自然落地接触阴影，锐利对焦，无杂色、无纹理噪声、无多余部件。'
      : '输出为极高清晰度的 KeyShot 商业级工业设计影棚产品渲染图：结构边缘与倒角极致锐利清晰，分件接缝工整准确，材质纹理与高光反射物理真实，柔和三点软箱布光配合自然环境光遮蔽与落地阴影，整体色调与造型特征高度统一，画面通透无模糊、无伪影、无文字水印。';
    return [lead, camZh, extra ? '补充造型与材质要求：' + extra + '。' : '', qualityDesc].filter(Boolean).join(' ');
  }

  const geometryLockPrompt = 'Render strictly from the supplied 3D angle-projection structure guide: lock every part shape, position, proportion, horizontal azimuth, vertical elevation pitch, facing orientation and perspective exactly as projected; do not mirror left/right, drift camera angle, invent, remove, move or restyle any part of the product.';
  // Qwen 通道的提示词脚手架：编辑模型在 cfg=1 下完全依赖正向描述，给足工业设计影棚质感、清晰度、倒角细节与软箱布光。
  const qwenDirective = 'Ultra-sharp photorealistic industrial product design render of the exact object in the reference image, KeyShot commercial studio visualization. ' +
    'Preserve structural accuracy, exact proportions, component layout, surface continuity and visual consistency. ' +
    'Razor-sharp chamfered edges, precise panel parting seams and smooth fillets, physically accurate matte, satin and metallic materials, ' +
    'balanced three-point studio softbox lighting with clean specular highlights and subtle ambient occlusion in crevices, natural grounded contact shadow on a seamless light neutral studio sweep, crisp 8K-like detail clarity, zero blur or artifacts.';
  const qwenNegative = 'lowres, worst quality, low quality, jpeg artifacts, blurry, soft focus, out of focus, muddy details, noise, watermark, signature, unwanted text, extra objects, duplicate parts, distorted silhouette, asymmetrical error, wrong camera angle, mirrored orientation, deformed, oversaturated, cartoon, illustration';
  // 目标尺寸档位 → Qwen 的 resolution（32 对齐，8G 显存下单次上限 1024）。
  function qwenResolution(resolution) {
    if (Number.isInteger(resolution) && resolution >= 256) return Math.min(1024, resolution);
    return resolution === '2k' || resolution === '4k' ? 1024 : 1024;
  }
  // 统一 Qwen 实时档位表（消除 image-studio 与 workspace-render 两处表不一致的问题）：
  // 贴近 1024px 原生分布以保证清晰度；候选缩略图传 candidate=true 走 640px/8步快速响应。
  function qwenLiveConfig(tier, candidate = false) {
    if (candidate) return { resolution: 640, steps: 8 };
    const table = {
      speed: { resolution: 768, steps: 8 },
      balanced: { resolution: 896, steps: 10 },
      quality: { resolution: 1024, steps: 12 }
    };
    return table[tier] || table.balanced;
  }
  // Qwen 参考草图软化预处理（Krea 式自由度控制的关键）：
  // TextEncodeQwenImage21 会将参考图经 VAE 编码直接拼入 DiT 序列；尖锐抖动的黑线会把输出死死钉在歪斜像素上。
  // 贴线：去孤立杂点 + 轻微抗锯齿；推敲：轻度柔化（2.2px / 72% 墨色）打破像素描线锁定，只保构图与体量；
  // 发散：体量柔化（4.5px / 55% 墨色）转为软轮廓引导，让 Qwen 自由生成专业级工业曲面与结构。
  async function prepareQwenSketch(source, tier = 'balanced', signal) {
    if (!isImageBlob(source) || typeof createImageBitmap !== 'function') return source;
    const preset = {
      strict: { blur: 0, alpha: 1, denoiseDots: true },
      tight: { blur: .4, alpha: .94, denoiseDots: true },
      balanced: { blur: 1.0, alpha: .84, denoiseDots: true },
      loose: { blur: 2.4, alpha: .68, denoiseDots: true }
    }[tier] || { blur: 1.0, alpha: .84, denoiseDots: true };
    const bitmap = await createImageBitmap(source);
    try {
      signal?.throwIfAborted();
      const width = bitmap.width, height = bitmap.height;
      const clean = makeCanvas(width, height);
      const cctx = clean.getContext('2d', { willReadFrequently: true });
      cctx.fillStyle = '#fff';
      cctx.fillRect(0, 0, width, height);
      cctx.drawImage(bitmap, 0, 0);
      // 清除孤立的 1~2px 误触杂点，避免 Qwen 在空白处幻觉出漂浮异物；仅对线稿执行，避免压暗实拍/渲染图。
      if (preset.denoiseDots && typeof cctx.getImageData === 'function') {
        const img = cctx.getImageData(0, 0, width, height);
        const d = img.data;
        const mode = window.WuyingVectorize?.detectImageMode?.(d, width, height);
        if (!mode?.shaded) {
          const dark = (x, y) => {
            const i = (y * width + x) * 4;
            return (d[i] + d[i + 1] + d[i + 2]) < 660;
          };
          const clear = [];
          for (let y = 2; y < height - 2; y++) {
            for (let x = 2; x < width - 2; x++) {
              if (!dark(x, y)) continue;
              let neighbors = 0;
              for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                  if ((dx || dy) && dark(x + dx, y + dy)) neighbors++;
                }
              }
              if (neighbors < 3) clear.push((y * width + x) * 4);
            }
          }
          for (const i of clear) { d[i] = d[i + 1] = d[i + 2] = 255; }
          // 轻度笔迹对比度增强：将偏浅铅笔/灰线拉实后再柔化，避免 balanced/loose 降透明度后线稿糊成一团。
          let contrastChanged = false;
          for (let i = 0; i < d.length; i += 4) {
            const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            if (lum < 236 && lum > 18) {
              const k = Math.pow(lum / 255, 1.28) * 255 / Math.max(1, lum);
              d[i] = clamp(Math.round(d[i] * k), 0, 255);
              d[i + 1] = clamp(Math.round(d[i + 1] * k), 0, 255);
              d[i + 2] = clamp(Math.round(d[i + 2] * k), 0, 255);
              contrastChanged = true;
            }
          }
          if (clear.length || contrastChanged) cctx.putImageData(img, 0, 0);
        }
      }
      const out = makeCanvas(width, height);
      const octx = out.getContext('2d');
      octx.fillStyle = '#fff';
      octx.fillRect(0, 0, width, height);
      if (preset.blur > 0 && 'filter' in octx) octx.filter = 'blur(' + preset.blur + 'px)';
      octx.globalAlpha = preset.alpha;
      octx.drawImage(clean, 0, 0);
      octx.filter = 'none';
      octx.globalAlpha = 1;
      return await toPng(out);
    } finally { bitmap.close(); }
  }
  // Krea 风格 Qwen3-VL 自然语言指令构建器：
  // Qwen-Image-2.1-Turbo 运行在 cfg=1（负向词无效），且编码器是视觉语言模型 Qwen3-VL-8B，
  // 用完整连贯的中文导演指令明确指向「图1」，效果远胜中英混杂的标签堆砌。
  const exploreStyles = ['studio', 'clay', 'sketch'];
  function normalizeExploreStyle(style) {
    return exploreStyles.includes(style) ? style : 'studio';
  }
  const tendencyZhMap = {
    simple: '整体体量克制极简、减少多余分缝与装饰',
    complex: '增加丰富的结构分层、多体块穿插与精密功能细节',
    geometric: '采用利落硬朗的几何切面、直线棱角与精准小倒角',
    organic: '采用流畅饱满的有机曲面、连续过渡与雕塑感圆润线条',
    heavy: '造型厚重稳健、低重心扎实质感与厚实截面',
    light: '造型轻盈纤薄、通透悬浮感与修长优雅的截面'
  };
  function buildQwenLivePrompt({ tier = 'balanced', style = 'studio', tendency = {}, brief = '', theme = '', rationalizeSummary = '', extra = '', hasImage = false, hasInk = false } = {}) {
    const mode = normalizeExploreStyle(style);
    const subject = brief ? '产品方向为「' + brief + '」。' : '请将其作为一件完整的现代工业设计产品。';
    const picked = tendencySelection(tendency);
    const tendencyZh = Object.values(picked).map(id => tendencyZhMap[id]).filter(Boolean).join('；');
    const styleDesc = mode === 'clay'
      ? '最终呈现为高级工业设计雕塑感油泥白模影棚渲染图：通体采用细腻哑光暖灰油泥与局部微光中性金属细节，无多余杂色，纯粹突出三维体量、曲面张力、清晰分模线与柔和三点软箱布光，置于极简干净的浅灰无缝影棚背景中，带自然落地接触阴影。'
      : mode === 'sketch'
        ? '最终呈现为顶级工业设计师手绘概念草图：白纸底色，流畅自信的针管笔透视线稿配合轻盈通透的马克笔灰阶体块明暗与高光留白，几何圆弧与透视精准规范，无杂乱背景与多余物体，单一产品居中构图。'
        : '最终呈现为照片级 KeyShot 工业设计三维影棚产品渲染图：真实的哑光/缎面/阳极氧化金属与玻璃等材质分区对比，精准利落的倒角、真实分件接缝与合理功能细节，柔和的三点影棚软箱高光与自然环境光遮蔽，置于极简干净的浅色无缝影棚背景中，带自然柔和的地面接触阴影，单一产品居中，画面极致锐利通透。';
    const tierId = exploreTier(tier).id;
    let tierLead;
    if (hasImage && hasInk) {
      // 有底图 + 手绘叠画：完整理解已有产品主体与每一处手绘新增/修改笔触，融成同材质一体实体结构，绝不渲染成黑铁丝/涂鸦线、绝不突围。
      const looseEdit = tierId === 'loose'
        ? '在保持原主体核心产品识别度与材质语言一致的前提下，可适度做克制的造型发散与比例优化，但绝不凭空突围或偏离主体。'
        : '除手绘新增或修改的局部部件外，原产品主体外形、比例、材质、配色、光影与透视视角保持高度一致，绝不改变主体类别、绝不突兀变形或向外突围。';
      tierLead = '图1展示了一件已有的产品主体，以及设计师直接画在产品表面和轮廓上的手绘修改草图笔触。' + subject
        + '请先完整理解图1中原产品的主体形态、材质工艺、色彩与光影，再精准识别图中每一处手绘笔触标注的位置与意图（包括边缘新增体块/提手/鳍片，以及机身或底座表面的圆形旋钮、按键、开孔、接口等细节），将所有手绘标注全部转化为真实、立体、实体化的工业设计部件，使其与原产品主体采用完全相同的材质、表面工艺、色彩与设计语言，通过精致倒角与自然分件接缝一体成型地无缝融入主体。'
        + '必须严格遵守：1）彻底抹除并替换全部手绘线条笔迹，画面中绝对不能出现黑色铁丝、线框、平面涂鸦或背景中漂浮的多余杂线；2）' + looseEdit;
    } else if (hasImage) {
      tierLead = '图1展示了一件已有的产品主体。' + subject
        + '请完整理解并严格保留图1中产品的主体造型、比例关系、材质工艺、部件布局与透视视角，在其基础上提升三维光影质感与工业细节精致度，绝不随意改型、不凭空增加无关部件、不突兀突围。';
    } else {
      tierLead = {
        strict: '将图1中的草图高保真转化为专业成品级画面。' + subject + '严格锁定图1中每一条结构轮廓、部件位置、比例关系与视角朝向，彻底消除手绘黑线痕迹，将所有绘制部位转化为同材质一体的真实工业设计结构与光影，严禁改动原始轮廓或向外突围。',
        tight: '将图1中的草图转化为专业成品级画面。' + subject + '严格尊重图1的构图布局、部件位置、轮廓范围与朝向视角，将所有手绘线条转化为与主体材质和语言高度统一的精准工业几何曲面、正圆与对称实体结构，彻底清除草图黑线，绝不凭空增减部件或突围。',
        balanced: '严格参考并理解图1中手绘草图描绘的产品主体、轮廓比例与每一处绘制部件。' + subject + '在不突破主体轮廓、不凭空向外突围的前提下，将手绘线条整体升维为协调、专业、可制造的工业设计实体结构，所有新增与主体部件采用统一和谐的材质、工艺与三维光影，彻底消除黑线涂鸦痕迹。',
        loose: '以图1中的草图作为核心主体框架进行克制的工业设计造型发散。' + subject + '在保持核心产品类别、主体边界与清晰三维视角一致的前提下，优化比例、轮廓语言、体块穿插与精致功能结构，确保所有部件材质统一、自然融为一体，不杂乱突围。'
      }[tierId];
    }
    const structureClause = rationalizeSummary ? rationalizeSummary : '';
    const themeClause = theme ? '外观材质与风格补充要求：' + theme + '。' : '';
    const tendencyClause = tendencyZh ? '形态语言倾向：' + tendencyZh + '。' : '';
    const extraClause = extra ? extra : '';
    return [tierLead, structureClause, tendencyClause, themeClause, extraClause, styleDesc].filter(Boolean).join('');
  }
  function buildFlux2KleinLivePrompt({ style = 'studio', tier = 'balanced', hasImage = false, hasInk = false, userPrompt = '', tendency = {}, extra = '' } = {}) {
    const mode = normalizeExploreStyle(style);
    const tendencyEn = sketchTendencyDirective(tendency);
    const styleEn = mode === 'clay'
      ? 'Sculpted matte warm-grey industrial design clay model in a clean neutral light studio, crisp chamfers, clean panel seams, soft three-point softbox lighting, natural contact shadow.'
      : mode === 'sketch'
        ? 'Clean professional industrial design marker concept sketch on plain white paper, crisp perspective contours, smooth grey marker shading, single centered product, no background clutter.'
        : 'Photorealistic KeyShot industrial design studio product photograph, crisp machined chamfers, cohesive surface finish, clean panel seams, soft three-point softbox lighting, subtle ambient occlusion, seamless clean light neutral studio background, natural contact shadow.';
    let lead;
    if (hasImage && hasInk) {
      lead = 'Edit the reference product image directly by carefully understanding both the existing manufactured product and every single hand-drawn sketch mark drawn onto its body, edges, or base. Convert EVERY hand-drawn mark—both larger silhouette additions (such as fins, tabs, handles, housings) AND small surface details (such as circular buttons, dials, ports, vents, or seams)—into solid, 3D manufactured physical parts made of the EXACT SAME material, color, surface finish, and industrial design language as the main product body, seamlessly integrated with crisp chamfers and flush seams. Completely replace all drawn ink strokes so ZERO black wire outlines, marker lines, or floating stray background strokes remain. Keep all unedited parts of the main product silhouette, proportions, materials, lighting, and camera angle strictly identical to the reference without protruding awkwardly, breaking out of the subject, or adding unrelated objects.';
    } else if (hasImage) {
      lead = 'Faithfully refine the reference product photograph while strictly preserving the exact existing product silhouette, proportions, component layout, materials, colors, and camera angle. Enhance industrial surface finish, bevel precision, and studio lighting naturally without changing the product form or adding extra protruding parts.';
    } else if (exploreTier(tier).id === 'loose') {
      lead = 'Use the sketched product in the reference image as the core subject frame. Refine proportions and sculpted industrial surfaces into a cohesive, manufacturable single product with unified materials, clean chamfers, and zero leftover black sketch lines, keeping the design contained within the main product identity without random extra objects.';
    } else {
      lead = 'Faithfully realize the hand-drawn product sketch in the reference image into a cohesive, solid 3D industrial design product. Respect every drawn silhouette, component position, proportion, and camera angle; transform all drawn lines into integrated physical parts sharing one unified material language and crisp chamfers, with zero unrendered sketch lines and no extra parts breaking out of the main subject.';
    }
    return [lead, userPrompt, tendencyEn ? 'Form tendency: ' + tendencyEn + '.' : '', extra, styleEn].filter(Boolean).join(' ');
  }
  // 结合产品方向对可见手绘图层做几何合理化：
  // 1) 100% 忠实档（strict）严格保留原始手绘，不做几何改写；
  // 2) 若包含导入图片底图、橡皮擦笔触、彩色/半透明马克笔铺色，保留原始合成画布，避免几何重绘抹掉颜色、明暗或复原已擦除线条。
  function hasRichSketchStrokes(layers) {
    for (const layer of layers || []) {
      if (layer.visible === false || (layer.opacity ?? 1) <= 0) continue;
      if (layer.kind && layer.kind !== 'ink') continue;
      if ((layer.opacity ?? 1) < .85) return true;
      for (const stroke of layer.strokes || []) {
        if (stroke.erase) return true;
        if ((stroke.opacity ?? 1) < .85) return true;
        if (stroke.brush && !['pen', 'pencil', 'ink', 'line'].includes(stroke.brush)) return true;
        const hex = String(stroke.color || '').trim();
        const m = /^#([0-9a-f]{6})$/i.exec(hex);
        if (m) {
          const r = parseInt(m[1].slice(0, 2), 16), g = parseInt(m[1].slice(2, 4), 16), b = parseInt(m[1].slice(4, 6), 16);
          if (Math.max(r, g, b) - Math.min(r, g, b) > 24) return true;
        }
      }
    }
    return false;
  }
  async function rationalizeSource(assetLike, { brief = '', theme = '', tier = 'balanced', target = 'qwen', fast = false, maxDim = 0, signal } = {}) {
    const engine = window.WuyingSketchRationalize;
    if (!engine || !assetLike?.layers?.length) return null;
    if (tier === 'strict') return null;
    const hasVisibleImage = assetLike.layers.some(l => l.visible !== false && (l.opacity ?? 1) > 0 && l.kind === 'image' && l.blobId);
    if (hasVisibleImage || hasRichSketchStrokes(assetLike.layers)) return null;
    let width = clamp(Math.round(Number(assetLike.width) || 1024), 64, 4096);
    let height = clamp(Math.round(Number(assetLike.height) || 768), 64, 4096);
    if (fast && maxDim >= 256 && Math.max(width, height) > maxDim) {
      const s = maxDim / Math.max(width, height);
      width = Math.max(64, Math.round(width * s));
      height = Math.max(64, Math.round(height * s));
    }
    const analysis = engine.rationalizeLayers(assetLike.layers, { width, height, brief, theme, tier });
    if (!analysis.hasInk) return null;
    signal?.throwIfAborted();
    const canvas = engine.renderRationalizedCanvas(analysis, { width, height, tier, target, createCanvas: makeCanvas });
    const blob = fast ? await toFastBlob(canvas) : await toPng(canvas);
    signal?.throwIfAborted();
    return { ...analysis, blob };
  }

  // —— 第 2 阶段实时辅助：造型探索（P7）——
  // 定位见整体规划 6.3 第 7 条：草图阶段只回答「这个形还能怎么走」，
  // 所以风格恒定在白底灰模 / 马克笔明暗，材质中性、无场景，避免过早评价 CMF。
  // 只画一个产品：早期版本写了 "design sheet / construction lines"，模型会理解成
  // 「设计图纸上有多个视图」，于是在空白处补出别的产品。这里把画面约束写死成单件。
  // 明暗用保守措辞（只在暗面铺淡灰），写 "strong / clear / visible" 会把 SD1.5 推向 3D 渲染。
  const sketchStyle = 'Grey marker concept sketch, one single product only, ' +
    'plain white paper, no scene, no background, ' +
    'light grey marker planes and distinct mid-grey shadows at overlapping parts, white highlights, ' +
    'crisp thin exterior contours, lighter seam and construction lines, preserve part junctions, no color, no texture, ' +
    'one object centered, no other objects, faint contact shadow.';
  // 草图阶段负向词：把「照片级 / 场景 / 彩色材质 / 多物体」全部推走。
  const sketchNegative = 'photo, photograph, photorealistic, realistic photo, 3d render, octane render, ' +
    'scene, environment, background scenery, room, indoor, outdoor, grass, sky, wall, table top, floor, props, ' +
    'colored materials, wood grain, marble texture, brushed metal, glossy plastic, reflections of surroundings, ' +
    'product advertising, catalog shot, dramatic lighting, hdr, text, signature, watermark, ' +
    'multiple products, second object, other sketches, multiple views, montage, grid layout, ' +
    'design sheet, blueprint, collage, coffee foam, whipped cream, bubbles, ' +
    'empty white shapes, blank flat fill, scribbled noise, stray strokes, ' +
    'lowres, worst quality, low quality, jpeg artifacts, blurry, out of focus, duplicate objects, clutter';

  // 探索幅度三档：区分「听不听草图」靠的是 ControlNet 强度与控制截断点，不是压低重画力度。
  // 压低 denoise 只会把用户的底图原样留下，模型没机会铺明暗；
  // 但 denoise 太高又会把线条冲掉，所以三档取 .62 / .72 / .82 这个能兼顾的区间。
  // controlStrength：条件强度；denoise：重画力度；endPercent：ControlNet 何时松手。
  const exploreTiers = [
    { id:'tight', label:'贴线', note:'以草图轮廓为准，修顺线条与几何规范', controlStrength:.95, denoise:.62, endPercent:1,
      directive:'Clean industrial design line and shading refinement, crisp geometric curves, true circles, balanced symmetry and accurate proportions.' },
    { id:'balanced', label:'推敲', note:'以草图为参考，按产品方向深化造型与结构', controlStrength:.88, denoise:.72, endPercent:.90,
      directive:'Refined industrial design concept development, coherent 3D perspective, true circular geometry, clean parting lines and believable functional structure.' },
    { id:'loose', label:'发散', note:'以草图为灵感，大胆发散新比例与形态语言', controlStrength:.60, denoise:.82, endPercent:.60,
      directive:'Expressive industrial design concept exploration, bold refined proportions, sculptural surfaces and cohesive functional detailing.' }
  ];
  // P9 Vizcom 式保真度四档预设（忠实 100% / 贴线 75% / 推敲 50% / 发散 25%）；
  // 原 exploreTiers 保持三档不变以向后兼容 P7 单测，exploreTier() 同时支持四档解析。
  const strictTier = {
    id: 'strict', label: '忠实', fidelity: 100,
    note: '100% 忠实还原：严格锁住每一条草图线条，仅补专业明暗、材质与光影',
    controlStrength: 1, denoise: .48, endPercent: 1,
    directive: 'Render strictly faithful to every single line and proportion of the user sketch. Lock exterior silhouettes, seams and part placement with zero shape drift; only add realistic industrial shading, clean surface transitions and subtle highlights.'
  };
  const fidelityPresets = [
    strictTier,
    { ...exploreTiers[0], fidelity: 75 },
    { ...exploreTiers[1], fidelity: 50 },
    { ...exploreTiers[2], fidelity: 25 }
  ];
  function exploreTier(id) {
    if (id === 'strict') return strictTier;
    return exploreTiers.find(item => item.id === id) || exploreTiers[1];
  }

  // P9 笔画附近局部重绘保帧间稳定：计算新增笔触的归一化外扩包围盒，
  // 若局部修改面积 < 45% 且处于高保真档（strict/tight），返回局部重绘矩形多边形以保护未改动区域像素不变。
  function computeStrokeDirtyBounds(stroke, width = 1024, height = 768, pad = .14) {
    const pts = Array.isArray(stroke?.points) ? stroke.points : [];
    if (!pts.length) return null;
    const w = Math.max(1, Number(width) || 1024), h = Math.max(1, Number(height) || 768);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pt of pts) {
      const rx = Number(pt?.x), ry = Number(pt?.y);
      if (!Number.isFinite(rx) || !Number.isFinite(ry)) continue;
      const nx = rx > 1.5 ? rx / w : rx;
      const ny = ry > 1.5 ? ry / h : ry;
      if (nx < minX) minX = nx;
      if (ny < minY) minY = ny;
      if (nx > maxX) maxX = nx;
      if (ny > maxY) maxY = ny;
    }
    if (!Number.isFinite(minX)) return null;
    const strokePad = Math.max(pad, ((Number(stroke.size) || 12) / Math.min(w, h)) * 2.5);
    const x0 = clamp(minX - strokePad, 0, 1), y0 = clamp(minY - strokePad, 0, 1);
    const x1 = clamp(maxX + strokePad, 0, 1), y1 = clamp(maxY + strokePad, 0, 1);
    const bw = Math.max(.08, x1 - x0), bh = Math.max(.08, y1 - y0);
    return {
      x: x0, y: y0, width: Math.min(1 - x0, bw), height: Math.min(1 - y0, bh),
      areaRatio: Math.min(1, bw * bh),
      polygon: [
        { x: x0, y: y0 },
        { x: Math.min(1, x0 + bw), y: y0 },
        { x: Math.min(1, x0 + bw), y: Math.min(1, y0 + bh) },
        { x: x0, y: Math.min(1, y0 + bh) }
      ]
    };
  }
  function planSketchLocalStability(prevFrame, stroke, size = {}, { tier = 'balanced', maxAreaRatio = .45 } = {}) {
    if (!prevFrame || !stroke) return { useLocal: false, reason: 'missing-input' };
    if (tier !== 'strict' && tier !== 'tight') return { useLocal: false, reason: 'tier-global' };
    const bounds = computeStrokeDirtyBounds(stroke, size.width, size.height);
    if (!bounds || bounds.areaRatio > maxAreaRatio) {
      return { useLocal: false, reason: bounds ? 'area-too-large' : 'empty-stroke', bounds };
    }
    const preset = exploreTier(tier);
    return {
      useLocal: true,
      bounds,
      polygon: bounds.polygon,
      denoise: clamp(preset.denoise * .88, .32, .68),
      controlStrength: preset.controlStrength,
      feather: 12
    };
  }

  // P3 锁定区实时出帧：生成锁定部件几何签名，判断两帧之间锁定部件是否完全未变。
  function lockedPartsSignature(parts, locks = {}) {
    const model = window.WuyingShapeModel;
    const list = Array.isArray(parts) ? parts : [];
    const r = v => Math.round((Number(v) || 0) * 100) / 100;
    const rows = [];
    for (const part of list) {
      if (!(locks && locks[part.id])) continue;
      const pts = model?.polygon ? model.polygon(part).map(p => [r(p.x), r(p.y)]) : [];
      rows.push([part.id, part.shape, r(part.x), r(part.y), r(part.width), r(part.height), r(part.depth), r(part.z), r(part.angle), pts]);
    }
    rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return JSON.stringify(rows);
  }

  function planLockedLiveFrame({ prevParts = [], nextParts = [], locks = {}, prevAngle = null, nextAngle = null, prevPlacement = null, nextPlacement = null, hasPrevFrame = false } = {}) {
    const nextList = Array.isArray(nextParts) ? nextParts : [];
    const isLockedOf = p => !!(locks && locks[p.id]);
    const lockedCount = nextList.filter(isLockedOf).length;
    if (!hasPrevFrame || !lockedCount) {
      return { canReuseLockedPixels: false, lockedCount, reason: !hasPrevFrame ? 'no-base-frame' : 'no-locked-parts' };
    }
    const sameAngle = !prevAngle && !nextAngle ? true
      : !!(prevAngle && nextAngle && Math.round(prevAngle.azimuth || 0) === Math.round(nextAngle.azimuth || 0) && Math.round(prevAngle.elevation || 0) === Math.round(nextAngle.elevation || 0));
    if (!sameAngle) return { canReuseLockedPixels: false, lockedCount, reason: 'angle-changed' };
    const samePlacement = !prevPlacement && !nextPlacement ? true
      : !!(prevPlacement && nextPlacement
        && Math.abs((prevPlacement.x || 0) - (nextPlacement.x || 0)) < 1e-3
        && Math.abs((prevPlacement.y || 0) - (nextPlacement.y || 0)) < 1e-3
        && Math.abs((prevPlacement.scale || 0) - (nextPlacement.scale || 0)) < 1e-3
        && Math.abs((prevPlacement.rotate || 0) - (nextPlacement.rotate || 0)) < 1e-2);
    if (!samePlacement) return { canReuseLockedPixels: false, lockedCount, reason: 'placement-changed' };
    const sigPrev = lockedPartsSignature(prevParts, locks);
    const sigNext = lockedPartsSignature(nextParts, locks);
    if (sigPrev !== sigNext) return { canReuseLockedPixels: false, lockedCount, reason: 'locked-geometry-changed' };
    return { canReuseLockedPixels: true, lockedCount, reason: 'ok' };
  }

  // P3 锁定区像素级保真合成：将基准帧中锁定部件对应的核心像素 bit-exact 贴回新出实时帧，
  // 边缘仅做 2px 轻微羽化过渡，杜绝实时生成导致已锁部件飘移、闪烁或失真。
  async function compositeLockedLiveFrame({ baseFrame, nextFrame, parts = [], locks = {}, angle = null, productBox = null, canvasSize = null, feather = 2 } = {}) {
    if (!isPng(baseFrame) || !isPng(nextFrame) || typeof createImageBitmap !== 'function') return nextFrame;
    const model = window.WuyingShapeModel;
    const block = window.WuyingBlockRender;
    const list = model?.normalizeParts ? model.normalizeParts(parts) : (parts || []);
    const isLockedOf = p => !!(locks && locks[p.id]);
    const lockedIds = new Set(list.filter(isLockedOf).map(p => p.id));
    if (!lockedIds.size) return nextFrame;

    const [baseBmp, nextBmp] = await Promise.all([createImageBitmap(baseFrame), createImageBitmap(nextFrame)]);
    try {
      const w = nextBmp.width, h = nextBmp.height;
      const polys = [];
      if (angle && block?.projectParts && productBox) {
        const proj = block.projectParts(list, angle.azimuth || 0, angle.elevation || 0, 640, 640);
        const sx = (productBox.width || w) / 640;
        const sy = (productBox.height || h) / 640;
        const ox = productBox.left || 0;
        const oy = productBox.top || 0;
        for (const face of proj.faces) {
          if (!lockedIds.has(face.partId) || !face.points?.length) continue;
          polys.push(face.points.map(pt => ({ x: ox + pt.x * sx, y: oy + pt.y * sy })));
        }
      } else if (model?.polygon) {
        const srcW = Math.max(1, Number(canvasSize?.width) || w);
        const srcH = Math.max(1, Number(canvasSize?.height) || h);
        const sx = w / srcW, sy = h / srcH;
        for (const part of list) {
          if (!lockedIds.has(part.id)) continue;
          polys.push(model.polygon(part).map(pt => ({ x: pt.x * sx, y: pt.y * sy })));
        }
      }
      if (!polys.length) return nextFrame;

      const maskCanvas = makeCanvas(w, h);
      const mctx = maskCanvas.getContext('2d');
      mctx.clearRect(0, 0, w, h);
      mctx.fillStyle = '#ffffff';
      const drawAll = () => {
        for (const poly of polys) {
          if (poly.length < 3) continue;
          mctx.beginPath();
          mctx.moveTo(poly[0].x, poly[0].y);
          for (let i = 1; i < poly.length; i += 1) mctx.lineTo(poly[i].x, poly[i].y);
          mctx.closePath();
          mctx.fill();
        }
      };
      if (feather > 0 && 'filter' in mctx) {
        mctx.filter = `blur(${feather}px)`;
        drawAll();
        mctx.filter = 'none';
      }
      // 再次实心填充内部核心区，保证锁定部件内部像素 alpha = 255（严格零差异）
      drawAll();

      const patchCanvas = makeCanvas(w, h);
      const pctx = patchCanvas.getContext('2d');
      pctx.drawImage(baseBmp, 0, 0, w, h);
      pctx.globalCompositeOperation = 'destination-in';
      pctx.drawImage(maskCanvas, 0, 0);

      const outCanvas = makeCanvas(w, h);
      const octx = outCanvas.getContext('2d');
      octx.drawImage(nextBmp, 0, 0, w, h);
      octx.drawImage(patchCanvas, 0, 0);
      const blob = await toPng(outCanvas);
      maskCanvas.width = maskCanvas.height = 0;
      patchCanvas.width = patchCanvas.height = 0;
      outCanvas.width = outCanvas.height = 0;
      return blob;
    } finally {
      baseBmp.close();
      nextBmp.close();
    }
  }

  // P9 草图笔画附近局部稳定重绘执行器：只重绘新增笔触外扩包围盒区域，
  // 画面其余区域沿用上一稳定帧像素，彻底消除高保真档（忠实/贴线）整图闪烁。
  async function renderSketchLocalLive({ prevFrame, source, plan, endpoint, checkpoint, controlnet, prompt, negative, seed, slot, liveTier = 'balanced', signal, onStatus, onPreview } = {}) {
    const mask = window.WuyingImageSelection;
    const comfy = window.WuyingComfy;
    if (!mask || !comfy || !plan?.useLocal || !isPng(prevFrame) || !isPng(source)) return null;
    signal?.throwIfAborted();
    let ctrl = String(controlnet || '').trim();
    if (!ctrl && !sharedControlnetCache) {
      try {
        const base = String(endpoint || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '');
        const data = typeof comfy.requestJson === 'function'
          ? await comfy.requestJson(base, '/object_info/ControlNetLoader', { signal })
          : await (await fetch(base + '/object_info/ControlNetLoader', { signal })).json();
        const names = data?.ControlNetLoader?.input?.required?.control_net_name?.[0] || [];
        sharedControlnetCache = names.find(name => /scribble|lineart|line[_-]art/i.test(name)) || names[0] || '';
      } catch { sharedControlnetCache = ''; }
    }
    if (!ctrl) ctrl = sharedControlnetCache;
    const preparedBase = await mask.prepare(prevFrame, plan.polygon, [], { longEdge: liveTier === 'speed' ? 512 : liveTier === 'quality' ? 768 : 640 });
    const preparedGuide = await mask.prepare(source, plan.polygon, [], { longEdge: liveTier === 'speed' ? 512 : liveTier === 'quality' ? 768 : 640 });
    signal?.throwIfAborted();
    const localPrompt = [
      String(prompt || '')
        .replace(/\b(?:one single product only|one object centered|no other objects)\b[,.]?/gi, '')
        .replace(/\s+/g, ' ')
        .trim(),
      'Seamless local detail refinement matching surrounding lighting, shading and paper tone.'
    ].filter(Boolean).join(' ');
    const { blob } = await comfy.renderRegion({
      endpoint,
      checkpoint,
      prompt: localPrompt,
      negative,
      denoise: Math.max(.50, plan.denoise),
      sourceImage: preparedBase.sourceImage,
      maskImage: preparedBase.maskImage,
      guideImage: preparedGuide.sourceImage,
      controlnet: ctrl,
      controlStrength: plan.controlStrength,
      liveTier,
      seed,
      slot: (slot || 'live-local') + '-loc',
      signal,
      onStatus,
      onPreview
    });
    signal?.throwIfAborted();
    return mask.composite(preparedBase, await matchEdges(preparedBase.sourceImage, blob), { feather: plan.feather || 16 });
  }

  // 造型倾向：三组对偶，各选一边；等价于 Vizcom Variate · Form 的形态倾向快捷词。
  const exploreTendencies = [
    { id:'density', label:'繁简', options:[
      { id:'simple', label:'简', prompt:'simplified form with one dominant volume, minimal seams and few surface breaks' },
      { id:'complex', label:'繁', prompt:'layered form with multiple volumes, visible part breaks and functional details' }
    ] },
    { id:'form', label:'曲直', options:[
      { id:'geometric', label:'几何', prompt:'geometric form with straight edges, planar surfaces and crisp fillets' },
      { id:'organic', label:'有机', prompt:'organic form with continuous curved surfaces and flowing transitions' }
    ] },
    { id:'weight', label:'厚薄', options:[
      { id:'heavy', label:'厚重', prompt:'visually grounded and weighty, low stance, thick sections' },
      { id:'light', label:'轻薄', prompt:'visually light and airy, slim sections, elevated stance' }
    ] }
  ];
  // selection 形如 {density:'simple', form:'organic'}，非法值忽略。
  function tendencySelection(value) {
    const result = {};
    if (!value || typeof value !== 'object') return result;
    for (const group of exploreTendencies) {
      const picked = String(value[group.id] || '');
      if (group.options.some(option => option.id === picked)) result[group.id] = picked;
    }
    return result;
  }
  function sketchTendencyDirective(value) {
    const picked = tendencySelection(value);
    const parts = [];
    for (const group of exploreTendencies) {
      const option = group.options.find(item => item.id === picked[group.id]);
      if (option) parts.push(option.prompt);
    }
    return parts.join(', ');
  }
  // 完整提示词：用户描述 + 方向/主题（调用方已拼好）留在前面，风格与倾向追加在后面。
  function sketchStyleDirective(value) {
    const tendency = sketchTendencyDirective(value);
    return sketchStyle + (tendency ? ' Form tendency: ' + tendency + '.' : '');
  }
  // 一次算好某档探索的全部参数，界面与出图共用同一份数值，避免两边漂移。
  const conceptLineStyle='Clean black and white industrial design line drawing on pure solid white background, technical ink line art, single centered product, crisp continuous black contours, accurate proportions and clear part seams, flat white fill, no shading, no grey fill, no texture, no scene';
  const conceptLineNegative='photo, photograph, photorealistic, realistic, 3d render, shading, cast shadow, gray fill, grayscale gradient, hatching, crosshatching, colored areas, surface finish, metallic reflection, dark background, grey background, scenery, room, table, extra objects, multiple products, multiple views, grid, collage, text, signature, watermark, messy sketch, double lines, blurry lines, lowres, worst quality, deformed';
  const lineOnlyTuning={
    tight:{controlStrength:1.0,denoise:.56,endPercent:1.0},
    balanced:{controlStrength:.92,denoise:.65,endPercent:.92},
    loose:{controlStrength:.72,denoise:.76,endPercent:.72}
  };

  function explorePlan(options) {
    const tier = exploreTier(options?.tier);
    const tuned = options?.lineOnly ? (lineOnlyTuning[tier.id] || tier) : tier;
    return {
      id: tier.id,
      label: tier.label,
      directive: tier.directive || '',
      controlStrength: tuned.controlStrength,
      denoise: tuned.denoise,
      endPercent: tuned.endPercent,
      negative: options?.lineOnly ? conceptLineNegative : sketchNegative,
      style: options?.lineOnly ? [conceptLineStyle,sketchTendencyDirective(options?.tendency)].filter(Boolean).join('. ') : sketchStyleDirective(options?.tendency)
    };
  }

  // 把部件几何按指定方位/俯仰投影成结构线稿（白底 + 清晰明暗灰面 + 锐利轮廓边），
  // 作为「生成视角」的控形与角度锁条件图——方位角取负号与 angle-sphere.js 3D 球体预览严格一致，
  // 斜视角叠加轻度长焦透视缩放以明确前后景深，杜绝左右镜像和前后翻转。
  async function structureSketchBlob(parts, width, height, azimuth, elevation) {
    const model = window.WuyingShapeModel;
    if (!model || !Array.isArray(parts) || !parts.length || width < 16 || height < 16) return null;
    const list = model.normalizeParts ? model.normalizeParts(parts) : parts;
    const az = -(Number(azimuth) || 0) * Math.PI / 180, el = (Number(elevation) || 0) * Math.PI / 180;
    const boxes = list.map(part => model.outlineBounds(part));
    const depth = model.depthSpan(list);
    const cx = (Math.min(...boxes.map(b => b.x)) + Math.max(...boxes.map(b => b.x + b.width))) / 2;
    const cy = (Math.min(...boxes.map(b => b.y)) + Math.max(...boxes.map(b => b.y + b.height))) / 2;
    const cz = (depth.min + depth.max) / 2;
    let radius = 1;
    const drawn = [];
    for (const part of list) {
      const centered = { ...part, x: part.x - cx, y: part.y - cy, z: part.z - cz };
      const farZ = Math.abs(centered.z) + centered.depth / 2;
      for (const p of model.polygon(centered)) radius = Math.max(radius, Math.hypot(p.x, p.y, farZ));
      drawn.push(...model.blockFaces(centered, az, el));
    }
    const canvas = makeCanvas(Math.round(width), Math.round(height));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const scale = Math.min(canvas.width, canvas.height) * .40 / radius;
    const oblique = Math.abs(Math.sin(az)) > 0.05 || (Math.abs(el) > 0.05 && Math.abs(el) < 1.45);
    const fov = radius * 6.5;
    const projectPt = p => {
      const persp = oblique ? fov / Math.max(radius * 2, fov + p.d) : 1;
      return [canvas.width / 2 + p.x * scale * persp, canvas.height / 2 + p.y * scale * persp];
    };
    const depthOf = face => face.points.reduce((sum, p) => sum + p.d, 0) / face.points.length;
    for (const face of [...drawn].sort((a, b) => depthOf(b) - depthOf(a))) {
      const points = face.points.map(projectPt);
      const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
      const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
      const tone = Math.round(182 + 64 * face.shade);
      context.globalAlpha = 1;
      context.fillStyle = 'rgb(' + tone + ',' + tone + ',' + Math.max(0, tone - 5) + ')';
      context.strokeStyle = '#18181c';
      // 细长部件（表针、支柱）的描边按面尺寸收窄，避免结构图里变成实心黑块
      context.lineWidth = Math.min(Math.max(2, canvas.width / 300), Math.max(1.2, Math.min(w, h) * .35));
      context.lineJoin = 'round';
      context.beginPath();
      points.forEach((p, index) => index ? context.lineTo(p[0], p[1]) : context.moveTo(p[0], p[1]));
      context.closePath();
      context.fill();
      context.stroke();
      context.globalAlpha = 1;
    }
    return toPng(canvas);
  }

  // All three drawings share the same world units. Front geometry comes from confirmed nodes.
  function orthoSnapshot(asset) {
    const geometry=window.WuyingShapeModel;
    const front=asset.design?.views?.front;
    const locks=window.WuyingDesignModel?.locksOf
      ? window.WuyingDesignModel.locksOf(asset)
      : (asset.design?.locks||Object.fromEntries((asset.draft?.parts||[]).filter(p=>p.locked).map(p=>[p.id,true])));
    const parts=geometry.normalizeParts(asset.draft.parts).map(part=>{
      const outline=front?.outlines?.[part.id] || geometry.outline(part);
      const inspected=window.WuyingSketchRules.inspect(outline);
      if(!inspected.ok) throw new Error('部件轮廓无法投影：'+part.name);
      return {id:part.id,name:part.name||part.id,locked:!!locks[part.id],color:part.color||'',
        outline,box:inspected.bounds,z:part.z,depth:part.depth};
    });
    return {revision:asset.draft.revision,parts};
  }

  function orthographicDrawing(snapshot,view,size) {
    const parts=snapshot.parts;
    const extent=(starts,ends)=>{const low=Math.min(...starts),high=Math.max(...ends);
      return {center:(low+high)/2,span:high-low};};
    const x=extent(parts.map(p=>p.box.x),parts.map(p=>p.box.x+p.box.width));
    const y=extent(parts.map(p=>p.box.y),parts.map(p=>p.box.y+p.box.height));
    const z=extent(parts.map(p=>p.z-p.depth/2),parts.map(p=>p.z+p.depth/2));
    const scale=.82*Math.min(size.width/Math.max(1,x.span,z.span),size.height/Math.max(1,y.span,z.span));
    const sheet=makeCanvas(size.width,size.height),ctx=sheet.getContext('2d');
    const inferred=view!=='front';
    const features=window.WuyingOrthoSheet?.extractViewFeatures?window.WuyingOrthoSheet.extractViewFeatures(parts):null;
    const indexById=new Map(parts.map((p,idx)=>[p.id,idx+1]));
    ctx.fillStyle='#fff';ctx.fillRect(0,0,sheet.width,sheet.height);
    // 左上角视图类型与推测面标识
    ctx.save();
    ctx.font='600 13px sans-serif';
    ctx.fillStyle='#4b5563';
    ctx.fillText(view==='front'?'正视图 · 确认轮廓':view==='left'?'左视图 · 深度推测面':'俯视图 · 深度推测面',16,24);
    if(inferred){
      ctx.fillStyle='#fff7ed';ctx.strokeStyle='#f59e0b';ctx.lineWidth=1;
      const bw=136,bh=22,bx=sheet.width-bw-14,by=10;
      ctx.fillRect(bx,by,bw,bh);ctx.strokeRect(bx,by,bw,bh);
      ctx.fillStyle='#b45309';ctx.font='600 11px sans-serif';
      ctx.fillText('推测面 · 按厚度投影',bx+14,by+15);
    }
    ctx.restore();
    const horizontal=view==='left'?z:x,vertical=view==='top'?z:y;
    ctx.save();
    ctx.translate(sheet.width/2,sheet.height/2+8);ctx.scale(scale,scale);
    ctx.translate(-horizontal.center,-vertical.center);
    const inv=1/Math.max(scale,1e-4);
    const order=p=>view==='front'?p.z+p.depth/2:view==='left'?-p.box.x:-p.box.y;
    for(const part of [...parts].sort((a,b)=>order(a)-order(b))){
      ctx.save();
      ctx.lineWidth=(part.locked?2.1:1.5)*inv;ctx.lineJoin='round';
      ctx.strokeStyle=part.locked?'#2f4fd8':inferred?'#4b5568':'#303239';
      ctx.fillStyle=part.color&&/^#[0-9a-fA-F]{6}$/.test(part.color)?part.color:part.locked?'#eef2ff':inferred?'#edf1f8':'#f2f2f2';
      if(inferred&&!part.locked&&ctx.setLineDash) ctx.setLineDash([5*inv,3*inv]);
      ctx.beginPath();
      let rx=0,ry=0,rw=0,rh=0;
      if(view==='front'){
        const nodes=part.outline.nodes;ctx.moveTo(nodes[0].point.x,nodes[0].point.y);
        nodes.forEach((a,i)=>{const b=nodes[(i+1)%nodes.length];
          ctx.bezierCurveTo(a.out.x,a.out.y,b.in.x,b.in.y,b.point.x,b.point.y);});
        rx=part.box.x;ry=part.box.y;rw=part.box.width;rh=part.box.height;
      }else if(view==='left'){
        rx=part.z-part.depth/2;ry=part.box.y;rw=part.depth;rh=part.box.height;
        ctx.rect(rx,ry,rw,rh);
      }else{
        rx=part.box.x;ry=part.z-part.depth/2;rw=part.box.width;rh=part.depth;
        ctx.rect(rx,ry,rw,rh);
      }
      ctx.closePath();
      ctx.globalAlpha=inferred?0.62:0.88;
      ctx.fill();
      ctx.globalAlpha=1;
      ctx.stroke();
      // 推测面斜纹线 + 侧视台阶轮廓线
      if(inferred&&ctx.clip){
        ctx.save();ctx.clip();
        if(ctx.setLineDash) ctx.setLineDash([]);
        ctx.strokeStyle=part.locked?'rgba(47,79,216,0.22)':'rgba(100,116,139,0.25)';
        ctx.lineWidth=1*inv;
        const step=9*inv;
        ctx.beginPath();
        for(let d=-rh;d<rw+rh;d+=step){ctx.moveTo(rx+d,ry);ctx.lineTo(rx+d-rh,ry+rh);}
        ctx.stroke();
        const profile=view==='left'?features?.profiles?.get(part.id):null;
        if(profile){
          if(ctx.setLineDash) ctx.setLineDash([3.5*inv,2.5*inv]);
          ctx.strokeStyle='#475569';ctx.beginPath();ctx.moveTo(rx,profile.stepY);ctx.lineTo(rx+rw,profile.stepY);ctx.stroke();
        }
        ctx.restore();
      }
      // 部件编号标点
      const idx=indexById.get(part.id);
      if(idx&&ctx.fillText){
        const cx=rx+rw/2,cy=ry+rh/2,r=8*inv;
        if(ctx.setLineDash) ctx.setLineDash([]);
        ctx.fillStyle=part.locked?'#2f4fd8':'#3b4254';
        ctx.globalAlpha=0.82;ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.fill();
        ctx.globalAlpha=1;ctx.fillStyle='#ffffff';
        ctx.font=`700 ${10*inv}px sans-serif`;ctx.textAlign='center';ctx.textBaseline='middle';
        ctx.fillText(String(idx),cx,cy);
      }
      ctx.restore();
    }
    // 轴心、开口、底座基准投影叠加
    if(features){
      ctx.save();
      if(features.bases.length&&(view==='front'||view==='left')){
        if(ctx.setLineDash) ctx.setLineDash([4*inv,3*inv]);
        ctx.strokeStyle='#1f8a5b';ctx.lineWidth=1.4*inv;
        const x0=(view==='left'?z.center-z.span/2:x.center-x.span/2)-10*inv;
        const x1=(view==='left'?z.center+z.span/2:x.center+x.span/2)+10*inv;
        ctx.beginPath();ctx.moveTo(x0,features.baseLineY);ctx.lineTo(x1,features.baseLineY);ctx.stroke();
      }
      for(const ax of features.axes){
        const px=view==='left'?ax.cz:ax.cx,py=view==='top'?ax.cz:ax.cy,cr=7*inv;
        if(ctx.setLineDash) ctx.setLineDash([]);
        ctx.strokeStyle='#d97706';ctx.lineWidth=1.3*inv;
        ctx.beginPath();ctx.moveTo(px-cr,py);ctx.lineTo(px+cr,py);ctx.moveTo(px,py-cr);ctx.lineTo(px,py+cr);ctx.stroke();
      }
      for(const op of features.openings){
        if(view==='front'||view==='left'){
          const ox=view==='left'?op.zMin:op.x0,ow=view==='left'?Math.max(4,op.zMax-op.zMin):(op.x1-op.x0);
          if(ctx.setLineDash) ctx.setLineDash([3*inv,2.5*inv]);
          ctx.fillStyle='rgba(245,158,11,0.12)';ctx.strokeStyle='#d97706';ctx.lineWidth=1.1*inv;
          ctx.fillRect(ox,op.y0,ow,op.height);ctx.strokeRect(ox,op.y0,ow,op.height);
        }
      }
      ctx.restore();
    }
    ctx.restore();
    return toPng(sheet);
  }

  function makeCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function toPng(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法导出出图图像。')), 'image/png');
    });
  }

  function toFastBlob(canvas, quality = 0.88) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob && blob.type === 'image/webp' && blob.size > 0) return resolve(blob);
        canvas.toBlob(png => png ? resolve(png) : reject(new Error('无法导出出图图像。')), 'image/png');
      }, 'image/webp', quality);
    });
  }

  function isPng(blob) {
    return blob instanceof Blob && blob.size > 0 && blob.type === 'image/png';
  }

  function isImageBlob(blob) {
    return blob instanceof Blob && blob.size > 0 && ['image/png', 'image/webp', 'image/jpeg'].includes(blob.type);
  }

  const alignedInputCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  const contourGuideCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  // 上传图片稳定轮廓与造型线条提取（草图造型实时辅助专用，带 WeakMap 缓存免重复计算）
  // 支持 both:true 单遍同时产出白底控形线稿（blob）与透明自适应明暗对比叠层（overlayBlob），减半主线程延迟。
  async function extractImageContours(source, { maxDim = 768, detail = 'balanced', transparent = false, both = false, reinforce = true, signal } = {}) {
    const vec = window.WuyingVectorize;
    if (!source || !(source instanceof Blob) || !source.size || !vec?.extractStructureLines || typeof createImageBitmap !== 'function') {
      return null;
    }
    const cacheKey = `${maxDim}|${detail}|${both ? 'both' : (transparent ? 't' : 'w')}|${reinforce ? 1 : 0}`;
    if (contourGuideCache?.has(source)) {
      const bucket = contourGuideCache.get(source);
      if (bucket.has(cacheKey)) return bucket.get(cacheKey);
    }
    const bitmap = await createImageBitmap(source);
    try {
      signal?.throwIfAborted();
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = longest > maxDim ? maxDim / longest : 1;
      const width = Math.max(32, Math.round(bitmap.width * scale));
      const height = Math.max(32, Math.round(bitmap.height * scale));
      const canvas = makeCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
      const pixels = ctx.getImageData(0, 0, width, height);
      signal?.throwIfAborted();
      const extracted = vec.extractStructureLines(pixels.data, width, height, { detail, transparent, both, reinforce });
      const encodeRgba = async rgbaBytes => {
        const outCanvas = makeCanvas(width, height);
        const octx = outCanvas.getContext('2d');
        const outImg = octx.createImageData(width, height);
        outImg.data.set(rgbaBytes);
        octx.putImageData(outImg, 0, 0);
        const encoded = await toPng(outCanvas);
        outCanvas.width = outCanvas.height = 0;
        return encoded;
      };
      const blob = await encodeRgba(extracted.rgba);
      const overlayBlob = both && extracted.overlayRgba ? await encodeRgba(extracted.overlayRgba) : null;
      canvas.width = canvas.height = 0;
      const result = {
        blob,
        overlayBlob,
        width,
        height,
        isLineArt: extracted.isLineArt,
        linePixels: extracted.linePixels,
        edgeCoverage: extracted.edgeCoverage,
        componentCount: extracted.componentCount
      };
      if (contourGuideCache) {
        let bucket = contourGuideCache.get(source);
        if (!bucket) { bucket = new Map(); contourGuideCache.set(source, bucket); }
        bucket.set(cacheKey, result);
      }
      return result;
    } finally {
      bitmap.close();
    }
  }

  async function alignedInput(source, controlsShape, signal, frameWidth=modelWidth, frameHeight=modelHeight, measureMargins=false, fast=false) {
    const cacheKey = `${frameWidth}x${frameHeight}|${controlsShape ? 1 : 0}|${measureMargins ? 1 : 0}|${fast ? 1 : 0}`;
    if (alignedInputCache && source instanceof Blob && alignedInputCache.has(source)) {
      const hit = alignedInputCache.get(source).get(cacheKey);
      if (hit) return hit;
    }
    const encodeCanvas = c => (fast ? toFastBlob(c) : toPng(c));
    const bitmap = await createImageBitmap(source);
    try {
      signal?.throwIfAborted();
      const scale = Math.min(frameWidth / bitmap.width, frameHeight / bitmap.height);
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const padded = width !== frameWidth || height !== frameHeight;
      const x = Math.floor((frameWidth - width) / 2), y = Math.floor((frameHeight - height) / 2);
      const bounds = padded ? { x, y, width, height, frameWidth, frameHeight } : null;
      const redraw=padded || width!==bitmap.width || height!==bitmap.height;
      const saveCache = result => {
        if (alignedInputCache && source instanceof Blob) {
          let bucket = alignedInputCache.get(source);
          if (!bucket) { bucket = new Map(); alignedInputCache.set(source, bucket); }
          bucket.set(cacheKey, result);
        }
        return result;
      };
      if (!redraw && !controlsShape) return saveCache({ image:source, bounds });

      const canvas = makeCanvas(frameWidth, frameHeight);
      const context = canvas.getContext('2d', { willReadFrequently:controlsShape });
      context.fillStyle = '#fff';
      context.fillRect(0, 0, frameWidth, frameHeight);
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, x, y, width, height);
      const image = redraw ? await encodeCanvas(canvas) : source;
      if (!controlsShape) return saveCache({ image, bounds });

      const pixels = context.getImageData(0, 0, frameWidth, frameHeight);
      const data = pixels.data;
      // 第一遍先完整判定是否存在彩色像素，修复旧版单遍循环里前半段误做对比度拉黑的横切伪影
      let hasColor = false;
      for (let i = 0; i < data.length; i += 4) {
        const chroma = Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
        if (chroma > 25) { hasColor = true; break; }
      }
      // 上传的实拍图/带明暗渲染图走确定性轮廓与造型线提取，避免把整块灰影直接反相塞给 Scribble ControlNet
      const vec = window.WuyingVectorize;
      if (vec?.extractStructureLines && vec?.detectImageMode) {
        const mode = vec.detectImageMode(data, frameWidth, frameHeight);
        if (mode.shaded) {
          const extracted = vec.extractStructureLines(data, frameWidth, frameHeight, { detail: 'balanced', transparent: false, reinforce: true });
          data.set(extracted.rgba);
          let left = width, right = -1, top = height, bottom = -1;
          if (measureMargins) {
            for (let idx = 0; idx < extracted.mask.length; idx++) {
              if (!extracted.mask[idx]) continue;
              const px = (idx % frameWidth) - x, py = Math.floor(idx / frameWidth) - y;
              if (px >= 0 && px < width && py >= 0 && py < height) {
                if (px < left) left = px;
                if (px > right) right = px;
                if (py < top) top = py;
                if (py > bottom) bottom = py;
              }
            }
          }
          const emptyEdges = [left / width, (width - 1 - right) / width, top / height, (height - 1 - bottom) / height];
          const margins = right >= 0 && emptyEdges.some(value => value >= .07) ? emptyEdges : undefined;
          context.putImageData(pixels, 0, 0);
          return saveCache({ image: await encodeCanvas(canvas), guide: hasColor ? image : undefined, bounds, margins, extractedLines: true });
        }
      }

      let left=width,right=-1,top=height,bottom=-1;
      let contrastBoosted = false;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        let gray = Math.min(.299 * r + .587 * g + .114 * b, 255 - chroma);
        if(measureMargins && gray<235){
          const px=(i/4)%frameWidth-x,py=Math.floor(i/4/frameWidth)-y;
          left=Math.min(left,px);right=Math.max(right,px);
          top=Math.min(top,py);bottom=Math.max(bottom,py);
        }
        // 草图线稿预处理：强化细笔迹对比度，避免缩放抗锯齿后 ControlNet 丢线。
        if (measureMargins && !hasColor) {
          const boosted = gray < 230 ? Math.max(0, Math.round(gray * .55)) : 255;
          if (boosted !== Math.round(gray)) contrastBoosted = true;
          gray = boosted;
        }
        data[i] = data[i + 1] = data[i + 2] = gray;
      }
      const emptyEdges=[left/width,(width-1-right)/width,top/height,(height-1-bottom)/height];
      const margins=right>=0 && emptyEdges.some(value=>value>=.07)?emptyEdges:undefined;
      if (!hasColor && !contrastBoosted) return saveCache({ image, bounds, margins });

      context.putImageData(pixels, 0, 0);
      return saveCache({ image:await encodeCanvas(canvas), guide:hasColor ? image : undefined, bounds, margins });
    } finally { bitmap.close(); }
  }

  // Fade only the outer area that was already empty in the sketch.
  function clearSketchMargins(context,margins){
    if(!margins) return;
    const {width,height}=context.canvas;
    const edges=[[0,0,width,0], [width,0,0,0], [0,0,0,height], [0,height,0,0]];
    edges.forEach(([x,y,oppositeX,oppositeY],i)=>{
      const fraction=Math.min(.15,margins[i]-.045);
      if(fraction<.025) return;
      const endX=x+(oppositeX-x)*fraction,endY=y+(oppositeY-y)*fraction;
      const feather=context.createLinearGradient(x,y,endX,endY);
      feather.addColorStop(0,'white');
      feather.addColorStop(.72,'white');
      feather.addColorStop(1,'rgba(255,255,255,0)');
      context.fillStyle=feather;
      context.fillRect(oppositeX===x?0:Math.min(x,endX),oppositeY===y?0:Math.min(y,endY),
        oppositeX===x?width:Math.abs(endX-x),oppositeY===y?height:Math.abs(endY-y));
    });
  }

  async function cropResult(blob, bounds, size, margins, fastLive = false) {
    if (!bounds && !margins && isImageBlob(blob) && (!size || fastLive)) return blob;
    const bitmap = await createImageBitmap(blob);
    try {
      const box = bounds || { x:0, y:0, width:bitmap.width, height:bitmap.height, frameWidth:bitmap.width, frameHeight:bitmap.height };
      const sx = bitmap.width / (box.frameWidth || bitmap.width), sy = bitmap.height / (box.frameHeight || bitmap.height);
      const width = Math.max(1, Math.round(box.width * sx));
      const height = Math.max(1, Math.round(box.height * sy));
      if(size && Math.abs(width/height-size.width/size.height)<.006){
        if(!bounds && !margins && (fastLive || (bitmap.width===size.width && bitmap.height===size.height)) && isImageBlob(blob)) return blob;
        const target=makeCanvas(size.width,size.height),context=target.getContext('2d');
        context.imageSmoothingQuality='high';
        context.drawImage(bitmap,box.x*sx,box.y*sy,box.width*sx,box.height*sy,0,0,size.width,size.height);
        clearSketchMargins(context,margins);
        return fastLive ? toFastBlob(target) : toPng(target);
      }
      const canvas = makeCanvas(width, height);
      const context=canvas.getContext('2d');
      context.drawImage(bitmap, box.x * sx, box.y * sy, box.width * sx, box.height * sy, 0, 0, width, height);
      clearSketchMargins(context,margins);
      return await (fastLive ? toFastBlob(canvas) : toPng(canvas));
    } finally { bitmap.close(); }
  }

  function colorName(rgb) {
    const [r, g, b] = rgb, max = Math.max(r, g, b), min = Math.min(r, g, b), range = max - min;
    if (range < 28) return max < 55 ? 'near-black' : min > 213 ? 'off-white' : 'gray';
    const turn = max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range;
    const hue = ((turn + 6) % 6) * 60;
    const names = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'red'];
    const boundaries = [18, 49, 72, 163, 199, 258, 326, 360];
    const name = names[boundaries.findIndex(boundary => hue <= boundary)];
    if (name === 'orange' && max < 195 && min < 143) return 'warm brown';
    return (max < 105 ? 'dark ' : min > 145 ? 'light ' : '') + name;
  }

  async function imagePalette(blob, limit=10, signal) {
    const bitmap = await createImageBitmap(blob);
    try {
      signal?.throwIfAborted();
      const scale = Math.min(1, 64 / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = makeCanvas(width, height).getContext('2d', { willReadFrequently:true });
      ctx.drawImage(bitmap, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height).data;
      const buckets = new Map();
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 128) continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
        const bucket = buckets.get(key) || {count:0, r:0, g:0, b:0};
        bucket.count++; bucket.r += r; bucket.g += g; bucket.b += b;
        buckets.set(key, bucket);
      }
      const colors = [...buckets.values()].map(({count, r, g, b}) => {
        const rgb = [r, g, b].map(value => Math.round(value / count));
        // Keep neutrals available, but downweight near-white studio backgrounds.
        const weight = Math.min(...rgb) > 233 ? .25 : 1;
        return {rgb, rank:count * weight};
      }).sort((a, b) => b.rank - a.rank);
      return colors.slice(0, limit).map(({rgb}) =>
        '#'+rgb.map(value => value.toString(16).padStart(2,'0')).join(''));
    } finally { bitmap.close(); }
  }

  async function referencePalette(blob, signal) {
    const colors=await imagePalette(blob,3,signal);
    return colors.map(hex=>{
      const rgb=[1,3,5].map(index=>parseInt(hex.slice(index,index+2),16));
      return colorName(rgb)+' '+hex;
    }).join(', ');
  }

  const cloudRoles = { color:'color reference', material:'material reference', style:'style reference' };

  function dataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('无法读取图片。'));
      reader.readAsDataURL(blob);
    });
  }

  async function sizeOf(blob) {
    const bitmap = await createImageBitmap(blob);
    try { return { width:bitmap.width, height:bitmap.height }; } finally { bitmap.close(); }
  }

  // 云端编辑模型输出比例只能取近似档位，按源图尺寸居中裁切回去，保证图层对齐。
  async function compositeWithMaskBlob(originalBlob, generatedBlob, maskBlob, width, height) {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return generatedBlob;
    const [origBmp, genBmp, maskBmp] = await Promise.all([
      createImageBitmap(originalBlob),
      createImageBitmap(generatedBlob),
      createImageBitmap(maskBlob)
    ]);
    try {
      const w = width || origBmp.width, h = height || origBmp.height;
      const out = document.createElement('canvas');
      out.width = w; out.height = h;
      const octx = out.getContext('2d');
      octx.drawImage(origBmp, 0, 0, w, h);
      const layer = document.createElement('canvas');
      layer.width = w; layer.height = h;
      const lctx = layer.getContext('2d');
      lctx.drawImage(genBmp, 0, 0, w, h);
      const maskCanvas = document.createElement('canvas');
      maskCanvas.width = w; maskCanvas.height = h;
      const mctx = maskCanvas.getContext('2d');
      mctx.drawImage(maskBmp, 0, 0, w, h);
      const mData = mctx.getImageData(0, 0, w, h);
      const lData = lctx.getImageData(0, 0, w, h);
      for (let i = 0; i < w * h; i++) {
        lData.data[i * 4 + 3] = mData.data[i * 4];
      }
      lctx.putImageData(lData, 0, 0);
      octx.drawImage(layer, 0, 0);
      return await new Promise((ok, fail) => out.toBlob(b => b ? ok(b) : fail(new Error('局部保护合成失败。')), 'image/png'));
    } finally {
      origBmp.close(); genBmp.close(); maskBmp.close();
    }
  }
  async function applyFrontLocalProtection(resultBlob, options) {
    if (!options?.frontLocalEdit || !options.editMask || !options.originalImage || options.live) {
      return resultBlob;
    }
    return compositeWithMaskBlob(options.originalImage, resultBlob, options.editMask, options.size?.width, options.size?.height);
  }
  async function fitTo(blob, width, height, restoreFrame=false) {
    const bitmap = await createImageBitmap(blob);
    try {
      const scale = Math.max(width / bitmap.width, height / bitmap.height);
      // Undo sampler alignment on both axes without trimming a fitted silhouette.
      const w = restoreFrame?width:bitmap.width*scale, h = restoreFrame?height:bitmap.height*scale;
      const canvas = makeCanvas(width, height);
      canvas.getContext('2d').drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h);
      return await toPng(canvas);
    } finally { bitmap.close(); }
  }

  async function profileRender({apiProfile,prompt,image,references,signal,size,restoreFrame=false}) {
    const input=[image,...references.map(reference=>reference.blob)];
    const images=[];
    for(let blob of input){
      signal?.throwIfAborted();
      while(blob.size>8*1024*1024){
        const {width,height}=await sizeOf(blob);
        if(width<=1&&height<=1) throw new Error('图片超过接口的 8 MB 输入限制。');
        blob=await fitTo(blob,Math.max(1,Math.floor(width*.75)),Math.max(1,Math.floor(height*.75)));
      }
      images.push(await dataUrl(blob));
    }
    const result=await window.WuyingPlatformApi.request('image-profiles/render',{
      id:apiProfile.id,revision:apiProfile.revision,prompt:prompt.slice(0,4000),images
    },{image:true,signal});
    const {width,height}=size||await sizeOf(image);
    return fitTo(result,width,height,restoreFrame);
  }

  // 用户提示里的 @1–@n 对应 block 输入槽（最后一张是主图）；发给云端时主图排第一，
  // 所以 @n → image 1，@i → image i+1。
  function mentions(text, count) {
    return text.replace(/@([1-4])/g, (all, digit) => {
      const n = Number(digit);
      if (n > count) return all;
      return 'image ' + (n === count ? 1 : n + 1);
    });
  }

  function cloudPrompt(kind, text, references, regional) {
    const lines = [];
    if (text) lines.push(mentions(text, references.length + 1));
    references.forEach(({ role }, i) => {
      if (role === 'angle-guide') {
        lines.push('Use image ' + (i + 2) + ' as the strict 3D camera-angle, pitch, facing orientation and perspective layout guide; match its exact camera viewpoint and silhouette projection while keeping the product design details from image 1.');
        return;
      }
      if(role.startsWith('ortho-')){lines.push('Use image '+(i+2)+' as the '+role.slice(6)+' orthographic geometry reference. Preserve its proportions and part layout.');return;}
      lines.push('Use image ' + (i + 2) + ' only as the ' + (cloudRoles[role] || cloudRoles.color) + '; do not copy its shape.');
    });
    const clay=references.some(ref=>ref.role.startsWith('ortho-'));
    lines.push(kind === 'render'
      ? (clay?'Render the approved clay model in image 1 as a razor-sharp commercial product photograph. Strictly preserve its exact camera angle, projection, silhouette, proportions and part seams. Use the orthographic drawings for structural geometry only; maintain clean surface clarity and consistent industrial detailing.'
        :'Turn image 1, a product design reference, into an ultra-sharp, realistic industrial product rendering. Strictly preserve its outlines, structural accuracy, proportions and viewpoint.')
      : intents[kind] + (regional ? ' Image 1 is a crop; keep its framing and edges.' : ' Edit image 1.'));
    return lines.join(' ');
  }

  async function resolveLocalQwenFallback(options, signal) {
    const direct = String(options.qwenCheckpoint || options.fallbackCheckpoint || options.checkpoint || '').trim();
    const endpoint = String(options.fallbackEndpoint || options.endpoint || 'http://127.0.0.1:8188').trim();
    if (/^qwen[_ ]?image[_ ]?2\.?1/i.test(direct)) return { endpoint, checkpoint: direct };
    if (!endpoint || !window.WuyingComfy?.testConnection) return null;
    try {
      const info = await window.WuyingComfy.testConnection(endpoint, { signal });
      const found = Array.isArray(info?.qwen) ? info.qwen[0] : '';
      return found ? { endpoint, checkpoint: found } : null;
    } catch {
      return null;
    }
  }

  // P10 云端照片级交付图 + 本机 Qwen 自动回落：
  // 优先走云端图像 API（RunningHub / 图片 API / Apilio）；用户主动取消直接抛出，
  // 非取消类云端失败时自动检测并回落至本机 Qwen-Image-2.1（1024px / 16步）保障交付不断链。
  async function deliverCloudWithQwenFallback({ runCloud, qwenPrompt, sourceImage, guideImage, size, options, signal, onStatus }) {
    try {
      return await runCloud();
    } catch (cloudError) {
      if (signal?.aborted || cloudError?.name === 'AbortError') throw cloudError;
      if (options?.allowQwenFallback === false) throw cloudError;
      const fallback = await resolveLocalQwenFallback(options || {}, signal);
      if (!fallback || !window.WuyingComfy?.renderQwen) throw cloudError;
      const reason = String(cloudError?.message || '云端接口不可用').slice(0, 80);
      onStatus?.('云端出图失败（' + reason + '），已自动回落本机 Qwen 通道…');
      const fittedView=!!options?.productCamera&&(options.fittedView===true||options.grip===true)&&!guideImage&&!options.live;
      const frontLocal=!!options?.frontLocalEdit&&!guideImage&&!options?.live;
      const { blob } = await window.WuyingComfy.renderQwen({
        endpoint: fallback.endpoint,
        checkpoint: fallback.checkpoint,
        prompt: qwenPrompt || qwenDirective,
        negative: qwenNegative,
        sourceImage,
        ...(guideImage ? { guideImage } : {}),
        ...(options?.editMask && !options?.live ? { maskImage: options.editMask } : {}),
        resolution: qwenResolution(options?.resolution),
        ...((fittedView || frontLocal) && size ? { fittedSize: size } : {}),
        steps: 16,
        seed: options?.seed,
        slot: (options?.slot || 'p10-fallback') + '-qwen',
        signal,
        onStatus
      });
      signal?.throwIfAborted();
      if (size) {
        const got = await sizeOf(blob);
        if (got.width !== size.width || got.height !== size.height) return fitTo(blob, size.width, size.height, fittedView || frontLocal);
      }
      return blob;
    }
  }

  async function generateCloud(options, editRegion) {
    const { kind, source, selection, signal, onStatus } = options;
    const references = options.references || [];
    const prompt = options.productCamera ? options.prompt : cloudPrompt(kind, String(options.prompt || '').trim(), references, editRegion);
    const providerArgs = { apiProfile: options.apiProfile };
    if (editRegion) {
      onStatus?.('正在裁出选区并上传图片接口…');
      const mask = window.WuyingImageSelection;
      const prepared = await mask.prepare(source, selection, options.protectedAreas);
      const { width, height } = await sizeOf(prepared.sourceImage);
      const patch = await profileRender({ ...providerArgs, prompt, image: prepared.sourceImage, references, signal });
      signal?.throwIfAborted();
      // 选区外像素由本地合成保证不变，云端只负责选区内的内容。
      return mask.composite(prepared, await fitTo(patch, width, height), { feather:14 });
    }
    const qwenFallbackPrompt = options.productCamera ? prompt : kind === 'view'
      ? buildQwenViewPrompt({ userPrompt: String(options.prompt || '').trim(), angle: options.viewAngle || null, hasStructureGuide: isPng(options.structureImage), isMold: !!options.isMold })
      : [String(options.prompt || '').trim(), qwenDirective].filter(Boolean).join(' ');
    const resultBlob = await deliverCloudWithQwenFallback({
      runCloud: () => {
        onStatus?.('正在请求图片接口…');
        return profileRender({ ...providerArgs, prompt, image: source, references, signal, size: options.size, restoreFrame: !!options.frontLocalEdit });
      },
      qwenPrompt: qwenFallbackPrompt,
      sourceImage: source,
      guideImage: kind === 'view' && isPng(options.structureImage) ? options.structureImage : undefined,
      size: options.size,
      options,
      signal,
      onStatus
    });
    signal?.throwIfAborted();
    return applyFrontLocalProtection(resultBlob, options);
  }

  // 模块 5：情境渲染。底图是不含笔触的照片，草图单独作控形；只重绘选区，选区外逐像素保留照片。
  async function generateScene(options) {    const { source, selection, signal, onStatus, scene } = options;
    const mask = window.WuyingImageSelection;
    if (!isPng(scene?.photo) || !isPng(scene?.sketch)) throw new Error('情境渲染需要照片和草图快照。');
    if (!mask.enough(selection || [])) throw new Error('请圈出产品要放置的区域。');
    onStatus?.('正在裁出草图区域…');
    const base = await mask.prepare(scene.photo, selection);
    signal?.throwIfAborted();
    const amount = Number.isFinite(options.strength) ? clamp(options.strength, .25, .95) : .85;
    if (options.provider === 'imageapi') {
      const withSketch = await mask.prepare(source, selection);
      const { width, height } = await sizeOf(base.sourceImage);
      onStatus?.('正在请求图片接口…');
      const prompt = cloudPrompt('scene', String(options.prompt || '').trim(), options.references || [], true);
      const patch = await profileRender({ apiProfile: options.apiProfile,
        prompt, image: withSketch.sourceImage, references: options.references || [], signal });
      signal?.throwIfAborted();
      return mask.composite(base, await fitTo(patch, width, height), { feather:14 });
    }
    if (/^qwen[_ ]?image[_ ]?2\.?1/i.test(String(options.checkpoint || ''))) throw new Error('情境渲染需要选区重绘，请换 SD1.5 模型。');
    const guide = await mask.prepare(scene.sketch, selection);
    signal?.throwIfAborted();
    const prompt = [String(options.prompt || '').trim(), intents.scene].filter(Boolean).join(' ');
    const { blob } = await window.WuyingComfy.renderRegion({
      endpoint:options.endpoint, checkpoint:options.checkpoint, seed:options.seed, slot:options.slot, signal, onStatus, prompt,
      sourceImage:base.sourceImage, maskImage:base.maskImage, guideImage:guide.sourceImage,
      controlnet:options.controlnet, controlStrength:.95, denoise:amount
    });
    signal?.throwIfAborted();
    return mask.composite(base, await matchEdges(base.sourceImage, blob), { feather:24 });
  }

  // P8 产品渲染 · 实时辅助：Krea 式实物渲染（场景板）。
  // 分工是「合成负责保形，生成负责打光和场景」：
  //   ① 场景板先按像素把产品摆好、抠好，产品轮廓在这一步就是确定的；
  //   ② 第一段只改产品区（浅），给产品重新打光、上材质、落接触阴影；
  //   ③ 第二段只改产品外（深），把色块背景重画成真实环境。
  // 两段的遮罩互斥，产品像素只经历一次浅改，所以换场景提示词不会把产品改变形。
  const sceneBoardDefaults = { productDenoise: .38, sceneDenoise: .75 };

  async function renderSceneBoard(options) {
    const board = window.WuyingSceneBoard;
    if (!board) throw new Error('场景板模块未加载。');
    const { scene, size, resolve, signal, onStatus, checkpoint, endpoint, seed, controlnet, liveTier, slot } = options;
    if (!checkpoint?.trim()) throw new Error('场景板出图需要先选基础模型。');
    if (/^qwen[_ ]?image[_ ]?2\.?1/i.test(String(checkpoint))) {
      throw new Error('场景板依赖分区去噪，需要 SD1.5 模型；Qwen 通道没有局部重绘。');
    }
    onStatus?.('正在合成场景板…');
    // VAE 要求长宽都是 8 的倍数，不对齐会被 ComfyUI 裁掉几像素，合成图和出图尺寸就对不上。
    const aligned = {
      width: Math.max(64, Math.floor(Number(size?.width || 1024) / 8) * 8),
      height: Math.max(64, Math.floor(Number(size?.height || 1024) / 8) * 8)
    };
    const composed = await board.compose(scene, aligned, resolve, {exactMasks:!!liveTier});
    signal?.throwIfAborted();

    const prompt = board.scenePrompt(scene, options.prompt);
    const productDenoise = Number.isFinite(options.productDenoise)
      ? clamp(options.productDenoise, .25, .55) : sceneBoardDefaults.productDenoise;
    const sceneDenoise = Number.isFinite(options.sceneDenoise)
      ? clamp(options.sceneDenoise, .45, .9) : sceneBoardDefaults.sceneDenoise;
    const samplingSeed = Number.isInteger(seed) && seed >= 0 ? seed : crypto.getRandomValues(new Uint32Array(1))[0];
    const common = {
      endpoint, checkpoint, prompt, negative: board.sceneNegative, controlnet,
      sourceImage: null, maskImage: null, guideImage: composed.outline,
      controlStrength: .9, liveTier, signal, onPreview: options.onPreview
    };

    // 第一段：产品区。denoise 压在 .4 附近，够上光影、不够改形。
    onStatus?.('正在给产品打光上材质…');
    const lit = await window.WuyingComfy.renderRegion({
      ...common, sourceImage: composed.image, maskImage: composed.productMask,
      denoise: productDenoise, seed: samplingSeed, slot: slot + '-lit', onStatus
    });
    signal?.throwIfAborted();

    // In live mode the mask also constrains composition after the VAE round trip.
    const lockPreview=liveTier&&composed.cleanCutout;
    const product=lockPreview?await board.mergeRegion(composed.image,lit.blob,composed.silhouetteMask||composed.productMask,aligned.width,aligned.height):lit.blob;
    const studioPreview=liveTier&&(!scene.scene||scene.scene==='studio')&&!scene.prompt?.trim()&&!scene.props?.length;
    if(studioPreview) return product;
    signal?.throwIfAborted();

    // 第二段：产品外。这里可以放开重画背景，产品的边缘靠轮廓条件顶住。
    onStatus?.('正在重画场景环境…');
    const placed = await window.WuyingComfy.renderRegion({
      ...common, sourceImage: product, maskImage: composed.sceneMask,
      denoise: sceneDenoise, seed: samplingSeed + 1, slot: slot + '-scene', onStatus
    });
    return lockPreview?board.mergeRegion(product,placed.blob,composed.sceneMask,aligned.width,aligned.height):placed.blob;
  }

  // Krea 式实时交互场景渲染：同时兼容 Qwen-Image-2.1 与 SD1.5。
  // - Qwen-Image-2.1：直接把拼贴+手绘色块合图送进多模态图像编辑流，支持实时步进预览，
  //   手绘红毯、橙色线条、人物简笔画、抠图家具都会实时转化为照片级实景。
  // - SD1.5：有产品且无前景手绘遮盖时沿用两段分区去噪保形；自由手绘或无产品时走实时 img2img。
  async function renderKreaScene(options) {
    const board = window.WuyingSceneBoard;
    if (!board) throw new Error('场景板模块未加载。');
    const { scene, size, resolve, signal, onStatus, onPreview, checkpoint, endpoint, seed, controlnet, liveTier, slot } = options;
    if (!checkpoint?.trim()) throw new Error('场景实时编辑需要先选基础模型。');
    const state = board.normalizeScene(scene);
    const isQwen = /^qwen[_ ]?image[_ ]?2\.?1/i.test(String(checkpoint));
    const samplingSeed = Number.isInteger(seed) && seed >= 0 ? seed : crypto.getRandomValues(new Uint32Array(1))[0];
    const baseW = Math.max(64, Number(size?.width || 1024));
    const baseH = Math.max(64, Number(size?.height || 768));

    // P10 实物渲染高清交付图（非实时 liveTier）：配了云端图像 API 时优先走云端，失败自动回落本机 Qwen。
    const useCloudDelivery = !liveTier && options.provider === 'imageapi' && !!options.apiProfile;
    if (useCloudDelivery) {
      const width = Math.max(256, Math.round(baseW / 16) * 16);
      const height = Math.max(256, Math.round(baseH / 16) * 16);
      onStatus?.('正在合成高清场景板…');
      const composed = await board.compose(state, { width, height }, resolve, { exactMasks: false, masks: false });
      signal?.throwIfAborted();
      const cloudText = board.scenePrompt(state, options.prompt);
      const qwenText = board.sceneQwenPrompt ? board.sceneQwenPrompt(state, options.prompt) : cloudText;
      return deliverCloudWithQwenFallback({
        runCloud: () => {
          onStatus?.('正在请求云端图片接口生成交付图…');
          return profileRender({
            apiProfile: options.apiProfile,
            prompt: cloudText, image: composed.image, references: [], signal, size: { width, height }
          });
        },
        qwenPrompt: qwenText,
        sourceImage: composed.image,
        size: { width, height },
        options,
        signal,
        onStatus
      });
    }

    if (isQwen) {
      const liveCfg = liveTier ? qwenLiveConfig(liveTier) : { resolution: 1024, steps: 16 };
      const maxSide = Math.max(256, Number(liveCfg.resolution) || 1024);
      const scale = Math.min(1, maxSide / Math.max(baseW, baseH));
      const width = Math.max(256, Math.round((baseW * scale) / 16) * 16);
      const height = Math.max(256, Math.round((baseH * scale) / 16) * 16);
      onStatus?.('正在合成实时画板…');
      // Qwen 仅使用整图合成图，跳过冗余遮罩/轮廓膨胀与 3 次多余 PNG 编码，显著降低实时 CPU 与内存占用。
      const composed = await board.compose(state, { width, height }, resolve, { exactMasks: false, masks: false });
      signal?.throwIfAborted();
      const prompt = board.sceneQwenPrompt ? board.sceneQwenPrompt(state, options.prompt) : board.scenePrompt(state, options.prompt);
      const qwenCfg = Math.round(clamp(2.6 - (state.strength - 0.5) * 1.1, 1.8, 2.8) * 10) / 10;
      onStatus?.(liveTier ? 'Qwen 实时合成实景…' : 'Qwen 正在渲染高清实景…');
      const result = await window.WuyingComfy.renderQwen({
        endpoint,
        checkpoint,
        prompt,
        negative: qwenNegative,
        images: { image_1: composed.image },
        resolution: maxSide,
        width,
        height,
        steps: Number(liveCfg.steps) || 10,
        cfg: qwenCfg,
        seed: samplingSeed,
        slot: slot || 'krea-scene',
        cancelPending: !!liveTier,
        signal,
        onStatus,
        onPreview
      });
      return result.blob;
    }

    const hasFrontStrokes = state.strokes.some(s => !s.erase && (s.layer || 'front') === 'front');
    if (state.product && !hasFrontStrokes) {
      return renderSceneBoard({
        ...options,
        scene: state,
        sceneDenoise: clamp(state.strength, .45, .9)
      });
    }

    const aligned = {
      width: Math.max(64, Math.floor(baseW / 8) * 8),
      height: Math.max(64, Math.floor(baseH / 8) * 8)
    };
    onStatus?.('正在合成实时画板…');
    const composed = await board.compose(state, aligned, resolve, { exactMasks: false, masks: false });
    signal?.throwIfAborted();
    const prompt = board.scenePrompt(state, options.prompt);
    const denoiseOverride = clamp(state.strength, .42, .88);
    onStatus?.(liveTier ? '正在实时渲染实景…' : '正在生成高清实景…');
    const { blob } = await window.WuyingComfy.renderLive({
      endpoint,
      checkpoint,
      prompt,
      negative: board.sceneNegative,
      input: 'image',
      quality: liveTier ? 'live' : 'final',
      sourceImage: composed.image,
      controlnet: controlnet || '',
      strength: clamp(1 - denoiseOverride * .65, .25, .75),
      denoiseOverride,
      latentWidth: aligned.width,
      latentHeight: aligned.height,
      tier: liveTier || 'quality',
      seed: samplingSeed,
      slot: slot || 'krea-scene',
      signal,
      onStatus,
      onPreview
    });
    return blob;
  }

  // 重绘后 VAE 往返会让背景整体偏色，在选区边缘留下方框。取裁切图四周 6% 宽的边带，
  // 求生成图与原照片的平均色差，从整块补丁里减掉，使边缘与照片对齐。
  async function matchEdges(originalBlob, patchBlob) {
    const [original, patch] = await Promise.all([createImageBitmap(originalBlob), createImageBitmap(patchBlob)]);
    try {
      const width = original.width, height = original.height;
      const read = bitmap => {
        const canvas = makeCanvas(width, height), context = canvas.getContext('2d', { willReadFrequently:true });
        context.drawImage(bitmap, 0, 0, width, height);
        return { canvas, context, data:context.getImageData(0, 0, width, height) };
      };
      const a = read(original).data.data, target = read(patch), b = target.data.data;
      const band = Math.max(4, Math.round(Math.min(width, height) * .06));
      const sum = [0, 0, 0];
      let count = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        if (x >= band && x < width - band && y >= band && y < height - band) continue;
        const i = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) sum[c] += b[i + c] - a[i + c];
        count++;
      }
      const shift = sum.map(value => value / Math.max(1, count));
      if (shift.every(value => Math.abs(value) < 1)) return patchBlob;
      for (let i = 0; i < b.length; i += 4) for (let c = 0; c < 3; c++) b[i + c] = clamp(Math.round(b[i + c] - shift[c]), 0, 255);
      target.context.putImageData(target.data, 0, 0);
      return await toPng(target.canvas);
    } finally { original.close(); patch.close(); }
  }

  // 模块 4：材质特写取景框。有选区取选区外接框，否则取中心一半宽；外扩成 5:4 并夹在图内，最小为短边 12%。
  function detailBox(width, height, selection) {
    const ratio = modelWidth / modelHeight;
    let cx = width / 2, cy = height / 2, w = width / 2, h = w / ratio;
    if (Array.isArray(selection) && selection.length >= 3) {
      const xs = selection.map(p => p.x * width), ys = selection.map(p => p.y * height);
      const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
      cx = (x0 + x1) / 2; cy = (y0 + y1) / 2;
      w = Math.max(x1 - x0, (y1 - y0) * ratio, Math.min(width, height) * .12 * ratio);
      h = w / ratio;
    }
    if (h > height) { h = height; w = h * ratio; }
    if (w > width) { w = width; h = w / ratio; }
    const x = clamp(cx - w / 2, 0, width - w), y = clamp(cy - h / 2, 0, height - h);
    const r = v => Math.round(v * 100) / 100;
    return { x:r(x), y:r(y), width:r(w), height:r(h) };
  }

  async function cropDetail(source, selection) {
    const bitmap = await createImageBitmap(source);
    try {
      const box = detailBox(bitmap.width, bitmap.height, selection);
      const canvas = makeCanvas(modelWidth, modelHeight), context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, modelWidth, modelHeight);
      return { image:await toPng(canvas), box };
    } finally { bitmap.close(); }
  }

  // 线稿判定：缩到 96 像素宽采样，深色像素（亮度 < 200）不足 14% 且几乎无彩色时视为线稿。
  async function looksLikeSketch(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
      const w = 96, h = Math.max(1, Math.round(96 * bitmap.height / bitmap.width));
      const canvas = makeCanvas(w, h), context = canvas.getContext('2d', { willReadFrequently:true });
      context.fillStyle = '#fff'; context.fillRect(0, 0, w, h);
      context.drawImage(bitmap, 0, 0, w, h);
      const data = context.getImageData(0, 0, w, h).data;
      if (!data.length) return false;
      let dark = 0, colored = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (.299 * r + .587 * g + .114 * b < 200) dark++;
        if (Math.max(r, g, b) - Math.min(r, g, b) > 40) colored++;
      }
      const n = data.length / 4;
      return dark / n < .14 && colored / n < .05;
    } finally { bitmap.close(); }
  }

  // 模块 4：高品质呈现。hero 用源图整图，detail 用裁切放大后的局部；都走 final 两段采样（Qwen 走 1024 通道，云端走编辑接口）。
  async function generateStudio(options) {
    const { source, signal, onStatus } = options;
    const shot = options.shot === 'detail' ? 'detail' : 'hero';
    const size = options.size;
    onStatus?.(shot === 'detail' ? '正在裁出特写区域…' : '正在准备棚拍主图…');
    const image = shot === 'detail' ? (await cropDetail(source, options.selection)).image : source;
    signal?.throwIfAborted();
    const fit = async blob => {
      if (!size) return blob;
      const got = await sizeOf(blob);
      return got.width === size.width && got.height === size.height ? blob : fitTo(blob, size.width, size.height);
    };
    if (options.provider === 'imageapi') {
      const prompt = cloudPrompt('studio', String(options.prompt || '').trim(), [], false);
      const qwenFallbackPrompt = [String(options.prompt || '').trim(), intents.studio, qwenDirective].filter(Boolean).join(' ');
      return fit(await deliverCloudWithQwenFallback({
        runCloud: () => {
          onStatus?.('正在请求图片接口…');
          return profileRender({ apiProfile: options.apiProfile,
            prompt, image, references: [], signal, size });
        },
        qwenPrompt: qwenFallbackPrompt,
        sourceImage: image,
        size,
        options,
        signal,
        onStatus
      }));
    }
    const prompt = [String(options.prompt || '').trim(), intents.studio].filter(Boolean).join(' ');
    const negative = 'lowres, worst quality, low quality, jpeg artifacts, blurry, out of focus, watermark, unwanted text, duplicate objects, clutter, deformed, oversaturated, sketch lines';
    const shared = { endpoint:options.endpoint, checkpoint:options.checkpoint, prompt, seed:options.seed, slot:options.slot, signal, onStatus };
    if (/^qwen[_ ]?image[_ ]?2\.?1/i.test(String(options.checkpoint || ''))) {
      const { blob } = await window.WuyingComfy.renderQwen({ ...shared, negative, sourceImage:image });
      signal?.throwIfAborted();
      return fit(blob);
    }
    const controlnet = String(options.controlnet || '').trim();
    if (controlnet && await looksLikeSketch(image)) {
      // 源图还是线稿：img2img 只会把线描一遍，改为 ControlNet 锁轮廓、从噪声出图，再走 final 第二段精修。
      onStatus?.('源图是线稿，按轮廓生成棚拍图…');
      const aligned = await alignedInput(image, true, signal);
      signal?.throwIfAborted();
      const { blob } = await window.WuyingComfy.renderLive({ ...shared, input:'sketch', quality:'final', sourceImage:aligned.image,
        colorGuideImage:aligned.guide, controlnet, strength:.9, latentWidth:960, latentHeight:768, tier:'quality', negative });
      signal?.throwIfAborted();
      return fit(await cropResult(blob, aligned.bounds));
    }
    const amount = Number.isFinite(options.strength) ? clamp(options.strength, .25, .95) : .4;
    const [maximum, minimum] = preservation.studio;
    const strength = maximum - (maximum - minimum) * (amount - .25) / .7;
    const aligned = await alignedInput(image, false, signal);
    signal?.throwIfAborted();
    const { blob } = await window.WuyingComfy.renderLive({ ...shared, input:'image', quality:'final', sourceImage:aligned.image,
      strength, latentWidth:960, latentHeight:768, tier:'quality', negative });
    signal?.throwIfAborted();
    return fit(await cropResult(blob, aligned.bounds));
  }

  // keepRunning=false：新输入立即中止旧请求（旧结果永不显示）。
  // keepRunning=true（Krea/Krita 式实时）：同一时刻只跑一个请求，期间只保留最新一份输入，
  // 跑完后先显示这一帧再接着跑最新输入。帧按提交顺序出现，旧帧不会盖过新帧。
  function createLatestPreview({render,onState,debounce=650,keepRunning=false,interruptRunning=null,signature=null}) {
    let timer, active, queued, hasQueued=false, activeSig=null, lastDoneSig=null;
    const perf={scheduledAt:0,startedAt:0,lastQueueMs:0,lastCompleteMs:0,completed:0,aborted:0,dropped:0};
    const now=()=>typeof performance!=='undefined'?performance.now():Date.now();
    function cancel() {
      clearTimeout(timer);
      timer=null;
      if(hasQueued) perf.dropped++;
      hasQueued=false;
      queued=undefined;
      activeSig=null;
      const old=active;
      active=null;
      if(old){perf.aborted++;old.abort();}
    }
    function resetSignature() {
      lastDoneSig=null;
      activeSig=null;
    }
    function settle(controller){
      if(active!==controller)return false;
      active=null;
      activeSig=null;
      // A queued interruptible frame superseded this result during debounce.
      if(hasQueued&&timer){
        perf.dropped++;
        lastDoneSig=null;
        clearTimeout(timer);timer=null;
        next();
        return false;
      }
      return true;
    }
    function start(input) {
      const controller=new AbortController();
      const sig=typeof signature==='function'?signature(input):null;
      active=controller;
      activeSig=sig;
      perf.startedAt=now();
      perf.lastQueueMs=perf.scheduledAt?Math.max(0,Math.round(perf.startedAt-perf.scheduledAt)):0;
      onState({status:'running'});
      Promise.resolve().then(()=>render(input,controller.signal)).then(result=>{
        if(!settle(controller))return;
        if(sig!==null) lastDoneSig=sig;
        perf.lastCompleteMs=Math.max(0,Math.round(now()-perf.startedAt));
        perf.completed++;
        onState({status:'done',result,metrics:{queueMs:perf.lastQueueMs,completeMs:perf.lastCompleteMs}});
        next();
      },error=>{
        if(!settle(controller))return;
        onState({status:'failed',error});
        next();
      });
    }
    function next() {
      if(!hasQueued||active)return;
      const input=queued;
      hasQueued=false;
      queued=undefined;
      if(typeof signature==='function'){
        const sig=signature(input);
        if(sig!==null&&sig===lastDoneSig) return;
      }
      start(input);
    }
    function schedule(input) {
      if(typeof signature==='function'){
        const sig=signature(input);
        if(sig!==null){
          if(active&&sig===activeSig){
            // A → B → A before the debounce expires. Keep A and discard obsolete B.
            clearTimeout(timer);timer=null;if(hasQueued)perf.dropped++;hasQueued=false;queued=undefined;
            return;
          }
          if(!active&&!timer&&sig===lastDoneSig) return;
        }
      }
      const shouldInterrupt = !keepRunning || (typeof interruptRunning === 'function' && !!interruptRunning(input));
      if(!keepRunning)cancel();
      if(hasQueued) perf.dropped++;
      queued=input;
      hasQueued=true;
      perf.scheduledAt=now();
      // 重模型（FLUX.2 Klein / Qwen）连续落笔时：防抖后自动中断过时在途帧，立刻启动最新笔触，避免苦等旧帧。
      if(active&&shouldInterrupt){
        if(!timer){
          timer=setTimeout(()=>{
            timer=null;
            if(!hasQueued)return;
            if(active){const old=active;active=null;activeSig=null;perf.aborted++;old.abort();}
            next();
          },debounce);
        }
        return;
      }
      // 进行中或已在倒计时：只替换待渲染输入，不重置计时，边画边出帧。
      if(active||timer)return;
      onState({status:'waiting'});
      timer=setTimeout(()=>{timer=null;next();},debounce);
    }
    return {schedule,cancel,resetSignature,busy:()=>!!active,stats:()=>({...perf})};
  }

  // 把还没落笔保存的笔触并进图层快照，实时预览可以边画边更新。
  function liveSnapshot(asset,pending){
    // Preview snapshots never read project history, generated views or the mesh.
    // Isolate drawing data only. Preserve a reference-only legacy asset.
    const {id,width,height,transparent,layers=[],draft,flow}=asset;
    // Point records only hold scalar coordinates and pressure. Copy them directly,
    // keeping the mutable stroke arrays separate from the editor.
    const copyStroke=s=>({...s,points:(s.points||[]).map(p=>({...p}))});
    const copy={id,width,height,transparent,flow:{stage:flow?.stage||'sketch'},
      draft:draft?.reference?{reference:structuredClone(draft.reference)}:undefined,
      layers:(layers||[]).map(l=>l.strokes?{...l,strokes:l.strokes.map(copyStroke)}:{...l})};
    const stroke=pending?.stroke;
    if(!stroke||!Array.isArray(stroke.points)||stroke.points.length<2)return copy;
    const layer=copy.layers.find(item=>item.id===pending.layerId);
    if(layer?.kind==='ink'&&layer.visible!==false){
      layer.strokes=[...(layer.strokes||[]),copyStroke(stroke)];
    }else if(!stroke.erase){
      const offset=copy.layers.findIndex(item=>item.id===pending.layerId);
      copy.layers.splice(offset<0?copy.layers.length:offset+1,0,
        {id:'live-pending',name:'live',kind:'ink',visible:true,opacity:1,strokes:[copyStroke(stroke)]});
    }
    return copy;
  }

  async function expandCanvas(options) {
    const {source,signal,endpoint,checkpoint,seed,slot,onStatus,outpaint}=options;
    const {x,y,width,height}=outpaint;
    const base=await createImageBitmap(source);
    try{
      if(!Number.isInteger(width)||!Number.isInteger(height)||width<base.width+x||height<base.height+y){
        throw new Error('扩图尺寸与源图不一致。');
      }
      const paddedWidth=Math.ceil(width/8)*8, paddedHeight=Math.ceil(height/8)*8;
      const input=makeCanvas(paddedWidth,paddedHeight), mask=makeCanvas(paddedWidth,paddedHeight);
      const context=input.getContext('2d');
      context.fillStyle='#fff';
      context.fillRect(0,0,paddedWidth,paddedHeight);
      context.drawImage(base,x,y);
      const area=mask.getContext('2d');
      area.fillStyle='#fff';
      area.fillRect(0,0,paddedWidth,paddedHeight);
      area.fillStyle='#000';
      area.fillRect(x,y,base.width,base.height);
      const [sourceImage,maskImage]=await Promise.all([toPng(input),toPng(mask)]);
      signal?.throwIfAborted();
      const prompt=[options.prompt,'Extend the scene into the new canvas area. Continue the original background, lighting and perspective.'].filter(Boolean).join(' ');
      const {blob}=await window.WuyingComfy.renderRegion({endpoint,checkpoint,seed,slot,onStatus,signal,sourceImage,maskImage,denoise:.92,prompt});
      signal?.throwIfAborted();
      const generated=await createImageBitmap(blob);
      try{
        const canvas=makeCanvas(width,height), output=canvas.getContext('2d');
        output.drawImage(generated,0,0,paddedWidth,paddedHeight);
        output.clearRect(x,y,base.width,base.height);
        output.drawImage(base,x,y);
        return await toPng(canvas);
      }finally{generated.close();}
    }finally{base.close();}
  }

  function finishLayer(ctx, rendered, mask) {
    const {width,height}=ctx.canvas;
    if(!mask) return rendered;
    const layer=makeCanvas(width,height);
    const material=layer.getContext('2d');
    material.drawImage(rendered,0,0,width,height);
    const image=material.getImageData(0,0,width,height);
    const rgb=image.data;
    // The projected clay already carries each visible part's palette hue, shading and seams.
    const clay=ctx.getImageData(0,0,width,height).data;
    // Compare luminance changes, not edge strength alone. Matched seams and
    // broad highlights survive, while a displaced rail creates a sharp residual.
    const residual=new Float32Array(mask.length);
    for(let p=0;p<mask.length;p++){
      const i=4*p;
      residual[p]=.2126*(rgb[i]-clay[i])+.7152*(rgb[i+1]-clay[i+1])+.0722*(rgb[i+2]-clay[i+2]);
    }
    const reach=Math.max(1,Math.round(Math.min(width,height)/192));
    for(let p=0;p<mask.length;p++){
      const i=4*p;
      if(!clay[i+3])continue;
      // Equal luminance is neutral, even on dark paint. Bound the gain when
      // a pale generated surface replaces a saturated projection.
      const light=.2126*rgb[i]+.7152*rgb[i+1]+.0722*rgb[i+2];
      const base=.2126*clay[i]+.7152*clay[i+1]+.0722*clay[i+2];
      const delta=residual[p];
      let mismatch=0;
      const x=p%width;
      if(x>=reach&&x+reach<width&&p>=reach*width&&p+reach*width<mask.length){
        for(const step of [reach,-reach,width*reach,-width*reach]){
          const q=p+step;
          if(clay[4*q+3]>128)mismatch=Math.max(mismatch,Math.abs(delta-residual[q]));
        }
      }
      // 生成图的分界有时偏离白模。对色相错位或明暗突变的像素平滑退回白模，
      // 避免相邻深色边缘穿过浅色面板，或把背景高光贴到暗色壳体上。
      const drift=Math.max(Math.abs((rgb[i]-rgb[i+1])-(clay[i]-clay[i+1])),
        Math.abs((rgb[i+2]-rgb[i+1])-(clay[i+2]-clay[i+1])));
      const confidence=1/(1+(drift/82)**4+(Math.abs(delta)/94)**4+(mismatch/49)**4);
      if(!mask[p]){
        // 部分指定配色时，限制高饱和色向邻件扩散，保留反光和低饱和环境色。
        const spread=Math.max(rgb[i],rgb[i+1],rgb[i+2])-Math.min(rgb[i],rgb[i+1],rgb[i+2]);
        for(let c=i;c<i+3;c++){
          const neutral=light+(rgb[c]-light)*Math.min(1,24/Math.max(1,spread));
          rgb[c]=clay[c]+(neutral-clay[c])*confidence;
        }
        continue;
      }
      const diffuse=1+Math.max(-.42,Math.min(.24,delta/Math.max(64,base)));
      const reflection=Math.min(54,Math.max(0,delta))*Math.pow(light/255,6);
      for(let c=i;c<i+3;c++) rgb[c]=clay[c]+(clay[c]*(diffuse-1)+reflection)*confidence;
    }
    material.putImageData(image,0,0);
    return layer;
  }

  // 沿白模底缘投射短接触阴影，离地越远越淡。仅绘制在透明背景下方。
  function contactShadow(ctx,clay){
    if(!ctx.createLinearGradient||!('filter' in ctx))return;
    const {width:w,height:h}=ctx.canvas;
    const alpha=ctx.getImageData(0,0,w,h).data;
    let bottom=h-1;
    while(bottom>0){
      let count=0;
      for(let x=0;x<w;x++)if(alpha[4*(bottom*w+x)+3]>128)count++;
      if(count>1)break;
      bottom--;
    }
    if(!bottom||bottom>=h-2)return;
    const band=Math.min(bottom,Math.ceil(h*.24));
    const shadow=makeCanvas(w,band),s=shadow.getContext('2d');
    s.drawImage(clay,0,bottom+1-band,w,band,0,0,w,band);
    s.globalCompositeOperation='source-in';
    const fade=s.createLinearGradient(0,0,0,band);
    fade.addColorStop(0,'rgba(30,31,36,0)');
    fade.addColorStop(.65,'rgba(30,31,36,.30)');
    fade.addColorStop(1,'rgba(30,31,36,.48)');
    s.fillStyle=fade;
    s.fillRect(0,0,w,band);
    ctx.save();
    ctx.translate(0,bottom+1+Math.max(2,h*.004));
    ctx.filter='blur('+Math.max(2,Math.round(h*.005))+'px)';
    ctx.drawImage(shadow,0,-band);
    ctx.globalAlpha=.56;
    ctx.filter='blur('+Math.max(5,Math.round(h*.019))+'px)';
    ctx.drawImage(shadow,w*.006,-band+h*.006);
    ctx.restore();
    shadow.width=shadow.height=0;
  }

  async function renderApprovedMold(options) {
    const {finishMask,maskSnapshot,...generation}=options;
    const {source,signal,onStatus}=generation;
    const clay=await createImageBitmap(source);
    try {
      if((maskSnapshot || finishMask) && (maskSnapshot?.width!==clay.width ||
          maskSnapshot?.height!==clay.height || finishMask?.length!==clay.width*clay.height)){
        throw new Error('配色蒙版与输入尺寸不符，请从已确认的白模重新发起精修。');
      }
      const canvas=makeCanvas(clay.width,clay.height);
      const ctx=canvas.getContext('2d');
      const backdrop='#f2f1ef';
      ctx.fillStyle=backdrop;
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(clay,0,0);
      onStatus?.('已锁定确认白模的轮廓与机位，正在渲染材质…');
      const useCloud=options.provider==='imageapi';
      const output=await generate({...generation,preserveMold:false,lockedClayPass:true,source:await toPng(canvas),
        references:useCloud?options.references:[],size:{width:clay.width,height:clay.height}});
      signal?.throwIfAborted();
      const rendered=await createImageBitmap(output);
      try {
        ctx.clearRect(0,0,canvas.width,canvas.height);
        ctx.drawImage(clay,0,0);
        const layer=finishLayer(ctx,rendered,finishMask);
        // 保留白模的透明覆盖范围与一部分原始明暗。模型只贡献部件范围内的材质与照明。
        ctx.globalCompositeOperation='source-atop';
        ctx.globalAlpha=.68;
        ctx.drawImage(layer,0,0,canvas.width,canvas.height);
        if(layer!==rendered) layer.width=layer.height=0;
        ctx.globalAlpha=1;
        ctx.globalCompositeOperation='destination-over';
        contactShadow(ctx,clay);
        ctx.fillRect(0,0,canvas.width,canvas.height);
        signal?.throwIfAborted();
        return await toPng(canvas);
      } finally { rendered.close(); }
    } finally { clay.close(); }
  }

  async function generate(options) {
    const { kind, source, selection, signal, onStatus } = options;
    signal?.throwIfAborted();
    if(kind==='outpaint'){
      if(!isPng(source)||!options.outpaint)throw new Error('扩图需要有效的源图和范围。');
      return expandCanvas(options);
    }
    if (!Object.hasOwn(intents, kind)) throw new Error('未知的出图操作。');
    if (!isImageBlob(source)) throw new Error('出图需要有效的 PNG 源图。');
    if (kind === 'render' && options.preserveMold) return renderApprovedMold(options);
    if (kind === 'scene') return generateScene(options);
    if (kind === 'studio') return generateStudio(options);
    if (options.provider === 'imageapi') {
      const regional = kind === 'modify' && !!selection?.length;
      if (regional && !window.WuyingImageSelection.enough(selection)) throw new Error('请选择一块有效区域。');
      const cloudRefs = kind === 'view' && isPng(options.structureImage)
        ? [{ blob: options.structureImage, role: 'angle-guide' }, ...(options.references || [])]
        : (options.references || []);
      const cloudExtra = kind === 'view' && options.viewAngle ? cameraAnglePrompt(options.viewAngle, { lang: 'en' }) : '';
      const mergedPrompt = [String(options.prompt || '').trim(), cloudExtra, kind === 'view' && isPng(options.structureImage) ? geometryLockPrompt : ''].filter(Boolean).join(' ');
      return generateCloud({ ...options, references: cloudRefs, prompt: mergedPrompt }, regional);
    }
    // Single-image local models receive one conditioning sheet. Return only the primary camera panel.
    if(options.references?.some(ref=>ref.role.startsWith('ortho-'))){
      const main=await createImageBitmap(source);
      try{
        const w=main.width,h=main.height,side=Math.ceil(w/3),sheet=makeCanvas(w+side,h),ctx=sheet.getContext('2d');
        ctx.fillStyle='#fff';ctx.fillRect(0,0,sheet.width,h);ctx.drawImage(main,0,0);
        for(const [i,ref] of options.references.entries()){
          const bitmap=await createImageBitmap(ref.blob);
          try{const k=Math.min(side/bitmap.width,h/3/bitmap.height);
            ctx.drawImage(bitmap,w+(side-bitmap.width*k)/2,h*(i+.5)/3-bitmap.height*k/2,bitmap.width*k,bitmap.height*k);
          }finally{bitmap.close();}
        }
        onStatus?.('白模与正、左、俯三张结构参考已组成模型输入。');
        const result=await generate({...options,source:await toPng(sheet),moldSheet:true,references:[],size:{width:sheet.width,height:h},
          prompt:options.prompt+' Main left panel: finish the confirmed clay model. Right panels are front, left and top geometry references. Preserve the panel layout.'});
        const bitmap=await createImageBitmap(result);
        try{const output=makeCanvas(options.size?.width||w,options.size?.height||h);
          output.getContext('2d').drawImage(bitmap,0,0,bitmap.width*w/sheet.width,bitmap.height,0,0,output.width,output.height);
          return await toPng(output);
        }finally{bitmap.close();}
      }finally{main.close();}
    }
    const comfy = window.WuyingComfy;
    const mask = window.WuyingImageSelection;
    const { endpoint, checkpoint, seed, slot } = options;
    const amount = Number.isFinite(options.strength) ? clamp(options.strength, .25, .95) : .65;
    const editRegion = kind === 'modify' && !!selection?.length;
    if (editRegion && (!Array.isArray(selection) || selection.length > 1200 ||
        !selection.every(point => Number.isFinite(point?.x) && point.x >= 0 && point.x <= 1 &&
          Number.isFinite(point.y) && point.y >= 0 && point.y <= 1) || !mask.enough(selection))) {
      throw new Error('请选择一块有效区域。');
    }
    const references = options.references || [];
    if (references.length) onStatus?.('正在读取参考图配色…');
    const refPrompts = await Promise.all(references.map(async ({blob, role}) => {
      const label = Object.hasOwn(referenceLabels, role) ? referenceLabels[role] : referenceLabels.color;
      const colors = await referencePalette(blob, signal);
      return colors && label + ': ' + colors + '.';
    }));
    // 造型探索：风格底词 + 倾向词追加在用户描述之后，意图换成「找形」而非「出成品」。
    const plan = options.explore && typeof options.explore === 'object' ? explorePlan(options.explore) : null;
    const exploreStyle = options.explore?.style ? normalizeExploreStyle(options.explore.style) : null;
    const sdStyleOverride = plan && !options.explore?.lineOnly && exploreStyle === 'studio'
      ? 'Photorealistic industrial design 3D studio product render, KeyShot lighting, single centered product on seamless light neutral studio background, crisp chamfered edges, clean panel seams, subtle matte and satin metallic materials, soft three-point softbox lighting, ambient occlusion, soft contact shadow.'
      : plan && !options.explore?.lineOnly && exploreStyle === 'clay'
        ? 'Sculpted matte warm-grey industrial design clay model in a clean light neutral studio, single centered product, crisp edges and clean panel seams, soft three-point softbox lighting, subtle ambient occlusion, soft contact shadow, no color, no scene.'
        : null;
    const intent = options.productCamera ? '' : plan && (kind === 'render' || kind === 'instant')
      ? options.explore.lineOnly ? 'Explore proportions, component shapes and silhouette. Keep a readable product category and show the idea in linework.' : 'Explore the form of the sketched product. Keep it readable as the same product category; define volume and value, not materials.'
      : intents[kind];
    // 造型探索把风格底词放在最前：CLIP 只有 77 token，开头的词权重最高，
    // 风格写在用户描述之后经常被挤掉（分了块也可能整块被稀释）。
    const planStyleLead = sdStyleOverride
      ? [sdStyleOverride, sketchTendencyDirective(options.explore?.tendency)].filter(Boolean).join(' ')
      : plan?.style;
    const prompt = (plan
      ? [planStyleLead, String(options.prompt || '').trim(), plan.directive, ...refPrompts, intent]
      : [String(options.prompt || '').trim(), ...refPrompts, intent]).filter(Boolean).join(' ');
    const shared = { endpoint, checkpoint, prompt, seed, slot, signal, onStatus, ...(typeof options.onProgress === 'function' ? { onProgress: options.onProgress } : {}) };
    signal?.throwIfAborted();

    // 结构锁定视角：请求带了按造型数据投影的结构线稿时，几何与机位一律以它为准；如有锁定部件材质冻结则一并注入。
    const structureLocked = kind === 'view' && isPng(options.structureImage);
    const exactAngleEn = kind === 'view' && options.viewAngle ? cameraAnglePrompt(options.viewAngle, { lang: 'en' }) : '';
    const lockedEn = String(options.lockedDirectiveEn || '').trim();
    const lockedZh = String(options.lockedDirectiveZh || '').trim();
    const finalPrompt = [prompt, exactAngleEn, lockedEn, structureLocked ? geometryLockPrompt : ''].filter(Boolean).join(' ');

    // FLUX.2 Klein 4B / 9B 通道：4 步蒸馏高速实时预览与出图（ReferenceLatent 锁草图轮廓，适配云端 32G 显存）。
    // 实时造型探索优先低像素预算提速（候选 512px、极速 640px、默认探索 704px、细腻 1024px），高清增强与正式出图保持 1024px / 6 步。
    const fittedView=!!options.productCamera&&(options.fittedView===true||options.grip===true)&&!options.live&&!structureLocked;
    const flux2KleinModel = /^flux[-_ ]?2[-_ ]?klein/i.test(String(checkpoint || ''));
    if (flux2KleinModel && typeof comfy.renderFlux2Klein === 'function') {
      if (editRegion) throw new Error('选区重绘请换 SD1.5 模型；FLUX.2 Klein 支持高速整图实时渲染与改稿。');
      signal?.throwIfAborted();
      const targetLong = options.candidate
        ? 512
        : options.live
          ? (options.liveTier === 'speed' ? 512 : options.liveTier === 'quality' ? 896 : (options.explore ? 640 : 688))
          : 1024;
      const baseSize = options.size || await sizeOf(source).catch(() => ({ width: 1024, height: 768 }));
      const aspect = (baseSize.width || 1024) / Math.max(1, baseSize.height || 768);
      const w = aspect >= 1 ? targetLong : Math.round((targetLong * aspect) / 16) * 16;
      const h = aspect >= 1 ? Math.round((targetLong / aspect) / 16) * 16 : targetLong;
      const kleinPrompt = options.explore || options.hasImage
        ? buildFlux2KleinLivePrompt({
            style: options.explore?.style || 'studio',
            tier: options.explore?.tier || 'balanced',
            hasImage: !!options.hasImage,
            hasInk: !!options.hasInk,
            userPrompt: String(options.prompt || '').trim(),
            tendency: options.explore?.tendency || {},
            extra: String(options.candidateExtra || '').trim()
          })
        : finalPrompt;
      const { blob } = await comfy.renderFlux2Klein({
        ...shared,
        prompt: kleinPrompt,
        fittedView,
        anchorSketch:!!options.productCamera&&options.anchorSketch===true&&!options.live,
        sourceImage: source,
        ...(options.guideImage ? { guideImage: options.guideImage } : {}),
        ...(options.editMask && !options.live ? { maskImage: options.editMask } : {}),
        width: Math.max(256, w),
        height: Math.max(256, h),
        steps: options.live ? (options.liveTier === 'speed' ? 3 : 4) : (options.frontLocalEdit ? 4 : 6),
        live: !!options.live,
        onPreview: options.onPreview,
        cancelPending: !!options.live
      });
      signal?.throwIfAborted();
      let resultBlob = blob;
      const size = options.size;
      if (size && !options.live) {
        const got = await sizeOf(resultBlob);
        if (got.width !== size.width || got.height !== size.height) {
          resultBlob = await fitTo(resultBlob, size.width, size.height, fittedView || !!options.frontLocalEdit);
        }
      }
      return applyFrontLocalProtection(resultBlob, options);
    }

    // Qwen-Image-2.1 通道：整图、视角旋转与实时预览共用同一条链路。
    // 视角旋转（kind==='view'）：
    //   - 绝不追加「保持原视角不变」的 qwenDirective（避免与旋转角度互相抵消）；
    //   - 有三维角度投影图（structureImage）时双图输入：图1=产品外观细节，图2=角度球精确3D投影，兼顾细节一致与角度零偏差；
    //   - 无结构图时用中文球面坐标精确相机指令驱动 Qwen3-VL 严格绕主体旋转。
    const qwenModel = /^qwen[_ ]?image[_ ]?2\.?1/i.test(String(checkpoint || ''));
    if (qwenModel) {
      if (editRegion) throw new Error('选区重绘请换 SD1.5 模型；Qwen-Image-2.1 支持整图渲染与改稿。');
      signal?.throwIfAborted();
      const rawReference = structureLocked ? source : source;
      const reference = !structureLocked && !options.hasImage && plan && options.live && options.explore?.softCondition !== false && !options.preRationalized
        ? await prepareQwenSketch(rawReference, plan.id, signal)
        : rawReference;
      const guideImage = structureLocked ? options.structureImage : undefined;
      const liveCfg = options.live ? qwenLiveConfig(options.liveTier, !!options.candidate) : null;
      const resolution = liveCfg ? liveCfg.resolution : qwenResolution(options.resolution);
      const qwenSteps = liveCfg ? liveCfg.steps : (kind === 'view' || kind === 'studio' || kind === 'render' ? 16 : 14);
      const qwenViewPrompt = kind === 'view'
        ? buildQwenViewPrompt({
          userPrompt: [String(options.prompt || '').trim(), lockedZh].filter(Boolean).join(' '),
          angle: options.viewAngle || null,
          hasStructureGuide: !!guideImage,
          isMold: !!options.isMold
        })
        : '';
      const frontLocalQwen = !!options.frontLocalEdit && !guideImage && !options.live;
      const { blob } = await comfy.renderQwen({
        ...shared,
        prompt: options.qwenPrompt || qwenViewPrompt || [finalPrompt, (options.productCamera || plan || options.live || options.lockedClayPass) ? '' : qwenDirective].filter(Boolean).join(' '),
        negative: plan ? plan.negative : qwenNegative,
        sourceImage: reference,
        ...(guideImage ? { guideImage } : {}),
        ...(options.editMask && !options.live ? { maskImage: options.editMask } : {}),
        resolution,
        steps: qwenSteps,
        ...((fittedView || frontLocalQwen) && options.size ? { fittedSize: options.size } : {}),
        onPreview: options.onPreview,
        cancelPending: !!options.live
      });
      signal?.throwIfAborted();
      let resultBlob = blob;
      const size = options.size;
      if (size) {
        const got = await sizeOf(resultBlob);
        // 实时帧比例一致时直接返回原生 PNG，避免二次 canvas 缩放引入模糊和色带（P3）
        const sameAspect = Math.abs((got.width / got.height) - (size.width / size.height)) < .025;
        if (!(options.live && sameAspect) && (got.width !== size.width || got.height !== size.height)) {
          resultBlob = await fitTo(resultBlob, size.width, size.height, fittedView || frontLocalQwen);
        }
      }
      return applyFrontLocalProtection(resultBlob, options);
    }

    if (structureLocked && options.provider === 'imageapi') {
      // 云端重新走 cloudPrompt 组装，这里只追加几何锁定的指令
      return generateCloud({ ...options, source: options.structureImage,
        prompt: [String(options.prompt || '').trim(), geometryLockPrompt].filter(Boolean).join(' ') },
        kind === 'modify' && !!selection?.length);
    }

    if (editRegion) {
      onStatus?.('正在准备源图和选区遮罩…');
      const prepared = await mask.prepare(source, selection, options.protectedAreas);
      signal?.throwIfAborted();
      const { blob } = await comfy.renderRegion({ ...shared,
        sourceImage:prepared.sourceImage, maskImage:prepared.maskImage, denoise:amount
      });
      signal?.throwIfAborted();
      const output = await mask.composite(prepared, blob, {feather:14});
      signal?.throwIfAborted();
      return output;
    }

    if (options.frontLocalEdit && options.editMask && options.originalImage && !options.live && typeof comfy.renderRegion === 'function') {
      onStatus?.('正在按局部保护蒙版局部重绘…');
      const { blob } = await comfy.renderRegion({
        ...shared,
        prompt: translateDesignHint(finalPrompt),
        sourceImage: source,
        maskImage: options.editMask,
        denoise: amount
      });
      signal?.throwIfAborted();
      let resultBlob = blob;
      const size = options.size;
      if (size) {
        const got = await sizeOf(resultBlob);
        if (got.width !== size.width || got.height !== size.height) {
          resultBlob = await fitTo(resultBlob, size.width, size.height, true);
        }
      }
      return applyFrontLocalProtection(resultBlob, options);
    }

    onStatus?.(structureLocked ? '正在按造型结构锁定视角…' : '正在准备源图…');
    const sketch = !options.productCamera&&!options.moldSheet&&!options.lockedClayPass&&(kind === 'render' || kind === 'instant' || structureLocked);
    let controlnet = sketch ? String(options.controlnet || '').trim() : '';
    // 结构锁定或实时造型探索没配 ControlNet 时，自动挑一个 scribble/lineart，避免退化成无控形裸图生图
    const needAutoControl = structureLocked || !!(plan && sketch);
    const controlKey = JSON.stringify([endpoint,checkpoint,structureLocked]);
    if (needAutoControl && !controlnet && !sketchControls.has(controlKey)) {
      try {
        const base = String(endpoint || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '');
        const data = typeof comfy.requestJson === 'function'
          ? await comfy.requestJson(base, '/object_info/ControlNetLoader', { signal })
          : await (await fetch(base + '/object_info/ControlNetLoader', { signal })).json();
        const names = data?.ControlNetLoader?.input?.required?.control_net_name?.[0] || [];
        const xl=/xl/i.test(checkpoint);
        const candidates=names.filter(name=>typeof name==='string' && !(xl?/sd[_-]?15/i:/xl/i).test(name));
        const selected=candidates.find(name=>/scribble/i.test(name))||candidates.find(name=>/line[_-]?art/i.test(name))||candidates.find(name=>/canny/i.test(name));
        if(selected)sketchControls.set(controlKey,selected);
      } catch { signal?.throwIfAborted(); }
    }
    if (needAutoControl && !controlnet) controlnet = sketchControls.get(controlKey)||'';
    // 结构锁定时：若选用 Depth ControlNet 且带深度图则喂深度图，否则喂三维结构投影线稿。
    const useDepthGuide = structureLocked && /depth/i.test(controlnet) && isPng(options.depthImage);
    const conditionSource = useDepthGuide ? options.depthImage : (structureLocked ? options.structureImage : source);
    const frame=modelFrameFor(options.size);
    const tier=['speed','balanced','quality'].includes(options.liveTier)?options.liveTier:'balanced';
    const latentDim=typeof comfy.liveLatentSize==='function'
      ? comfy.liveLatentSize(checkpoint,frame,tier)
      : {
        width:Math.max(64,Math.round(frame.width*(tier==='speed'?.5:tier==='quality'?.75:.625)/8)*8),
        height:Math.max(64,Math.round(frame.height*(tier==='speed'?.5:tier==='quality'?.75:.625)/8)*8)
      };
    const latentWidth=latentDim.width, latentHeight=latentDim.height;
    const nativeSketch=!!(plan && options.live && sketch);
    const { image, guide, bounds, margins } = await alignedInput(conditionSource, !!controlnet, signal,
      nativeSketch?latentWidth:frame.width,nativeSketch?latentHeight:frame.height,nativeSketch && plan.id!=='loose',!!options.live);
    signal?.throwIfAborted();
    let strength = amount;
    let endPercent;
    let controlStrength;
    let denoiseOverride=(fittedView||options.lockedClayPass) ? .20 : options.moldSheet ? .28 : undefined;
    if (structureLocked) {
      // 视角生成必须贴合角度球投影结构：ControlNet 全程强控（strength ≥ .88，end_percent = 1）
      strength = Math.max(amount, .88);
      endPercent = 1;
    } else if (plan && sketch) {
      // 造型探索：三档直接给 ControlNet 强度、重画力度和控制截断点，
      // 不再从滑块的单一 strength 反推，贴线档才能真的只补明暗。
      controlStrength = plan.controlStrength;
      denoiseOverride = plan.denoise;
      endPercent = plan.endPercent;
      strength = plan.controlStrength;
    } else if (sketch) {
      // 草图影响力（对标方案 §7.3 Drawing Influence）：0–1.5，联动 end_percent 提前截断控制。
      // 实时渲染不传 influence，走原 strength 行为，链路完全不变。
      if (Number.isFinite(options.influence)) {
        const mapping = influenceMapping(options.influence);
        strength = mapping.strength;
        endPercent = mapping.endPercent;
      }
    } else if(!options.moldSheet&&!options.lockedClayPass) {
      const [maximum, minimum] = preservation[kind];
      strength = maximum - (maximum - minimum) * (amount - .25) / .7;
    }
    const studioSketch = sketch && !structureLocked && plan && !options.explore.lineOnly && exploreStyle === 'studio';
    // 当主体未指定颜色，优先把用户指定的外壳色关联到主体。
    const studioPrompt = studioSketch && [bindBodyColor(translateDesignHint(options.prompt)), 'isolated product photo on seamless pure white background, realistic materials, soft studio lighting, contact shadow', ...refPrompts, sketchTendencyDirective(options.explore?.tendency), plan?.directive].filter(Boolean).join('. ');
    // 白底线稿仅约束结构，避免把白纸当作产品底色。
    let palette;
    if (studioSketch && !guide && /scribble/i.test(controlnet) && plan.id === 'balanced') {
      if(options.hasInk&&!options.hasImage)palette=await colorRegions(image,studioPrompt,signal);
      denoiseOverride = palette ? (/drivers/i.test(studioPrompt) ? .74 : .81) : undefined;
      controlStrength = 1.12;
      endPercent = .97;
    }
    const sharedWithPrompt = { ...shared, prompt:studioSketch ? studioPrompt : translateDesignHint(structureLocked ? finalPrompt : shared.prompt) };
    // 实时与最终分辨率跟随画布比例（等比缩放并 8 对齐），裁切坐标系不变。
    const sdNegative = studioSketch ? 'sketch, line art, black outlines, diagram, text, letters, watermark, duplicate products, room, furniture, wall, blurry, deformed' : plan ? plan.negative : 'lowres, worst quality, low quality, jpeg artifacts, blurry, out of focus, watermark, unwanted text, duplicate objects, clutter, bad anatomy, deformed, oversaturated';
    options.onRecipe?.({palette:!!palette,prompt:sharedWithPrompt.prompt,negative:sdNegative,controlnet,seed,checkpoint,endpoint,style:exploreStyle,tier,sketch:!!plan});
    const { blob } = await comfy.renderLive({ ...sharedWithPrompt, input:sketch ? 'sketch' : 'image',
      quality:options.live?'live':options.preview?'preview':'final', sourceImage:image, colorGuideImage:palette||guide, controlnet, strength,
      ...(controlStrength !== undefined ? { controlStrength } : {}),
      ...(denoiseOverride !== undefined ? { denoiseOverride } : {}),
      ...(endPercent !== undefined ? { endPercent } : {}),
      latentWidth,latentHeight,finalWidth:frame.width,finalHeight:frame.height,tier,sketchPreview:nativeSketch,
      ...(fittedView?{latentWidth:frame.width,latentHeight:frame.height,refinePreview:true}:{}),
      onPreview:options.onPreview,
      negative:sdNegative
    });
    signal?.throwIfAborted();
    const mergedSize=nativeSketch && options.size;
    const output = await cropResult(blob, bounds, mergedSize, studioSketch ? undefined : margins, !!options.live);
    signal?.throwIfAborted();
    // 选了非原始比例或分辨率时，把本机结果居中裁切到目标尺寸（实时预览跳过二次重编码，靠 CSS 等比铺满）。
    let resultBlob = output;
    const size = options.size;
    if (size && !options.live) {
      const got = await sizeOf(resultBlob);
      if (got.width !== size.width || got.height !== size.height) {
        resultBlob = await fitTo(resultBlob, size.width, size.height, fittedView || !!options.frontLocalEdit);
      }
    }
    return applyFrontLocalProtection(resultBlob, options);
  }

  // 草图影响力 → ControlNet 参数映射（方案 §7.3）：
  // strength = min(influence, 1.5)；end_percent = influence ≥ 1 ? 1 : 0.4 + 0.6 × influence。
  // 影响力 0 时 ControlNet 只作用于前 40% 步数，让模型更自由；≥1 时全程控制。
  function influenceMapping(influence) {
    const value = Math.min(1.5, Math.max(0, Number(influence) || 0));
    return { strength: value, endPercent: value >= 1 ? 1 : Math.round((.4 + .6 * value) * 1000) / 1000 };
  }

  // 方案级主题 → 内部提示词。主体锁定恒定；主题只描述风格方向，自定义提示词覆盖方向部分。
  function themeDirective(theme) {
    if (!theme || typeof theme !== 'object') return '';
    const custom = typeof theme.custom === 'string' ? theme.custom.trim().slice(0, 1200) : '';
    const text = typeof theme.text === 'string' ? theme.text.trim().slice(0, 300) : '';
    const direction = custom || (text ? 'Design theme and visual direction: ' + text + '.' : '');
    if (!direction) return '';
    return direction + ' Keep the sketched product as the fixed main subject: preserve its product category, silhouette, proportions, parts and camera angle. Apply this direction only to styling, materials, colors, lighting and scene context; never change the product structure.';
  }

  // 根据画布宽高计算 8 对齐的模型工作帧，保持约 1280×1024 像素预算；缺省返回 1280×1024。
  function modelFrameFor(size) {
    const w = Number(size?.width), h = Number(size?.height);
    if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) return { width: modelWidth, height: modelHeight };
    const maxLong = 2048;
    const minRatio = 64 / maxLong, maxRatio = maxLong / 64;
    const norm = Math.max(w, h);
    const nw = w / norm, nh = h / norm;
    const rawRatio = nh === 0 ? maxRatio : nw === 0 ? minRatio : nw / nh;
    const ratio = Math.min(maxRatio, Math.max(minRatio, rawRatio));
    const area = modelWidth * modelHeight;
    let rawW = Math.sqrt(area * ratio);
    let rawH = Math.sqrt(area / ratio);
    if (Math.max(rawW, rawH) > maxLong) {
      const cap = maxLong / Math.max(rawW, rawH);
      rawW *= cap;
      rawH *= cap;
    }
    const align8 = v => Math.max(64, Math.round(v / 8) * 8);
    return { width: align8(rawW), height: align8(rawH) };
  }

  const designDict = [
    ['台灯','desk lamp'],['落地灯','floor lamp'],['吊灯','pendant lamp'],['灯具','lighting lamp'],['灯','lamp'],
    ['家电','home appliance'],['文具','stationery'],['数码','consumer electronics'],['家具','furniture'],['厨具','kitchenware'],['出行','mobility vehicle'],
    ['耳机','headphones'],['音箱','speaker'],['蓝牙音箱','bluetooth speaker'],['水杯','mug'],['保温杯','thermos bottle'],['杯子','cup'],
    ['手表','wristwatch'],['闹钟','alarm clock'],['钟表','clock'],['椅子','chair'],['沙发','sofa'],['桌子','desk'],
    ['咖啡机','coffee maker'],['水壶','electric kettle'],['吹风机','hair dryer'],['风扇','fan'],['加湿器','humidifier'],['净化器','air purifier'],
    ['鼠标','computer mouse'],['键盘','keyboard'],['相机','camera'],['手机','smartphone'],['充电宝','power bank'],['手柄','game controller'],
    ['花瓶','vase'],['笔筒','pen holder'],['笔','pen'],['书包','backpack'],['背包','backpack'],['鞋','sneaker'],
    ['极简','minimalist'],['圆润','rounded'],['圆角','rounded corners'],['方正','boxy geometric'],['紧凑','compact'],
    ['复古','retro'],['科技','futuristic'],['便携','portable'],['折叠','foldable'],['流线','streamlined'],['亲和','friendly'],
    ['便携式','portable'],['红色','red'],['蓝色','blue'],['银色','silver'],['黑色','black'],['白色','white'],['橙色','orange'],['黄色','yellow'],['绿色','green'],['紫色','purple'],['粉色','pink'],['灰色','grey'],['金色','gold'],['透明','transparent'],['深蓝','navy blue'],['暖白','warm white'],['米白','ivory'],['浅灰','light grey'],['深灰','dark grey'],
    ['金属','metal'],['铝合金','aluminium alloy'],['阳极氧化铝','anodized aluminium'],['铝','aluminium'],['不锈钢','stainless steel'],['塑料','plastic'],['皮革','leather'],['玻璃','glass'],['木纹','wood grain'],['实木','solid wood'],['橡胶','rubber'],['硅胶','silicone'],['陶瓷','ceramic'],['织物','woven fabric'],['布艺','fabric'],['磨砂','frosted'],['哑光','matte'],['高光','glossy'],['拉丝','brushed'],['镜面','mirror finish'],
    ['圆形','round'],['圆柱形','cylindrical'],['圆柱','cylinder'],['圆锥形','conical'],['锥形','conical'],['梯形','trapezoidal'],['椭圆','oval'],['长方形','rectangular'],['正方形','square'],['垂直','vertical'],['现代','modern'],['北欧','Scandinavian'],['机身','body'],['外壳','enclosure'],['壳体','housing'],['音响','speaker'],['音箱单元','speaker driver'],['单元','driver'],['暖光','warm lighting'],['白色背景','white background'],['弧形','curved'],['方形','square'],['边框','frame'],['主体','body'],['材质','material'],['设计','design'],['表面','surface'],['蓝','blue'],['红','red'],['黑','black'],['白','white'],['灰','grey'],['绿','green'],['灯罩','lampshade'],['灯杆','stem'],['底座','base'],['支架','support'],['扬声器','speaker drivers'],['喇叭','speaker drivers'],['网罩','grille'],['按钮','button'],['旋钮','knob'],['把手','handle'],['屏幕','display'],['两个','two'],['一个','one'],['双','dual'],['左侧','left'],['右侧','right'],['顶部','top'],['底部','bottom'],['柔和','soft'],['棚拍光','studio lighting'],['自然光','natural lighting'],['白底','white background'],['纯白背景','pure white background'],['不要','without'],['无','without']
  ].sort((a,b)=>b[0].length-a[0].length);
  // 从左到右按最长词匹配，颜色紧邻对应部件，未识别的描述原样保留。
  function translateDesignHint(raw){
    const text=String(raw||'').trim();
    if(!/[\u3400-\u9fff]/.test(text))return text;
    const tokens=[];
    let rest=text;
    while(rest){
      const match=designDict.find(([word])=>rest.startsWith(word));
      if(match){tokens.push(match[1]);rest=rest.slice(match[0].length);continue;}
      const part=rest.match(/^[A-Za-z0-9.#%+-]+|^./su)[0];
      rest=rest.slice(part.length);
      if(/[，。；、,;！]/.test(part))tokens.push(',');
      else if(!/^[的和与及\s]$/.test(part))tokens.push(part);
    }
    return tokens.join(' ').replace(/\s+,/g,',').replace(/,+$/,'').trim()||text;
  }
  function bindBodyColor(text){
    const color='(?:red|blue|black|white|silver|grey|green|orange|yellow|pink|purple|gold)';
    const match=text.match(new RegExp('\\b('+color+') (?:enclosure|housing|body)\\b','i'));
    const first=text.split(/[,.;]/)[0];
    if(!match||!first||new RegExp('\\b'+color+'\\b','i').test(first))return text;
    return match[1]+' '+text;
  }
  // 仅在白底线稿有闭合区域时，为明确指定的部件生成低频配色参考。
  function regionPalette(data,w,h,prompt){
    const colors={red:[198,38,44],blue:[35,119,204],black:[37,40,45],white:[235,235,235],silver:[170,174,180],grey:[128,130,133],orange:[234,122,42],yellow:[235,197,45],green:[48,142,91],purple:[126,70,171],pink:[229,141,166],gold:[194,153,75]};
    const roles={};
    for(const clause of prompt.toLowerCase().split(/[,.;]/)){
      const color=clause.split(/\s+/).find(word=>Object.hasOwn(colors,word));
      if(!color||/without|not |no /.test(clause))continue;
      for(const role of ['enclosure','housing','body','drivers','base','stem','lampshade']){
        if(clause.split(/\s+/).includes(role)&&!roles[role])roles[role]=colors[color];
      }
    }
    if(!Object.keys(roles).length)return false;
    const n=w*h,mask=new Uint8Array(n),labels=new Int32Array(n),queue=new Int32Array(n),regions=[];
    for(let i=0;i<n;i++)if(data[4*i]<166){
      mask[i]=1;
      if(i>=w)mask[i-w]=1;
      if(i<n-w)mask[i+w]=1;
      if(i%w)mask[i-1]=1;
      if(i%w!==w-1)mask[i+1]=1;
    }
    let id=0;
    for(let i=0;i<n;i++){
      if(mask[i]||labels[i])continue;
      let head=0,count=0,l=w,t=h,r=0,b=0;
      id++;
      function add(j){if(!mask[j]&&!labels[j]){labels[j]=id;queue[count++]=j;}}
      add(i);
      while(head<count){
        const j=queue[head++],x=j%w,y=Math.floor(j/w);
        l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
        if(x)add(j-1);if(x<w-1)add(j+1);if(y)add(j-w);if(y<h-1)add(j+w);
      }
      if(l&&t&&r<w-1&&b<h-1&&count>n*.0015)regions.push({id,l,r,t,b,count,ratio:(r-l+1)/(b-t+1)});
    }
    regions.sort((a,b)=>b.count-a.count);
    const main=regions[0];
    if(!main||main.count<n*.015)return false;
    if(regions.length>128)return false;
    const target=new Map();
    const shell=roles.enclosure||roles.body||roles.housing;
    if(shell)target.set(main.id,shell);
    for(const o of regions){
      if(roles.lampshade&&o===main&&o.ratio>1&&o.t<h*.5)target.set(o.id,roles.lampshade);
      if(roles.base&&o.ratio>2.5&&o.b>h*.55)target.set(o.id,roles.base);
      if(roles.stem&&o.ratio<.38)target.set(o.id,roles.stem);
      if(roles.drivers&&o!==main&&o.ratio>.75&&o.ratio<1.35&&o.l>main.l&&o.r<main.r&&o.t>main.t&&o.b<main.b){
        const inner=regions.some(p=>p.l>o.l&&p.r<o.r&&p.t>o.t&&p.b<o.b);
        if(!inner)target.set(o.id,roles.drivers);
        else target.set(o.id,roles.drivers.map(channel=>Math.round(channel*.7+70)));
      }
    }
    if(!target.size)return false;
    for(let i=0;i<n;i++){
      const color=target.get(labels[i]);
      if(color)for(let k=0;k<3;k++)data[4*i+k]=color[k];
      else if(mask[i])data[4*i]=data[4*i+1]=data[4*i+2]=145;
    }
    return true;
  }
  async function colorRegions(image,prompt,signal){
    const bitmap=await createImageBitmap(image);
    try{
      signal?.throwIfAborted();
      const {width:w,height:h}=bitmap;
      const canvas=makeCanvas(w,h),ctx=canvas.getContext('2d');
      ctx.drawImage(bitmap,0,0);
      const pixels=ctx.getImageData(0,0,w,h);
      if(!regionPalette(pixels.data,w,h,prompt))return;
      ctx.putImageData(pixels,0,0);
      return await toPng(canvas);
    }finally{bitmap.close();}
  }
  const api = { regionPalette,bindBodyColor,translateDesignHint, generate, cloudPrompt, deliverCloudWithQwenFallback, detailBox, looksLikeSketch, imagePalette, createLatestPreview, liveSnapshot, themeDirective, influenceMapping, modelFrameFor,
    extractImageContours, alignedInput,
    canonicalViewAngles, resolveViewAngle, cameraAnglePrompt, buildQwenViewPrompt, structureSketchBlob, orthoSnapshot, orthographicDrawing, qwenResolution, qwenDirective, qwenNegative,
    renderSceneBoard, renderKreaScene, sceneBoardDefaults,
    exploreTiers, fidelityPresets, exploreTier, computeStrokeDirtyBounds, planSketchLocalStability, renderSketchLocalLive,
    lockedPartsSignature, planLockedLiveFrame, compositeLockedLiveFrame,
    exploreTendencies, tendencySelection, sketchTendencyDirective, sketchStyleDirective, sketchNegative, explorePlan,
    qwenLiveConfig, prepareQwenSketch, buildQwenLivePrompt, normalizeExploreStyle, rationalizeSource };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.WuyingWorkspaceRender = api;
})();
