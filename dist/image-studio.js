(async () => {
  'use strict';
  if (!await window.WuyingLocalWorkspace.requireProject()) return;

  const $ = selector => document.querySelector(selector);
  const params = new URLSearchParams(location.search);
  const projectId = window.WuyingProjects?.idFromLocation();
  let assetId = params.get('asset');
  const project = window.WuyingProjects?.get(projectId);
  const boardUrl = project ? 'workbench.html?project=' + encodeURIComponent(projectId) : 'files.html';
  const boardSelection = () => boardUrl + (project && assetId ? '&asset=' + encodeURIComponent(assetId) : '');
  const flow = window.WuyingWorkflow, variations = window.WuyingVariationControls;
  const designModel = window.WuyingDesignModel;
  const compose = window.WuyingWorkspaceComposite;
  const regions = window.WuyingImageSelection;
  const stage = $('#studioStage');
  const canvas = $('#studioCanvas');
  const overlay = $('#studioOverlay');
  const form = $('#studioOperation');
  const kinds = {instant:'快速渲染',render:'提示渲染',explore:'方案发散',scene:'情境渲染',studio:'高品质呈现',modify:'修改图像',color:'配色变化',form:'造型变化',view:'生成视角',cutout:flow.names.cutout,upscale:flow.names.upscale,outpaint:flow.names.outpaint};
  const toolHints = {brush:'画笔 · 拖动画线',erase:'橡皮 · 擦除当前手绘层',lasso:'套索 · 圈出要修改的区域',rect:'矩形 · 拖出修改区域'};
  const iconNS = 'http://www.w3.org/2000/svg';
  const defaultEndpoint = 'http://127.0.0.1:8188';
  const maxHistory = 32;

  let store, doc, activeLayerId, tool = 'brush', selection = [], gesture, picked, showInput = false;
  let pending = Promise.resolve(), saving = 0, displayToken = 0, running, connecting, lineartBusy = false, multiviewRunning = null;
  let settings = {}, retrySeed, retryRun, runningInfo, runningPreviewUrl = '', runningPreviewLabel = '';
  const undo = [], redo = [];
  const thumbnails = window.WuyingMediaCache.createUrlCache({ maxEntries: 80 });
  const stageViewKey = () => (projectId && assetId) ? projectId + ':' + assetId : '';
  function clearRunningPreview() {
    if (runningPreviewUrl) { URL.revokeObjectURL(runningPreviewUrl); runningPreviewUrl = ''; }
    runningPreviewLabel = '';
  }
  function updateRunningPreview(blob, meta) {
    if (!blob || !runningInfo) return;
    const nextUrl = URL.createObjectURL(blob);
    if (runningPreviewUrl) URL.revokeObjectURL(runningPreviewUrl);
    runningPreviewUrl = nextUrl;
    runningPreviewLabel = meta?.label ? meta.label + ' · 采样中' : '采样预览中';
    const activeSlot = document.querySelector('#studioResults .run-group.is-pending .candidate.skeleton');
    if (activeSlot) {
      let img = activeSlot.querySelector('img.skeleton-preview');
      if (!img) {
        img = element('img', 'skeleton-preview');
        img.alt = '';
        img.decoding = 'async';
        activeSlot.prepend(img);
      }
      img.src = nextUrl;
      let tag = activeSlot.querySelector('span.skeleton-tag');
      if (!tag) {
        tag = element('span', 'skeleton-tag');
        activeSlot.append(tag);
      }
      tag.textContent = runningPreviewLabel;
    }
  }
  const asset = () => doc?.assets && Object.hasOwn(doc.assets, assetId) ? doc.assets[assetId] : undefined;
  const pickedOutput = () => doc?.jobs?.[picked?.jobId]?.outputs?.find(output => output.id === picked.outputId);
  const layers = () => asset()?.layers || [];
  const activeLayer = () => layers().find(layer => layer.id === activeLayerId);
  const clone = value => structuredClone(value);
  const selectionValid = () => !!regions?.enough(selection);
  const isAreaTool = () => tool === 'rect' || tool === 'lasso';
  const formControl=variations.form(undefined,syncOperation);
  const palette=variations.palette([],async()=>{
    if(!asset()) throw new Error('找不到源图。');
    await pending;
    return window.WuyingWorkspaceRender.imagePalette(await compose.toPng(asset(),store));
  },syncOperation);
  const angles=variations.viewpoint([],syncOperation);
  $('#studioVariation').append(formControl.root,palette.root,angles.root);
  // 方案发散的方向勾选：默认前四个，至少两个、至多六个。
  for(const [key,preset] of Object.entries(flow.directionPresets)){
    const label=element('label','direction-item');
    const input=element('input');
    input.type='checkbox';input.value=key;input.checked=['minimal','organic','rugged','retro'].includes(key);
    input.addEventListener('change',syncOperation);
    label.append(input,element('span','',preset.label));
    $('#studioDirectionList').append(label);
  }
  // 模块 4：呈现镜头（默认主图+特写）与材质预设。
  for(const [key,preset] of Object.entries(flow.shotPresets)){
    const label=element('label','direction-item');
    const input=element('input');
    input.type='checkbox';input.value=key;input.checked=true;
    input.addEventListener('change',syncOperation);
    label.append(input,element('span','',preset.label));
    $('#studioShotList').append(label);
  }
  $('#studioMaterial').append(...Object.entries(flow.materialPresets).map(([key,preset])=>new Option(preset.label,key)));
  const readShots=()=>[...document.querySelectorAll('#studioShotList input:checked')].map(input=>input.value);
  const readDirections=()=>[...document.querySelectorAll('#studioDirectionList input:checked')].map(input=>input.value);
  function writeDirections(list){
    const wanted=flow.normalizeDirections(list);
    if(!wanted.length)return;
    for(const input of document.querySelectorAll('#studioDirectionList input'))input.checked=wanted.includes(input.value);
  }

  for(const [value,label] of Object.entries(compose.blendModes)) $('#studioBlendMode').add(new Option(label,value));
  $('#studioProject').textContent = project?.name || '';

  function element(tag, name, text) {
    const node = document.createElement(tag);
    if (name) node.className = name;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS(iconNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(iconNS, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function control(label, css, callback) {
    const button = element('button', css);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('click', callback);
    return button;
  }

  let studioToastTimer = 0;
  function showToast(message, error = false) {
    const toast = $('#studioToast');
    if (!toast || !message) return;
    toast.textContent = message;
    toast.dataset.error = String(error);
    toast.hidden = false;
    clearTimeout(studioToastTimer);
    studioToastTimer = setTimeout(() => { toast.hidden = true; }, error ? 4500 : 2600);
  }

  function status(node, message, error = false) {
    if (node) {
      node.textContent = message;
      node.dataset.error = String(error);
    }
    if (error && message) showToast(message, true);
  }

  function startProgressTimer(node, baseText, hint = '') {
    const started = Date.now();
    const renderTick = () => {
      const secs = Math.floor((Date.now() - started) / 1000);
      const suffix = hint ? '（已耗时 ' + secs + 's · ' + hint + '）' : '（已耗时 ' + secs + 's）';
      if (node) { node.textContent = baseText + suffix; node.dataset.error = 'false'; }
    };
    renderTick();
    const timer = setInterval(renderTick, 1000);
    return {
      update(nextBase) { baseText = nextBase; renderTick(); },
      stop() { clearInterval(timer); }
    };
  }

  function saved(message, state) {
    $('#studioSaved').textContent = message;
    $('#studioSaved').dataset.state = state;
  }

  function loadError(error) {
    $('#studioShell').hidden = true;
    $('#studioLoadError').hidden = false;
    $('#studioLoadMessage').textContent = error.message;
    $('#studioExport').disabled = true;
    saved('无法载入', 'error');
  }

  function thumb(blobId, name) {
    const image = element('img', name);
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    thumbnails.get(blobId, id => store.getBlob(id).then(blob => blob && URL.createObjectURL(blob))).then(url => {
      if (url && image.isConnected) image.src = url;
    });
    return image;
  }

  function syncLayers() {
    const list = $('#studioLayers');
    const all = layers();
    if (!activeLayer()) activeLayerId = all.at(-1)?.id;
    list.replaceChildren();
    if (!all.length) list.append(element('li','layer-empty','画布为空。可以直接绘画，或导入一张图片。'));
    for (const layer of all.slice().reverse()) {
      const row = element('li','layer-row');
      row.dataset.layerId = layer.id;
      row.dataset.selected = String(layer.id === activeLayerId);
      row.dataset.visible = String(layer.visible !== false);
      const main = control(layer.name, 'layer-main', () => { activeLayerId = layer.id; syncLayers(); });
      main.setAttribute('aria-pressed',row.dataset.selected);
      const preview = layer.blobId ? thumb(layer.blobId,'layer-preview') : element('span','layer-preview');
      if (!layer.blobId) preview.append(icon('pen'));
      const details = element('span','layer-name');
      details.append(element('strong','',layer.name),element('span','',layer.kind === 'ink' ? '手绘' : '图片'));
      main.append(preview,details);
      const visible = layer.visible !== false;
      const eye = control((visible ? '隐藏' : '显示') + layer.name, 'icon layer-eye', () => {
        void editLayer(layer.id,current => { current.visible = current.visible === false; });
      });
      eye.append(icon(visible ? 'eye' : 'hidden'));
      const del = control('删除' + layer.name, 'icon layer-delete', () => {
        void removeLayer(layer.id);
      });
      del.title = '删除图层';
      del.append(icon('close'));
      row.append(main,eye,del);
      list.append(row);
    }
    const clearAllBtn = $('#studioClearAllLayers');
    if (clearAllBtn) clearAllBtn.disabled = !all.length;
    const selected = activeLayer();
    $('#studioLayerOptions').hidden = !selected;
    if (selected) {
      const opacity = Math.round((selected.opacity ?? 1) * 100);
      $('#studioOpacity').value = opacity;
      $('#studioOpacityValue').textContent = opacity + '%';
      $('#studioBlendMode').value=compose.normalizeBlend(selected.blendMode);
      $('#studioLayerUp').disabled = selected.id === all.at(-1)?.id;
      $('#studioLayerDown').disabled = selected.id === all[0]?.id;
      const clearBtn = $('#studioClearLayer');
      if (clearBtn) {
        const isInk = selected.kind === 'ink';
        const hasStrokes = !!selected.strokes?.length;
        clearBtn.disabled = !isInk || !hasStrokes;
        clearBtn.title = !isInk
          ? '图片图层不支持清空笔迹，如需移除请点击「删除」'
          : !hasStrokes ? '当前手绘图层暂无笔迹' : '清空当前手绘图层的所有笔迹';
      }
    }
    $('#studioUndo').disabled = !undo.length;
    $('#studioRedo').disabled = !redo.length;
  }

  function variantThumb(item) {
    const blobLayer = (item.layers || []).find(l => l.visible !== false && l.blobId);
    if (blobLayer) return thumb(blobLayer.blobId, '');
    const preview = document.createElement('canvas');
    const w = Math.max(160, Math.min(320, Number(item.width) || 320));
    const h = Math.max(120, Math.min(240, Math.round(w * ((Number(item.height) || 240) / (Number(item.width) || 320)))));
    preview.width = w; preview.height = h;
    const ctx = preview.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    for (const layer of item.layers || []) {
      if (layer.visible === false || !layer.strokes?.length) continue;
      compose.drawInk(ctx, layer.strokes, w, h);
    }
    return preview;
  }

  async function removeVariantResult(variantId) {
    await pending;
    doc = await store.change(current => {
      const target = current.assets[variantId];
      if (!target?.variant) return;
      target.variant = { ...target.variant, removedFromResults: true };
    });
    syncResults();
  }

  let showAllResults=false;
  $('#resultScope').onclick=()=>{showAllResults=!showAllResults;syncResults();};
  async function promoteCandidate(jobId,candidate){
    const outputId=candidate.id;
    await pending;
    if(doc.assets[outputId]) return;
    doc=await store.change(current=>{flow.promoteOutput(current,jobId,outputId);});
  }
  function syncResults() {
    const area = $('#studioResults');
    // 兼容旧版以白模为源图的历史结果
    const allJobs=Object.values(doc?.jobs || {});
    const molds=new Set(allJobs.filter(job=>job.sourceId===assetId && job.prompt===MOLD_PROMPT)
      .flatMap(job=>(job.outputs||[]).map(out=>out.id)));
    const currentMold=doc?.assets?.[assetId]?.render?.mold?.assetId;
    if(currentMold) molds.add(currentMold);
    const sourceJobs = allJobs.filter(job =>
      (job.sourceId === assetId || molds.has(job.sourceId)) && job.kind!=='video' && !job.referenceOnly && job.outputs?.length
    ).map(job=>({...job,outputs:job.outputs.filter(out=>!out.removedFromResults)})).filter(job=>job.outputs.length)
      // 精细渲染成图置顶，其余按时间倒序；避免精修图被同批生成的三视图挤到下面
      .sort((a,b) => (b.settings?.finalRender===true) - (a.settings?.finalRender===true) || (b.createdAt || 0) - (a.createdAt || 0));
    const sourceVariants = Object.values(doc?.assets || {})
      .filter(item => item.variant?.of === assetId && !item.variant.removedFromResults)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const sketchStage=document.body.dataset.module==='sketch';
    const stageJobs=sourceJobs.filter(job=>sketchStage
      ? !molds.has(job.sourceId)&&job.kind!=='view'&&job.prompt!==MOLD_PROMPT
      : molds.has(job.sourceId)||job.kind==='view'||!flow.sketchKinds.includes(job.kind));
    const filter=$('#resultScope');
    filter.hidden=sourceJobs.length===stageJobs.length&&(sketchStage||!sourceVariants.length);
    const all=showAllResults||!!pickedOutput()||filter.hidden;
    filter.textContent=all?'当前阶段':'全部版本';
    filter.disabled=!!pickedOutput();
    const jobs=all?sourceJobs:stageJobs, variants=all||sketchStage?sourceVariants:[];
    area.replaceChildren();
    const jobCount = jobs.reduce((count,job) => count + job.outputs.length,0);
    $('#studioResultCount').textContent = jobCount + variants.length;
    if (runningInfo) {
      const waiting = Math.max(0,runningInfo.count - runningInfo.done);
      const group = element('section','run-group is-pending');
      const heading = element('div','run-heading');
      heading.append(element('strong','',runningInfo.label + ' · 生成中'),element('span','',runningInfo.done + '/' + runningInfo.count));
      const grid = element('div','candidate-grid');
      for (let i = 0; i < waiting; i++) {
        const card = element('div','candidate skeleton');
        card.setAttribute('aria-hidden','true');
        if (i === 0 && runningPreviewUrl) {
          const preview = element('img', 'skeleton-preview');
          preview.alt = '';
          preview.decoding = 'async';
          preview.src = runningPreviewUrl;
          card.append(preview, element('span', 'skeleton-tag', runningPreviewLabel || '采样预览中'));
        }
        grid.append(card);
      }
      group.setAttribute('aria-busy','true');
      group.append(heading,grid);
      area.append(group);
    }
    if (!jobs.length && !variants.length && !runningInfo) area.append(element('p','run-hint','生成的候选会出现在这里。'));
    for (const mode of ['diverge', 'fission']) {
      const list = variants.filter(item => item.variant.mode === mode);
      if (!list.length) continue;
      const group = element('section', 'run-group');
      const heading = element('div', 'run-heading');
      const newest = list[0]?.createdAt ? new Date(list[0].createdAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
      heading.append(element('strong', '', mode === 'diverge' ? '造型发散' : '造型裂变'), element('time', '', newest));
      const grid = element('div', 'candidate-grid');
      for (const item of list) {
        const label = item.variant.label || item.name;
        const url = 'image-studio.html?' + new URLSearchParams({project: projectId, asset: item.id, stage: 'sketch'});
        const button = control(label, 'candidate', () => { location.assign(url); });
        button.title = '打开「' + item.name + '」继续编辑';
        button.append(variantThumb(item), element('span', '', label));
        const card = element('div', 'result-card');
        const remove = control('删除 ' + label, 'link result-delete', () => void removeVariantResult(item.id));
        remove.textContent = '删除';
        card.append(button, remove);
        grid.append(card);
      }
      group.append(heading, grid);
      area.append(group);
    }
    for (const job of jobs) {
      const group = element('section','run-group');
      const heading = element('div','run-heading');
      const date = job.createdAt ? new Date(job.createdAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
      const finish = job.kind==='instant' ? ' · '+(flow.fidelityStages[job.settings?.targetFidelity]?.label||'自动推进') : '';
      const title = (job.settings?.delivery==='apilio'?'云端精细渲染':job.settings?.finalRender?'高清精细渲染':kinds[job.kind] || '生成') + finish + (job.rerunOf ? ' · 按原输入重跑' : '');
      heading.append(element('strong','',title),element('time','',date));
      if (job.outputs.length >= 2) {
        const compareButton = control('并排对比','link compare-open',() => openCompare(job.id));
        compareButton.textContent = '并排对比';
        heading.append(compareButton);
      }
      if (job.prompt) heading.title = job.prompt;
      const grid = element('div','candidate-grid');
      for (const [index,output] of job.outputs.entries()) {
        const name = output.name || '候选 ' + (index + 1);
        const button = control(name,'candidate',() => {
          picked = {jobId:job.id,outputId:output.id};
          showInput = false;
          syncResults();
          void renderCanvas();
        });
        button.dataset.outputId = output.id;
        button.setAttribute('aria-pressed',String(picked?.outputId === output.id && picked.jobId === job.id));
        const metaParts = [
          output.width && output.height ? output.width + '×' + output.height : '',
          job.settings?.finalRender ? '高清精修' : '',
          job.settings?.delivery === 'apilio' ? '云端' : '',
          job.prompt ? job.prompt.slice(0, 80) : ''
        ].filter(Boolean);
        if (metaParts.length) button.title = name + ' · ' + metaParts.join(' · ');
        if (output.blobId) button.append(thumb(output.blobId,''));
        if (output.nearBlank) button.title = (button.title || name) + ' · 成图接近空白，建议换模型重跑';
        const badgeText = output.nearBlank ? '近空白' : job.settings?.finalRender ? 'HD'
          : (output.width && output.height ? output.width + '×' + output.height : '');
        if (badgeText) button.append(element('em','candidate-badge',badgeText));
        button.append(element('span','',name));
        const card=element('div','result-card');
        const quickBar=element('div','result-quick-bar');
        if (job.inputBlobId) {
          const curtainBtn=control('拉帘对比 '+name,'link result-quick',()=>{
            picked={jobId:job.id,outputId:output.id};
            showInput=false;
            candidateCurtain=true;
            syncResults();
            void renderCanvas();
          });
          curtainBtn.textContent='对比';
          quickBar.append(curtainBtn);
        }
        const alreadyOnBoard=!!doc.assets[output.id];
        const boardBtn=control('放到设计工作台 '+name,'link result-quick',async()=>{
          if (doc.assets[output.id]) return;
          boardBtn.disabled=true;
          try {
            await promoteCandidate(job.id,output);
            status($('#studioRunStatus'),'已放到设计工作台。返回设计工作台后可从这张图接下一轮操作。');
          } catch (error) {
            status($('#studioRunStatus'),error.message,true);
          } finally { syncResults(); }
        });
        boardBtn.textContent=alreadyOnBoard?'已加入':'加入工作台';
        boardBtn.disabled=alreadyOnBoard;
        const remove=control('删除 '+name,'link result-delete',()=>void removeOutput(job.id,output.id));
        remove.textContent='删除';
        quickBar.append(boardBtn,remove);
        card.append(button,quickBar);
        grid.append(card);
      }
      group.append(heading,grid);
      area.append(group);
    }
    const previewing = !!pickedOutput();
    if (!previewing) candidateCurtain = false;
    $('#studioExitPreview').hidden=!previewing;
    $('#studioCandidateActions').hidden = !previewing;
    $('#studioPreviewBanner').hidden = !previewing;
    if(typeof syncLiveLayout==='function')syncLiveLayout();
    if(typeof syncQuickDock==='function')syncQuickDock();
    stage.dataset.preview = String(previewing);
    $('#studioPreviewLabel').textContent = candidateCurtain ? '拉帘对比（左源图 · 右候选）' : showInput ? '生成时的源图' : '候选预览';
    const hasSourceBlob = !!doc?.jobs?.[picked?.jobId]?.inputBlobId;
    $('#studioShowInput').hidden = !hasSourceBlob;
    $('#studioShowInput').textContent = showInput ? '查看候选' : '查看源图';
    $('#studioShowInput').setAttribute('aria-pressed',String(showInput));
    if ($('#studioBannerSource')) {
      $('#studioBannerSource').hidden = !hasSourceBlob;
      $('#studioBannerSource').textContent = showInput ? '查看候选' : '查看源图';
      $('#studioBannerSource').setAttribute('aria-pressed', String(showInput));
    }
    if ($('#studioCurtainToggle')) {
      $('#studioCurtainToggle').hidden = !hasSourceBlob;
      $('#studioCurtainToggle').setAttribute('aria-pressed', String(candidateCurtain));
    }
    const toolOutput=pickedOutput();
    const pickedKind=doc?.jobs?.[picked?.jobId]?.kind;
    const enlarged=['upscale','outpaint','studio'].includes(pickedKind)&&(toolOutput?.width!==asset()?.width||toolOutput?.height!==asset()?.height);
    $('#studioApplyResult').disabled=showInput||enlarged;
    $('#studioApplyResult').textContent=toolOutput?.transparent&&!enlarged?'应用透明图层':'添加到图层';
    $('#studioApplyResult').title=enlarged?(pickedKind==='studio'?'呈现图尺寸与画布不同，请放到设计工作台，再在设计工作台上放大 2×':'放到设计工作台或导出可保留放大尺寸'):'';
    if ($('#studioBannerApply')) {
      $('#studioBannerApply').disabled = showInput || enlarged;
      $('#studioBannerApply').textContent = toolOutput?.transparent && !enlarged ? '应用透明图层' : '采用到图层';
      $('#studioBannerApply').title = $('#studioApplyResult').title;
    }
    if ($('#studioBannerRefine')) {
      $('#studioBannerRefine').disabled = !toolOutput?.blobId;
    }
    const onBoard = !!(pickedOutput() && doc.assets[pickedOutput().id]);
    $('#studioPromoteResult').disabled = showInput || onBoard;
    $('#studioPromoteResult').textContent = onBoard ? '已在设计工作台' : '放到设计工作台';
    $('#studioRerun').disabled = !!running || !doc?.jobs?.[picked?.jobId]?.inputBlobId;
    $('#studioCandidate3d').disabled = showInput || !pickedOutput()?.blobId;
    void syncCurtainOverlay();
    syncSketchMultiview();
  }

  // 模块 2：并排对比（独立模块 studio-compare.js，支持同步缩放/平移与 A/B 拉帘叠图对比）。
  const compareController = window.WuyingStudioCompare.createController({
    $, element, control, thumb, status, kinds,
    getDoc: () => doc,
    getPicked: () => picked
  });
  const openCompare = (jobId,outputId) => compareController.open(jobId,outputId);
  const renderCompare = () => compareController.render();
  const compareChoice = () => compareController.choice();

  // 模块 5：情境化设计。照片在最底层，笔触层在上；缺任一项都给出明确提示。
  function sceneReady() {
    const visible = layers().filter(layer => layer.visible !== false && (layer.opacity ?? 1) > 0);
    const photo = visible.some(layer => layer.kind === 'image' && layer.blobId);
    const sketch = visible.some(layer => layer.kind === 'ink' && layer.strokes?.some(stroke => !stroke.erase));
    return {photo, sketch, ok: photo && sketch};
  }
  function syncScene() {
    const ready = sceneReady();
    const note = $('#studioSceneStatus');
    if (note.dataset.lock) return;
    status(note, !ready.photo ? '第一步：上传一张场景照片（无笔触时画布会跟随照片比例）。'
      : !ready.sketch ? '第二步：在照片上画出产品草图。' : '照片和草图已就绪。', false);
  }
  async function importScenePhoto(file) {
    const note = $('#studioSceneStatus');
    const image = await regions.decode(file);
    const ratioW = image.width, ratioH = image.height;
    image.close();
    const long = Math.min(2048, Math.max(512, Math.max(ratioW, ratioH)));
    const scale = long / Math.max(ratioW, ratioH);
    const width = Math.round(ratioW * scale / 8) * 8, height = Math.round(ratioH * scale / 8) * 8;
    const id = crypto.randomUUID();
    let resized = false;
    const wrote = await changeLayers((all, current) => {
      const inked = all.some(layer => layer.kind === 'ink' && layer.strokes?.length);
      if (!inked && (current.width !== width || current.height !== height)) {
        current.width = width; current.height = height; resized = true;
      }
      all.unshift({id, name: '场景照片 · ' + (file.name.replace(/\.[^.]+$/, '') || '照片'), kind: 'image', blobId: id, visible: true, opacity: 1});
    }, [{id, blob: file}]);
    if (!wrote) return;
    activeLayerId = id;
    note.dataset.lock = '1';
    status(note, resized ? '画布已跟随照片比例：' + width + ' × ' + height + '。现在在照片上画产品草图。'
      : '照片已放到最底层。画布已有笔触，保持原比例（照片按比例留白）。');
    setTimeout(() => { delete note.dataset.lock; }, 4000);
    fitCanvas();
    syncLayers();
    syncOperation();
  }

  function syncOperation() {
    const kind = $('#studioKind').value;
    const instant=kind==='instant', isExplore=kind==='explore', isRender=kind==='render'||isExplore, isForm=kind==='form', isColor=kind==='color', isView=kind==='view';
    const viewCount=isView?angles.read().length:0, imageTool=flow.isImageTool(kind);
    const expanding=kind==='outpaint';
    $('#studioExpandFields').hidden=!expanding;
    const direction=formControl.read();
    // 影响力口径（方案 §7.3）：render/instant 为草图影响力 0–150%，其余为改动强度 25–95%，两档各自记忆。
    const strengthInput=$('#studioStrength');
    const influenceMode=instant||isRender;
    strengthInput.min=influenceMode?'0':'25';
    strengthInput.max=influenceMode?'150':'95';
    strengthInput.step=influenceMode?'5':'1';
    if(influenceMode){
      strengthInput.value=strengthInput.dataset.influence||'80';
      strengthInput.dataset.influence=strengthInput.value;
    }else if(kind==='studio'){
      // 高品质呈现以保形为主，默认改动强度 40%（img2img 保留造型）。
      strengthInput.value=strengthInput.dataset.studio||'40';
      strengthInput.dataset.studio=strengthInput.value;
    }else if(kind==='scene'){
      // 情境渲染需要高重绘强度才能把草图区域变成实物；单独记忆，默认 85%。
      strengthInput.value=strengthInput.dataset.scene||'85';
      strengthInput.dataset.scene=strengthInput.value;
    }else{
      strengthInput.value=strengthInput.dataset.adjust||'55';
      strengthInput.dataset.adjust=strengthInput.value;
    }
    $('#studioStrengthLabel').textContent=influenceMode?'草图影响力':'改动强度';
    $('#studioStrengthField').hidden=imageTool||(isForm&&!!(direction.x||direction.y));
    $('#studioFidelityField').hidden=!instant;
    $('#studioVariation').hidden=!isForm&&!isColor&&!isView;
    const isScene=kind==='scene';
    $('#studioSceneFields').hidden=!isScene;
    if(isScene) syncScene();
    const isStudio=kind==='studio', shotCount=isStudio?readShots().length:0;
    $('#studioShots').hidden=!isStudio;
    $('#studioShots').disabled=!!running;
    const directionCount=isExplore?readDirections().length:0;
    $('#studioDirections').hidden=!isExplore;
    $('#studioDirections').disabled=!!running;
    $('#studioDirectionCount').textContent=isExplore?directionCount+' / '+flow.directionLimit:'';
    for(const input of document.querySelectorAll('#studioDirectionList input'))input.disabled=!!running||(!input.checked&&directionCount>=flow.directionLimit);
    formControl.root.hidden=!isForm;
    palette.root.hidden=!isColor;
    angles.root.hidden=!isView;
    formControl.root.disabled=palette.root.disabled=angles.root.disabled=!!running;
    // 实时辅助开启时提示词始终可改，改动 500 ms 后自动重渲。
    $('#studioPromptField').hidden=(instant||imageTool)&&!stage.dataset.live;
    $('#studioPromptField label').textContent=isForm||isColor||viewCount||isExplore||isStudio?'补充说明（可选）':isView?'描述目标角度':'描述想要的结果';
    const quantity=$('#studioQuantity'), allowed=flow.quantityOptions(kind);
    for(const item of quantity.options) item.hidden=item.disabled=!allowed.includes(Number(item.value));
    if(!allowed.includes(Number(quantity.value))) quantity.value='1';
    quantity.closest('label').hidden=quantity.disabled=!!viewCount||imageTool||isExplore||isStudio;
    quantity.closest('.operation-split').hidden=imageTool||expanding;
    $('#studioGenerateLabel').textContent=instant?'渲染':imageTool?'运行':'生成';
    const target=flow.resolveFidelity(doc||{jobs:{}},asset(),$('#studioFidelity').value);
    const renderInputs=$('#studioRenderInputs'), reference=$('#studioReference'), style=$('#studioRenderStyle');
    renderInputs.hidden=!instant&&!isRender;
    const previous=reference.value;
    const candidates=Object.values(doc?.assets||{}).filter(item=>item.id!==assetId&&item.mediaType!=='video'&&
      (item.draft?.parts.length||item.layers?.some(layer=>layer.visible!==false&&(layer.blobId||layer.strokes?.length))));
    reference.replaceChildren(new Option('不使用参考图',''),...candidates.map(item=>new Option(item.name,item.id)));
    if(candidates.some(item=>item.id===previous)) reference.value=previous;
    const styleAllowed=!instant||['shaded','realistic'].includes(target);
    $('#studioRenderStyleLabel').hidden=style.hidden=!styleAllowed;
    $('#studioReferenceRoleLabel').hidden=$('#studioReferenceRole').hidden=!reference.value;
    const hints = {
      instant:'本次目标：'+flow.fidelityStages[target].label+'。自动推进依据已有阶段记录，首次从色块开始。输出保持源图尺寸。',
      render:'根据画布中的草图渲染。已连接的 ControlNet 会约束轮廓。',
      explore:directionCount<2?'至少选择两个设计方向。':'同一张草图按 '+directionCount+' 个方向各出一张，轮廓由 ControlNet 锁定，生成后可并排对比。',
      modify:selectionValid() ? '本次仅修改选区，保留选区外的画面。' : '套索或矩形可以把修改限制在选区内。',
      scene:selectionValid() ? '只渲染圈出的区域，草图约束造型，照片其余像素保持不变。' : '只渲染草图所在区域（自动按草图范围定区，也可用套索圈定），照片其余像素保持不变。',
      studio:!shotCount?'至少选择一种镜头。':[readShots().includes('hero')?'棚拍主图：两段高清采样，长边 1280，跟随原图比例':'',readShots().includes('detail')?(selectionValid()?'材质特写：放大圈出的区域到 1280×1024':'材质特写：放大画面中心到 1280×1024，可用套索指定部位'):''].filter(Boolean).join('；')+'。',
      color:'从当前图层提取颜色后调整色板，也可以直接添加目标色。',
      form:'拖动圆点或调整横轴与纵轴。离中心越远，变化越明显。',
      view:viewCount?'':'也可直接描述目标角度，例如右前方 30°。',
      cutout:'本机 ComfyUI · 需要 BiRefNet · 生成透明 PNG',
      outpaint:'本机 ComfyUI · 仅生成新增区域，原图区域保留。扩图结果可作为新图放到设计工作台。',
      upscale:'本机 ComfyUI · 长边最多 4096 像素，放到设计工作台或导出可保留尺寸。'
    };
    const billing=(isForm||isColor||isView||isExplore)&&settings.provider==='imageapi'?(viewCount||directionCount||quantity.value)+' 张，按次计费':'';
    const hint=$('#studioRunHint');
    hint.textContent=[hints[kind],billing].filter(Boolean).join(' · ');
    hint.hidden=!hint.textContent;
    $('#studioClearSelection').hidden = !selectionValid();
    $('#studioGenerate').disabled = !!running||lineartBusy||(isExplore&&directionCount<2)||(isScene&&!sceneReady().ok)||(isStudio&&!shotCount);
    $('#studioCancelRun').hidden = !running;
    $('#studioModelSettings').disabled = !!running||lineartBusy;
    const toLineartBtn = $('#studioToLineart');
    if (toLineartBtn) toLineartBtn.disabled = !!running||lineartBusy;
    const multiviewBtn = $('#studioSketchMultiview');
    if (multiviewBtn) multiviewBtn.disabled = !!running||lineartBusy||moldRunning;
    $('#studioHint').textContent = selectionValid() ? '选区已就绪' : document.body.dataset.module==='render'?'产品呈现':toolHints[tool];
    $('#studioStrengthValue').textContent = $('#studioStrength').value + '%';
    syncQuickDock();
    syncViewMode();
  }

  function syncQuickDock() {
    const dock = $('#studioQuickDock');
    if (!dock) return;
    const isRender = document.body.dataset.module === 'render';
    const hideDock = liveEnabled || !!pickedOutput() || orthoSheetOpen || (isRender && !$('#studioMoreTools').open);
    dock.hidden = hideDock;
    const selectTools = $('#quickSelectTools');
    if (selectTools) selectTools.hidden = !isRender;
    for (const btn of document.querySelectorAll('[data-quick-tool]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.quickTool === tool));
    }
    const clearQuick = $('#quickClearSelection');
    if (clearQuick) clearQuick.hidden = !selectionValid();
    const qp = $('#quickPrompt');
    if (qp && document.activeElement !== qp) {
      const srcVal = $('#studioPrompt').value;
      if (qp.value !== srcVal) qp.value = srcVal;
    }
    const qStrengthField = $('#quickStrengthField'), qStrength = $('#quickStrength'), qStrengthVal = $('#quickStrengthValue');
    const mainStrength = $('#studioStrength');
    if (qStrengthField && qStrength && mainStrength) {
      qStrengthField.hidden = $('#studioStrengthField')?.hidden ?? false;
      qStrength.min = mainStrength.min;
      qStrength.max = mainStrength.max;
      qStrength.value = mainStrength.value;
      if (qStrengthVal) qStrengthVal.textContent = mainStrength.value + '%';
    }
    const qStyle = $('#quickStyle'), mainStyle = $('#studioRenderStyle');
    if (qStyle && mainStyle) {
      if (qStyle.options.length !== mainStyle.options.length) {
        qStyle.replaceChildren(...[...mainStyle.options].map(opt => new Option(opt.textContent, opt.value)));
      }
      qStyle.hidden = mainStyle.hidden;
      qStyle.value = mainStyle.value;
    }
    const qRun = $('#quickGenerate');
    if (qRun) {
      qRun.textContent=running?'生成中…':$('#studioGenerateLabel').textContent;
      qRun.disabled=$('#studioGenerate').disabled;
    }
  }

  function fitCanvas() {
    const current = asset();
    if (!current) return;
    const mode = stage.dataset.live;
    const stacked = mode === 'split' && getComputedStyle(stage).gridTemplateColumns.trim().split(/\s+/).length === 1;
    const columns = mode === 'split' && !stacked ? 2 : 1, rows = stacked ? 2 : 1;
    const bar = $('#studioLiveBar');
    const dock = $('#studioQuickDock');
    const banner = $('#studioPreviewBanner');
    if (mode) {
      stage.style.paddingTop = '';
      stage.style.paddingBottom = '';
      const inset = 24;
      const top = bar && !bar.hidden ? bar.offsetHeight + 10 : 0, caption = mode === 'split' ? 24 : 0;
      const width = Math.max(1,(stage.clientWidth - inset - (columns - 1) * 12) / columns);
      const height = Math.max(1,(stage.clientHeight - inset - top - (rows - 1) * 10) / rows - caption);
      const scale = Math.min(width / current.width,height / current.height);
      const w = Math.floor(current.width * scale) + 'px', h = Math.floor(current.height * scale) + 'px';
      $('#studioCanvasBox').style.width = w;
      $('#studioCanvasBox').style.height = h;
      $('#studioLiveFrame').style.width = w;
      $('#studioLiveFrame').style.height = h;
      return;
    }
    const safeTop = banner && !banner.hidden ? banner.offsetHeight + 18 : 10;
    const safeBottom = dock && !dock.hidden ? dock.offsetHeight + 20 : 10;
    const insetX = Math.max(10, Math.min(20, stage.clientWidth * 0.018));
    stage.style.paddingTop = safeTop + 'px';
    stage.style.paddingBottom = safeBottom + 'px';
    const width = Math.max(1, stage.clientWidth - insetX * 2);
    const height = Math.max(1, stage.clientHeight - safeTop - safeBottom);
    const scale = Math.min(width / current.width, height / current.height);
    const w = Math.floor(current.width * scale) + 'px', h = Math.floor(current.height * scale) + 'px';
    $('#studioCanvasBox').style.width = w;
    $('#studioCanvasBox').style.height = h;
    $('#studioLiveFrame').style.width = w;
    $('#studioLiveFrame').style.height = h;
  }

  let overlayRaf = 0, hoverPoint = null;
  function scheduleOverlayDraw() {
    if (overlayRaf) return;
    overlayRaf = requestAnimationFrame(() => {
      overlayRaf = 0;
      drawOverlay();
    });
  }

  function drawPath(ctx, points, width, height, close) {
    if (!points.length) return;
    ctx.beginPath();
    ctx.moveTo(points[0].x * width,points[0].y * height);
    for (const p of points.slice(1)) ctx.lineTo(p.x * width,p.y * height);
    if (close) ctx.closePath();
  }

  function drawBrushCursor(ctx, width, height, scale) {
    if (!hoverPoint || pickedOutput() || isAreaTool() || document.body.dataset.module === 'render') return;
    const size = Number(tool === 'erase' ? $('#studioEraseSize')?.value : $('#studioSize')?.value) || 6;
    const r = Math.max(2.5 * scale, size / 2);
    const x = hoverPoint.x * width, y = hoverPoint.y * height;
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1.5, 2.2 * scale);
    ctx.strokeStyle = 'rgba(18, 18, 24, 0.72)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1, 1.15 * scale);
    ctx.strokeStyle = tool === 'erase' ? 'rgba(214, 206, 255, 0.95)' : 'rgba(255, 255, 255, 0.92)';
    if (tool === 'erase') ctx.setLineDash([4 * scale, 3 * scale]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (r >= 7 * scale) {
      ctx.beginPath();
      ctx.arc(x, y, Math.max(1.2, 1.3 * scale), 0, Math.PI * 2);
      ctx.fillStyle = tool === 'erase' ? 'rgba(214, 206, 255, 0.85)' : ($('#studioColor')?.value || '#24242b');
      ctx.fill();
    }
    ctx.restore();
  }

  function drawOverlay() {
    const {width,height} = overlay;
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0,0,width,height);
    if (pickedOutput()) return;
    const scale = width / Math.max(1,overlay.clientWidth);
    const area = gesture?.mode === 'area' ? gesture.points : selection;
    if (area.length > 1) {
      drawPath(ctx,area,width,height,true);
      ctx.fillStyle = '#7054ed30';
      ctx.fill('evenodd');
      ctx.strokeStyle = '#4c29d7';
      ctx.lineWidth = 1.5 * scale;
      ctx.setLineDash([5 * scale,4 * scale]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (gesture?.mode === 'ink') {
      const {stroke} = gesture;
      const erase = stroke.erase;
      const layer = activeLayer();
      const drawingOnInk = layer?.kind === 'ink' && layer.visible !== false;
      ctx.save();
      ctx.globalAlpha = erase ? .6 : drawingOnInk ? layer.opacity ?? 1 : 1;
      ctx.strokeStyle = ctx.fillStyle = erase ? '#7769a9' : stroke.color;
      ctx.lineWidth = stroke.size;
      ctx.lineJoin = ctx.lineCap = 'round';
      if (erase) ctx.setLineDash([Math.max(2,stroke.size),Math.max(3,stroke.size * .55)]);
      if (stroke.points.length === 1) {
        const p = stroke.points[0];
        ctx.beginPath();
        ctx.arc(p.x * width,p.y * height,stroke.size / 2,0,2 * Math.PI);
        if (erase) ctx.stroke();
        else ctx.fill();
      } else if (compose?.drawSmoothPath) {
        compose.drawSmoothPath(ctx, stroke.points, width, height);
        ctx.stroke();
      } else {
        drawPath(ctx,stroke.points,width,height,false);
        ctx.stroke();
      }
      ctx.restore();
    }
    if (document.body.dataset.module !== 'render') drawBrushCursor(ctx, width, height, scale);
  }

  function displayedAsset(current){
    const render=document.body.dataset.module==='render'&&current.render;
    const display=[render?.final,render?.mold].find(item=>item&&doc.assets[item.assetId]&&
      !Object.values(doc.jobs).some(job=>job.outputs?.some(out=>out.id===item.assetId&&out.removedFromResults)));
    return display?doc.assets[display.assetId]:current;
  }
  async function renderCanvas() {
    const current = asset();
    if (!current) return;
    const token = ++displayToken;
    const frame = document.createElement('canvas');
    frame.width = current.width;
    frame.height = current.height;
    const candidate = pickedOutput();
    let transparent=compose.isTransparent(current);
    try {
      if (candidate) {
        const showingSourceBase = showInput || candidateCurtain;
        transparent=showingSourceBase?transparent:!!candidate.transparent;
        let blobId = showingSourceBase ? doc.jobs[picked.jobId].inputBlobId : candidate.blobId;
        if (candidateCurtain && !showInput && document.body.dataset.module === 'render') {
          const origRefId = current.draft?.reference?.blobId
            || (current.layers || []).find(l => l.visible !== false && l.kind === 'image' && !l.lineart && !l.underlay && l.blobId)?.blobId;
          if (origRefId) blobId = origRefId;
        }
        const blob = await store.getBlob(blobId);
        if (!blob) throw new Error('未找到候选的图像。');
        const bitmap = await createImageBitmap(blob);
        const ctx = frame.getContext('2d');
        const ratio = Math.min(frame.width / bitmap.width,frame.height / bitmap.height);
        const width = bitmap.width * ratio, height = bitmap.height * ratio;
        if(!transparent){ctx.fillStyle='#fff';ctx.fillRect(0,0,frame.width,frame.height);}
        ctx.drawImage(bitmap,(frame.width - width) / 2,(frame.height - height) / 2,width,height);
        bitmap.close();
      } else {
        const includeDraft = document.body.dataset.module !== 'sketch';
        await compose.draw(displayedAsset(current),store,frame,{includeDraft});
      }
      if (token !== displayToken) return;
      if(document.body.dataset.module==='render'){
        $('#studioHint').textContent=candidateCurtain?'对比中 · 导出右侧候选':showInput&&candidate?'生成源图':candidate?.name||displayedAsset(current).name;
      }
      $('#studioCanvasBox').dataset.transparent=String(transparent);
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = overlay.width = frame.width;
        canvas.height = overlay.height = frame.height;
        fitCanvas();
      }
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(frame,0,0);
      drawOverlay();
    } catch (error) {
      if (token === displayToken) status($('#studioRunStatus'),error.message,true);
    }
  }

  function refresh() {
    const current = asset();
    if (!current) {
      loadError(new Error('这张图已经从设计工作台移除。'));
      return;
    }
    $('#studioAsset').textContent = current.name;
    $('#studioDimensions').textContent = current.width + ' × ' + current.height;
    explore = readExplore();
    syncLayers();
    syncResults();
    syncThemeFields();
    syncOperation();
    void syncContourGuide(current);
    fitCanvas();
    void renderCanvas();
  }

  // 实时辅助：并排视图、拉帘对比视图或画布叠加视图。
  // 画布始终显示草图本身，实时结果只在旁边、拉帘右侧或叠加层出现，不会覆盖正在画的笔触。
  let liveEnabled=false, liveBlob=null, liveUrl='', liveView='split', liveSeed=null, liveStarted=0, liveFrameAt=0, liveMoveAt=0, liveMovePoint=null, livePromptTimer;
  let liveTier='balanced', livePaused=false, hdBusy=null, liveFrames=[], liveViewIndex=0, historyButtons=[];
  let candidateCurtain=false, curtainSplit=50, curtainCandidateUrl='', curtainCandidateBlobId='', curtainDragging=false;
  let contourGuideEnabled=false, contourOverlayUrl='', contourOverlayKey='', contourPreviewBlob=null, contourPreviewUrl='', contourPreviewKey='', contourReqToken=0;
  let contourPendingKey='', contourPendingPromise=null, contourBaseCanvas=null, contourBaseBlob=null, contourBaseSize='';
  const liveImage=$('#studioLiveImage'), liveBlend=$('#studioLiveBlend'), contourOverlay=$('#studioContourOverlay');
  const newSeed=()=>crypto.getRandomValues(new Uint32Array(1))[0];
  function visibleImageLayersOf(current){
    return (current?.layers||[]).filter(l=>l.visible!==false&&(l.opacity??1)>0&&l.kind==='image'&&l.blobId&&!l.underlay);
  }
  function clearContourGuide(){
    contourOverlayKey=''; contourPreviewKey=''; contourPreviewBlob=null;
    contourPendingKey=''; contourPendingPromise=null;
    if(contourBaseCanvas){ contourBaseCanvas.width=contourBaseCanvas.height=0; contourBaseCanvas=null; }
    contourBaseBlob=null; contourBaseSize='';
    if(contourOverlay){ contourOverlay.hidden=true; contourOverlay.removeAttribute('src'); }
    if(contourOverlayUrl){ URL.revokeObjectURL(contourOverlayUrl); contourOverlayUrl=''; }
    if(contourPreviewUrl){ URL.revokeObjectURL(contourPreviewUrl); contourPreviewUrl=''; }
  }
  async function buildImageLayersBlob(current,imgLayers){
    if(imgLayers.length===1&&(imgLayers[0].opacity??1)>=0.99&&(!imgLayers[0].blendMode||imgLayers[0].blendMode==='source-over')){
      return store.getBlob(imgLayers[0].blobId);
    }
    // 多图片图层或非满透明度/混合模式时先合成图片图层，确保轮廓提取与画布所见一致
    const onlyImages={...current,layers:imgLayers};
    return compose.toPng(onlyImages,store,{includeDraft:false});
  }
  async function composeContourWithInk(current,guideBlob){
    const hasInkStrokes=(current.layers||[]).some(l=>l.visible!==false&&(l.opacity??1)>0&&l.kind==='ink'&&l.strokes?.length);
    if(!hasInkStrokes) return guideBlob;
    const w=Math.max(64,Math.round(current.width||1024)),h=Math.max(64,Math.round(current.height||768));
    const sizeKey=w+'x'+h;
    // 复用已解码的轮廓底图画布，避免每画一笔都重复 createImageBitmap 解码 PNG 造成主线程延迟
    if(!contourBaseCanvas||contourBaseBlob!==guideBlob||contourBaseSize!==sizeKey){
      const bmp=await createImageBitmap(guideBlob);
      const base=document.createElement('canvas'); base.width=w; base.height=h;
      try{
        const bx=base.getContext('2d');
        bx.fillStyle='#fff'; bx.fillRect(0,0,w,h);
        const r=Math.min(w/bmp.width,h/bmp.height),dw=bmp.width*r,dh=bmp.height*r;
        bx.drawImage(bmp,(w-dw)/2,(h-dh)/2,dw,dh);
      }finally{
        bmp.close();
      }
      if(contourBaseCanvas){ contourBaseCanvas.width=contourBaseCanvas.height=0; }
      contourBaseCanvas=base;
      contourBaseBlob=guideBlob;
      contourBaseSize=sizeKey;
    }
    const c=document.createElement('canvas'); c.width=w; c.height=h;
    try{
      const cx=c.getContext('2d');
      cx.drawImage(contourBaseCanvas,0,0);
      for(const layer of current.layers||[]){
        if(layer.visible===false||(layer.opacity??1)<=0||layer.kind!=='ink'||!layer.strokes?.length) continue;
        // 每个手绘图层在独立离屏画布绘制后再叠回，防止橡皮擦 destination-out 穿透擦掉底图的稳定轮廓线
        const ink=document.createElement('canvas'); ink.width=w; ink.height=h;
        compose.drawInk(ink.getContext('2d'),layer.strokes,w,h);
        cx.save();
        cx.globalAlpha=Number.isFinite(layer.opacity)?Math.min(1,Math.max(0,layer.opacity)):1;
        cx.globalCompositeOperation=compose.normalizeBlend?compose.normalizeBlend(layer.blendMode):'source-over';
        cx.drawImage(ink,0,0);
        cx.restore();
        ink.width=ink.height=0;
      }
      return await new Promise((res,rej)=>c.toBlob(b=>b?res(b):rej(new Error('无法合成轮廓引导图')),'image/png'));
    }finally{
      c.width=c.height=0;
    }
  }
  async function syncContourGuide(current=asset(),{announce=false,force=false}={}){
    const imgLayers=visibleImageLayersOf(current);
    const hasImg=imgLayers.length>0&&sketchStage()&&!pickedOutput();
    const btn=$('#studioLiveContour');
    if(btn){
      btn.hidden=!hasImg;
      btn.setAttribute('aria-pressed',String(contourGuideEnabled));
    }
    if(!hasImg||(!contourGuideEnabled&&!force)||!window.WuyingWorkspaceRender?.extractImageContours){
      if(!hasImg) clearContourGuide();
      else if(contourOverlay) contourOverlay.hidden=true;
      return null;
    }
    const key=imgLayers.map(l=>l.blobId+':'+(l.opacity??1)+':'+(l.blendMode||'')).join('+')+'@'+(current.width||1024)+'x'+(current.height||768);
    if(key===contourOverlayKey&&contourOverlayUrl&&contourPreviewBlob){
      if(contourOverlay) contourOverlay.hidden=!contourGuideEnabled;
      return {overlayUrl:contourOverlayUrl,previewBlob:contourPreviewBlob,previewUrl:contourPreviewUrl};
    }
    // 同图正在提取中时复用在途 Promise，避免上传/切布局并发触发两次像素扫描
    if(key===contourPendingKey&&contourPendingPromise){
      return contourPendingPromise;
    }
    const token=++contourReqToken;
    contourPendingKey=key;
    const job=(async()=>{
      try{
        const blob=await buildImageLayersBlob(current,imgLayers);
        if(!blob||token!==contourReqToken) return null;
        // 单遍同时生成白底控形线稿与透明自适应高对比叠层，768px 兼顾清晰度与低延迟
        const bothRes=await window.WuyingWorkspaceRender.extractImageContours(blob,{maxDim:768,detail:'balanced',both:true,reinforce:true});
        if(token!==contourReqToken||!bothRes?.blob||!bothRes?.overlayBlob) return null;
        const nextOverlayUrl=URL.createObjectURL(bothRes.overlayBlob);
        const nextPreviewUrl=URL.createObjectURL(bothRes.blob);
        if(contourOverlayUrl) URL.revokeObjectURL(contourOverlayUrl);
        if(contourPreviewUrl) URL.revokeObjectURL(contourPreviewUrl);
        contourOverlayUrl=nextOverlayUrl;
        contourOverlayKey=key;
        contourPreviewBlob=bothRes.blob;
        contourPreviewUrl=nextPreviewUrl;
        contourPreviewKey=key;
        if(contourOverlay){
          contourOverlay.src=contourOverlayUrl;
          contourOverlay.hidden=!contourGuideEnabled;
        }
        if(announce&&bothRes.componentCount>0){
          status($('#studioRunStatus'),'已识别上传图片轮廓与造型线条（'+bothRes.componentCount+' 组结构线），可开启实时造型探索或继续绘制。');
        }
        if(liveEnabled&&!liveUrl&&contourPreviewUrl){
          liveImage.src=liveBlend.src=contourPreviewUrl;
          $('#studioLiveEmpty').hidden=true;
          $('#studioLiveSize').textContent='已提取轮廓线 · '+bothRes.componentCount+' 组';
        }
        return {overlayUrl:contourOverlayUrl,previewBlob:contourPreviewBlob,previewUrl:contourPreviewUrl,info:bothRes};
      }catch{
        return null;
      }finally{
        if(contourPendingKey===key&&contourPendingPromise===job){
          contourPendingKey='';
          contourPendingPromise=null;
        }
      }
    })();
    contourPendingPromise=job;
    return job;
  }
  function liveInputSignature(snapshot){
    const model=flow.modelPrefs();
    const layersSig=stageBook.layersSig(snapshot?.layers);
    const brief=flowBrief();
    const inRender=document.body.dataset.module==='render';
    const moldBlobId=inRender?(renderState().mold?.blobId||''):'';
    return [
      snapshot?.width,snapshot?.height,snapshot?.transparent,snapshot?.draft?.reference?.blobId,layersSig,
      inRender?'render':'sketch', moldBlobId,
      explore.tier, explore.style, JSON.stringify(explore.tendency),
      liveTier, liveSeed, contourGuideEnabled?1:0,
      model.endpoint||'', model.checkpoint||'', model.controlnet||'',
      $('#studioLiveStrength').value,
      ($('#studioLivePrompt')?.value || (inRender ? $('#finalPrompt')?.value : '') || $('#studioPrompt').value || '').trim(),
      brief.category||'', brief.text||'',
      asset()?.theme?.text||'', asset()?.theme?.custom||''
    ].join('§');
  }
  function applyCurtainPosition(pct) {
    curtainSplit = Math.max(5, Math.min(95, Math.round(Number(pct) || 50)));
    const host = $('#studioCurtain');
    const line = $('#studioCurtainLine');
    if (host) host.style.setProperty('--curtain-pos', curtainSplit + '%');
    if (line) line.setAttribute('aria-valuenow', String(curtainSplit));
  }
  async function syncCurtainOverlay() {
    const host = $('#studioCurtain'), img = $('#studioCurtainImg');
    if (!host || !img) return;
    const cand = pickedOutput();
    const liveCurtain = !cand && liveEnabled && liveView === 'curtain' && !!liveUrl;
    const candCurtain = !!cand && candidateCurtain && !!cand.blobId;
    if (!liveCurtain && !candCurtain) {
      host.hidden = true;
      return;
    }
    applyCurtainPosition(curtainSplit);
    const beforeTag = $('#studioCurtainBeforeTag'), afterTag = $('#studioCurtainAfterTag');
    if (liveCurtain) {
      if (beforeTag) beforeTag.textContent = '实时手绘';
      if (afterTag) afterTag.textContent = '实时渲染';
      img.src = liveUrl;
      host.hidden = false;
      return;
    }
    if (beforeTag) beforeTag.textContent = document.body.dataset.module === 'render' ? '产品原图' : '源图';
    if (afterTag) afterTag.textContent = cand.name || '渲染结果';
    if (curtainCandidateBlobId !== cand.blobId || !curtainCandidateUrl) {
      const blob = await store.getBlob(cand.blobId).catch(() => null);
      if (!blob || pickedOutput()?.id !== cand.id) return;
      if (curtainCandidateUrl) URL.revokeObjectURL(curtainCandidateUrl);
      curtainCandidateUrl = URL.createObjectURL(blob);
      curtainCandidateBlobId = cand.blobId;
    }
    img.src = curtainCandidateUrl;
    host.hidden = false;
  }
  function syncLiveLayout() {
    $('#sketchGuide').hidden=liveEnabled||!sketchStage();
    const on=liveEnabled&&!pickedOutput();
    stage.dataset.live=on?liveView:'';
    const rToggle=$('#renderLiveToggle');
    if(rToggle){
      rToggle.setAttribute('aria-pressed',String(on));
      rToggle.textContent=on?'关闭实时':'实时预览';
    }
    const rAssist=$('#renderLiveAssist');
    if(rAssist) rAssist.hidden=!on||document.body.dataset.module!=='render';
    $('#studioLivePane').hidden=!on||liveView!=='split';
    $('#studioLiveBar').hidden=!on;
    $('#studioLiveBlendField').hidden=liveView!=='blend';
    liveBlend.hidden=!on||liveView!=='blend'||!liveUrl;
    liveBlend.style.opacity=String(Number($('#studioLiveOpacity').value)/100);
    for(const button of document.querySelectorAll('[data-live-view]'))button.setAttribute('aria-pressed',String(button.dataset.liveView===liveView));
    $('#studioLiveApply').disabled=!liveBlob;
    $('#studioLive3d').disabled=!liveBlob;
    $('#studioLiveTrace').disabled=!liveBlob;
    if($('#studioLiveToRefine')) $('#studioLiveToRefine').disabled=!liveBlob;
    $('#studioLiveHD').disabled=!liveBlob||!!hdBusy||liveStatus==='running'||liveStatus==='waiting';
    $('#liveInfo').disabled=!!hdBusy;
    syncThemeButton();
    renderTendencyGroups();
    syncExploreUI();
    void syncContourGuide();
    void syncCurtainOverlay();
    fitCanvas();
  }
  const frameRecipes=new WeakMap();
  function showFrame(index) {
    const frame=liveFrames[index];
    if(!frame)return;
    liveViewIndex=index;
    liveBlob=frame.blob;
    liveUrl=frame.url;
    liveImage.src=liveBlend.src=frame.url;
    void syncCurtainOverlay();
    for(const [i,button] of historyButtons.entries())button.setAttribute('aria-pressed',String(i===index));
  }
  function renderLiveHistory() {
    const strip=$('#studioLiveHistory');
    historyButtons=liveFrames.map((frame,index)=>{
      const button=element('button','live-thumb');
      button.type='button';
      button.title='回看这一帧，可直接采用为图层';
      button.setAttribute('aria-label','历史帧 '+(liveFrames.length-index));
      button.setAttribute('aria-pressed',String(index===liveViewIndex));
      const image=element('img');
      image.src=frame.url;
      image.alt='';
      button.append(image);
      button.addEventListener('click',()=>{showFrame(index);$('#studioLiveSize').textContent='';});
      return button;
    });
    strip.replaceChildren(...historyButtons);
    strip.hidden=liveFrames.length<2;
  }
  function pushLiveFrame(blob) {
    liveFrames.unshift({blob,url:URL.createObjectURL(blob)});
    while(liveFrames.length>6)URL.revokeObjectURL(liveFrames.pop().url);
    renderLiveHistory();
    showFrame(0);
  }
  function clearLiveFrames() {
    for(const frame of liveFrames)URL.revokeObjectURL(frame.url);
    liveFrames=[];
    historyButtons=[];
    lastStableLive=null;
    $('#studioLiveHistory').replaceChildren();
    $('#studioLiveHistory').hidden=true;
    liveBlob=null;
    liveUrl='';
    liveImage.removeAttribute('src');
    liveBlend.removeAttribute('src');
    $('#studioLiveTime').textContent='';
    $('#studioLiveSize').textContent='';
  }
  // Qwen / FLUX.2 Klein 实时通道无 ControlNet：AI 强度滑块不参与，禁用并说明。
  function syncLiveChannel() {
    const cp=flow.modelPrefs().checkpoint||'';
    const qwen=qwenCheckpoint.test(cp);
    const klein=flux2KleinCheckpoint.test(cp);
    const noCn=qwen||klein;
    const input=$('#studioLiveStrength'), label=input.closest('.live-range');
    input.disabled=noCn;
    if(label){
      label.classList.toggle('is-disabled',noCn);
      label.title=qwen?'Qwen 实时通道不走 ControlNet，AI 强度不生效':klein?'FLUX.2 Klein 使用参考潜空间锁形，不走 ControlNet':'';
    }
    $('#studioLiveStrengthValue').textContent=noCn?'—':input.value+'%';
  }

  // —— 第 2 阶段实时辅助：造型探索（P7）——
  // 草图阶段不问「像不像成品」，只问「这个形还能怎么走」：
  // 探索幅度三档 + 造型倾向词，输出恒定在灰模 / 马克笔明暗。
  // 状态存在 asset.sketchExplore，刷新和回看都保持同一档。
  const sketchStage = () => (flowState().stage || 'sketch') === 'sketch';
  let explore = { tier: 'balanced', style: 'studio', tendency: {} };
  let lastLiveRequest = null;
  let candidateFrames = [], candidateTimer = 0, candidateToken = 0, candidateAbort = null;
  function readExplore() {
    const saved = asset()?.sketchExplore;
    const style = window.WuyingWorkspaceRender;
    return {
      tier: style.exploreTier(saved?.tier).id,
      style: style.normalizeExploreStyle(saved?.style),
      tendency: style.tendencySelection(saved?.tendency)
    };
  }
  function syncExploreUI() {
    const on = liveEnabled && sketchStage();
    const style = window.WuyingWorkspaceRender;
    $('#studioExploreTier').hidden = !on;
    const styleGroup = $('#studioLiveStyle');
    if (styleGroup) styleGroup.hidden = !on;
    $('#studioTendency').hidden = !on;
    // 草图阶段不再暴露裸「AI 强度」：三档已把条件强度和重画力度一起定好，再给滑块会互相打架。
    $('#studioLiveStrengthField').hidden = on;
    for (const button of document.querySelectorAll('[data-explore-tier]')) {
      button.setAttribute('aria-pressed', String(button.dataset.exploreTier === explore.tier));
      const tier = style.exploreTier(button.dataset.exploreTier);
      button.title = tier.note;
    }
    for (const button of document.querySelectorAll('[data-explore-style]')) {
      button.setAttribute('aria-pressed', String(button.dataset.exploreStyle === explore.style));
    }
    const picked = Object.values(explore.tendency).filter(Boolean).length;
    $('#studioTendency').textContent = picked ? '造型倾向 · ' + picked : '造型倾向';
    $('#studioTendency').classList.toggle('has-theme', picked > 0);
    if ($('#studioTendencyGroups').dataset.ready === '1') syncTendencyPressed();
    if (!on) $('#studioTendencyPop').hidden = true;
    // 离开草图阶段就撤掉候选：那些是「找形」的选项，不该跟着进微调和渲染。
    if (!sketchStage() && (candidateFrames.length || candidateTimer)) cancelCandidates();
  }
  // 倾向分组直接由渲染层的数据生成，界面文字与提示词永远同源。
  function renderTendencyGroups() {
    const style = window.WuyingWorkspaceRender;
    const host = $('#studioTendencyGroups');
    if (host.dataset.ready === '1') return;
    host.dataset.ready = '1';
    for (const group of style.exploreTendencies) {
      const row = element('div', 'tendency-row');
      row.append(element('strong', '', group.label));
      const segmented = element('div', 'segmented');
      segmented.setAttribute('role', 'group');
      segmented.setAttribute('aria-label', group.label);
      for (const option of group.options) {
        const button = element('button', 'button');
        button.type = 'button';
        button.dataset.tendencyGroup = group.id;
        button.dataset.tendencyOption = option.id;
        button.textContent = option.label;
        button.setAttribute('aria-pressed', 'false');
        segmented.append(button);
      }
      row.append(segmented);
      host.append(row);
    }
    host.addEventListener('click', event => {
      const button = event.target.closest('[data-tendency-option]');
      if (!button) return;
      const group = button.dataset.tendencyGroup, option = button.dataset.tendencyOption;
      // 再点一次取消这一组（等价于「不限」）。
      explore.tendency = { ...explore.tendency, [group]: explore.tendency[group] === option ? '' : option };
      for (const item of host.querySelectorAll('[data-tendency-group="' + group + '"]')) {
        item.setAttribute('aria-pressed', String(item.dataset.tendencyOption === explore.tendency[group]));
      }
      void persistExplore();
    });
  }
  function syncTendencyPressed() {
    const host = $('#studioTendencyGroups');
    for (const item of host.querySelectorAll('[data-tendency-option]')) {
      item.setAttribute('aria-pressed', String(explore.tendency[item.dataset.tendencyGroup] === item.dataset.tendencyOption));
    }
  }
  // 写回方案：不改图层，所以不会触发下游过期判断。
  function persistExplore() {
    saving += 1;
    const operation = pending.then(async () => {
      doc = await store.change(document => {
        const current = document.assets[assetId];
        if (!current) throw new Error('这张图已经从设计工作台移除。');
        const tier = window.WuyingWorkspaceRender.exploreTier(explore.tier).id;
        const styleMode = window.WuyingWorkspaceRender.normalizeExploreStyle(explore.style);
        const tendency = window.WuyingWorkspaceRender.tendencySelection(explore.tendency);
        if (tier === 'balanced' && styleMode === 'studio' && !Object.keys(tendency).length) delete current.sketchExplore;
        else current.sketchExplore = { tier, style: styleMode, tendency };
        current.updatedAt = Date.now();
      });
    });
    pending = operation.catch(() => {});
    return operation.catch(error => {
      status($('#studioRunStatus'), error.message, true);
    }).then(() => {
      saving -= 1;
      syncExploreUI();
      scheduleLive();
      cancelCandidates();
    });
  }
  // 探索参数：只有草图阶段才带，其它阶段保持原有「AI 强度」行为。
  // 使用白底工业设计灰模/马克笔概念草图风格，充分发挥 SD1.5/CyberRealistic 的形体塑造能力。
  function exploreOption() {
    if (!sketchStage()) return null;
    return { tier: explore.tier, style: explore.style, tendency: explore.tendency };
  }

  // 三候选：停笔 1.5 s 后按不同种子补三张小图，和主帧并排供挑方向。
  // 串行出图，避免 8G 显存下和主帧抢显存。
  function clearCandidates() {
    candidateToken += 1;
    clearTimeout(candidateTimer);
    candidateTimer = 0;
    candidateAbort?.abort();
    candidateAbort = null;
    for (const frame of candidateFrames) if (frame.url) URL.revokeObjectURL(frame.url);
    candidateFrames = [];
    $('#studioLiveCandidates').replaceChildren();
    $('#studioLiveCandidates').hidden = true;
  }
  function stopPendingCandidates() {
    candidateToken += 1;
    clearTimeout(candidateTimer);
    candidateTimer = 0;
    candidateAbort?.abort();
    candidateAbort = null;
    if (candidateFrames.some(frame => frame.busy)) {
      const kept = [];
      for (const frame of candidateFrames) {
        if (frame.busy) {
          if (frame.url) URL.revokeObjectURL(frame.url);
        } else {
          kept.push(frame);
        }
      }
      candidateFrames = kept;
      renderCandidates();
    }
  }
  function cancelCandidates() { clearCandidates(); }
  function renderCandidates() {
    const host = $('#studioLiveCandidates');
    host.replaceChildren(...candidateFrames.map((frame, index) => {
      const button = element('button');
      button.type = 'button';
      button.title = '候选 ' + (index + 1) + '：点一下切到主帧，可描回画布或采用';
      button.setAttribute('aria-label', '造型候选 ' + (index + 1));
      button.setAttribute('aria-pressed', String(!!frame.active));
      if (frame.busy) button.dataset.busy = 'true';
      const image = element('img');
      if (frame.url) image.src = frame.url;
      image.alt = '';
      const label = element('span', '', frame.busy ? '生成中' : frame.failed ? '失败' : frame.label || ('候选 ' + (index + 1)));
      button.append(image, label);
      button.addEventListener('click', () => {
        if (frame.busy || !frame.blob) return;
        for (const item of candidateFrames) item.active = item === frame;
        renderCandidates();
        pushLiveFrame(frame.blob);
        $('#studioLiveSize').textContent = '';
        status($('#studioRunStatus'), '已切到候选 ' + (index + 1) + '，满意就描回画布或采用为图层。');
      });
      return button;
    }));
    host.hidden = !candidateFrames.length;
  }
  function scheduleCandidates() {
    clearCandidates();
    if (!sketchStage() || !liveEnabled || livePaused || hdBusy || !lastLiveRequest) return;
    const cp = lastLiveRequest.options?.checkpoint || '';
    const heavy = qwenCheckpoint.test(cp) || flux2KleinCheckpoint.test(cp);
    candidateTimer = setTimeout(() => { candidateTimer = 0; void runCandidates(); }, heavy ? 2600 : 1500);
  }
  async function runCandidates() {
    const base = lastLiveRequest;
    const current = asset();
    if (!base || !current || !sketchStage() || !liveEnabled || livePaused) return;
    const token = ++candidateToken;
    const controller = new AbortController();
    candidateAbort = controller;
    const cp = base.options?.checkpoint || '';
    const isQwen = qwenCheckpoint.test(cp);
    const isFlux2Klein = flux2KleinCheckpoint.test(cp);
    const candidateAngles = [
      { label: '利落几何', zh: '本方案造型发散重点：采用更利落现代的几何切面、平整倒角与紧凑干练的比例。', en: 'Divergence direction: sharper modern faceted surfaces, crisp chamfers, and taut compact proportions.' },
      { label: '流畅曲面', zh: '本方案造型发散重点：采用更流畅饱满的雕塑感有机曲面、连续圆润过渡与优雅流线体块。', en: 'Divergence direction: smoother sculptural organic curves, continuous flowing surfaces, and refined transitions.' },
      { label: '结构细节', zh: '本方案造型发散重点：强化硬朗工业结构分件、分层体块穿插与精致机械功能细节。', en: 'Divergence direction: bold functional part breaks, layered industrial structure, and articulated mechanical details.' }
    ];
    // 先占位，主帧旁边立刻出现三个「生成中」。
    candidateFrames = candidateAngles.map((angle, index) => ({
      busy: true, active: false, url: '', blob: null, label: angle.label,
      seed: (base.seed + (index + 1) * 7919) >>> 0
    }));
    renderCandidates();
    let sharedSource = base.source || null;
    for (const [index, frame] of candidateFrames.entries()) {
      if (token !== candidateToken) return;
      try {
        if (!sharedSource) sharedSource = await compose.toPng(current, store);
        const source = sharedSource;
        const angle = candidateAngles[index];
        const qwenPrompt = isQwen && base.qwenContext
          ? window.WuyingWorkspaceRender.buildQwenLivePrompt({ ...base.qwenContext, extra: angle.zh })
          : undefined;
        let recipe;
        const blob = await window.WuyingWorkspaceRender.generate({
          ...base.options,onRecipe:value=>{recipe=value;},
          prompt: isFlux2Klein ? base.options.prompt : [base.options.prompt, angle.en].filter(Boolean).join(' '),
          ...(isFlux2Klein ? { candidateExtra: angle.en } : {}),
          ...(qwenPrompt ? { qwenPrompt } : {}),
          candidate: isQwen || isFlux2Klein,
          source,
          signal: controller.signal,
          seed: frame.seed,
          slot: 'live-cand-' + assetId.slice(0, 32) + '-' + index,
          live: true,
          preview: false
        });
        if (token !== candidateToken) return;
        frame.busy = false;
        frame.blob = blob;
        if(recipe)frameRecipes.set(blob,{...recipe,signature:base.inputSignature});
        frame.url = URL.createObjectURL(blob);
      } catch (error) {
        if (token !== candidateToken) return;
        frame.busy = false;
        frame.failed = true;
      }
      renderCandidates();
    }
  }

  let samplingUrl='', samplingToken=0;
  let lastStableLive=null, lastDrawnStroke=null;
  function clearSamplingFrame(){
    samplingToken+=1;
    if(!samplingUrl) return;
    URL.revokeObjectURL(samplingUrl);
    samplingUrl='';
    const image=$('#studioSamplingImage');
    image.hidden=true;
    image.style.opacity='';
    image.removeAttribute('src');
  }
  function showSamplingFrame(blob,signal){
    if(signal.aborted||!liveEnabled||livePaused||liveView!=='split'||pickedOutput()) return;
    clearSamplingFrame();
    samplingUrl=URL.createObjectURL(blob);
    const image=$('#studioSamplingImage');
    image.style.opacity='1';
    image.src=samplingUrl;
    image.hidden=false;
    $('#studioLiveEmpty').hidden=true;
    if(!/采样中/.test($('#studioLiveState').textContent||'')){
      $('#studioLiveState').textContent='采样中预览 · 正在推敲造型';
    }
  }

  let liveStatus = 'idle', liveTicker = 0;
  function hasActiveWork() {
    return saving > 0 || !!gesture || !!running || !!moldRunning || !!hdBusy || !!lineartBusy || !!multiviewRunning || liveStatus === 'running' || liveStatus === 'hd';
  }
  function syncSavedStatus(doneLabel = '已保存') {
    if (saving > 0) saved('正在保存', 'saving');
    else if (liveStatus === 'running' || liveStatus === 'hd' || running || moldRunning || hdBusy || lineartBusy || multiviewRunning) saved('正在生成…', 'saving');
    else saved(doneLabel, 'saved');
  }
  window.addEventListener('beforeunload', event => {
    if (finalLeaveApproved || (!hasActiveWork() && !finalController && $('#studioSaved').dataset.state!=='error')) return;
    event.preventDefault();
    event.returnValue = '';
  });

  function setLiveStepProgress(step, total) {
    const wrap = $('#studioLiveProgress'), bar = $('#studioLiveProgressBar'), badge = $('#studioLiveStepBadge');
    if (!wrap || !bar) return;
    if (!Number.isFinite(step) || !Number.isFinite(total) || total <= 0) {
      wrap.hidden = true;
      bar.style.width = '0%';
      if (badge) { badge.hidden = true; badge.textContent = ''; }
      return;
    }
    const pct = Math.max(4, Math.min(100, Math.round((step / total) * 100)));
    wrap.hidden = false;
    bar.style.width = pct + '%';
    if (badge) {
      badge.hidden = false;
      badge.textContent = step + '/' + total + ' · ' + pct + '%';
    }
  }

  function showLive(state) {
    liveStatus = state.status || 'idle';
    const hasResult=!!state.result;
    const isRunning=state.status==='running'||state.status==='hd';
    if(!hasResult && state.status!=='running') clearSamplingFrame();
    if(!isRunning) setLiveStepProgress(null, null);
    else if ($('#studioLiveProgress')?.hidden) setLiveStepProgress(0.5, 10);
    const dot=$('#studioLiveDot');
    dot.dataset.state=state.status;
    $('#studioLiveFrame').dataset.running=String(isRunning);
    clearInterval(liveTicker);
    if(isRunning){
      liveStarted=performance.now();
      syncSavedStatus();
      const updateElapsed=()=>{
        const secs=Math.max(1,Math.floor((performance.now()-liveStarted)/1000));
        $('#studioLiveTime').textContent='已耗时 '+secs+' s';
      };
      $('#studioLiveTime').textContent='已耗时 0 s';
      liveTicker=setInterval(updateElapsed,1000);
    }else{
      syncSavedStatus();
    }
    if(hasResult){
      const handoffToken=++samplingToken;
      pushLiveFrame(state.result);
      // 等待最终高清帧解码完成后再淡出采样预览，避免出帧瞬间白闪
      const finishHandoff=()=>{
        if(handoffToken!==samplingToken) return;
        clearSamplingFrame();
      };
      if(samplingUrl&&typeof liveImage.decode==='function'){
        liveImage.decode().then(finishHandoff,finishHandoff);
      }else{
        clearSamplingFrame();
      }
      liveFrameAt=performance.now();
      $('#studioLiveTime').textContent=((liveFrameAt-liveStarted)/1000).toFixed(1)+' s';
      $('#studioLiveSize').textContent='';
    }
    $('#studioLiveEmpty').hidden=!!liveUrl;
    // 失败态：就地显示原因与「重试」，不必关掉实时辅助再开。
    const failed=state.status==='failed'&&!(state.error?.name==='AbortError');
    $('#studioLiveRetry').hidden=!failed;
    $('#studioLivePane').dataset.failed=String(failed);
    if(failed)$('#studioLiveEmpty').hidden=!!liveUrl;
    const cp=flow.modelPrefs().checkpoint||'';
    const qwenLive=qwenCheckpoint.test(cp);
    const kleinLive=flux2KleinCheckpoint.test(cp);
    $('#studioLiveState').textContent=state.status==='running'
      ?(qwenLive?'正在推敲造型（Qwen）…':kleinLive?'正在推敲造型（FLUX.2 Klein）…':'正在推敲造型…')
      :state.status==='failed'?'渲染失败：'+String(state.error?.message||'未知错误').slice(0,80):
      state.status==='paused'?'已暂停':state.status==='hd'?'正在生成高清帧…':
      state.status==='waiting'?'等待笔触':liveUrl?'已跟上最新笔触':'等待笔触';
    if(state.error)status($('#studioRunStatus'),state.error.message,true);
    syncLiveLayout();
  }
  // Qwen-Image-2.1 与 FLUX.2 Klein 4B 均为分体式模型（无 ControlNet）。
  const qwenCheckpoint=/^qwen[_ ]?image[_ ]?2\.?1/i;
  const flux2KleinCheckpoint=/^flux[-_ ]?2[-_ ]?klein/i;
  let liveBadge = '';
  const live=window.WuyingWorkspaceRender.createLatestPreview({
    debounce:120,keepRunning:true,signature:liveInputSignature,
    interruptRunning:()=>{
      const cp=flow.modelPrefs().checkpoint||'';
      return qwenCheckpoint.test(cp)||flux2KleinCheckpoint.test(cp);
    },
    render:async(current,signal)=>{
      const model=flow.resolveLiveModelPrefs?await flow.resolveLiveModelPrefs(flow.modelPrefs(),signal):flow.modelPrefs();
      signal?.throwIfAborted();
      const inputSignature=liveInputSignature(current);
      const renderApi=window.WuyingWorkspaceRender;
      const exploreSel=exploreOption();
      const isQwen=qwenCheckpoint.test(model.checkpoint||'');
      const isFlux2Klein=flux2KleinCheckpoint.test(model.checkpoint||'');
      const { category, text } = flowBrief();
      const briefText = [category, text].filter(Boolean).join(' · ');
      const inRenderStage=document.body.dataset.module==='render';
      const inlinePrompt = String($('#studioLivePrompt')?.value || (inRenderStage ? $('#finalPrompt')?.value : '') || $('#studioPrompt').value || '').trim();
      const rawTheme = [String(asset()?.theme?.text || '').trim(), inlinePrompt].filter(Boolean).join('，');
      const liveStatusCb = msg => {
        if (signal.aborted || typeof msg !== 'string' || !msg.trim()) return;
        if (liveEnabled && !livePaused) $('#studioLiveState').textContent = (model.route==='cloud'?'云端 · ':'') + msg;
      };
      const liveProgressCb = (step, total) => {
        if (signal.aborted || !liveEnabled || livePaused) return;
        setLiveStepProgress(step, total);
      };
      const lossless=liveTier==='quality';
      const liveMaxDim=isQwen?renderApi.qwenLiveConfig(liveTier).resolution:
        liveTier==='speed'?512:lossless?896:640;
      // 产品呈现阶段开启实时辅助预览时，直接使用当前 3D 白模机位图作为源图，支持写提示词实时看材质与光影。
      let source=null, contourExtracted=false;
      const imgLayers=visibleImageLayersOf(current);
      if(inRenderStage&&renderState().mold?.blobId){
        const mb=await store.getBlob(renderState().mold.blobId).catch(()=>null);
        signal.throwIfAborted();
        if(mb&&typeof createImageBitmap==='function'&&typeof OffscreenCanvas==='function'){
          const bmp=await createImageBitmap(mb);
          const s=Math.min(1,liveMaxDim/Math.max(1,bmp.width,bmp.height));
          const rw=Math.max(64,Math.round(bmp.width*s)),rh=Math.max(64,Math.round(bmp.height*s));
          const c=new OffscreenCanvas(rw,rh),cx=c.getContext('2d');
          cx.fillStyle='#e8e9ec';cx.fillRect(0,0,rw,rh);cx.drawImage(bmp,0,0,rw,rh);bmp.close();
          source=await c.convertToBlob({type:'image/png'});
        }else if(mb){
          source=mb;
        }
      }
      if(!source&&exploreSel&&contourGuideEnabled&&imgLayers.length){
        const guide=await syncContourGuide(current);
        signal.throwIfAborted();
        if(guide?.previewBlob){
          source=await composeContourWithInk(current,guide.previewBlob);
          contourExtracted=true;
        }
      }
      // 先尝试几何合理化：成功时直接产出缩放到目标尺寸的 WebP，跳过一次无用的整画布合成与编码。
      const preserveInk = !inRenderStage && exploreSel?.style === "studio" && !isQwen && !isFlux2Klein;
      let rationalized = !inRenderStage && exploreSel && !contourExtracted
        ? await renderApi.rationalizeSource(current, {
            brief: briefText, theme: rawTheme, tier: exploreSel.tier, target: isQwen ? 'qwen' : 'sd',
            fast: !lossless, maxDim: liveMaxDim, signal
          })
        : null;
      signal.throwIfAborted();
      // 影棚模式只规整可信的圆形部件，避免将梯形或折线拟合成椭圆。
      if(preserveInk && (!rationalized?.shapes?.some(shape=>shape.kind==='circle') || rationalized.stats.ellipses)) rationalized=null;
      if(!source && !rationalized?.blob){
        source=compose.toFastBlob
          ? await compose.toFastBlob(current,store,{maxDim:liveMaxDim,format:lossless&&!imgLayers.length?'png':undefined,quality:lossless?0.94:liveTier==='balanced'?0.90:0.84})
          : await compose.toPng(current,store);
      }
      signal.throwIfAborted();
      const hasImage = imgLayers.length > 0 && !contourExtracted;
      const hasInk = (current.layers || []).some(l => l.visible !== false && (l.opacity ?? 1) > 0 && l.kind === 'ink' && l.strokes?.length > 0);
      liveBadge = rationalized?.badge || (contourExtracted ? '稳定轮廓引导' : hasImage && hasInk ? '原图+手绘融合' : '');
      const themeHint=translateDesignHint([inlinePrompt,asset()?.theme?.text].filter(Boolean).join('，'));
      const userHintText = themeHint || inlinePrompt;
      const prompt=exploreSel?[userHintText,briefDirective(),preserveInk?'':rationalized?.summaryEn||''].filter(Boolean).join(' '):[
        inlinePrompt||'Industrial design concept preview.',
        renderApi.themeDirective(asset()?.theme),
        briefDirective(),
        angleDirective()
      ].filter(Boolean).join(' ');
      if(isQwen){
        const qwenContext = exploreSel
          ? { tier: exploreSel.tier, style: exploreSel.style, tendency: exploreSel.tendency, brief: briefText, theme: rawTheme, rationalizeSummary: rationalized?.summaryZh || '', hasImage, hasInk }
          : null;
        const qwenPrompt = qwenContext
          ? renderApi.buildQwenLivePrompt(qwenContext)
          : [prompt, renderApi.qwenDirective].filter(Boolean).join(' ');
        const qwenNegative = exploreSel
          ? renderApi.explorePlan(exploreSel).negative
          : renderApi.qwenNegative;
        // 含上传底图时绝不对原图做高斯模糊和降透明，保持产品材质与手绘细节清晰，供 Qwen3-VL 精准理解。
        const preparedSource = rationalized?.blob
          ? rationalized.blob
          : (qwenContext && !hasImage ? await renderApi.prepareQwenSketch(source, qwenContext.tier, signal) : source);
        signal.throwIfAborted();
        lastLiveRequest={seed:liveSeed,source:preparedSource,qwenContext,inputSignature,options:{
          kind:'render',provider:'comfy',preview:true,live:true,liveTier,source:preparedSource,
          preRationalized:!!rationalized?.blob,hasImage,hasInk,
          endpoint:model.endpoint,checkpoint:model.checkpoint,controlnet:model.controlnet,
          strength:Number($('#studioLiveStrength').value)/100,seed:liveSeed,slot:'live-cand-'+assetId.slice(0,32),
          size:{width:current.width,height:current.height},
          prompt:qwenPrompt,qwenPrompt,
          ...(exploreSel?{explore:exploreSel}:{})
        }};
        const cfg = renderApi.qwenLiveConfig(liveTier, false);
        const run=(resolution,stepCount)=>window.WuyingComfy.renderQwen({
          endpoint:model.endpoint,checkpoint:model.checkpoint,prompt:qwenPrompt,
          negative:qwenNegative,sourceImage:preparedSource,seed:liveSeed,
          resolution,steps:stepCount,slot:'qwen-live-'+assetId.slice(0,36),signal,cancelPending:true,
          onPreview:liveView==='split'?blob=>showSamplingFrame(blob,signal):undefined,
          onProgress:liveProgressCb,
          onStatus:liveStatusCb
        }).then(result=>result.blob);
        try{
          const blob = await run(cfg.resolution,cfg.steps);
          lastStableLive = { blob, seed: liveSeed, tier: exploreSel?.tier || '', style: exploreSel?.style || '', checkpoint: model.checkpoint, liveTier };
          return blob;
        }catch(error){
          if(signal.aborted||cfg.resolution<=640)throw error;
          try{
            const blob = await run(640,8);
            lastStableLive = { blob, seed: liveSeed, tier: exploreSel?.tier || '', style: exploreSel?.style || '', checkpoint: model.checkpoint, liveTier };
            return blob;
          }catch(fallbackError){
            if(signal.aborted)throw fallbackError;
            const blob = await run(512,8);
            lastStableLive = { blob, seed: liveSeed, tier: exploreSel?.tier || '', style: exploreSel?.style || '', checkpoint: model.checkpoint, liveTier };
            return blob;
          }
        }
      }
      const sdSource = rationalized?.blob || source;
      const options={
        kind:'render',provider:'comfy',preview:true,live:true,liveTier,source:sdSource,signal,endpoint:model.endpoint,checkpoint:model.checkpoint,
        controlnet:model.controlnet,strength:Number($('#studioLiveStrength').value)/100,seed:liveSeed,slot:'live-'+assetId.slice(0,36),
        size:{width:current.width,height:current.height},
        hasImage,hasInk,
        prompt,
        ...(exploreSel?{explore:exploreSel}:{})
      };
      lastLiveRequest={seed:liveSeed,source:sdSource,options,inputSignature};
      // P9 笔画附近局部稳定重绘：忠实/贴线高保真档且新增笔触面积 < 45% 时，只重绘脏区并保留未改动区域像素
      const sameStable = !!(lastStableLive?.blob
        && lastStableLive.seed === liveSeed
        && lastStableLive.tier === (exploreSel?.tier || '')
        && lastStableLive.style === (exploreSel?.style || '')
        && lastStableLive.checkpoint === model.checkpoint
        && lastStableLive.liveTier === liveTier);
      // P9 笔画附近局部稳定重绘：仅在 100% 忠实档且局部微调笔触面积 <= 25% 时启用，避免大面积绘制或推敲/贴线阶段因局部裁切破坏整图光影一致性
      const localPlan = !preserveInk && !isFlux2Klein && exploreSel && exploreSel.tier === 'strict' && sameStable && lastDrawnStroke && renderApi.planSketchLocalStability
        ? renderApi.planSketchLocalStability(lastStableLive.blob, lastDrawnStroke, { width: current.width, height: current.height }, { tier: exploreSel.tier, maxAreaRatio: .25 })
        : null;
      if (localPlan?.useLocal && renderApi.renderSketchLocalLive) {
        try {
          const ep = renderApi.explorePlan(exploreSel);
          const localBlob = await renderApi.renderSketchLocalLive({
            prevFrame: lastStableLive.blob,
            source: sdSource,
            plan: localPlan,
            endpoint: model.endpoint,
            checkpoint: model.checkpoint,
            controlnet: model.controlnet,
            prompt: [ep.style, prompt, ep.directive].filter(Boolean).join(' '),
            negative: ep.negative,
            seed: liveSeed,
            slot: 'live-' + assetId.slice(0, 32),
            liveTier,
            signal,
            onStatus: liveStatusCb,
            onProgress: liveProgressCb,
            onPreview: liveView === 'split' ? blob => showSamplingFrame(blob, signal) : undefined
          });
          if (localBlob) {
            lastDrawnStroke = null;
            liveBadge = (liveBadge ? liveBadge + ' · ' : '') + '局部稳帧';
            lastStableLive = { blob: localBlob, seed: liveSeed, tier: exploreSel?.tier || '', style: exploreSel?.style || '', checkpoint: model.checkpoint, liveTier };
            return localBlob;
          }
        } catch (err) {
          if (signal.aborted) throw err;
        }
      }
      let recipe;
      const blob = await renderApi.generate({...options,
        onRecipe:value=>{recipe=value;},
        onStatus: liveStatusCb,
        onProgress: liveProgressCb,
        onPreview: liveView==='split'?blob=>showSamplingFrame(blob,signal):undefined});
      if(recipe)frameRecipes.set(blob,{...recipe,signature:inputSignature});
      lastDrawnStroke = null;
      lastStableLive = { blob, seed: liveSeed, tier: exploreSel?.tier || '', style: exploreSel?.style || '', checkpoint: model.checkpoint, liveTier };
      return blob;
    },
    onState:state=>{
      // 主帧刚落定，就在旁边补三张不同种子的候选；停笔后不打断绘图。
      if(state.status==='done'){
        scheduleCandidates();
        if(liveBadge) $('#studioLiveSize').textContent=liveBadge;
      }
      showLive(state);
    }
  });
  // 方案主题：写入当前 asset.theme；实时渲染每次取最新值，保存后立刻重渲。
  const themePop = $('#studioThemePop');
  const themeBrief = $('#studioThemeBrief');
  let themeTimer;
  // 把 asset.theme.text 同步到右侧常驻框与工具条浮层；正在编辑的控件不覆盖，避免打断输入。
  function syncThemeFields(active) {
    const text = String(asset()?.theme?.text || '');
    if (themeBrief !== active) themeBrief.value = text;
    if ($('#studioThemeText') !== active) $('#studioThemeText').value = text;
    syncThemeButton();
  }
  // 单一写入口：右侧常驻框与浮层「完成」都走这里，保证两处数据源一致。
  function writeTheme(text, custom, { closePop = false } = {}) {
    text = String(text || '').trim().slice(0, 300);
    custom = String(custom || '').trim().slice(0, 1200);
    saving += 1;
    saved('正在保存主题', 'saving');
    const operation = pending.then(async () => {
      doc = await store.change(document => {
        const current = document.assets[assetId];
        if (!current) throw new Error('这张图已经从设计工作台移除。');
        if (text || custom) current.theme = { text, custom };
        else delete current.theme;
        current.updatedAt = Date.now();
      });
    });
    pending = operation.catch(() => {});
    let themeFailed = false;
    return operation.catch(error => {
      themeFailed = true;
      saved('未能保存主题', 'error');
      status($('#studioRunStatus'), error.message, true);
    }).then(() => {
      saving -= 1;
      if (!themeFailed) syncSavedStatus('已保存主题');
      syncThemeFields();
      refresh();
      scheduleLive();
      if (closePop) closeTheme();
    });
  }
  function syncThemeButton() {
    const theme = asset()?.theme;
    const text = String(theme?.text || '').trim();
    const custom = String(theme?.custom || '').trim();
    const active = !!(text || custom);
    $('#studioLiveTheme').classList.toggle('has-theme', active);
    $('#studioLiveTheme').title = active
      ? '主题：' + (text || custom).slice(0, 60)
      : '给这张方案设置主题，实时渲染会跟着主题走';
  }
  function openTheme() {
    const theme = asset()?.theme || {};
    syncThemeFields();
    $('#studioThemeCustom').value = theme.custom || '';
    themePop.hidden = false;
    $('#studioLiveTheme').setAttribute('aria-expanded', 'true');
    $('#studioThemeText').focus();
  }
  function closeTheme() {
    themePop.hidden = true;
    $('#studioLiveTheme').setAttribute('aria-expanded', 'false');
  }
  function saveTheme() {
    return writeTheme($('#studioThemeText').value, $('#studioThemeCustom').value, { closePop: true });
  }

  // ── 造型流程：阶段轨道 + 产品方向 ──────────────────────────────
  // 阶段只是引导与预设：sketch 自由画，refine 跳部件编辑器（锁定载体），
  // ortho 预选三视图角度，render 显示角度球。锁定与出图仍走同一条链路。
  // P0 收口：前进条件 + 过期标记（橙点）+ 冻结快照，逻辑在 flow-stages.js。
  const flowStages=['sketch','refine','ortho','render'];
  const stageBook=window.WuyingFlowStages;
  const briefPresets={};
  function flowState(){return asset()?.flow||{};}
  function flowBrief(){
    const brief=flowState().brief;
    if(brief&&typeof brief==='object'&&(brief.category||brief.text)) return brief;
    const projBrief=window.WuyingProjects?.get(projectId)?.flowBrief||project?.flowBrief;
    return projBrief&&typeof projBrief==='object'?projBrief:{};
  }
  const translateDesignHint = window.WuyingWorkspaceRender.translateDesignHint;
  function briefDirectiveRaw(){
    const {category,text}=flowBrief();
    const parts=[];
    if(category) parts.push('产品类别：'+category+'。');
    if(text) parts.push('产品方向：'+text+'。');
    return parts.join(' ');
  }
  function briefDirective(){
    const {category,text}=flowBrief();
    const parts=[];
    if(category) parts.push('Product category: '+translateDesignHint(category)+'.');
    if(text) parts.push('Subject: '+translateDesignHint(text)+'.');
    return parts.join(' ');
  }
  function angleDirective(){
    if(flowState().stage!=='render'||!angleSphere) return '';
    const {azimuth,elevation}=angleSphere.read();
    if(window.WuyingAngleSphere?.describeCameraAngle){
      return window.WuyingAngleSphere.describeCameraAngle(azimuth,elevation,{lang:'en'});
    }
    const mapped=window.WuyingAngleSphere.mapToView(azimuth,elevation);
    const preset=flow.viewPresets[mapped.view];
    return preset?'Target camera angle: '+preset.prompt+'. Camera azimuth '+Math.round(mapped.azimuth)+' degrees, elevation '+Math.round(mapped.elevation)+' degrees. Preserve subject proportions.':'';
  }
  function guideText(id,step){
    const box=$(id);
    box.querySelector('strong').textContent=step[0];
    box.querySelector('p').textContent=step[1];
    const button=box.querySelector('button');
    if(button)button.textContent=step[2];
  }
  function changedSketch(a){
    const sig=a?.flow?.stages?.sketch?.snapshot?.layersSig;
    return !!(a?.draft&&sig&&!a.draft.reference?.fromLive&&!stageBook.sigMatches(a.layers,sig));
  }
  $('#sketchGuide button').onclick=async event=>{
    if(!liveHasContent(asset())&&!asset()?.draft?.parts?.length){$('#studioImportLayer').click();return}
    const button=event.currentTarget;
    button.disabled=true;
    try{await toRefine(true)}finally{button.disabled=false}
  };
  function syncFlowRail(){
    const stage=stageBook.normalizeStage(flowState().stage);
    // 三视图不再是独立阶段，归到产品呈现下；轨道高亮与过期标记都落到「产品呈现」。
    const activeStage=stage==='ortho'?'render':stage;
    for(const step of document.querySelectorAll('#studioFlowRail .flow-step')){
      step.classList.toggle('is-active',step.dataset.stage===activeStage);
      step.setAttribute('aria-current',step.dataset.stage===activeStage?'page':'false');
      // 过期标记：上游改过之后，该阶段的旧结果可能不再成立
      const stale=stageBook.staleOf(flowState(),step.dataset.stage)||(step.dataset.stage==='render'&&stageBook.staleOf(flowState(),'ortho'));
      step.classList.toggle('is-stale',stale);
      step.dataset.baseTitle||=step.title;
      step.title=stale?'上游已修改：这一阶段的旧结果可能过期，进入后可重新生成或保留':step.dataset.baseTitle;
    }
    const brief=flowBrief(), briefText=[brief.category,brief.text].filter(Boolean).join(' · ');
    const tag=$('#studioFlowBrief');
    tag.textContent=briefText?'产品方向：'+briefText:'设置产品方向';
    tag.title=briefText||'设置产品类别与方向';
    // 产品方向全程可见：草图阶段用来定方向，渲染阶段作为出图依据（精修会读同一份 brief）
    document.body.dataset.module=activeStage;
    document.title=asset().name+' · '+project.name+' · '+(activeStage==='render'?'产品呈现':'草图探索')+' · 物映';
    $('#conceptPanel').hidden=activeStage!=='sketch';
    $('#operationHeading').textContent=activeStage==='sketch'?'设计意图':'产品呈现';
    const moreSummary=$('#studioMoreSummary');
    if(moreSummary) moreSummary.textContent=activeStage==='sketch'?'更多工具 · 改图 / 扩图 / 方案发散':'更多工具 · 高品质呈现 / 情境渲染 / 放大';
    const liveEmpty=$('#studioLiveEmpty');
    if(liveEmpty) liveEmpty.textContent=activeStage==='render'?'拖动机位或输入材质提示词，右侧实时生成效果图预览':'在左侧落笔绘制，右侧实时推演工业造型与光影';
    if(activeStage==='render'&&liveEnabled){
      const rToggle=$('#renderLiveToggle');
      if(rToggle){rToggle.setAttribute('aria-pressed','true');rToggle.textContent='关闭实时';}
    }
    const rAssist=$('#renderLiveAssist');
    if(rAssist) rAssist.hidden=!(liveEnabled&&!pickedOutput()&&activeStage==='render');
    const directionGroup=$('#directionGroup');
    directionGroup.hidden=activeStage==='render';
    if($('#orthoAdvanced')) $('#orthoAdvanced').hidden=activeStage==='sketch';
    $('#sketchGuide').hidden=stage!=='sketch'||liveEnabled;
    if(stage==='sketch')guideText('#sketchGuide',stageBook.nextStep('sketch',{
      art:liveHasContent(asset()),draft:!!asset().draft?.parts?.length,changed:changedSketch(asset())
    }));
    $('#sketchQuick').hidden=stage!=='sketch';
    const finalPromptEl=$('#finalPrompt');
    if(finalPromptEl&&!finalPromptEl.value.trim()){
      finalPromptEl.placeholder='描述材质、配色与光照，留空沿用草图主题';
    }
    if(stage==='ortho'||stage==='render') $('#studioKind').value='view';
    if(stage!=='sketch') $('#studioFidelityField').hidden=true;
    syncViewMode(stage);
  }
  // 展示方式：三视图与自由视角共用「产品呈现」阶段，只切换预设角度与角度球。
  function syncViewMode(stage=stageBook.normalizeStage(flowState().stage)){
    const ortho=stage==='ortho', free=!ortho, manualView=$('#studioKind').value==='view';
    for(const button of document.querySelectorAll('[data-view-mode]')){
      const active=(ortho&&button.dataset.viewMode==='ortho')||(free&&button.dataset.viewMode==='free');
      button.setAttribute('aria-pressed',String(active));
      button.classList.toggle('is-active',active);
    }
    $('#orthoQuick').hidden=!ortho;
    // 渲染模块把「3D 角度 + 两步流程」固定在右侧顶部，只在渲染阶段出现，不干扰草图阶段
    const renderStage=stage==='render'||stage==='ortho';
    $('#renderActions').hidden=!renderStage;
    $('#angleGroup').hidden=!renderStage;
    $('#renderFlow').hidden=!renderStage;
    if(!ortho&&orthoSheetOpen) setOrthoSheetOpen(false);
    $('#studioAngleBox').hidden=false;
    if(ortho&&!angles.read().length) angles.write(['front','left','top']);
    if(renderStage){initAngleSphere();syncRenderSteps();scheduleClay();}
    if(ortho) syncOrthoPanel();
  }
  async function setFlowStage(stage){
    running?.abort();
    await pending;
    let enteredStale=false;
    doc=await store.change(current=>{
      const target=current.assets[assetId];
      if(!target) throw new Error('这张图已经从设计工作台移除。');
      const next={...(target.flow||{}),stage};
      next.stages={...(target.flow?.stages||{})};
      // 在 capture 清除过期标记之前先记录是否带着过期标记进入（产品呈现含三视图 ortho）
      enteredStale=stageBook.staleOf(next,stage)||(stage==='render'&&stageBook.staleOf(next,'ortho'));
      // 冻结快照：进入三视图时冻结微调结构修订号；进入渲染时冻结三视图画布
      if(stage==='ortho'&&target.draft?.revision){
        stageBook.capture(next,'refine',{revision:target.draft.revision});
      }
      if(stage==='render'){
        stageBook.capture(next,'ortho',{layersSig:stageBook.layersSig(target.layers)});
      }
      target.flow=next;
      target.updatedAt=Date.now();
    });
    syncFlowRail();
    syncOperation();
    const sp=new URLSearchParams(location.search);
    if(sp.get('stage')!==stage){
      sp.set('stage',stage);
      history.replaceState(null,'',location.pathname+'?'+sp.toString());
    }
    showAllResults=false;
    picked=null;syncResults();void renderCanvas();
    if(enteredStale) status($('#studioRunStatus'),'上游已修改：这一阶段的旧结果可能过期，可重新生成，也可以先沿用旧结果。');
  }
  // 把当前选中的实时造型图直接送入「造型推敲」，并自动提取/优化轮廓线与平滑曲线。
  async function liveToRefine(){
    if(!liveBlob||gesture||saving) return;
    const button=$('#studioLiveToRefine');
    if(button) button.disabled=true;
    try{
      await pending;
      const current=asset();
      if(!current) throw new Error('这张图已经从设计工作台移除。');
      const blob=liveBlob;
      const blobId=crypto.randomUUID();
      doc=await store.change(doc2=>{
        const target=doc2.assets[assetId];
        if(!target) throw new Error('这张图已经从设计工作台移除。');
        target.layers ||= [];
        // 把选中的实时造型图保存为独立顶层图像（替换旧的实时造型参考层），方便后续渲染阶段直接基于图或造型出图
        const existingIdx=target.layers.findIndex(l=>l.kind==='image'&&l.fromLive);
        const liveLayer={id:crypto.randomUUID(),name:'实时造型',kind:'image',blobId,visible:true,opacity:1,fromLive:true};
        if(existingIdx>=0) target.layers.splice(existingIdx,1,liveLayer);
        else target.layers.push(liveLayer);
        target.draft={
          revision:crypto.randomUUID(),
          parts:[],
          reference:{blobId,assetId,label:target.name+' · 实时造型',fromLive:true}
        };
        if(target.design?.views?.front) delete target.design.views.front.renderBase;
        const next={...(target.flow||{}),stage:'refine'};
        stageBook.capture(next,'sketch',{blobId,layersSig:stageBook.layersSig(target.layers)});
        target.flow=next;
        target.updatedAt=Date.now();
      },[{id:blobId,blob}]);
      const params=new URLSearchParams(location.search);
      params.delete('stage');
      params.set('autovectorize','1');
      location.assign('shape-studio.html?'+params.toString());
    }catch(error){
      status($('#studioRunStatus'),error.message,true);
    }finally{
      if(button) button.disabled=!liveBlob;
    }
  }
  // 查找最顶层可见的「一键转线稿」图层，进入造型推敲时优先直接使用干净结构线稿（不混入底下原图灰影）
  function latestVisibleLineartLayer(current){
    const list=current?.layers||[];
    for(let i=list.length-1;i>=0;i--){
      const l=list[i];
      if(l.visible!==false&&(l.opacity??1)>0&&l.kind==='image'&&l.lineart&&l.blobId) return {layer:l,index:i};
    }
    return null;
  }
  async function buildRefineReferenceBlob(current){
    const found=latestVisibleLineartLayer(current);
    if(found){
      const extraInk=(current.layers||[]).slice(found.index+1).filter(l=>l.visible!==false&&(l.opacity??1)>0&&l.kind==='ink'&&l.strokes?.length);
      if(!extraInk.length){
        const raw=await store.getBlob(found.layer.blobId);
        if(raw) return {blob:raw,fromLineart:true,sourceBlobId:found.layer.blobId};
      }
      const lineOnly={...current,layers:[{...found.layer,opacity:1,blendMode:'source-over'},...extraInk]};
      return {blob:await compose.toPng(lineOnly,store,{includeDraft:false}),fromLineart:true,sourceBlobId:found.layer.blobId};
    }
    return {blob:await compose.toPng(current,store,{includeDraft:false}),fromLineart:false,sourceBlobId:''};
  }
  // 草图探索 → 造型推敲：优先把「一键转线稿」生成的干净结构线稿存为部件草稿底图，优化后续轮廓识别与部件拆分。
  async function toRefine(refresh=false){
    if(liveEnabled&&liveBlob){ await liveToRefine(); return; }
    running?.abort();
    const button=$('#studioFlowRail [data-stage="refine"]');
    button.disabled=true;
    try{
      await pending;
      const current=asset();
      if(!current) throw new Error('这张图已经从设计工作台移除。');
      const lineInfo=latestVisibleLineartLayer(current);
      const needsLineartSync=!!(current.draft&&lineInfo&&current.draft.reference?.sourceBlobId!==lineInfo.layer.blobId&&current.draft.reference?.blobId!==lineInfo.layer.blobId);
      const missingReference=!current.draft?.reference?.blobId&&!current.draft?.parts?.length;
      const needsArtwork=liveHasContent(current)&&(missingReference||
        (refresh||stageBook.staleOf(current.flow,'refine'))&&changedSketch(current));
      if(current.draft&&!needsLineartSync&&!needsArtwork){
        const params=new URLSearchParams(location.search);
        if(!current.draft.parts.length&&current.draft.reference) params.set('autovectorize','1');
        location.assign('shape-studio.html?'+params.toString());
        return;
      }
      if(!liveHasContent(current)) throw new Error('画布还是空的，先画一个造型再进入微调。');
      const revision=current.draft?.revision,signature=stageBook.layersSig(current.layers);
      const built=await buildRefineReferenceBlob(current);
      const blobId=crypto.randomUUID();
      doc=await store.change(doc2=>{
        const target=doc2.assets[assetId];
        if(!target) throw new Error('这张图已经从设计工作台移除。');
        if(target.draft?.revision!==revision||stageBook.layersSig(target.layers)!==signature)throw Error("方案已在其他页面更新，请刷新后再分件。");
        const refObj={
          blobId,assetId,
          label:target.name+(built.fromLineart?' · 结构线稿':''),
          ...(built.fromLineart?{fromLineart:true,sourceBlobId:built.sourceBlobId}:{})
        };
        if(target.draft){
          target.draft={...target.draft,revision:crypto.randomUUID(),reference:refObj};
        }else{
          target.draft={revision:crypto.randomUUID(),parts:[],reference:refObj};
        }
        const next={...(target.flow||{}),stage:'refine'};
        // 冻结快照：把此刻的画布合成图与图层摘要存档，之后草图再改动就会触发过期标记
        stageBook.capture(next,'sketch',{blobId,layersSig:stageBook.layersSig(target.layers)});
        if(next.stages.refine)next.stages.refine={...next.stages.refine,stale:false};
        const front=target.design?.views?.front;
        if(front){
          delete front.renderBase;
          front.revision=target.design.revision=target.draft.revision;
        }
        target.flow=next;
        target.updatedAt=Date.now();
      },[{id:blobId,blob:built.blob}]);
      const params=new URLSearchParams(location.search);
      if(!asset().draft.parts.length) params.set('autovectorize','1');
      location.assign('shape-studio.html?'+params.toString());
    }catch(error){
      status($('#studioRunStatus'),error.message,true);
    }finally{ button.disabled=false; }
  }
  // 一键转线稿：
  // 1) 画布包含导入图片时，优先使用高精度确定性结构提线即时转为干净白底纯黑结构线稿（零形变、免等待），并同步供造型推敲拆件；
  // 2) 纯手绘草图时走 ComfyUI「整理线稿」；两种路径均保留原图层并自动降暗参考。
  async function toLineart(){
    const button=$('#studioToLineart');
    if(running||lineartBusy||button.disabled) return;
    lineartBusy=true;
    button.disabled=true;
    syncOperation();
    status($('#studioRunStatus'),'正在转化为结构线稿…');
    try{
      await pending;
      const current=asset();
      if(!liveHasContent(current)) throw new Error('画布还是空的，先画几笔或导入图片再转线稿。');
      const nonLineImages=(current.layers||[]).filter(l=>l.visible!==false&&(l.opacity??1)>0&&l.kind==='image'&&l.blobId&&!l.underlay&&!l.lineart);
      let lineartBlobId='', extraBlobs=[];
      if(nonLineImages.length&&window.WuyingWorkspaceRender?.extractImageContours){
        const srcBlob=await compose.toPng({
          ...current,
          layers:(current.layers||[]).filter(l=>l.visible!==false&&(l.opacity??1)>0&&!l.lineart)
        },store,{includeDraft:false});
        const extracted=await window.WuyingWorkspaceRender.extractImageContours(srcBlob,{
          maxDim:1280,detail:'balanced',transparent:false,both:false,reinforce:true
        });
        if(!extracted?.blob) throw new Error('未能从图片中提取到有效线稿，请检查图片对比度。');
        lineartBlobId=crypto.randomUUID();
        extraBlobs=[{id:lineartBlobId,blob:extracted.blob}];
      }else{
        const prefs=flow.modelPrefs();
        if(!prefs.endpoint||!prefs.checkpoint){
          status($('#studioRunStatus'),'请在模型设置里选择 ComfyUI 基础模型。',true);
          showModel();
          return;
        }
        const job=await flow.run(store,{kind:'instant',sourceId:assetId,fidelity:'line',quantity:1,
          provider:'comfy',endpoint:prefs.endpoint,checkpoint:prefs.checkpoint,controlnet:prefs.controlnet},
          {onStatus:message=>status($('#studioRunStatus'),message)});
        const output=job.outputs?.at(-1);
        if(!output?.blobId) throw new Error('线稿生成失败，请重试。');
        lineartBlobId=output.blobId;
      }
      const lineartId=crypto.randomUUID();
      const wrote=await changeLayers(all=>{
        const next=stageBook.applyLineartLayers(all,{id:lineartId,blobId:lineartBlobId,name:'结构线稿'});
        for(let i=0;i<all.length;i++)next[i].beforeLineartOpacity=all[i].beforeLineartOpacity??all[i].opacity??1;
        all.splice(0,all.length,...next);
        activeLayerId=lineartId;
      },extraBlobs);
      if(!wrote) throw new Error('线稿图层保存失败，请重试。');
      // 同步更新已存在微调草稿的参考底图，确保切到「造型推敲」时直接基于这份干净结构线稿拆分部件
      if(asset()?.draft){
        doc=await store.change(doc2=>{
          const target=doc2.assets[assetId];
          if(!target?.draft) return;
          target.draft={
            ...target.draft,
            revision:crypto.randomUUID(),
            reference:{blobId:lineartBlobId,sourceBlobId:lineartBlobId,assetId,label:target.name+' · 结构线稿',fromLineart:true}
          };
          target.updatedAt=Date.now();
        });
      }
      exitPreview();
      status($('#studioRunStatus'),'已自动转化为干净结构线稿，点击顶部「造型推敲」即可按此线稿精准识别轮廓并拆分部件。');
    }catch(error){
      status($('#studioRunStatus'),'转线稿失败：'+error.message,true);
    }finally{
      lineartBusy=false;
      button.disabled=false;
      syncOperation();
    }
  }

  const SKETCH_MULTIVIEW_ORDER=['front','left','top','front-right'];
  const SKETCH_MULTIVIEW_LABELS={front:'正视',left:'侧视',top:'俯视','front-right':'前右 45°'};
  function multiviewStatus(message,error=false){
    const bar=$('#sketchMultiviewBar'), node=$('#sketchMultiviewStatus');
    if(node) status(node,message,error);
    if(bar) bar.hidden=!message&&!multiviewRunning;
    status($('#studioRunStatus'),message,error);
  }
  function sketchMultiviewPrompt(){
    const current=asset(), themeText=$('#studioThemeBrief')?.value?.trim();
    const theme=current?.theme?.custom?.trim()?current.theme:(themeText?{...(current?.theme||{}),text:themeText}:current?.theme);
    const parts=[
      briefDirective(),
      window.WuyingWorkspaceRender?.themeDirective?.(theme),
      'Industrial product design reference from sketch, clean neutral studio background, consistent silhouette and proportions.'
    ].filter(Boolean);
    return parts.join(' ');
  }
  function syncSketchMultiview(){
    const strip=$('#sketchMultiviewStrip'), cancel=$('#sketchMultiviewCancel'), bar=$('#sketchMultiviewBar'), statusNode=$('#sketchMultiviewStatus');
    if(!strip) return;
    if(cancel) cancel.hidden=!multiviewRunning;
    if(bar) bar.hidden=!multiviewRunning&&!statusNode?.textContent;
    const latestJob=Object.values(doc?.jobs||{}).filter(job=>
      job.sourceId===assetId&&job.kind==='view'&&job.referenceOnly&&job.outputs?.some(out=>!out.removedFromResults)
    ).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))[0];
    if(!latestJob&&!multiviewRunning){
      strip.hidden=true;
      strip.replaceChildren();
      return;
    }
    const outputs=(latestJob?.outputs||[]).filter(out=>!out.removedFromResults);
    strip.hidden=false;
    const head=element('div','sketch-multiview-head');
    head.append(element('span','',multiviewRunning
      ? '正在生成 4 视图参考 · '+multiviewRunning.done+'/'+multiviewRunning.count
      : '4 视图参考 · 仅参考不改结构'));
    if(latestJob&&outputs.length>=2){
      const cmp=control('并排对比','link compare-open',()=>openCompare(latestJob.id));
      cmp.textContent='并排对比';
      head.append(cmp);
    }
    const grid=element('div','sketch-multiview-grid');
    for(const view of SKETCH_MULTIVIEW_ORDER){
      const label=SKETCH_MULTIVIEW_LABELS[view]||view;
      const out=outputs.find(item=>item.view===view);
      if(out){
        const btn=control(label,'candidate',()=>{
          picked={jobId:latestJob.id,outputId:out.id};
          showInput=false;
          syncResults();
          void renderCanvas();
        });
        btn.dataset.view=view;
        btn.dataset.outputId=out.id;
        btn.setAttribute('aria-pressed',String(picked?.jobId===latestJob.id&&picked?.outputId===out.id));
        if(out.blobId) btn.append(thumb(out.blobId,''));
        btn.append(element('span','',label));
        grid.append(btn);
      }else if(multiviewRunning){
        const sk=element('div','candidate skeleton');
        sk.append(element('span','',label));
        grid.append(sk);
      }
    }
    strip.replaceChildren(head,grid);
  }
  async function runSketchMultiview(){
    if(running||lineartBusy||moldRunning) return;
    await pending;
    if(!liveHasContent(asset())){
      multiviewStatus('画布还是空的，先画几笔或导入图片再生成多视图。',true);
      return;
    }
    if(!flow.ready(settings)){
      multiviewStatus('请先在模型设置里选择出图模型。',true);
      showModel();
      return;
    }
    if(liveEnabled) setLive(false);
    const controller=new AbortController();
    running=controller;
    multiviewRunning={done:0,count:SKETCH_MULTIVIEW_ORDER.length};
    syncOperation();
    syncResults();
    multiviewStatus('正在准备 4 视图参考…');
    try{
      const job=await flow.run(store,{
        kind:'view',sourceId:assetId,views:SKETCH_MULTIVIEW_ORDER,quantity:4,
        referenceOnly:true,orthographic:false,strength:.65,prompt:sketchMultiviewPrompt(),
        provider:settings.provider,apiProfileId:settings.apiProfileId,
        endpoint:settings.endpoint,checkpoint:settings.checkpoint,controlnet:settings.controlnet
      },{
        signal:controller.signal,
        onStatus:(message,progress)=>{
          if(running!==controller) return;
          const text=typeof message==='string'?message:message?.message;
          if(text) multiviewStatus(text);
          if(progress?.output){
            if(multiviewRunning) multiviewRunning.done=progress.count||multiviewRunning.done;
            void pending.then(()=>store.read()).then(latest=>{
              if(running!==controller||saving) return;
              doc=latest;
              syncResults();
            }).catch(()=>{});
          }
        }
      });
      await pending;
      doc=await store.read();
      multiviewStatus(job?.outputs?.length?'4 视图参考已生成（仅作参考，不改结构）。':'多视图已结束。');
    }catch(error){
      try{ doc=await store.read(); }catch{}
      const aborted=controller.signal.aborted;
      multiviewStatus(aborted?'已取消多视图生成。':'多视图生成失败：'+error.message,!aborted);
    }finally{
      running=undefined;
      multiviewRunning=null;
      refresh();
      syncSavedStatus();
    }
  }
  // 产品方向浮层
  const briefPop=$('#studioFlowBriefPop');
  function openBrief(){
    const brief=flowBrief();
    $('#flowBriefCategory').value=brief.category||'';
    $('#flowBriefText').value=brief.text||'';
    briefPop.hidden=false;
    $('#flowBriefText').focus();
  }
  function closeBrief(){briefPop.hidden=true;}
  async function saveBrief(){
    const category=$('#flowBriefCategory').value.trim(), text=$('#flowBriefText').value.trim().slice(0,200);
    await pending;
    doc=await store.change(current=>{
      const target=current.assets[assetId];
      if(!target) throw new Error('这张图已经从设计工作台移除。');
      const next={...(target.flow||{})};
      if(category||text) next.brief={category,text}; else delete next.brief;
      target.flow=next;
      target.updatedAt=Date.now();
    });
    if(window.WuyingProjects?.update&&projectId){
      try{ await window.WuyingProjects.update(projectId,{flowBrief:(category||text)?{category,text}:null}); }catch{}
    }
    closeBrief();
    syncFlowRail();
    scheduleLive();
    showToast('产品方向已保存，实时辅助与渲染会按这个方向走。');
    status($('#studioRunStatus'),'产品方向已保存，实时辅助与渲染会按这个方向走。');
  }
  document.addEventListener('pointerdown',event=>{
    if(briefPop.hidden||briefPop.contains(event.target)||event.target.closest?.('#studioFlowBrief'))return;
    closeBrief();
  });
  $('#themeToggle').addEventListener('click',({currentTarget})=>{
    currentTarget.setAttribute('aria-expanded',String(currentTarget.getAttribute('aria-expanded')!=='true'));
  });
  $('#studioFlowBrief').addEventListener('click',()=>briefPop.hidden?openBrief():closeBrief());
  $('#flowBriefSave').addEventListener('click',()=>void saveBrief());
  $('#flowBriefClear').addEventListener('click',()=>{$('#flowBriefCategory').value='';$('#flowBriefText').value='';});
  for(const step of document.querySelectorAll('#studioFlowRail .flow-step[data-stage]')){
    step.addEventListener('click',()=>{
      const stage=step.dataset.stage;
      // 前进条件：产品呈现需要画面里有内容（可见图层或微调好的部件造型），不满足时报原因不切换
      if(stage==='render'&&!liveHasContent(asset())&&!asset()?.draft?.parts?.length){
        status($('#studioRunStatus'),'还没有可渲染的画面：请在草图探索中绘制或导入图片。',true);
        return;
      }
      if(stage==='refine'&&asset()?.draft&&stageBook.staleOf(flowState(),'refine')){
        status($('#studioRunStatus'),'上游草图已修改：将同步底图并保留可编辑部件，请核对轮廓。');
      }
      if(stage==='refine') void toRefine();
      else void setFlowStage(stage);
    });
  }
  // 三视图 / 自由视角：同一个产品展示模块里的两种取景方式。
  for(const button of document.querySelectorAll('[data-view-mode]')){
    button.addEventListener('click',()=>{
      const mode=button.dataset.viewMode;
      if(mode==='free'&&!liveHasContent(asset())&&!asset()?.draft?.parts?.length){
        status($('#studioRunStatus'),'还没有可展示的画面：请在草图探索中绘制或导入图片。',true);
        return;
      }
      void setFlowStage(mode==='ortho'?'ortho':'render');
    });
  }
  $('#studioToLineart').addEventListener('click',()=>void toLineart());
  $('#studioSketchMultiview')?.addEventListener('click',()=>void runSketchMultiview());
  $('#sketchMultiviewCancel')?.addEventListener('click',()=>running?.abort());
  // ── P4 标准三视图：对齐校验、四格图纸预览与 SVG/PNG 导出 ────────
  let orthoSheetOpen=false;
  let orthoSelectedPartId='';
  function currentOrthoSnapshot(){
    const current=asset();
    if(!current?.draft?.parts?.length||!window.WuyingWorkspaceRender?.orthoSnapshot) return null;
    try{ return window.WuyingWorkspaceRender.orthoSnapshot(current); }catch{ return null; }
  }
  function orthoOptions(){
    const current=asset(), brief=flowBrief();
    return {
      title:(current?.name||'物映方案')+' · 标准三视图',
      brief:[brief.category,brief.text].filter(Boolean).join(' · '),
      sideView:$('#orthoSideSelect')?.value==='right'?'right':'left',
      dimensions:$('#orthoShowDims')?.checked!==false,
      guides:true,
      selectedPartId:orthoSelectedPartId||''
    };
  }
  function syncOrthoPanel(){
    const api=window.WuyingOrthoSheet;
    const report=$('#orthoAlignReport');
    const snap=currentOrthoSnapshot();
    const hasStruct=!!(api&&snap&&snap.parts.length);
    for(const id of ['#orthoPreviewToggle','#orthoExportSvg','#orthoExportPng']){
      const el=$(id); if(el) el.disabled=!hasStruct;
    }
    if(orthoSelectedPartId&&(!snap||!snap.parts.some(p=>p.id===orthoSelectedPartId))) orthoSelectedPartId='';
    if(!report) return;
    if(!hasStruct){
      report.hidden=true;
      if(orthoSheetOpen) setOrthoSheetOpen(false);
      return;
    }
    const info=api.analyzeSnapshot(snap,{sideView:$('#orthoSideSelect')?.value||'left'});
    const feat=api.extractViewFeatures?api.extractViewFeatures(info.parts):null;
    const {x,y,z}=info.bounds;
    report.hidden=false;
    report.dataset.ok=String(info.alignment.ok);
    report.innerHTML=
      `<strong>${info.alignment.ok?'✔ 三视图对齐通过':'⚠ 尺寸偏差告警'}（最大 ${(info.alignment.maxDiff*100).toFixed(1)}%）</strong>`+
      `<span>共享包围盒：W ${Math.round(x.span)} × H ${Math.round(y.span)} × D ${Math.round(z.span)} px</span>`+
      `<span class="ortho-lock-note">锁定继承：${info.lockedCount} / ${info.parts.length} 个部件（靛蓝实线）· 侧/俯视标示深度推测面</span>`+
      (feat?`<span>结构投影：轴心 ${feat.axes.length} · 开口 ${feat.openings.length} · 底座 ${feat.bases.length}（四格图纸可点部件联动）</span>`:'');
    if(orthoSheetOpen) renderOrthoSheetView();
  }
  function renderOrthoSheetView(){
    const api=window.WuyingOrthoSheet, host=$('#orthoSheetCanvas');
    const snap=currentOrthoSnapshot();
    if(!api||!host||!snap) return;
    if(orthoSelectedPartId&&!snap.parts.some(p=>p.id===orthoSelectedPartId)) orthoSelectedPartId='';
    host.innerHTML=api.buildOrthoSvg(snap,{...orthoOptions(),width:1600,height:1200});
    const titleEl=$('#orthoSheetTitle');
    if(titleEl) titleEl.textContent=orthoOptions().title;
    const strip=$('#orthoPartStrip');
    if(strip){
      const allBtn=document.createElement('button');
      allBtn.type='button';allBtn.className='ortho-part-chip';
      allBtn.textContent='全部部件 ('+snap.parts.length+')';
      allBtn.setAttribute('aria-pressed',String(!orthoSelectedPartId));
      allBtn.onclick=()=>{orthoSelectedPartId='';renderOrthoSheetView();};
      const chips=snap.parts.map((part,idx)=>{
        const btn=document.createElement('button');
        btn.type='button';btn.className='ortho-part-chip';
        btn.dataset.partId=part.id;
        btn.textContent=(idx+1)+'. '+(part.name||part.id)+(part.locked?' 🔒':'');
        btn.setAttribute('aria-pressed',String(orthoSelectedPartId===part.id));
        btn.onclick=()=>{orthoSelectedPartId=orthoSelectedPartId===part.id?'':part.id;renderOrthoSheetView();};
        return btn;
      });
      strip.replaceChildren(allBtn,...chips);
    }
    const readout=$('#orthoSelectedReadout');
    if(readout){
      const sel=snap.parts.find(p=>p.id===orthoSelectedPartId);
      readout.textContent=sel
        ?`联动选中：${sel.name||sel.id}（W ${Math.round(sel.box.width)} × H ${Math.round(sel.box.height)} × 厚 ${Math.round(sel.depth)} px · 侧/俯视为深度推测面）`
        :'侧视/俯视为深度推测面（斜纹虚框）· 点击任意视图部件可跨视图联动选中';
    }
  }
  $('#orthoSheetCanvas')?.addEventListener('click',event=>{
    const hit=event.target?.closest?.('[data-part-id]');
    if(!hit) return;
    const pid=hit.dataset.partId||'';
    orthoSelectedPartId=orthoSelectedPartId===pid?'':pid;
    renderOrthoSheetView();
  });
  function setOrthoSheetOpen(on){
    orthoSheetOpen=!!on&&!!currentOrthoSnapshot();
    if(orthoSheetOpen&&liveEnabled) setLive(false);
    if(orthoSheetOpen) renderOrthoSheetView();
    const sheet=$('#studioOrthoSheet');
    if(sheet) sheet.hidden=!orthoSheetOpen;
    $('#studioCanvasBox').hidden=orthoSheetOpen;
    const btn=$('#orthoPreviewToggle');
    if(btn){
      btn.setAttribute('aria-pressed',String(orthoSheetOpen));
      btn.textContent=orthoSheetOpen?'收起四格图纸':'预览四格图纸';
    }
    if(!orthoSheetOpen) fitCanvas();
  }
  function triggerFileDownload(blob,filename){
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url; link.download=filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1500);
  }
  $('#orthoSideSelect')?.addEventListener('change',()=>syncOrthoPanel());
  $('#orthoShowDims')?.addEventListener('change',()=>syncOrthoPanel());
  $('#orthoPreviewToggle')?.addEventListener('click',()=>setOrthoSheetOpen(!orthoSheetOpen));
  $('#orthoSheetClose')?.addEventListener('click',()=>setOrthoSheetOpen(false));
  $('#orthoExportSvg')?.addEventListener('click',()=>{
    const api=window.WuyingOrthoSheet, snap=currentOrthoSnapshot();
    if(!api||!snap){ $('#orthoStatus').textContent='先在「造型推敲」确认部件结构，再导出矢量图纸。'; return; }
    const svg=api.buildOrthoSvg(snap,{...orthoOptions(),width:1600,height:1200});
    const name=(asset()?.name||'wuying').replace(/[\\/:*?"<>|]+/g,'_')+'-三视图.svg';
    triggerFileDownload(new Blob([svg],{type:'image/svg+xml;charset=utf-8'}),name);
    $('#orthoStatus').textContent='已导出标准三视图 SVG 矢量图纸。';
  });
  $('#orthoExportPng')?.addEventListener('click',async()=>{
    const api=window.WuyingOrthoSheet, snap=currentOrthoSnapshot();
    if(!api||!snap){ $('#orthoStatus').textContent='先在「造型推敲」确认部件结构，再导出 PNG 图纸。'; return; }
    try{
      $('#orthoStatus').textContent='正在导出 2400×1800 高清 PNG 图纸…';
      const blob=await api.exportOrthoPng(snap,{...orthoOptions(),width:2400,height:1800});
      const name=(asset()?.name||'wuying').replace(/[\\/:*?"<>|]+/g,'_')+'-三视图.png';
      triggerFileDownload(blob,name);
      $('#orthoStatus').textContent='已导出高清三视图 PNG 图纸。';
    }catch(error){ $('#orthoStatus').textContent=error?.message||'导出 PNG 失败。'; }
  });
  $('#studioOrthoGenerate').addEventListener('click',async()=>{
    $('#studioKind').value='view';
    const side=$('#orthoSideSelect')?.value==='right'?'right':'left';
    angles.write(['front',side,'top']);
    syncOperation();
    $('#orthoStatus').textContent='正在生成三视图…';
    await generate();
    $('#orthoStatus').textContent=$('#studioRunStatus').textContent;
    syncOrthoPanel();
  });
  // ── 角度球（阶段 5）──────────────────────────────────────────
  let angleSphere=null;
  const clayViews=[['clayFront',0,0],['clayHero',328,18],['clayOpposite',32,18],['clayLeft',270,0],['clayRight',90,0],['clayTop',0,85]];
  function syncAngleLabel(){
    if(!angleSphere) return;
    const {azimuth,elevation}=angleSphere.read();
    const mapped=window.WuyingAngleSphere.mapToView(azimuth,elevation);
    const sAz=window.WuyingAngleSphere.signedAzimuth
      ? window.WuyingAngleSphere.signedAzimuth(azimuth)
      : (Math.round(azimuth)>180?Math.round(azimuth)-360:Math.round(azimuth));
    const el=Math.round(elevation);
    const pitchTag=el>6?'俯拍':el<-6?'仰拍':'平视';
    for(const [id,az,angle] of clayViews)$('#'+id).setAttribute('aria-pressed',String(azimuth===az&&el===angle));
    const risk=$('#cameraRisk');
    risk.hidden=!asset()?.draft?.parts?.length||(Math.abs(sAz)<65&&Math.abs(el)<60);
    risk.textContent=risk.hidden?'':'原图未展示的表面由 AI 推断。请对照白模检查朝向、遮挡和连接位置。';
    $('#studioAngleLabel').textContent=flow.viewPresets[mapped.view].label+' · 水平 '+(sAz>0?'+'+sAz:sAz)+'° / 俯仰 '+(el>0?'+'+el:el)+'°（'+pitchTag+'）';
  }
  let mesh3dMem={blobId:'',buf:null};
  async function loadAssetMesh3d(id){
    if(!id)return null;
    if(mesh3dMem.blobId===id&&mesh3dMem.buf)return mesh3dMem;
    const blob=await store.getBlob(id).catch(()=>null);
    if(!blob)return null;
    mesh3dMem={blobId:id,buf:await blob.arrayBuffer()};
    return mesh3dMem;
  }
  function selectedClayEngine(){
    return $('#clayEngineSelect')?.value||'auto';
  }
  function selectedAssembly(){
    const input=$('#frameAssembly');
    return input.checked?input.value:'studio';
  }
  function matchesAssembly(mold){
    if(mold?.clay?.requestedEngine&&mold.clay.requestedEngine!==selectedClayEngine())return false;
    return (mold?.clay?.assembly||'studio')===selectedAssembly();
  }
  function assemblyProfiles(){
    const draft=asset()?.draft;
    return window.WuyingAssembly.previewParts(draft?.parts||[],draft?.productBase?.parts);
  }
  function initAngleSphere(){
    if(angleSphere||!window.WuyingAngleSphere) return;
    const savedEngine=renderState().mold?.clay?.requestedEngine;
    if(savedEngine&&['auto','sculta','hunyuan3d'].includes(savedEngine))$('#clayEngineSelect').value=savedEngine;
    const list=assemblyProfiles();
    const canGrip=!!window.WuyingAssembly?.grip(list);
    const canFrame=!canGrip&&!!window.WuyingAssembly?.frame(list);
    const mode=$('#frameMode'),choice=$('#frameAssembly');
    mode.hidden=!canFrame&&!canGrip;
    choice.value=canGrip?'grip':'frame';
    if(canGrip){
      mode.querySelector('span').textContent='保留指环通孔与后侧曲线';
      mode.title='沿用造型推敲中的指环曲面。取消勾选可检查原始分件。';
    }
    choice.checked=canGrip?renderState().gripAssembly!==false:
      canFrame&&(!renderState().mold||renderState().mold.clay?.assembly==='frame');
    angleSphere=window.WuyingAngleSphere.create({size:220,getParts:()=>{
      return window.WuyingShapeModel.normalizeParts(assemblyProfiles());
    },renderSubject:(parts,size,az,el)=>{
      const assembly=selectedAssembly();
      if(assembly==='grip'||assembly==='frame')return ()=>window.WuyingClay.render(parts,size,size,az,el,undefined,undefined,undefined,assembly,true);
      const activeMold=renderState().mold;
      const mesh=asset()?.draft?.mesh3d;
      const sketchSig=window.WuyingAssembly?.sketchSignature?.(asset());
      const draftMeshId=sketchSig&&mesh?.sourceSig!==sketchSig?null:mesh?.blobId;
      const meshId=(activeMold?.clay?.engine==='hunyuan3d'&&activeMold.geometry===geometrySignature(asset())&&
        activeMold.clay.meshBlobId===draftMeshId&&activeMold.clay.meshBlobId)
        ||(!activeMold&&draftMeshId);
      if(meshId&&selectedClayEngine()!=='sculta'&&selectedAssembly()!=='frame'&&window.WuyingClay?.renderGlb){
        return async()=>{
          const m=await loadAssetMesh3d(meshId);
          if(m){
            const res=await window.WuyingClay.renderGlb(m.buf,m.blobId,size,size,az,el);
            return res?.blob?{...res,bitmap:await createImageBitmap(res.blob)}:res;
          }
          return window.WuyingClay.render(parts,size,size,az,el,undefined,undefined,undefined,assembly,true);
        };
      }
      if(parts.length&&window.WuyingClay?.render&&selectedAssembly()==='studio')
        return ()=>window.WuyingClay.render(parts,size,size,az,el,undefined,undefined,undefined,'studio',true);
    },onChange:({azimuth,elevation})=>{
      status($('#flowStatus'),'');
      syncAngleLabel();
      syncRenderSteps();
      const mapped=window.WuyingAngleSphere.mapToView(azimuth,elevation);
      $('#studioKind').value='view';
      angles.write([mapped.view]);
      syncOperation();
      if(asset()?.draft?.parts?.length){scheduleClay();}
      else if($('#studioAngleAuto').checked){
        void runMold();
      }else scheduleLive();
    }});
    $('#frameAssembly').onchange=()=>{
      const a=angleSphere.read();angleSphere.set(a.azimuth,a.elevation);clayKey='';syncRenderSteps();scheduleClay()};
    if($('#clayEngineSelect')) $('#clayEngineSelect').onchange=()=>{
      const a=angleSphere.read();angleSphere.set(a.azimuth,a.elevation);clayKey='';syncRenderSteps();void runMold();
    };
    $('#clayViews').hidden=!asset()?.draft?.parts?.length;
    for(const [id,az,el] of clayViews){
      $('#'+id).onclick=()=>{
        if($('#'+id).getAttribute('aria-pressed')==='true')return;
        status($('#flowStatus'),'');
        angleSphere.set(az,el);syncAngleLabel();syncRenderSteps();clayKey='';scheduleClay();
      };
    }
    const hasRefArt=!!(asset()?.draft?.reference?.blobId||asset()?.layers?.some(l=>l.visible!==false&&l.kind==='image'&&l.blobId));
    const savedCamera=renderState().camera || renderState().mold?.angles || (list?.length?(hasRefArt?{azimuth:0,elevation:0}:{azimuth:328,elevation:18}):null);
    if(savedCamera) angleSphere.set(savedCamera.azimuth,savedCamera.elevation);
    $('#studioAngleSphere').append(angleSphere.root);
    syncAngleLabel();
  }

  // ── 两步渲染：① 白模定形与定机位 → 确认 → ② 精细渲染（带产品方向）──
  const MOLD_PROMPT='Ultra-sharp sculpted matte light-grey industrial clay model of the exact product, identical silhouette, structural accuracy, crisp chamfered edges, clean panel parting seams and proportions, balanced three-point softbox studio lighting with subtle crevice ambient occlusion, seamless neutral light-grey studio sweep, natural grounded contact shadow, razor-sharp focus, no color, no texture noise, no branding, no extra parts';
  let clayTimer,clayKey='',clayReady=false;
  function scheduleClay(){
    clearTimeout(clayTimer);
    clayTimer=setTimeout(async()=>{
      if(!clayReady||!asset()?.draft?.parts?.length||flowState().stage!=='render'||!angleSphere||finalInAnotherPage||finalController)return;
      if(moldRunning){scheduleClay();return}
      const m=renderState().mold,a=angleSphere.read(),sig=geometrySignature(asset());
      if(m?.projected&&matchesAssembly(m)&&m.geometry===sig&&Math.abs(m.angles?.azimuth-a.azimuth)<.01&&Math.abs(m.angles?.elevation-a.elevation)<.01&&(m.clay||m.confirmedAt))return;
      const key=JSON.stringify([assetId,sig,a.azimuth,a.elevation,selectedAssembly(),selectedClayEngine()]);
      if(key===clayKey)return;
      clayKey=key;
      await runMold();
    },380);
  }
  let moldRunning=false;
  let finalController, finalLeaveApproved=false, finalInAnotherPage=false, finalStatusTimer;
  // Keep unsent finish edits local to this tab and this design.
  function finishDraft(field,value){
    if(!stageViewKey())return null;
    const key='wuying:finish:'+stageViewKey()+':'+field;
    try{
      if(value===undefined)return sessionStorage.getItem(key);
      sessionStorage.setItem(key,value);
    }catch{return null}
  }
  function renderState(){return doc?.assets?.[assetId]?.render||{};}
  function geometrySignature(source){
    return JSON.stringify([source.draft?.revision||0,stageBook.layersSig(source.layers)]);
  }
  function withFinalRenderLock(action) {
    if (!navigator.locks) return action(true);
    return navigator.locks.request('wuying-final-render:' + projectId + ':' + assetId,
      { ifAvailable: true }, lock => action(!!lock));
  }
  function reportFinalAttempt(attempt) {
    if (finalInAnotherPage) status($('#flowStatus'),'同一方案正在另一个页面精细渲染。');
    else if (attempt?.status === 'done') {
      const m=renderState().mold;
      const showingResult=!!picked||!!(renderState().final?.blobId&&m?.confirmedAt);
      status($('#flowStatus'),showingResult?'效果图已生成，可在画布顶部切换对比或返回编辑。':'');
    }
    else if (attempt?.status === 'interrupted') status($('#flowStatus'),'上次精细渲染已中断，精修描述已保留。');
    else if (attempt?.status === 'failed') status($('#flowStatus'),'上次精细渲染失败：'+attempt.error,true);
  }
  async function restoreFinalAttempt(fillPrompt = false) {
    if (finalController || (!renderState().finalAttempt && !finalInAnotherPage)) return;
    clearTimeout(finalStatusTimer);
    await withFinalRenderLock(async available => {
      doc = await store.read();
      let attempt = renderState().finalAttempt;
      finalInAnotherPage = !available;
      if (available && attempt?.status === 'running') {
        doc = await store.change(current => {
          const target=current.assets[assetId];
          if(target) flow.settleFinalRender(current,assetId,attempt.id,geometrySignature(target),{
            status:'interrupted',error:'渲染页面已离开。'
          });
        });
        attempt = renderState().finalAttempt;
      }
      if (attempt && finishDraft('prompt')===null && (fillPrompt || !$('#finalPrompt').value)) $('#finalPrompt').value=attempt.description;
      syncMaterialChips();
      syncRenderSteps();
      syncResults();
      reportFinalAttempt(attempt);
      if (!available) finalStatusTimer=setTimeout(checkFinalAttempt,2000);
    });
  }
  function checkFinalAttempt() {
    void restoreFinalAttempt().catch(error=>status($('#flowStatus'),error.message,true));
  }
  $('#moldConfirm').addEventListener('click',async()=>{
    const id=renderState().mold?.assetId;
    try {
      doc=await store.change(current=>{
        const source=current.assets[assetId],mold=source?.render?.mold;
        if(!mold||mold.assetId!==id||!matchesAssembly(mold)||mold.geometry!=null&&mold.geometry!==geometrySignature(source))
          throw new Error('造型或白模已更新，请重新检查。');
        mold.geometry=geometrySignature(source);
        mold.material=$('#moldMaterial').value.trim();
        mold.confirmedAt=Date.now();
      });
      syncRenderSteps();
      status($('#flowStatus'),'');
    } catch(error){status($('#flowStatus'),error.message,true);}
  });
  let moldPreviewKey='', moldPreviewUrl='', moldPreviewToken=0;
  function clearMoldPreview(){
    moldPreviewToken+=1;
    moldPreviewKey='';
    if(moldPreviewUrl){URL.revokeObjectURL(moldPreviewUrl);moldPreviewUrl='';}
    const img=$('#moldImage');
    if(img) img.removeAttribute('src');
  }
  function viewLabel(view){return flow.viewPresets?.[view]?.label||view||'当前视角';}
  function syncRenderSteps(){
    const mold=renderState().mold;
    const camera=angleSphere?.read();
    const moved=camera&&mold?.angles&&(Math.abs(camera.azimuth-mold.angles.azimuth)>.01||Math.abs(camera.elevation-mold.angles.elevation)>.01);
    const stale=moved || (!!mold&&!matchesAssembly(mold)) || mold?.geometry!=null && mold.geometry!==geometrySignature(asset());
    const needsProjection=mold&&asset()?.draft?.parts?.length&&!mold.projected;
    const runFinalBtn=$('#runFinal');
    const canRender=!!mold&&!stale&&!needsProjection&&!moldRunning&&!finalInAnotherPage;
    runFinalBtn.disabled=!canRender;
    const attempt=renderState().finalAttempt;
    const retry=$('#retryFinal');
    retry.hidden=!attempt?.request?.productCamera||!['interrupted','failed'].includes(attempt.status)||attempt.moldId!==mold?.assetId;
    retry.disabled=runFinalBtn.disabled;
    runFinalBtn.title=!mold
      ? '白模生成后即可出图'
      : stale ? '机位更新中，请稍候'
      : needsProjection ? '正在同步结构白模'
      : moldRunning ? '正在生成中，请稍候'
      : '按当前 3D 机位与原产品材质生成写实效果图';
    $('#moldConfirm').disabled=!canRender||!!mold?.confirmedAt;
    $('#moldPreview').dataset.confirmed=String(!!mold?.confirmedAt&&!stale&&!needsProjection);
    const local=asset()?.draft?.parts?.length;
    $('#clayViews').hidden=!local;
    $('#clayEngineSelect').disabled=moldRunning||!!finalController||finalInAnotherPage;
    const hasArt=asset()?.draft?.reference?.blobId||asset()?.layers?.some(l=>l.visible!==false&&(l.blobId||l.strokes?.length));
    $('#productSourceHint').textContent=hasArt?'白模仅用于确认机位。效果图使用原始产品图和修改后的造型。':'当前方案没有原图，效果图将使用二维部件轮廓和已确认的机位。';
    $('#angleAutoLabel').style.display=local?'none':'';
    const badge=$('#clayEngine');
    badge.textContent=!local?'':moldRunning?'生成中…':stale?'自动更新中':mold?.clay?.engine==='hunyuan3d'?'Hunyuan3D-2 · 真实 3D 白模':mold?.clay?.parametric?'参数曲面 · 精细白模':mold?.clay?.engine==='sculta'?'Sculta · 精细白模':mold?.clay?'基础白模':mold?'白模已保存':'自动生成';
    badge.title=mold?.clay?.engine==='sculta'?'曲面部件 '+mold.clay.rounded+' · 衔接 '+mold.clay.joins:'复杂结构或引擎不可用时保留基础体块';
    $('#frameAssembly').disabled=moldRunning||finalInAnotherPage;
    $('#runMold').disabled=moldRunning||finalInAnotherPage;
    $('#runMold').textContent=mold?'重做白模':'生成白模';
    $('#runMold').classList.toggle('primary',!mold);
    $('#moldConfirm').hidden=true;
    runFinalBtn.hidden=!mold||!!stale||!!needsProjection;
    guideText('#cameraGuide',moldRunning
      ? {title:'正在生成…',body:'请稍候，完成后自动展示在画布上。'}
      : !mold
        ? {title:'准备白模',body:'正在生成 3D 白模以预览机位。'}
        : {title:'选好机位，直接生成效果图',body:'拖动角度球或点下方机位预设，满意后一键出图。'});
    $('#moldConfirm').disabled||=finalInAnotherPage;
    $('#moldConfirm').title='请先点击「确认白模与机位」，再点「精细渲染」';
    $('#moldPreview').hidden=!mold;
    if(!mold){clearMoldPreview();return;}
    const material=$('#moldMaterial');
    if(material.dataset.mold!==mold.assetId || mold.confirmedAt){
      material.dataset.mold=mold.assetId;
      material.value=(mold.confirmedAt?null:finishDraft('material:'+mold.assetId))??mold.material??'';
    }
    material.disabled=!!mold.confirmedAt;
    const options=$('#moldOptions');
    options.hidden=!!mold.confirmedAt&&!mold.material;
    if(options.dataset.mold!==mold.assetId){
      // 沿用了上一版材质时保持展开，让用户看到描述还在、只需重新确认
      options.open=!mold.confirmedAt&&!!material.value;
      options.dataset.mold=mold.assetId;
    }
    options.querySelector('summary').textContent=mold.confirmedAt?'已确认的材质要求':'补充材质要求（可选）';
    const angles=mold.angles;
    const moldMetaText=angles&&window.WuyingAngleSphere?.formatReadout
      ? '白模 · '+window.WuyingAngleSphere.formatReadout(angles.azimuth,angles.elevation)
      : '白模 · '+viewLabel(mold.view)+(angles?' · 水平 '+Math.round(angles.azimuth)+'° 俯仰 '+Math.round(angles.elevation)+'°':'');
    $('#moldMeta').textContent=stale||needsProjection?moldMetaText+' · 请重做白模':mold.confirmedAt?'已确认机位':'';
    if(mold.projected&&!stale){
      const assembly=mold.clay?.assembly==='frame'?window.WuyingAssembly?.frame(assemblyProfiles()):null;
      const summary=renderPalette($('#finalPrompt').value.trim()||$('#studioThemeBrief').value.trim(),material.value)
        .filter((_,i)=>!assembly||assembly.some(p=>p.source===i))
        .map(item=>item.name+' '+(item.color||'未指定')+' '+item.material).join('；');
      $('#moldMeta').textContent+=' 色板：'+summary;
    }
    const moldAsset=doc.assets[mold.assetId];
    const nextKey=String(mold.assetId||'')+':'+String((!mold.projected&&moldAsset?.updatedAt)||mold.blobId||'');
    if(nextKey&&nextKey===moldPreviewKey) return;
    moldPreviewKey=nextKey;
    const token=++moldPreviewToken;
    const moldBlobPromise=mold.projected&&mold.blobId ? store.getBlob(mold.blobId) : moldAsset
      ? compose.toPng(moldAsset,store)
      : (mold.blobId?store.getBlob(mold.blobId):Promise.resolve(null));
    moldBlobPromise.then(blob=>{
      if(token!==moldPreviewToken) return;
      const img=$('#moldImage');
      if(!blob||!img||!img.isConnected){moldPreviewKey='';return;}
      const url=URL.createObjectURL(blob);
      if(moldPreviewUrl) URL.revokeObjectURL(moldPreviewUrl);
      moldPreviewUrl=url;
      img.src=url;
    }).catch(()=>{if(token===moldPreviewToken)moldPreviewKey='';});
  }
  async function runMold(){
    if(moldRunning) return;
    if(!asset()?.draft?.parts?.length&&!settings.checkpoint){status($('#flowStatus'),'请在模型设置中选择本机 ComfyUI 基础模型。',true);showModel();return;}
    if(liveEnabled) setLive(false);
    const sphere=angleSphere?.read()||{azimuth:0,elevation:0};
    const mapped=window.WuyingAngleSphere.mapToView(sphere.azimuth,sphere.elevation);
    const view=mapped.view;
    const geometry=geometrySignature(asset());
    moldRunning=true;
    syncSavedStatus();
    syncRenderSteps();
    $('#flowStatus').dataset.error='false';
    const moldTimer=startProgressTimer($('#flowStatus'),'正在生成机位预览…',asset()?.draft?.parts?.length?'本地计算':'预计 1–2 分钟');
    try{
      const requestedEngine=selectedClayEngine(),previous=renderState().mold;
      // Keep automatic camera changes on the same geometry as the first view.
      const reuse=requestedEngine==='auto'&&previous?.geometry===geometry&&matchesAssembly(previous);
      const clayEngine=reuse&&previous.clay?.engine==='sculta'?'sculta':requestedEngine;
      const moldBrief=briefDirective();
      const moldPrompt=[moldBrief,MOLD_PROMPT].filter(Boolean).join(' ');
      const job=await flow.run(store,{
        kind:'view',sourceId:assetId,views:[view],isMold:true,
        ...(asset()?.draft?.parts?.length?{resolution:'2k',studioClay:true,assembly:selectedAssembly(),clayEngine}:{}),
        viewAngles:{[view]:{azimuth:sphere.azimuth,elevation:sphere.elevation}},
        prompt:moldPrompt,fidelity:'shaded',quantity:1,strength:.9,
        provider:'comfy',
        endpoint:settings.endpoint,checkpoint:settings.checkpoint,controlnet:settings.controlnet
      },{onStatus:message=>moldTimer.update(typeof message==='string'?message:message?.message||'生成白模…')});
      const output=job?.outputs?.[0];
      if(!output?.blobId) throw new Error('白模没有产出，请检查模型连接。');
      // 重做白模只让确认状态失效，材质描述沿用（优先输入框里的草稿，其次上一版已确认的材质），不让用户重填
      const materialDraft=$('#moldMaterial').value.trim();
      await store.change(current=>{
        // 保留机位预览，最终渲染单独读取产品原稿
        flow.promoteOutput(current,job.id,output.id);
        const target=current.assets[assetId];
        if(!target||geometrySignature(target)!==geometry)return;
        const keptMaterial=$('#moldMaterial').dataset.mold===target.render?.mold?.assetId?materialDraft:(target.render?.mold?.material||'');
        target.render={...(target.render||{}),
          ...($('#frameAssembly').value==='grip'?{gripAssembly:job.settings?.clay?.assembly==='grip'}:{}),
          camera:{azimuth:sphere.azimuth,elevation:sphere.elevation},
          mold:{assetId:output.id,blobId:output.blobId,view,geometry,projected:job.settings?.projectedMold===true,clay:job.settings?.clay?{...job.settings.clay,requestedEngine}:undefined,
            angles:{azimuth:sphere.azimuth,elevation:sphere.elevation},at:Date.now(),...(keptMaterial?{material:keptMaterial}:{})},
          final:null};
      });
      doc=await store.read();
      if(asset()?.draft?.mesh3d?.blobId&&angleSphere){const a=angleSphere.read();angleSphere.set(a.azimuth,a.elevation);}
      picked=null;syncRenderSteps();syncResults();void renderCanvas();
      if(liveEnabled&&document.body.dataset.module==='render') scheduleLive();
      moldTimer.stop();
      status($('#flowStatus'),'');
    }catch(error){
      moldTimer.stop();
      status($('#flowStatus'),error.name==='AbortError'?'已取消。':error.message,true);
    }finally{
      moldTimer.stop();
      moldRunning=false;$('#runMold').disabled=false;syncRenderSteps();syncSavedStatus();
      // 若建网期间用户切换了机位，立即补一次白模更新，防止按钮长期停在禁用态
      const curA=angleSphere?.read(),mA=renderState().mold?.angles;
      if(curA&&mA&&(Math.abs(curA.azimuth-mA.azimuth)>.01||Math.abs(curA.elevation-mA.elevation)>.01)){
        clayKey='';scheduleClay();
      }
    }
  }
  function setRenderBarProgress(pct) {
    const wrap = $('#renderProgressWrap'), bar = $('#renderProgressBar');
    if (!wrap || !bar) return;
    if (!Number.isFinite(pct) || pct <= 0) {
      wrap.hidden = true;
      bar.style.width = '0%';
      return;
    }
    wrap.hidden = false;
    bar.style.width = Math.max(6, Math.min(100, Math.round(pct))) + '%';
  }
  function parseStatusStepPct(msg) {
    const m = typeof msg === 'string' && msg.match(/(\d+)\s*\/\s*(\d+)/);
    if (!m) return null;
    const step = Number(m[1]), total = Number(m[2]);
    return total > 0 ? (step / total) * 100 : null;
  }
  function renderPalette(description,material){
    return window.WuyingBlockRender.partPalette(asset(),[description,material,flowBrief().text].filter(Boolean).join('；'));
  }
  function finalRequest(mold, description, resolvedApiProfileId = '') {
    const brief=flowBrief();
    const directionText=[brief.category,brief.text].filter(Boolean).join('；');
    const freezeText = window.WuyingBlockRender?.lockedMaterialDirective ? window.WuyingBlockRender.lockedMaterialDirective(asset(), { lang: 'en' }) : '';
    const camera=window.WuyingWorkspaceRender.cameraAnglePrompt(mold.angles,{lang:'en'});
    const changes=window.WuyingProductInput.describe(asset(),mold.angles);
    const grip=mold.clay?.assembly==='grip';
    const orientation=window.WuyingProductInput.cameraDirective(asset(),mold.angles);
    const fitted=grip||window.WuyingProductInput.usesProductGeometry(asset());
    const qualityGuard='Photograph this product design from the requested camera. Keep its identity, edited proportions, original colors unless explicitly changed, component relationships, open gaps and fine details. Render realistic materials under studio softboxes with contact shadows, a neutral seamless background and clean unmarked surfaces, free of lettering, numbers and logos unless present on the original.';
    const finishes=mold.projected?renderPalette(description,mold.material):[];
    const bindings=finishes.filter(item=>item.material||item.color&&item.color!==asset().draft.parts.find(p=>p.id===item.id)?.sampledColor).map(item=>[item.name,item.color,item.material].filter(Boolean).join(' '));
    // The same design keeps its noise field across finish and camera changes.
    let finishSeed=2166136261;
    for(const ch of JSON.stringify([projectId,assetId])){
      finishSeed=Math.imul(finishSeed^ch.charCodeAt(0),16777619)>>>0;
    }
    const prompt=[orientation,fitted?'':camera,changes,bindings.length?'Part finishes: '+bindings.join('; '):'',description,mold.material,freezeText,directionText?'product direction: '+directionText:'',qualityGuard].filter(Boolean)
      .join('. ');
    // 产品精细渲染优先统一走图像 API（apilio）；未配置任何图像 API 时才回退本机 ComfyUI。
    const apiProfileId=resolvedApiProfileId||(settings.provider==='imageapi'?settings.apiProfileId:'');
    const useApi=!!apiProfileId;
    return {
      kind:'render',sourceId:assetId,prompt,fidelity:'realistic',quantity:1,strength:.55,finalRender:true,
      productCamera:{azimuth:mold.angles.azimuth,elevation:mold.angles.elevation},
      productRevision:asset().draft?.revision, resolution:'1k',
      ...(mold.projected&&!useApi?{seed:finishSeed}:{}),
      finishes,
      ...(useApi
          ? { delivery:'apilio', apiProfileId }
          : { provider:'comfy', endpoint:settings.endpoint, checkpoint:settings.checkpoint, controlnet:settings.controlnet })
    };
  }
  async function submitFinalRender(attempt, signal) {
    const {id,request,rerunOf}=attempt;
    const channel=request.delivery==='apilio'?'正在准备云端精细渲染…':'正在运行本机高清精细渲染…';
    const timer=startProgressTimer($('#flowStatus'),channel,'预计 30–90 秒');
    setRenderBarProgress(10);
    let problem;
    try {
      doc=await store.change(current=>{
        const target=current.assets[assetId];
        if(target?.render?.mold?.assetId!==attempt.moldId||geometrySignature(target)!==attempt.geometry)
          throw new Error('造型或白模已更新，请重新确认。');
        target.render.finalAttempt=attempt;
      });
      signal.throwIfAborted();
      timer.update('正在合成产品原图与造型修改…');
      setRenderBarProgress(28);
      await flow.run(store,{...request,rerunOf},{jobId:id,signal,onStatus:message=>{
        const text = typeof message==='string'?message:message?.message||'精细渲染中…';
        timer.update(text);
        const stepPct = parseStatusStepPct(text);
        if (stepPct != null) setRenderBarProgress(42 + stepPct * 0.54);
      }});
    } catch(error) {
      problem={status:signal.aborted?'interrupted':'failed',error:signal.aborted?'渲染已中断。':error.message};
      if (renderState().finalAttempt?.id!==id) throw error;
    } finally {
      timer.stop();
      setRenderBarProgress(0);
    }
    doc=await store.change(current=>{
        const target=current.assets[assetId];
        if(target) flow.settleFinalRender(current,assetId,id,geometrySignature(target),problem);
    });
    // 成功后直接把精修成图放到主画布；失败或中断仍回到白模
    const finalOutput=!problem?doc?.jobs?.[id]?.outputs?.find(out=>out.blobId&&!out.removedFromResults):null;
    picked=finalOutput?{jobId:id,outputId:finalOutput.id}:null;
    if(finalOutput) showInput=false;
    syncResults();
    void renderCanvas();
    reportFinalAttempt(renderState().finalAttempt);
    if(finalOutput?.nearBlank) status($('#flowStatus'),'本次成图接近空白。请检查产品原图，补充部件配色或更换模型后点「精细渲染」。',true);
  }
  async function runFinal(retry = false) {
    if(moldRunning || finalController) return;
    const controller=new AbortController();
    finalController=controller;
    moldRunning=true;
    syncRenderSteps();
    syncSavedStatus();
    try {
      await withFinalRenderLock(async available => {
        finalInAnotherPage=!available;
        if (!available) {
          reportFinalAttempt();
          finalStatusTimer=setTimeout(checkFinalAttempt,2000);
          return;
        }
        doc=await store.read();
        let {mold,finalAttempt:previous}=renderState();
        const selectedCamera=angleSphere?.read();
        if(!mold||!mold.angles||mold.geometry!==geometrySignature(asset())||
          selectedCamera&&(Math.abs(selectedCamera.azimuth-mold.angles.azimuth)>.01||Math.abs(selectedCamera.elevation-mold.angles.elevation)>.01))
          throw new Error('机位白模尚未就绪，请稍候再试。');
        if(asset().draft?.parts?.length&&!mold.projected)
          throw new Error('请先在高级选项中重做白模以启用部件结构锁定。');
        if(!mold.confirmedAt){
          const mat=$('#moldMaterial')?.value?.trim()||'';
          await store.change(current=>{
            const m=current.assets[assetId]?.render?.mold;
            if(m){m.confirmedAt=Date.now();m.material=mat;}
          });
          doc=await store.read();
          mold=renderState().mold;
        }
        if(retry&&(!previous?.request?.productCamera||!['interrupted','failed'].includes(previous.status)
          ||previous.moldId!==mold.assetId||previous.geometry!==mold.geometry))
          throw new Error('白模或造型已变化，请确认后重新提交。');
        let resolvedApiProfileId='';
        if(!retry){
          if(window.WuyingPlatformApi?.getApilioProfile){
            const prof=await window.WuyingPlatformApi.getApilioProfile(settings.apiProfileId,{signal:controller.signal}).catch(()=>null);
            if(prof?.id) resolvedApiProfileId=prof.id;
          }
          if(!resolvedApiProfileId&&settings.provider==='imageapi'&&settings.apiProfileId){
            resolvedApiProfileId=settings.apiProfileId;
          }
          if(!resolvedApiProfileId&&!settings.checkpoint){
            showModel();
            throw new Error('请先在设置中配置图像 API（产品精细渲染默认走 API），或选择本机模型。');
          }
        }
        if(liveEnabled) setLive(false);
        const description=retry?previous.description:$('#finalPrompt').value.trim()||$('#studioThemeBrief').value.trim();
        const rerunOf=retry?(doc.jobs[previous.id]?.inputBlobId?previous.id:previous.rerunOf):undefined;
        if(retry) $('#finalPrompt').value=description;
        await submitFinalRender({
          id:crypto.randomUUID(),status:'running',description,moldId:mold.assetId,geometry:mold.geometry,
          request:retry?previous.request:finalRequest(mold,description,resolvedApiProfileId),...(rerunOf?{rerunOf}:{})
        },controller.signal);
      });
    } catch(error) {
      status($('#flowStatus'),error.message,true);
    } finally {
      finalController=null;
      moldRunning=false;
      syncRenderSteps();
      syncSavedStatus();
    }
  }
  $('#runMold')?.addEventListener('click',()=>void runMold());
  $('#runFinal')?.addEventListener('click',()=>void runFinal());
  $('#retryFinal')?.addEventListener('click',()=>void runFinal(true));
  function syncMaterialChips(){
    const text=$('#finalPrompt').value;
    for(const chip of document.querySelectorAll('#renderMaterialChips [data-cmf]')){
      chip.setAttribute('aria-pressed',String(text.includes(chip.dataset.cmf)));
    }
  }
  $('#renderMaterialChips')?.addEventListener('click',event=>{
    const chip=event.target.closest('[data-cmf]');
    if(!chip) return;
    const phrase=chip.dataset.cmf;
    const box=$('#finalPrompt');
    const cur=box.value.trim();
    if(cur.includes(phrase)){
      box.value=cur.replace(phrase,'').replace(/^[，,；;\s]+|[，,；;\s]+$/g,'').replace(/[，,；;\s]{2,}/g,'，');
      chip.setAttribute('aria-pressed','false');
    }else{
      box.value=cur?(cur+'，'+phrase):phrase;
      chip.setAttribute('aria-pressed','true');
    }
    box.dispatchEvent(new Event('input',{bubbles:true}));
  });
  function liveHasContent(current) {
    return current?.layers?.some(layer=>layer.visible!==false&&(layer.opacity??1)>0&&(layer.blobId||layer.strokes?.length));
  }
  function scheduleLive(pendingStroke) {
    const current=asset();
    if(!liveEnabled||livePaused||hdBusy||running||lineartBusy||pickedOutput()||!current)return;
    stopPendingCandidates();
    const snapshot=window.WuyingWorkspaceRender.liveSnapshot(current,pendingStroke);
    if(liveHasContent(snapshot))live.schedule(snapshot);
    else live.cancel();
  }
  function setLivePaused(paused) {
    if(hdBusy)return;
    livePaused=paused;
    $('#studioLivePause').setAttribute('aria-pressed',String(paused));
    $('#studioLivePause').textContent=paused?'继续':'暂停';
    if(paused){
      live.cancel();
      stopPendingCandidates();
      clearSamplingFrame();
      showLive({status:'paused'});
    }else{
      showLive({status:'waiting'});
      scheduleLive();
    }
  }
  // SD 按选中帧细化，保留原图的提示词和种子。
  // Qwen 走本通道 1024 原生分辨率（输出跟随草图长宽比）。
  function enhanceLive() {
    if(hdBusy||!liveBlob||gesture||saving||!liveEnabled)return;
    const current=asset();
    if(!current||!liveHasContent(current))return;
    const controller=new AbortController();
    const hdInput=liveInputSignature(current);
    hdBusy=controller;
    live.cancel();
    cancelCandidates();
    showLive({status:'hd'});
    (async()=>{
      const model=flow.resolveLiveModelPrefs?await flow.resolveLiveModelPrefs(flow.modelPrefs(),controller.signal):flow.modelPrefs();
      const qwen=qwenCheckpoint.test(model.checkpoint||'');
      const selected=liveBlob;
      const recipe=frameRecipes.get(selected);
      if(recipe && (recipe.endpoint!==model.endpoint || recipe.checkpoint!==model.checkpoint))throw new Error('模型已切换，请先生成新的实时预览。');
      if(recipe?.signature && liveViewIndex===0 && recipe.signature!==liveInputSignature(current)){
        throw new Error('草图或描述已改变，请先等待最新预览。');
      }
      const refine=async()=>{
        if(recipe?.sketch){
          const frame=window.WuyingWorkspaceRender.modelFrameFor(current);
          const {blob}=await window.WuyingComfy.renderLive({
            endpoint:model.endpoint,checkpoint:recipe.checkpoint,prompt:recipe.prompt,negative:recipe.negative,
            seed:recipe.seed,sourceImage:selected,input:'image',quality:'final',refinePreview:true,
            latentWidth:frame.width,latentHeight:frame.height,denoiseOverride:.21,
            slot:'live-hd-'+assetId.slice(0,36),signal:controller.signal,onProgress:setLiveStepProgress
          });
          frameRecipes.set(blob,{...recipe,hd:true});
          return blob;
        }
        const exploreSel=exploreOption();
        let source=null;
        const imgLayers=visibleImageLayersOf(current);
        if(exploreSel&&contourGuideEnabled&&imgLayers.length){
          const guide=await syncContourGuide(current);
          controller.signal.throwIfAborted();
          if(guide?.previewBlob) source=await composeContourWithInk(current,guide.previewBlob);
        }
        if(!source) source=await compose.toPng(current,store);
        controller.signal.throwIfAborted();
        const inlineHdPrompt=String($('#studioLivePrompt')?.value||$('#studioPrompt').value||'').trim();
        const prompt=exploreSel?[translateDesignHint([inlineHdPrompt,asset()?.theme?.text].filter(Boolean).join('，')),briefDirective()].filter(Boolean).join(' '):[
          inlineHdPrompt||'Industrial design concept preview.',
          window.WuyingWorkspaceRender.themeDirective(asset()?.theme)
        ].filter(Boolean).join(' ');
        const renderApi=window.WuyingWorkspaceRender;
        const { category, text } = flowBrief();
        const qwenBrief=[category,text].filter(Boolean).join(' · ');
        const qwenTheme=[String(asset()?.theme?.text||'').trim(),inlineHdPrompt].filter(Boolean).join('，');
        const rationalized=exploreSel&&qwen
          ? await renderApi.rationalizeSource(current,{brief:qwenBrief,theme:qwenTheme,tier:exploreSel.tier,target:qwen?'qwen':'sd',signal:controller.signal})
          : null;
        const hdHasImage = imgLayers.length > 0 && !(exploreSel && contourGuideEnabled);
        const hdHasInk = (current.layers || []).some(l => l.visible !== false && (l.opacity ?? 1) > 0 && l.kind === 'ink' && l.strokes?.length > 0);
        const qwenPrompt=exploreSel
          ? renderApi.buildQwenLivePrompt({ tier:exploreSel.tier, style:exploreSel.style, tendency:exploreSel.tendency, brief:qwenBrief, theme:qwenTheme, rationalizeSummary:rationalized?.summaryZh||'', hasImage:hdHasImage, hasInk:hdHasInk })
          : [prompt, renderApi.qwenDirective].filter(Boolean).join(' ');
        const qwenSource=rationalized?.blob || (qwen&&exploreSel&&!hdHasImage ? await renderApi.prepareQwenSketch(source,exploreSel.tier,controller.signal) : source);
        const hdProgress=(step,total)=>setLiveStepProgress(step,total);
        return qwen
          ? (await window.WuyingComfy.renderQwen({
              endpoint:model.endpoint,checkpoint:model.checkpoint,prompt:qwenPrompt,sourceImage:qwenSource,seed:liveSeed,
              resolution:1024,steps:12,slot:'qwen-live-hd-'+assetId.slice(0,36),signal:controller.signal,cancelPending:true,onProgress:hdProgress
            })).blob
          : await window.WuyingWorkspaceRender.generate({
            kind:'render',provider:'comfy',source,signal:controller.signal,endpoint:model.endpoint,checkpoint:model.checkpoint,
            controlnet:model.controlnet,strength:Number($('#studioLiveStrength').value)/100,seed:liveSeed,slot:'live-hd-'+assetId.slice(0,36),
            liveTier,size:{width:current.width,height:current.height},onProgress:hdProgress,
            hasImage:hdHasImage,hasInk:hdHasInk,...(exploreSel?{explore:exploreSel}:{}),
            prompt
          });
      };
      const blob=await refine();
      if(hdBusy!==controller)return;
      pushLiveFrame(blob);
      $('#studioLiveTime').textContent='';
      const bitmap=await createImageBitmap(blob);
      $('#studioLiveSize').textContent='高清 '+bitmap.width+'×'+bitmap.height;
      bitmap.close();
      showLive({status:'done'});
      status($('#studioRunStatus'),'高清帧已生成，可直接采用为图层。');
    })().catch(error=>{
      if(hdBusy!==controller)return;
      showLive({status:'failed',error});
      if(!controller.signal.aborted)status($('#studioRunStatus'),'高清增强失败：'+error.message,true);
    }).finally(()=>{
      if(hdBusy===controller){hdBusy=null;syncLiveLayout();if(hdInput!==liveInputSignature(asset()))scheduleLive();}
    });
  }
  function setLive(enabled) {
    liveEnabled=enabled;
    live.cancel();
    cancelCandidates();
    clearSamplingFrame();
    hdBusy?.abort();
    hdBusy=null;
    livePaused=false;
    $('#studioLivePause').setAttribute('aria-pressed','false');
    $('#studioLivePause').textContent='暂停';
    $('#studioLive').setAttribute('aria-pressed',String(enabled));
    $('#studioLive').textContent=enabled?'实时造型探索：开':'实时造型探索';
    if(enabled&&liveSeed===null)liveSeed=newSeed();
    if(!enabled)clearLiveFrames();
    live.resetSignature?.();
    showLive({status:'idle'});
    syncResults();
    syncOperation();
    if(enabled){
      void syncContourGuide();
      scheduleLive();
    }
  }
  // 实时面板内直接切换基础模型，不必打开全局设置；切换后立刻重渲。
  let liveModelsFetched=false;
  function syncLiveModelSelect() {
    const field=$('#studioLiveModelField'), select=$('#studioLiveModel');
    const names=[...new Set([...(settings.checkpoints||[]),settings.checkpoint]
      .filter(name=>typeof name==='string'&&name))];
    select.replaceChildren(...names.map(name=>new Option(
      qwenCheckpoint.test(name)?name+'（高质量 · 慢速实时）'
        :flux2KleinCheckpoint.test(name)?name+(/9b/i.test(name)?'（实时精渲推荐 · 9B 4步）':'（实时推荐 · 4步快显）'):name,name)));
    const current=flow.modelPrefs().checkpoint;
    if(names.includes(current))select.value=current;
    syncLiveChannel();
    field.hidden=!names.length;
    // 冷启动只有当前模型时，向本机 ComfyUI 拉一次模型列表，让面板能直接换模型。
    if(!liveModelsFetched&&(!settings.provider||settings.provider==='comfy')&&settings.endpoint&&names.length<2){
      liveModelsFetched=true;
      flow.checkModel(settings.endpoint).then(found=>{
        settings.checkpoints=found.checkpoints;
        settings.controlnets=found.controlnets;
        syncLiveModelSelect();
      }).catch(()=>{});
    }
  }
  function changeLayers(update, blobs = [], track = true) {
    saving += 1;
    saved('正在保存', 'saving');
    const operation = pending.then(async () => {
      let before, after, wrote = false;
      doc = await store.change(document => {
        const current = document.assets[assetId];
        if (!current) throw new Error('这张图已经从设计工作台移除。');
        current.layers ||= [];
        before = track ? clone(current.layers) : null;
        if (update(current.layers,current) === false) return;
        after = track ? clone(current.layers) : null;
        // P0 过期标记：草图阶段改动画面后，与进入微调时冻结的图层摘要比对，
        // 不一致就把微调/三视图/渲染标过期；改回快照状态则自动清除。
        if ((current.flow?.stage||'sketch')==='sketch'&&current.flow?.stages?.sketch?.snapshot){
          const flowNext={...current.flow,stages:{...current.flow.stages}};
          const changed=!stageBook.sigMatches(current.layers,flowNext.stages.sketch.snapshot.layersSig);
          stageBook.markStale(flowNext,'sketch',changed);
          current.flow=flowNext;
        }
        current.updatedAt = Date.now();
        wrote = true;
      }, blobs);
      if (track && wrote) {
        undo.push({before,after});
        if (undo.length > maxHistory) undo.shift();
        redo.length = 0;
      }
      return wrote;
    });
    pending = operation.catch(() => {});
    return operation.catch(error => {
      saved('未能保存', 'error');
      status($('#studioRunStatus'),error.message,true);
      return null;
    }).then(wrote => {
      saving -= 1;
      if (wrote !== null) syncSavedStatus();
      refresh();
      if(wrote){ syncFlowRail(); scheduleLive(); }
      return wrote === true;
    });
  }

  function editLayer(id, update) {
    return changeLayers(all => {
      const layer = all.find(item => item.id === id);
      if (!layer) return false;
      update(layer);
    });
  }

  function inkLayer(id, name) {
    return {id,name,kind:'ink',visible:true,opacity:1,strokes:[]};
  }

  function addInk() {
    const id = crypto.randomUUID();
    activeLayerId = id;
    return changeLayers(all => all.push(inkLayer(id, uniqueLayerName(all, '手绘 ' + (all.filter(layer => layer.kind === 'ink').length + 1)))));
  }

  function uniqueLayerName(all, baseName) {
    const clean = (typeof baseName === 'string' ? baseName.trim() : '') || '图片图层';
    const taken = new Set(all.map(layer => layer.name));
    if (!taken.has(clean)) return clean;
    let n = 2;
    while (taken.has(clean + ' (' + n + ')')) n++;
    return clean + ' (' + n + ')';
  }

  function addImage(blobId, name, blobs = [], transparent = false) {
    const id = crypto.randomUUID();
    activeLayerId = id;
    return changeLayers(all=>{
      if(transparent) for(const layer of all) layer.visible=false;
      const finalName = uniqueLayerName(all, name);
      all.push({id,name:finalName,kind:'image',blobId,visible:true,opacity:1,...(transparent?{transparent:true}:{})});
    },blobs);
  }

  // 描回画布：把选中的实时帧作为半透明底图压到最底层，设计师在上面描下一稿。
  // 底图不可画，所以顺手保证最上面有一层手绘，笔不会落到参考图上。
  function addUnderlay(blobId, name, blobs = []) {
    return changeLayers(all => {
      all.unshift({ id: blobId, name, kind: 'image', blobId, visible: true, opacity: .35, underlay: true });
      const ink = [...all].reverse().find(layer => layer.kind === 'ink' && layer.visible !== false);
      if (ink) activeLayerId = ink.id;
      else {
        const id = crypto.randomUUID();
        activeLayerId = id;
        all.push(inkLayer(id, '手绘 ' + (all.filter(layer => layer.kind === 'ink').length + 1)));
      }
    }, blobs);
  }

  function moveLayer(delta) {
    const id = activeLayerId;
    return changeLayers(all => {
      const index = all.findIndex(layer => layer.id === id), next = index + delta;
      if (index < 0 || next < 0 || next >= all.length) return false;
      [all[index],all[next]] = [all[next],all[index]];
    });
  }

  async function stepHistory(from, to, wanted, expected) {
    const item = from.at(-1);
    if (!item || saving) return;
    let conflicts = false;
    const wrote = await changeLayers(all => {
      if (JSON.stringify(all) !== JSON.stringify(item[expected])) {
        conflicts = true;
        return false;
      }
      all.splice(0,all.length,...clone(item[wanted]));
    },[],false);
    if (conflicts) {
      undo.length = redo.length = 0;
      saved('已刷新','saved');
      status($('#studioRunStatus'),'图层在另一处更新了。已刷新当前内容。');
    } else if (wrote) {
      from.pop();
      to.push(item);
    }
    syncLayers();
  }

  function chooseTool(next) {
    tool = next;
    stage.dataset.tool = next;
    for (const button of document.querySelectorAll('[data-tool]')) {
      if (button.tagName === 'BUTTON') button.setAttribute('aria-pressed',String(button.dataset.tool === next));
    }
    $('#strokeSettings').hidden = isAreaTool();
    // 画笔与橡皮各有独立尺寸入口：切到哪个工具就高亮哪个，数值互不覆盖
    $('#studioSizeField')?.classList.toggle('is-active', next === 'brush');
    $('#studioEraseField')?.classList.toggle('is-active', next === 'erase');
    syncOperation();
  }

  function pointAt(event) {
    const bounds = overlay.getBoundingClientRect();
    const unit = n => Math.max(0,Math.min(1,n));
    const pt = {
      x: unit((event.clientX - bounds.left) / Math.max(1, bounds.width)),
      y: unit((event.clientY - bounds.top) / Math.max(1, bounds.height))
    };
    if (event.pointerType === 'pen' && Number.isFinite(event.pressure) && event.pressure > 0) {
      pt.p = Math.max(0.1, Math.min(1, event.pressure));
    }
    return pt;
  }

  function strokeMove(event) {
    const batch = gesture?.pointer === event.pointerId && event.getCoalescedEvents?.();
    const samples = batch?.length ? batch : [event];
    hoverPoint = pointAt(samples[samples.length - 1]);
    if (!gesture || gesture.pointer !== event.pointerId) {
      scheduleOverlayDraw();
      return;
    }
    for (const sample of samples) {
      const p = pointAt(sample);
      if (gesture.mode === 'area' && tool === 'rect') {
        const first = gesture.start;
        gesture.points = [first,{x:p.x,y:first.y},p,{x:first.x,y:p.y}];
      } else if (gesture.mode === 'ink' && sample.shiftKey && gesture.startPoint) {
        // 按住 Shift 绘制精准直线，便于工业设计草图勾勒直边与透视线
        gesture.stroke.points = [gesture.startPoint, p];
      } else {
        const points = gesture.mode === 'area' ? gesture.points : gesture.stroke.points;
        const last = points.at(-1);
        const alpha = gesture.mode === 'ink' && compose?.adaptiveStrokeAlpha
          ? compose.adaptiveStrokeAlpha(last, p, 0.62)
          : 0.64;
        const smoothed = gesture.mode === 'ink' && compose?.smoothStrokePoint
          ? compose.smoothStrokePoint(last, p, alpha)
          : p;
        const distance = Math.hypot(last.x - smoothed.x, last.y - smoothed.y);
        const limit = gesture.mode === 'area' ? 1200 : 12000;
        if (points.length < limit && distance > .0009) points.push(smoothed);
      }
    }
    scheduleOverlayDraw();
    // 边画边渲染：节流到 260ms 且要求产生明显笔程位移，避免半笔微抖动塞满渲染队列造成高延迟与帧跳变。
    const latestPt = gesture.stroke?.points?.at(-1) || null;
    const movedEnough = !liveMovePoint || !latestPt || Math.hypot(latestPt.x - liveMovePoint.x, latestPt.y - liveMovePoint.y) >= 0.018;
    if (gesture.mode === 'ink' && liveEnabled && movedEnough && performance.now() - liveMoveAt > 260) {
      liveMoveAt = performance.now();
      liveMovePoint = latestPt ? { x: latestPt.x, y: latestPt.y } : null;
      lastDrawnStroke = gesture.stroke;
      scheduleLive(gesture);
    }
  }

  function beginPointer(event) {
    if(document.body.dataset.module==='render'&&!isAreaTool()) return;
    if (event.button !== 0 || pickedOutput() || !asset() || gesture) return;
    event.preventDefault();
    overlay.focus({preventScroll:true});
    // 一落笔，上一轮的三候选就作废：它们对应的是旧线条，留着只会误导。
    cancelCandidates();
    const point = pointAt(event);
    hoverPoint = point;
    liveMovePoint = null;
    liveMoveAt = 0;
    if (isAreaTool()) {
      gesture = {mode:'area',pointer:event.pointerId,start:point,points:[point]};
    } else {
      const layer = activeLayer();
      if (tool === 'erase' && (layer?.kind !== 'ink' || layer.visible === false)) {
        status($('#studioRunStatus'),'请选择可见的手绘图层再使用橡皮。',true);
        return;
      }
      gesture = {
        mode:'ink',pointer:event.pointerId,layerId:layer?.id,startPoint:point,
        // 画笔与橡皮各用各的尺寸，切工具不会把数值带过去
        stroke:{points:[point],color:$('#studioColor').value,
          size:Number(tool === 'erase' ? $('#studioEraseSize').value : $('#studioSize').value),
          erase:tool === 'erase'}
      };
    }
    overlay.setPointerCapture(event.pointerId);
    drawOverlay();
  }

  function endPointer(event, cancelled) {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    if (overlayRaf) { cancelAnimationFrame(overlayRaf); overlayRaf = 0; }
    if (!cancelled && gesture.mode === 'ink') {
      const points = gesture.stroke.points;
      const end = pointAt(event), last = points.at(-1);
      if (!end.p && last?.p) end.p = last.p;
      if (event.shiftKey && gesture.startPoint) gesture.stroke.points = [gesture.startPoint, end];
      else if (points.length >= 12000 || (last && Math.hypot(last.x-end.x,last.y-end.y)<.0001)) points[points.length-1] = end;
      else points.push(end);
    } else if (!cancelled) strokeMove(event);
    const finished = gesture;
    gesture = null;
    liveMovePoint = null;
    if (!cancelled && finished.mode === 'area') {
      selection = regions.enough(finished.points) ? finished.points : [];
      if (selection.length && !['scene','studio'].includes($('#studioKind').value)) $('#studioKind').value = 'modify';
      syncOperation();
    } else if (!cancelled) {
      lastDrawnStroke = finished.stroke;
      const newId = crypto.randomUUID();
      void changeLayers(all => {
        let layer = all.find(item => item.id === finished.layerId);
        if (layer?.kind !== 'ink' || layer.visible === false) {
          if (finished.stroke.erase) return false;
          const offset = all.findIndex(item => item.id === finished.layerId);
          layer = inkLayer(newId,'手绘 ' + (all.filter(item => item.kind === 'ink').length + 1));
          all.splice(offset < 0 ? all.length : offset + 1,0,layer);
          activeLayerId = newId;
        }
        layer.strokes ||= [];
        layer.strokes.push(finished.stroke);
      });
    }
    drawOverlay();
  }

  function clearSelection() {
    selection = [];
    syncOperation();
    drawOverlay();
  }

  function exitPreview() {
    picked = undefined;
    showInput = false;
    syncResults();
    void renderCanvas();
  }

  function options(select, values, preferred, allowEmpty = false) {
    select.replaceChildren();
    const names = [...new Set(values.filter(name => typeof name === 'string' && name))];
    if (allowEmpty || !names.length) select.append(new Option(allowEmpty ? '无' : '选择基础模型',''));
    for (const name of names) select.append(new Option(name,name));
    if (names.includes(preferred)) select.value = preferred;
  }

  const customApi = () => $('#studioProvider').value === 'imageapi';
  let profileRequest, profiles=[];
  function syncProvider() {
    $('#studioImageApiFields').hidden = !customApi();
    $('#studioComfyFields').hidden = customApi();
    $('#studioSaveModel').disabled=customApi()&&(!!profileRequest||!$('#studioImageApi').value);
  }
  async function loadProfiles(){
    profileRequest?.abort();
    if(!customApi()){
      profileRequest=undefined;syncProvider();return;
    }
    const controller=new AbortController();
    profileRequest=controller;
    const select=$('#studioImageApi');
    select.replaceChildren(new Option('正在读取接口',''));
    syncProvider();
    try{
      profiles=await window.WuyingPlatformApi.fillSelect(select,settings.apiProfileId,{signal:controller.signal});
      status($('#studioConnectionStatus'),select.value?'请选择要用的图片接口。':'在设置添加支持图片编辑的接口。');
    }catch(error){
      if(!controller.signal.aborted) status($('#studioConnectionStatus'),error.message,true);
    }finally{
      if(profileRequest===controller){profileRequest=undefined;syncProvider();}
    }
  }

  function fillModelDialog() {
    $('#studioProvider').value=settings.provider==='imageapi'?'imageapi':'comfy';
    syncProvider();
    status($('#studioConnectionStatus'),'');
    $('#studioEndpoint').value = settings.endpoint || defaultEndpoint;
    options($('#studioCheckpoint'),settings.checkpoints || [settings.checkpoint],settings.checkpoint);
    options($('#studioControlnet'),settings.controlnets || [settings.controlnet],settings.controlnet,true);
  }

  function showModel() {
    fillModelDialog();
    $('#studioConnection').showModal();
    void loadProfiles();
  }

  async function saveModel() {
    if(customApi()){
      const selected=profiles.find(profile=>profile.id===$('#studioImageApi').value&&profile.ready&&profile.edit);
      if(!selected)return;
      settings={...settings,provider:'imageapi',apiProfileId:selected.id,apiProfileName:selected.name};
      flow.saveModel(settings);
      $('#studioConnection').close();
      status($('#studioRunStatus'),'已切换到 '+selected.name+'。');
      return;
    }
    const endpoint = $('#studioEndpoint').value.trim();
    if (!$('#studioEndpoint').checkValidity() || !endpoint) {
      $('#studioEndpoint').reportValidity();
      return;
    }
    const checkpoint = $('#studioCheckpoint').value;
    if (!checkpoint) {
      status($('#studioConnectionStatus'),'读取模型后选择一个基础模型。',true);
      return;
    }
    settings = {...settings,provider:'comfy',endpoint,checkpoint,controlnet:$('#studioControlnet').value};
    try {
      await flow.saveModel(settings);
      $('#studioConnection').close();
      status($('#studioRunStatus'),'模型设置已保存。');
      syncLiveModelSelect();
      if(liveEnabled)scheduleLive();
    } catch (error) {
      status($('#studioConnectionStatus'),error.message,true);
    }
  }

  async function checkModel(event) {
    event.preventDefault();
    connecting?.abort();
    const controller = new AbortController();
    connecting = controller;
    const endpoint = $('#studioEndpoint').value.trim();
    $('#studioConnect').disabled = true;
    status($('#studioConnectionStatus'),'正在读取本机模型…');
    try {
      const found = await flow.checkModel(endpoint,{signal:controller.signal});
      if (connecting !== controller) return;
      settings.checkpoints = found.checkpoints;
      settings.controlnets = found.controlnets;
      options($('#studioCheckpoint'),found.checkpoints,flow.preferredCheckpoint(found.checkpoints,settings.checkpoint,endpoint));
      options($('#studioControlnet'),found.controlnets,settings.controlnet,true);
      status($('#studioConnectionStatus'),found.checkpoints.length ? '已连接，选择要使用的模型。' : '服务在线，未发现基础模型。',!found.checkpoints.length);
    } catch (error) {
      if (connecting === controller) status($('#studioConnectionStatus'),error.message,true);
    } finally {
      if (connecting === controller) { connecting = undefined; $('#studioConnect').disabled = false; }
    }
  }

  // 两种来源：当前图层合成（表单），或某一批保存的输入快照（rerunOf）。
  function formRequest() {
    const kind = $('#studioKind').value;
    const prompt = $('#studioPrompt').value.trim();
    const shape=kind==='form'?formControl.read():undefined;
    const colors=kind==='color'?palette.read():undefined;
    const views=kind==='view'?angles.read():undefined;
    const directions=kind==='explore'?readDirections():undefined;
    const shots=kind==='studio'?readShots():undefined;
    if(shots&&!shots.length) throw new Error('请至少选择一种呈现镜头：棚拍主图或材质特写。');
    if(directions&&directions.length<2) throw new Error('方案发散至少选择两个设计方向。');
    if(!flow.isImageTool(kind)&&!prompt&&!flow.sketchKinds.includes(kind)&&kind!=='outpaint'&&kind!=='studio'&&!(shape?.x||shape?.y||colors?.length||views?.length)){
      if(shape) formControl.focus();
      if(colors) palette.focus();
      if(views) throw Object.assign(new Error('请选择视角，或描述想要的角度。'),{field:'#studioPrompt'});
      throw Object.assign(new Error(shape?'请选择造型方向，或补充想要的变化。':colors?'请添加目标色，或补充想要的配色。':'请描述想要的修改。'),
        {field:shape||colors?undefined:'#studioPrompt'});
    }
    const strengthValue = Number($('#studioStrength').value) / 100;
    // 单视角 + 角度球：把球上的精确方位/俯仰随请求下发，视角生成按它投影造型结构
    const sphereAngles = kind==='view'&&views?.length===1&&angleSphere
      ? window.WuyingAngleSphere.mapToView(angleSphere.read().azimuth,angleSphere.read().elevation) : null;
    const request = {
      orthographic:kind==='view'&&flowState().stage==='ortho'&&views?.every(v=>['front','left','top'].includes(v)),
      kind,sourceId:assetId,prompt:kind==='instant'?'':kind==='view'&&views?.length===1&&angleSphere&&views[0]===window.WuyingAngleSphere.mapToView(angleSphere.read().azimuth,angleSphere.read().elevation).view?[prompt,angleDirective()].filter(Boolean).join(' '):prompt,fidelity:$('#studioFidelity').value,form:shape,palette:colors,views,directions,shots,material:kind==='studio'?$('#studioMaterial').value:undefined,
      ...(sphereAngles?{viewAngles:{[views[0]]:{azimuth:sphereAngles.azimuth,elevation:sphereAngles.elevation}}}:{}),
      outpaint:kind==='outpaint'?{direction:$('#studioExpandDirection').value,percent:Number($('#studioExpandPercent').value)}:undefined,
      stageStyle:$('#studioRenderStyle').value,style:$('#studioRenderStyle').value,
      references:flow.sketchKinds.includes(kind)&&$('#studioReference').value
        ? [{id:$('#studioReference').value,role:$('#studioReferenceRole').value}] : undefined,
      selection:(kind === 'modify' || kind === 'scene' || kind === 'studio') && selectionValid() ? clone(selection) : undefined,
      provider:settings.provider,apiProfileId:settings.apiProfileId,
      endpoint:settings.endpoint,checkpoint:settings.checkpoint,controlnet:settings.controlnet,
      // render/instant 用草图影响力口径；strength 兼容旧消费方，压回 0–1。
      ...(flow.sketchKinds.includes(kind)
        ?{influence:strengthValue,strength:Math.min(1,strengthValue)}
        :{strength:strengthValue}),
      quantity:Number($('#studioQuantity').value),seed:retrySeed
    };
    retrySeed = undefined;
    return request;
  }

  function rerunRequest(job) {
    const prior = job.settings || {};
    return {
      rerunOf:job.id,fromProductStudio:true,sourceId:assetId,provider:settings.provider,apiProfileId:settings.apiProfileId,
      endpoint:settings.endpoint,checkpoint:settings.checkpoint,controlnet:settings.controlnet,
      ...(prior.influence !== undefined ? {influence:prior.influence} : {}),
      strength:prior.strength,quantity:prior.quantity
    };
  }

  async function generate(event, rerunJob) {
    event?.preventDefault();
    if (running || lineartBusy) return;
    if(liveEnabled)setLive(false);
    const expanding=(rerunJob?.kind||$('#studioKind').value)==='outpaint';
    if(expanding&&(!settings.endpoint||!settings.checkpoint)){
      status($('#studioRunStatus'),'扩图需要本机 ComfyUI 基础模型。');
      showModel();
      return;
    }
    const localProjection=rerunJob?!!rerunJob.ortho:flowState().stage==='ortho' && $('#studioKind').value==='view' && asset()?.draft?.parts?.length && angles.read().every(v=>['front','left','top'].includes(v));
    if (rerunJob?.settings?.delivery!=='apilio'&&!localProjection&&!expanding&&!flow.isImageTool(rerunJob?.kind||$('#studioKind').value)&&!flow.ready(settings)) {
      status($('#studioRunStatus'),'请先选择出图来源。');
      showModel();
      return;
    }
    let request;
    try { request = rerunJob ? rerunRequest(rerunJob) : formRequest(); } catch (error) {
      status($('#studioRunStatus'),error.message,true);
      if (error.field) $(error.field).focus();
      return;
    }
    const controller = new AbortController();
    running = controller;
    retryRun = undefined;
    $('#studioRetryRun').hidden = true;
    // 结果区骨架占位：按本次要出的张数画出等待卡片，收到一张换一张。
    runningInfo = {label:kinds[rerunJob?.kind||request.kind]||'生成',done:0,
      count:rerunJob?.settings?.views?.length||rerunJob?.settings?.directions?.length||rerunJob?.settings?.shots?.length||rerunJob?.settings?.quantity
        ||request.views?.length||request.directions?.length||request.shots?.length||request.quantity||1};
    syncOperation();
    syncResults();
    status($('#studioRunStatus'),rerunJob ? '读取这一批的输入快照…' : '准备源图…');
    try {
      await pending;
      clearRunningPreview();
      const job = await flow.run(store,request,{
        signal:controller.signal,
        onPreview:(blob,meta) => {
          if (running !== controller) return;
          updateRunningPreview(blob,meta);
        },
        onStatus:(message,progress) => {
          if (running !== controller) return;
          const text = typeof message === 'string' ? message : message?.message;
          if (text) status($('#studioRunStatus'),text);
          if (progress?.output) {
            clearRunningPreview();
            if (runningInfo) runningInfo.done = progress.count || runningInfo.done;
            void pending.then(() => store.read()).then(latest => {
              if (running !== controller || saving) return;
              doc = latest;
              syncResults();
            }).catch(() => {});
          }
        }
      });
      await pending;
      doc = await store.read();
      const result = job.outputs?.[0];
      if (result) {
        picked = {jobId:job.id,outputId:result.id};
        showInput = false;
      }
      status($('#studioRunStatus'),result ? '已生成。选择候选预览或加入图层。' : '已结束。');
    } catch (error) {
      try { doc = await store.read(); } catch {}
      const aborted = controller.signal.aborted;
      status($('#studioRunStatus'),aborted ? '已取消生成。' : '生成失败：' + error.message,!aborted);
      if (!aborted) {
        // 重试沿用这次的请求：表单请求换新种子重提，重跑请求沿用同一批快照。
        retryRun = {rerunJob};
        $('#studioRetryRun').hidden = false;
      }
    } finally {
      clearRunningPreview();
      running = undefined;
      runningInfo = undefined;
      refresh();
      syncSavedStatus();
    }
  }

  function restoreRun() {
    const job = doc?.jobs?.[picked?.jobId];
    if (!job) return;
    $('#studioKind').value = Object.hasOwn(kinds,job.kind) ? job.kind : 'modify';
    $('#studioPrompt').value = job.prompt || '';
    const prior = job.settings || {};
    $('#studioFidelity').value = flow.fidelityOptions.some(([key])=>key===prior.fidelity)?prior.fidelity:'auto';
    $('#studioRenderStyle').value=prior.stageStyle||prior.style||'none';
    if(job.references?.length){
      $('#studioReference').value=job.references[0].id;
      $('#studioReferenceRole').value=job.references[0].role;
    }else $('#studioReference').value='';
    if(prior.outpaint){
      $('#studioExpandDirection').value=prior.outpaint.direction;
      $('#studioExpandPercent').value=String(prior.outpaint.percent);
    }
    const influenceMode = flow.sketchKinds.includes(job.kind);
    if (prior.directions?.length) writeDirections(prior.directions);
    if (influenceMode) {
      const influence = Number.isFinite(prior.influence) ? prior.influence : (Number.isFinite(prior.strength) ? prior.strength : .8);
      $('#studioStrength').dataset.influence = String(Math.round(influence * 100));
      $('#studioStrength').value = String(Math.round(influence * 100));
    } else {
      const strength = Number.isFinite(prior.strength) ? prior.strength : .55;
      $('#studioStrength').dataset.adjust = String(Math.round(strength * 100));
      $('#studioStrength').value = String(Math.round(strength * 100));
    }
    formControl.write(prior.form);
    palette.write(prior.palette);
    angles.write(prior.views);
    $('#studioQuantity').value = flow.quantityOptions(job.kind).includes(prior.quantity) ? String(prior.quantity) : '1';
    if(!flow.isImageTool(job.kind)){
      for (const key of ['provider','endpoint','checkpoint','controlnet','apiProfileId','apiProfileName']) {
        if (typeof prior[key] === 'string') settings[key] = prior[key];
      }
      if (settings.provider !== 'imageapi' && settings.provider !== 'comfy') {
        settings.provider = settings.apiProfileId ? 'imageapi' : 'comfy';
      }
    }
    retrySeed = Number.isSafeInteger(prior.seed) ? prior.seed : undefined;
    selection = regions.enough(job.selection || []) ? clone(job.selection) : [];
    if (selection.length) chooseTool('lasso');
    exitPreview();
    syncOperation();
    status($('#studioRunStatus'),'已恢复这一批的生成设置。');
    if(job.kind==='form'&&prior.form) formControl.focus();
    else if(job.kind==='color'&&prior.palette?.length) palette.focus();
    else if(job.kind==='view'&&prior.views?.length) angles.focus();
    else if(flow.isImageTool(job.kind)) $('#studioKind').focus({preventScroll:true});
    else (job.kind==='instant'?$('#studioFidelity'):$('#studioPrompt')).focus({preventScroll:true});
  }

  async function exportImage() {
    const button = $('#studioExport');
    button.disabled = true;
    try {
      await pending;
      const candidate = pickedOutput();
      const display=displayedAsset(asset());
      const source=!!candidate&&showInput;
      const blobId = source ? doc?.jobs?.[picked?.jobId]?.inputBlobId : candidate?.blobId;
      let blob = blobId ? await store.getBlob(blobId) : await compose.toPng(display,store,{includeDraft:document.body.dataset.module!=='sketch'});
      if (!blob) throw new Error('无法读取要导出的图像。');
      if (blob.type !== 'image/png') {
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext('2d').drawImage(bitmap,0,0);
          blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
          if (!blob) throw new Error('PNG 编码失败，请缩小画布后重试。');
        } finally { bitmap.close(); }
      }
      const rawName = (source?asset().name+'-源图':candidate?.name || display.name || '').trim().replace(/[<>:"/\\|?*]/g,'-');
      const looksGeneric = !rawName || /^[0-9a-f_-]{16,}$/i.test(rawName) || /^(提示渲染|快速渲染|平面色块|高清精修|生成视角)\s*\d*$/i.test(rawName);
      const angleTag = renderState().mold?.view ? viewLabel(renderState().mold.view) : '';
      const safeAsset = asset()?.name && !/^[0-9a-f_-]{16,}$/i.test(asset().name) ? asset().name : '';
      const filename = looksGeneric
        ? [project?.name || '物映', angleTag || safeAsset || '导出'].filter(Boolean).join('-').replace(/[<>:"/\\|?*]/g,'-')
        : rawName;
      const href = URL.createObjectURL(blob);
      const download = document.createElement('a');
      download.href = href;
      download.download = filename.replace(/\.(png|jpe?g|webp)$/i,'') + '.png';
      download.click();
      setTimeout(() => URL.revokeObjectURL(href),1000);
    } catch (error) {
      status($('#studioRunStatus'),error.message,true);
    } finally { button.disabled = false; }
  }

  function adjustActiveStrokeSize(delta) {
    const input = tool === 'erase' ? $('#studioEraseSize') : $('#studioSize');
    const out = tool === 'erase' ? $('#studioEraseSizeValue') : $('#studioSizeValue');
    if (!input) return;
    const min = Number(input.min) || 1, max = Number(input.max) || 96;
    const cur = Number(input.value) || min;
    const step = cur >= 24 ? delta * 4 : cur >= 10 ? delta * 2 : delta;
    const next = Math.max(min, Math.min(max, cur + step));
    if (next === cur) return;
    input.value = String(next);
    if (out) out.textContent = next + ' px';
    scheduleOverlayDraw();
  }

  function setFocusCanvas(next) {
    const active = typeof next === 'boolean' ? next : document.body.dataset.focusCanvas !== 'true';
    document.body.dataset.focusCanvas = String(active);
    const btn = $('#studioFocusToggle');
    if (btn) {
      btn.setAttribute('aria-pressed', String(active));
      btn.textContent = active ? '展开面板' : '纯净画布';
    }
    requestAnimationFrame(() => { fitCanvas(); scheduleOverlayDraw(); });
  }
  $('#studioFocusToggle')?.addEventListener('click', () => setFocusCanvas());

  function keyboard(event) {
    if (event.defaultPrevented || event.target?.closest?.('input,textarea,select,dialog,[contenteditable]')) return;
    if (event.code === 'KeyF' && event.shiftKey && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      setFocusCanvas();
      return;
    }
    if (event.key === '[' || event.key === ']') {
      if (document.body.dataset.module === 'render' || isAreaTool()) return;
      event.preventDefault();
      adjustActiveStrokeSize(event.key === ']' ? 1 : -1);
      return;
    }
    if (event.repeat) return;
    if (event.key === 'Escape') {
      if (pickedOutput()) exitPreview();
      else clearSelection();
      return;
    }
    if(document.body.dataset.module==='render'){
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const k = event.key.toLowerCase();
        if (k === 'l' || k === 'm') { chooseTool(k === 'l' ? 'lasso' : 'rect'); scheduleOverlayDraw(); }
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) void stepHistory(redo,undo,'after','before');
      else void stepHistory(undo,redo,'before','after');
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'n') void addInk();
    const tools = {b:'brush',e:'erase',l:'lasso',m:'rect'};
    if (Object.hasOwn(tools,key)) { chooseTool(tools[key]); scheduleOverlayDraw(); }
  }

  async function init() {
    if (!project) { loadError(new Error('从设计工作台打开一张图像。')); return; }
    try {
      if (!compose || !flow || !regions || !window.WuyingWorkspace) throw new Error('工作室资源暂时无法加载。');
      store = window.WuyingWorkspace.open(projectId);
      doc = await store.read();
      if (!assetId) {
        const latest = Object.values(doc.assets || {})
          .filter(item => item && item.mediaType !== 'video')
          .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0))[0];
        if (latest) {
          assetId = latest.id;
          const sp = new URLSearchParams(location.search);
          sp.set('asset', assetId);
          history.replaceState(null, '', location.pathname + '?' + sp.toString());
        }
      }
      if (!assetId || !asset()) throw new Error('找不到这张图，请从设计工作台重新打开。');
      // P1 数据模型迁移：带旧部件草稿的方案，打开时一次性生成 design 结构（保留 draft 回退）
      if (designModel.needsMigration(asset())) {
        doc = await store.change(current => {
          const target = current.assets[assetId];
          if (target && designModel.migrate(target)) target.updatedAt = Date.now();
        });
      }
      settings = await flow.modelPrefs() || {};
      $('#studioShell').hidden = false;
      // 阶段轨道：支持 ?stage= 直达（造型推敲返回三视图等），并持久化到 asset.flow.stage。
      const route=new URLSearchParams(location.search);
      const requestedStage=new Map([['explore','sketch'],['present','render']]).get(route.get('stage')) || route.get('stage') || 'sketch';
      $('#studioClose').href=boardSelection();
      $('#studioReturn').href=boardUrl;
      WuyingNav.assets(()=>doc,store);

      if(requestedStage==='refine' && (asset().draft || liveHasContent(asset()))){await toRefine();return;}
      if(flowStages.includes(requestedStage)&&flowState().stage!==requestedStage){
        await setFlowStage(requestedStage);
      }
      await WuyingSketchModule({store,projectId,sourceId:assetId,settings:()=>settings,flush:()=>pending,connect:showModel,onUpdate:async()=>{doc=await store.read();syncResults();}});
      $('#studioFlowRail').hidden=false;
      const savedView = window.WuyingMediaCache.loadStageViewState(stageViewKey());
      if (savedView) {
        if (Number.isFinite(savedView.curtainSplit)) applyCurtainPosition(savedView.curtainSplit);
        if (typeof savedView.prompt === 'string' && savedView.prompt && !$('#studioPrompt').value) {
          $('#studioPrompt').value = savedView.prompt;
        }
      }
      syncFlowRail();
      saved('已保存','saved');
      syncLiveModelSelect();
      refresh();
      const draftPrompt=finishDraft('prompt');
      if(draftPrompt!==null){$('#finalPrompt').value=draftPrompt;syncMaterialChips();syncRenderSteps()}
      await restoreFinalAttempt(true).catch(error=>status($('#flowStatus'),error.message,true));
      clayReady=true;scheduleClay();
      const jobId=route.get('compare');
      if(jobId && doc.jobs[jobId]?.sourceId===assetId){
        const url=new URL(location.href);
        url.searchParams.delete('compare');
        url.searchParams.delete('compareOutput');
        history.replaceState(null,'',url);
        openCompare(jobId,route.get('compareOutput'));
      }
    } catch (error) { loadError(error); }
  }

  for(const exit of document.querySelectorAll('#studioClose')) exit.addEventListener('click',async event => {
    if(finalController&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){
      if(!window.confirm('精细渲染正在进行。离开会中断渲染，返回后可按原输入重试。要离开当前页面吗？')){
        event.preventDefault();
        return;
      }
      finalLeaveApproved=true;
    }
    if (!saving) return;
    event.preventDefault();
    await pending;
    if($('#studioSaved').dataset.state!=='error') location.assign(exit.href);
  });
  $('#studioAddLayer').addEventListener('click',() => void addInk());
  $('#studioScenePhoto').addEventListener('click',() => $('#studioSceneFile').click());
  $('#studioSceneFile').addEventListener('change',async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try { await importScenePhoto(file); }
    catch (error) { status($('#studioSceneStatus'),'照片无法载入：' + error.message,true); }
  });
  $('#studioImportLayer').addEventListener('click',() => $('#studioLayerFile').click());
  $('#studioLayerFile').addEventListener('change',async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const image = await regions.decode(file);
      image.close();
      const id = crypto.randomUUID();
      await addImage(id,file.name.replace(/\.[^.]+$/,'') || file.name,[{id,blob:file}]);
      if(sketchStage()){
        const msg='图片已导入，可点击「一键转线稿」生成结构线稿用于拆件。';
        showToast(msg);
        status($('#studioRunStatus'),msg);
      }
    } catch (error) {
      const msg = error?.message || '浏览器无法打开这张图片，请确认文件未损坏。';
      status($('#studioRunStatus'), msg, true);
    }
  });
  $('#studioOpacity').addEventListener('input',event => { $('#studioOpacityValue').textContent = event.target.value + '%'; });
  $('#studioOpacity').addEventListener('change',event => {
    const opacity = Number(event.target.value) / 100;
    if (activeLayerId) void editLayer(activeLayerId,layer => { layer.opacity = opacity; });
  });
  function removeLayer(id) {
    return changeLayers(all => {
      const index = all.findIndex(layer => layer.id === id);
      if (index < 0) return false;
      all.splice(index,1);
      if (activeLayerId === id) activeLayerId = all[Math.max(index - 1,0)]?.id;
    });
  }
  function clearLayer(id) {
    return changeLayers(all => {
      const layer = all.find(item => item.id === id);
      if (!layer || layer.kind !== 'ink' || !layer.strokes?.length) return false;
      layer.strokes = [];
    });
  }
  $('#studioLayerUp').addEventListener('click',() => void moveLayer(1));
  $('#studioLayerDown').addEventListener('click',() => void moveLayer(-1));
  $('#studioClearLayer')?.addEventListener('click',() => { if (activeLayerId) void clearLayer(activeLayerId); });
  $('#studioRemoveLayer').addEventListener('click',() => { if (activeLayerId) void removeLayer(activeLayerId); });
  $('#studioClearAllLayers')?.addEventListener('click',() => {
    if (!layers().length) return;
    void changeLayers(all => {
      if (!all.length) return false;
      all.length = 0;
      activeLayerId = undefined;
    });
  });
  $('#studioUndo').addEventListener('click',() => void stepHistory(undo,redo,'before','after'));
  $('#studioRedo').addEventListener('click',() => void stepHistory(redo,undo,'after','before'));
  for (const button of document.querySelectorAll('button[data-tool]')) {
    button.addEventListener('click',() => chooseTool(button.dataset.tool));
  }
  $('#studioSize').addEventListener('input',event => { $('#studioSizeValue').textContent = event.target.value + ' px'; });
  $('#studioEraseSize').addEventListener('input',event => { $('#studioEraseSizeValue').textContent = event.target.value + ' px'; });
  $('#studioSizeField')?.classList.add('is-active');
  overlay.addEventListener('pointerdown',beginPointer);
  overlay.addEventListener('pointermove',strokeMove);
  overlay.addEventListener('pointerleave',()=>{ hoverPoint = null; scheduleOverlayDraw(); });
  overlay.addEventListener('pointerup',event => endPointer(event,false));
  overlay.addEventListener('pointercancel',event => endPointer(event,true));
  overlay.addEventListener('lostpointercapture',event => endPointer(event,true));
  $('#studioClearSelection').addEventListener('click',clearSelection);
  $('#quickClearSelection')?.addEventListener('click',clearSelection);
  for (const btn of document.querySelectorAll('[data-quick-tool]')) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.quickTool;
      chooseTool(tool === next ? 'brush' : next);
      scheduleOverlayDraw();
    });
  }
  $('#quickPrompt')?.addEventListener('input', () => {
    const val = $('#quickPrompt').value;
    $('#studioPrompt').value = val;
  });
  $('#quickPrompt')?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      $('#quickGenerate')?.click();
    }
  });
  $('#finalPrompt')?.addEventListener('input', () => {
    finishDraft('prompt',$('#finalPrompt').value);
    syncMaterialChips();
    syncRenderSteps();
  });
  $('#moldMaterial').addEventListener('input',event=>{
    const input=event.currentTarget;
    if(input.dataset.mold)finishDraft('material:'+input.dataset.mold,input.value);
    syncRenderSteps();
  });
  $('#quickStrength')?.addEventListener('input', () => {
    const main = $('#studioStrength');
    main.value = $('#quickStrength').value;
    main.dispatchEvent(new Event('input', { bubbles: true }));
    $('#quickStrengthValue').textContent = main.value + '%';
  });
  $('#quickStyle')?.addEventListener('change', () => {
    const main = $('#studioRenderStyle');
    main.value = $('#quickStyle').value;
    main.dispatchEvent(new Event('change', { bubbles: true }));
  });
  $('#studioMoreTools').addEventListener('toggle',syncQuickDock);
  $('#quickGenerate')?.addEventListener('click', () => {
    if(document.body.dataset.module==='render'&&!$('#studioMoreTools').open)return;
    const qp=$('#quickPrompt')?.value?.trim()||'';
    const tb=$('#studioThemeBrief');
    if(qp&&tb&&!tb.value.trim()){
      tb.value=qp;
      tb.dispatchEvent(new Event('change',{bubbles:true}));
    }
    if (!$('#studioGenerate').disabled) void generate();
  });
  $('#studioRenderStyle').replaceChildren(...Object.entries(flow.stylePresets).map(([id,preset])=>new Option(preset.label,id)));
  $('#studioKind').addEventListener('change',syncOperation);
  $('#studioReference').addEventListener('change',syncOperation);
  $('#studioQuantity').addEventListener('change',syncOperation);
  $('#studioFidelity').addEventListener('change',syncOperation);
  $('#studioStrength').addEventListener('input',event => {
    const kind = $('#studioKind').value;
    event.target.dataset[flow.sketchKinds.includes(kind) ? 'influence' : kind === 'scene' ? 'scene' : kind === 'studio' ? 'studio' : 'adjust'] = event.target.value;
    syncOperation();
  });
  $('#studioModelSettings').addEventListener('click',showModel);
  $('#studioCloseConnection').addEventListener('click',() => $('#studioConnection').close());
  $('#studioConnectForm').addEventListener('submit',checkModel);
  $('#studioSaveModel').addEventListener('click',saveModel);
  $('#studioProvider').addEventListener('change',() => { connecting?.abort();syncProvider();status($('#studioConnectionStatus'),'');void loadProfiles(); });
  $('#studioImageApi').addEventListener('change',syncProvider);
  $('#studioLive').addEventListener('click',()=>{
    if(liveEnabled){setLive(false);return;}
    const model=flow.modelPrefs();
    if(!model.endpoint||!model.checkpoint){
      status($('#studioRunStatus'),'请在模型设置里选择 ComfyUI 基础模型。',true);
      showModel();
      return;
    }
    if(pickedOutput())exitPreview();
    setLive(true);
  });
  $('#studioLiveApply').addEventListener('click',async()=>{
    if(!liveBlob||gesture||saving)return;
    const blob=liveBlob, id=crypto.randomUUID();
    await addImage(id,'实时渲染',[{id,blob}]);
    status($('#studioRunStatus'),'已把当前实时渲染加为新图层，可以继续在上面画。');
  });
  $('#studioLiveToRefine')?.addEventListener('click',()=>void liveToRefine());
  for(const button of document.querySelectorAll('[data-live-view]'))button.addEventListener('click',()=>{
    liveView=button.dataset.liveView;syncLiveLayout();
  });
  $('#studioLiveOpacity').addEventListener('input',syncLiveLayout);
  $('#studioLiveStrength').addEventListener('input',event=>{
    $('#studioLiveStrengthValue').textContent=event.target.value+'%';
  });
  $('#studioLiveStrength').addEventListener('change',()=>scheduleLive());
  $('#liveInfo').addEventListener('click',()=>{
    const frame=frameRecipes.get(liveBlob);
    const model=flow.modelPrefs();
    $('#recipeModel').textContent=(frame?.hd?'高清增强 · ':frame?'实时预览 · ':'当前设置 · ')+(frame?.checkpoint||model.checkpoint||'未选择模型');
    $('#recipeControl').textContent=frame
      ? (frame.hd?'使用选中图像细化，原图轮廓引导':'轮廓引导')+' · '+(frame.controlnet||'未启用')+(frame.palette?' · 已按闭合区域引导配色':'')
      : '已配置轮廓引导 · '+(model.controlnet||'自动选择');
    $('#recipeText').value=frame?.prompt||'当前没有可查看的 SD 出图记录';
    $('#recipeNote').textContent=!frame?'输入种子后可重试当前画布。':/[\u3400-\u9fff]/.test(frame.prompt)
      ? '部分词语保留了中文，当前模型可能无法准确理解，可补充英文。'
      : '相同模型、画布、描述与种子有助于复现结果。';
    $('#recipeSeed').value=frame?.seed??liveSeed;
    $('#liveRecipe').showModal();
  });
  $('#liveRecipe form').addEventListener('submit',event=>{
    if(event.submitter?.value!=='apply')return;
    liveSeed=Number($('#recipeSeed').value);
    live.resetSignature?.();
    setLivePaused(false);
  });
  $('#studioLiveSeed').addEventListener('click',()=>{liveSeed=newSeed();live.resetSignature?.();scheduleLive();});
  $('#studioLiveContour')?.addEventListener('click',()=>{
    contourGuideEnabled=!contourGuideEnabled;
    $('#studioLiveContour').setAttribute('aria-pressed',String(contourGuideEnabled));
    if(contourOverlay) contourOverlay.hidden=!contourGuideEnabled||!contourOverlayUrl;
    live.resetSignature?.();
    if(liveEnabled) scheduleLive();
  });
  $('#renderLiveToggle')?.addEventListener('click',()=>{
    $('#studioLive')?.click();
  });
  $('#openSceneBoard')?.addEventListener('click',()=>{
    const target='shape-studio.html?project='+encodeURIComponent(project.id)+'&asset='+encodeURIComponent(assetId)+'&scene=1';
    location.href=target;
  });
  let pickedLiveScene='', pickedLiveLight='';
  const applyLiveAssistChip=()=>{
    const cleaned=($('#finalPrompt')?.value||'')
      .replace(/(?:^|[，,]\s*)(纯净浅灰影棚摄影|温润胡桃木桌面环境|极简浅灰建筑墙面环境|户外自然草地阳光环境|柔和棚拍漫反射主光|清澈自然日光|温馨室内夜景氛围光|柔和自然窗边侧光)/g,'')
      .replace(/^[，,\s]+|[，,\s]+$/g,'');
    const parts=[cleaned,pickedLiveScene,pickedLiveLight].filter(Boolean);
    const next=parts.join('，');
    if($('#finalPrompt')) $('#finalPrompt').value=next;
    if($('#studioLivePrompt')) $('#studioLivePrompt').value=next;
    if(liveEnabled){ clearTimeout(livePromptTimer); livePromptTimer=setTimeout(()=>scheduleLive(),250); }
  };
  for(const btn of document.querySelectorAll('#renderSceneChips [data-live-scene]')){
    btn.addEventListener('click',()=>{
      pickedLiveScene=pickedLiveScene===btn.dataset.liveScene?'':btn.dataset.liveScene;
      for(const b of document.querySelectorAll('#renderSceneChips [data-live-scene]')) b.setAttribute('aria-pressed',String(b.dataset.liveScene===pickedLiveScene));
      applyLiveAssistChip();
    });
  }
  for(const btn of document.querySelectorAll('#renderLightChips [data-live-light]')){
    btn.addEventListener('click',()=>{
      pickedLiveLight=pickedLiveLight===btn.dataset.liveLight?'':btn.dataset.liveLight;
      for(const b of document.querySelectorAll('#renderLightChips [data-live-light]')) b.setAttribute('aria-pressed',String(b.dataset.liveLight===pickedLiveLight));
      applyLiveAssistChip();
    });
  }
  $('#finalPrompt')?.addEventListener('input',()=>{
    if(liveEnabled){
      const lp=$('#studioLivePrompt');
      if(lp) lp.value=$('#finalPrompt').value;
      clearTimeout(livePromptTimer);
      livePromptTimer=setTimeout(()=>scheduleLive(),450);
    }
  });
  for(const button of document.querySelectorAll('[data-explore-tier]'))button.addEventListener('click',()=>{
    if(explore.tier===button.dataset.exploreTier)return;
    explore.tier=button.dataset.exploreTier;
    syncExploreUI();
    void persistExplore();
  });
  for(const button of document.querySelectorAll('[data-explore-style]'))button.addEventListener('click',()=>{
    if(explore.style===button.dataset.exploreStyle)return;
    explore.style=button.dataset.exploreStyle;
    syncExploreUI();
    void persistExplore();
  });
  $('#studioTendency').addEventListener('click',()=>{
    const pop=$('#studioTendencyPop');
    if(pop.hidden){
      renderTendencyGroups();
      syncTendencyPressed();
      pop.hidden=false;
      $('#studioTendency').setAttribute('aria-expanded','true');
    }else{
      pop.hidden=true;
      $('#studioTendency').setAttribute('aria-expanded','false');
    }
  });
  $('#studioTendencyClear').addEventListener('click',()=>{
    explore.tendency={};
    syncTendencyPressed();
    void persistExplore();
  });
  $('#studioTendencyDone').addEventListener('click',()=>{
    $('#studioTendencyPop').hidden=true;
    $('#studioTendency').setAttribute('aria-expanded','false');
  });
  // 描回画布：当前帧变成半透明底图，形成「画 → 看 → 描」的循环。
  $('#studioLiveTrace').addEventListener('click',async()=>{
    if(!liveBlob||gesture||saving)return;
    const blob=liveBlob, id=crypto.randomUUID();
    await addUnderlay(id,'参考底图 · 实时帧',[{id,blob}]);
    status($('#studioRunStatus'),'已把这一帧作为半透明底图放回画布，可以直接在上面描下一稿。');
  });
  for(const button of document.querySelectorAll('[data-live-tier]'))button.addEventListener('click',()=>{
    if(liveTier===button.dataset.liveTier)return;
    liveTier=button.dataset.liveTier;
    for(const item of document.querySelectorAll('[data-live-tier]'))item.setAttribute('aria-pressed',String(item===button));
    scheduleLive();
  });
  $('#studioLivePause').addEventListener('click',()=>setLivePaused(!livePaused));
  $('#studioLiveHD').addEventListener('click',()=>enhanceLive());
  $('#studioLiveModel').addEventListener('change',event=>{
    const checkpoint=event.target.value;
    if(!checkpoint)return;
    settings={...settings,checkpoint};
    flow.saveModel(settings);
    syncOperation();
    syncLiveChannel();
    scheduleLive();
  });
  $('#studioLiveTheme').addEventListener('click',()=>themePop.hidden?openTheme():closeTheme());
  $('#studioThemeDone').addEventListener('click',saveTheme);
  // 常驻主题框：输入停顿 600ms 后保存；实时辅助开启时保存完立刻重渲一帧。
  themeBrief.addEventListener('input',()=>{
    syncThemeFields(themeBrief);
    clearTimeout(themeTimer);
    themeTimer=setTimeout(()=>{ themeTimer=0; void writeTheme(themeBrief.value,asset()?.theme?.custom); },600);
  });
  themeBrief.addEventListener('blur',()=>{
    if(themeTimer){ clearTimeout(themeTimer); themeTimer=0; void writeTheme(themeBrief.value,asset()?.theme?.custom); }
  });
  $('#studioThemeClear').addEventListener('click',()=>{
    $('#studioThemeText').value='';
    $('#studioThemeCustom').value='';
  });
  document.addEventListener('pointerdown',event=>{
    if(themePop.hidden||themePop.contains(event.target)||event.target.closest?.('#studioLiveTheme'))return;
    closeTheme();
  });
  $('#studioPrompt').addEventListener('input',()=>{
    if($('#studioLivePrompt')&&$('#studioLivePrompt').value!==$('#studioPrompt').value){
      $('#studioLivePrompt').value=$('#studioPrompt').value;
    }
    clearTimeout(livePromptTimer);
    if(liveEnabled)livePromptTimer=setTimeout(()=>scheduleLive(),500);
  });
  $('#studioLivePrompt')?.addEventListener('input',()=>{
    $('#studioPrompt').value=$('#studioLivePrompt').value;
    clearTimeout(livePromptTimer);
    if(liveEnabled)livePromptTimer=setTimeout(()=>scheduleLive(),450);
  });
  $('#studioCurtainToggle')?.addEventListener('click',()=>{
    if(!pickedOutput()) return;
    candidateCurtain=!candidateCurtain;
    if(candidateCurtain) showInput=false;
    syncResults();
    void renderCanvas();
  });
  $('#studioBannerSource')?.addEventListener('click',()=>$('#studioShowInput').click());
  $('#studioBannerApply')?.addEventListener('click',()=>$('#studioApplyResult').click());
  $('#studioBannerRefine')?.addEventListener('click',async()=>{
    const cand=pickedOutput();
    if(!cand?.blobId||saving) return;
    const blob=await store.getBlob(cand.blobId).catch(()=>null);
    if(!blob) return;
    liveBlob=blob;
    await liveToRefine();
  });
  const curtainHostEl=$('#studioCurtain');
  if(curtainHostEl){
    curtainHostEl.addEventListener('pointerdown',event=>{
      if(event.button!==0||event.target===curtainLineEl||curtainLineEl?.contains(event.target)) return;
      const box=$('#studioCanvasBox')?.getBoundingClientRect();
      if(!box||box.width<10) return;
      applyCurtainPosition(((event.clientX-box.left)/box.width)*100);
    });
  }
  const curtainLineEl=$('#studioCurtainLine');
  if(curtainLineEl){
    const updateFromClientX=clientX=>{
      const box=$('#studioCanvasBox')?.getBoundingClientRect();
      if(!box||box.width<10) return;
      applyCurtainPosition(((clientX-box.left)/box.width)*100);
    };
    curtainLineEl.addEventListener('pointerdown',event=>{
      event.preventDefault();
      event.stopPropagation();
      curtainDragging=true;
      curtainLineEl.setPointerCapture(event.pointerId);
      updateFromClientX(event.clientX);
    });
    curtainLineEl.addEventListener('pointermove',event=>{
      if(!curtainDragging) return;
      updateFromClientX(event.clientX);
    });
    const stopCurtain=()=>{curtainDragging=false;};
    curtainLineEl.addEventListener('pointerup',stopCurtain);
    curtainLineEl.addEventListener('pointercancel',stopCurtain);
    curtainLineEl.addEventListener('keydown',event=>{
      if(event.key==='ArrowLeft'){event.preventDefault();applyCurtainPosition(curtainSplit-5);}
      else if(event.key==='ArrowRight'){event.preventDefault();applyCurtainPosition(curtainSplit+5);}
    });
  }
  form.addEventListener('submit',generate);
  $('#studioCancelRun').addEventListener('click',() => running?.abort());
  $('#studioRetryRun').addEventListener('click',() => { const job = retryRun?.rerunJob; void generate(null,job); });
  $('#studioLiveRetry').addEventListener('click',() => {
    $('#studioLiveRetry').hidden = true;
    live.resetSignature?.();
    showLive({status:'waiting'});
    scheduleLive();
  });
  async function removeOutput(jobId,outputId){
    try{
      doc=await store.change(current=>{
        const out=current.jobs[jobId]?.outputs.find(item=>item.id===outputId);
        if(out) out.removedFromResults=true;
      });
      if(picked?.outputId===outputId) exitPreview(); else {syncResults();void renderCanvas();}
    }catch(error){status($('#flowStatus'),error.message,true);}
  }
  $('#studioDeleteOutput').addEventListener('click',()=>{
    if(picked) void removeOutput(picked.jobId,picked.outputId);
  });
  $('#studioExitPreview').addEventListener('click',exitPreview);
  $('#studioRestoreRun').addEventListener('click',restoreRun);
  $('#studioShowInput').addEventListener('click',() => {
    showInput = !showInput;
    syncResults();
    void renderCanvas();
  });
  $('#studioBlendMode').addEventListener('change',event=>{
    const value=compose.normalizeBlend(event.target.value);
    if(activeLayerId) void editLayer(activeLayerId,layer=>{layer.blendMode=value;});
  });
  $('#studioApplyResult').addEventListener('click',async () => {
    const candidate = pickedOutput();
    if (!candidate?.blobId) return;
    const button = $('#studioApplyResult');
    button.disabled = true;
    try {
      if (await addImage(candidate.blobId,candidate.name || '生成结果',[],!!candidate.transparent)) exitPreview();
    } finally { button.disabled = false; }
  });
  $('#studioPromoteResult').addEventListener('click',async () => {
    const candidate = pickedOutput();
    if (!candidate) return;
    const button = $('#studioPromoteResult');
    button.disabled = true;
    try {
      await promoteCandidate(picked.jobId,candidate);
      status($('#studioRunStatus'),'已放到设计工作台。返回设计工作台后可从这张图接下一轮操作。');
    } catch (error) {
      status($('#studioRunStatus'),error.message,true);
    } finally { syncResults(); }
  });
  $('#studioCloseCompare').addEventListener('click',() => $('#studioCompare').close());
  $('#studioCompareApply').addEventListener('click',async () => {
    const chosen = compareChoice();
    if (!chosen?.blobId) return;
    const button = $('#studioCompareApply');
    button.disabled = true;
    try {
      if (await addImage(chosen.blobId,chosen.name || '生成结果',[],!!chosen.transparent)) {
        status($('#studioCompareStatus'),'已采用「' + (chosen.name || '候选') + '」为新图层。');
        $('#studioCompare').close();
        exitPreview();
      }
    } catch (error) {
      status($('#studioCompareStatus'),'采用失败：' + error.message,true);
    } finally { if ($('#studioCompare').open) renderCompare(); }
  });
  $('#studioComparePromote').addEventListener('click',async () => {
    const chosen = compareChoice();
    if (!chosen) return;
    const button = $('#studioComparePromote');
    button.disabled = true;
    try {
      await promoteCandidate(compareController.state.jobId,chosen);
      renderCompare();
      status($('#studioCompareStatus'),'已放到设计工作台。');
    } catch (error) {
      status($('#studioCompareStatus'),'放到设计工作台失败：' + error.message,true);
      renderCompare();
    } finally { syncResults(); }
  });
  $('#studioRerun').addEventListener('click',() => {
    const job = doc?.jobs?.[picked?.jobId];
    if (job) void generate(null,job);
  });
  $('#studioExport').addEventListener('click',exportImage);
  // 模块 3：3D 查看。来源优先级：正在预览的候选 > 画布合成；实时条另有入口取当前实时帧。
  function open3d(kind) {
    const viewer = window.WuyingView3D;
    if (!viewer || !window.WuyingInflate) { status($('#studioRunStatus'),'3D 查看模块没有载入，请刷新页面。',true); return; }
    const candidate = pickedOutput();
    let getBlob, label, name;
    if (kind === 'live') {
      const blob = liveBlob;
      if (!blob) return;
      getBlob = async () => blob; label = '实时帧'; name = (asset()?.name || '物映') + ' 实时帧';
    } else if (candidate?.blobId && !showInput) {
      const blobId = candidate.blobId;
      getBlob = () => store.getBlob(blobId); label = candidate.name || '候选'; name = candidate.name || '候选';
    } else {
      getBlob = async () => { await pending; return compose.toPng(asset(),store); }; label = '画布合成'; name = asset()?.name || '画布';
    }
    viewer.setCaptureSize({width:asset().width,height:asset().height});
    void viewer.open({getBlob,name,sourceLabel:label,onCapture:async blob => {
      const id = crypto.randomUUID();
      if (pickedOutput()) exitPreview();
      if (!await addImage(id,'3D 视角 · ' + label,[{id,blob}])) throw new Error('图层没有保存成功。');
    }});
  }
  $('#studioOpen3d').addEventListener('click',() => open3d());
  $('#studioCandidate3d').addEventListener('click',() => open3d());
  $('#studioLive3d').addEventListener('click',() => open3d('live'));
  document.addEventListener('keydown',event => { if (asset()) keyboard(event); });
  const stageResize = new ResizeObserver(fitCanvas);
  stageResize.observe(stage);
  stageResize.observe($('#studioLiveBar'));
  window.addEventListener('storage',event=>{
    if(event.key==='wuying-workspace-model-v1'){
      const prevEndpoint=settings.endpoint;
      settings=flow.modelPrefs();
      if(settings.endpoint!==prevEndpoint) liveModelsFetched=false;
      syncOperation();
      syncLiveModelSelect();
      if(liveEnabled)scheduleLive();
    }
  });
  window.addEventListener('pageshow',event=>{
    if(event.persisted){settings=flow.modelPrefs();syncOperation();syncLiveModelSelect();if(liveEnabled)scheduleLive();}
  });
  window.addEventListener('pagehide',event => {
    if (overlayRaf) { cancelAnimationFrame(overlayRaf); overlayRaf = 0; }
    clearTimeout(livePromptTimer);
    candidateToken+=1;
    clearTimeout(candidateTimer);
    clearTimeout(finalStatusTimer);
    candidateTimer=0;
    live.cancel();
    candidateAbort?.abort();
    candidateAbort=null;
    hdBusy?.abort();
    finalController?.abort();
    running?.abort();
    const key = stageViewKey();
    if (key) {
      window.WuyingMediaCache.saveStageViewState(key, {
        curtainSplit,
        prompt: $('#studioPrompt')?.value || ''
      });
    }
    if (event.persisted) return;
    clearRunningPreview();
    clearSamplingFrame();
    clearContourGuide();
    clearMoldPreview();
    for(const frame of liveFrames)URL.revokeObjectURL(frame.url);
    liveFrames=[];
    for(const frame of candidateFrames) if(frame.url) URL.revokeObjectURL(frame.url);
    candidateFrames=[];
    thumbnails.clear();
  });

  void init();
})();
