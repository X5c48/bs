(function () {
  'use strict';

  const store = window.WuyingProjects;
  const workspace = window.WuyingWorkspace;
  const local = window.WuyingLocalWorkspace;
  const grid = document.getElementById('file-grid');
  const search = document.getElementById('file-search');
  const sort = document.getElementById('file-sort');
  const empty = document.getElementById('files-empty');
  const emptyTitle = document.getElementById('empty-title');
  const emptyDescription = document.getElementById('empty-description');
  const emptyAction = document.getElementById('empty-action');
  const feedback = document.getElementById('file-feedback');
  const newFile = document.getElementById('new-file');
  const dialog = document.getElementById('file-dialog');
  const title = document.getElementById('file-dialog-title');
  const form = document.getElementById('file-form');
  const nameInput = document.getElementById('file-name');
  const confirm = document.getElementById('confirm-file');
  const formError = document.getElementById('file-error');
  const accountStatus = document.getElementById('account-status');
  const backupFile = document.getElementById('project-backup-file');
  const importFile = document.getElementById('import-backup');
  const legacySection = document.getElementById('legacy-projects');
  const legacyList = document.getElementById('legacy-list');
  const selectionBar = document.getElementById('selection-bar');
  const selectionCount = document.getElementById('selection-count');
  const clearSelection = document.getElementById('clear-selection');
  const deleteSelected = document.getElementById('delete-selected');
  const deleteDialog = document.getElementById('delete-dialog');
  const deleteForm = document.getElementById('delete-form');
  const deleteMessage = document.getElementById('delete-message');
  const deleteError = document.getElementById('delete-error');
  const confirmDelete = document.getElementById('confirm-delete');
  const canvasFields = document.getElementById('canvas-fields');
  const canvasAspect = document.getElementById('canvas-aspect');
  const canvasCustom = document.getElementById('canvas-custom');
  const canvasWidth = document.getElementById('canvas-width');
  const canvasHeight = document.getElementById('canvas-height');
  const canvasHint = document.getElementById('canvas-size-hint');
  const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
  const compareNames = new Intl.Collator('zh-CN', { numeric: true }).compare;
  const imageUrls = new Set();
  const selected = new Set();
  let editing = null;
  let previousFocus = null;
  let deleteFocus = null;
  let coverVersion = 0;

  const fileLink = projectId => 'workbench.html?project=' + encodeURIComponent(projectId);

  function showFeedback(message) {
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  function syncSelection() {
    selectionBar.hidden = !selected.size;
    selectionCount.textContent = selected.size ? '已选 ' + selected.size + ' 个项目' : '已选 0 个项目';
    deleteSelected.disabled = !selected.size;
    clearSelection.disabled = !selected.size;
    for (const box of grid.querySelectorAll('input.file-select')) {
      box.checked = selected.has(box.dataset.projectId);
    }
  }

  function syncCanvasFields() {
    if (!canvasAspect) return;
    const aspect = canvasAspect.value;
    if (canvasCustom) canvasCustom.hidden = aspect !== 'custom';
    formError.hidden = true;
    try {
      const resolved = store.resolveCanvasSize({
        aspect,
        width: canvasWidth?.value,
        height: canvasHeight?.value
      });
      if (canvasHint) canvasHint.textContent = '画布尺寸：' + resolved.width + ' × ' + resolved.height + ' px';
    } catch (error) {
      if (canvasHint) canvasHint.textContent = error.message;
    }
  }

  function showForm(project, trigger) {
    editing = project;
    previousFocus = trigger;
    title.textContent = project ? '重命名项目' : '新建项目';
    confirm.textContent = project ? '保存名称' : '创建项目';
    nameInput.required = true;
    nameInput.value = project?.name || (store.uniqueName ? store.uniqueName('未命名项目') : '未命名项目');
    // 产品方向与画布比例只在新建时填写，随画布进入造型流程。
    if (canvasFields) canvasFields.hidden = !!project;
    if (!project && canvasAspect) {
      canvasAspect.value = '4:3';
      if (canvasWidth) canvasWidth.value = '1024';
      if (canvasHeight) canvasHeight.value = '768';
      syncCanvasFields();
    }
    document.getElementById('brief-fields').hidden = !!project;
    formError.hidden = true;
    dialog.showModal();
    nameInput.select();
  }

  function releaseCovers() {
    for (const url of imageUrls) URL.revokeObjectURL(url);
    imageUrls.clear();
  }

  async function readCover(project) {
    const file = workspace.open(project.id);
    if (Object.hasOwn(project, 'coverSummary')) {
      const summary = project.coverSummary;
      if (summary?.kind === 'blob' && summary.blobId) {
        const blob = await file.getBlob(summary.blobId);
        if (blob?.type.startsWith('image/')) return blob;
      } else if (summary?.kind === 'composite') {
        const doc = await file.read();
        const assets = Object.values(doc.assets).sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
        for (const asset of assets) {
          const layers = Array.isArray(asset.layers) ? asset.layers : [];
          if (layers.some(layer => layer.kind === 'ink' && layer.visible !== false && layer.strokes?.length)) {
            return window.WuyingWorkspaceComposite.toPng(asset, file);
          }
          const image = [...layers].reverse().find(layer => layer.kind === 'image' && layer.visible !== false && layer.blobId);
          const blobId = asset.coverBlobId || asset.thumbnailBlobId || image?.blobId;
          if (!blobId) continue;
          const blob = await file.getBlob(blobId);
          if (blob?.type.startsWith('image/')) return blob;
        }
      }
      const preview = project.presentation;
      if (preview?.slot) {
        const blob = await store.getPresentation(project.id, preview.slot);
        if (blob?.type.startsWith('image/')) return blob;
      }
      return null;
    }
    const doc = await file.read();
    const assets = Object.values(doc.assets).sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    for (const asset of assets) {
      const layers = Array.isArray(asset.layers) ? asset.layers : [];
      const image = [...layers].reverse().find(layer => layer.kind === 'image' && layer.visible !== false && layer.blobId);
      if (layers.some(layer => layer.kind === 'ink' && layer.visible !== false && layer.strokes?.length)) {
        return window.WuyingWorkspaceComposite.toPng(asset,file);
      }
      const blobId = asset.coverBlobId || asset.thumbnailBlobId || image?.blobId;
      if (!blobId) continue;
      const blob = await file.getBlob(blobId);
      if (blob?.type.startsWith('image/')) return blob;
    }
    const preview = project.presentation;
    if (preview?.slot) {
      const blob = await store.getPresentation(project.id, preview.slot);
      if (blob?.type.startsWith('image/')) return blob;
    }
    return null;
  }

  async function loadCover(card, project, version) {
    try {
      const blob = await readCover(project);
      if (!blob || version !== coverVersion || !card.isConnected) return;
      const img = document.createElement('img');
      img.alt = '';
      const url = URL.createObjectURL(blob);
      imageUrls.add(url);
      img.src = url;
      try {
        await img.decode();
        if (card.isConnected && version === coverVersion) card.replaceChildren(img);
      } catch {
        URL.revokeObjectURL(url);
        imageUrls.delete(url);
      }
    } catch {
      // A missing preview does not prevent opening the file.
    }
  }

  function updateDate(time, timestamp) {
    const stamp = new Date(timestamp);
    if (!Number.isFinite(stamp.getTime())) return;
    time.dateTime = stamp.toISOString();
    time.textContent = date.format(stamp);
  }

  async function applyActivity(projects, cards, version) {
    const recent = await Promise.all(projects.map(async (project, index) => {
      let modified = Number.isFinite(project.activity) ? project.activity : undefined;
      if (modified === undefined) {
        try { modified = await workspace.open(project.id).lastModified(); }
        catch { /* Project metadata remains available. */ }
      }
      return {
        card: cards[index],
        timestamp: Math.max(project.updatedAt || project.createdAt || 0, modified || 0)
      };
    }));
    if (version !== coverVersion) return;
    for (const { card, timestamp } of recent) updateDate(card.querySelector('time'), timestamp);
    if (sort.value !== 'recent') return;
    recent.sort((a, b) => b.timestamp - a.timestamp);
    const active = document.activeElement;
    recent.forEach(({ card }, index) => {
      if (grid.children[index] !== card) grid.insertBefore(card, grid.children[index]);
    });
    if (grid.contains(active) && document.activeElement !== active) active.focus({ preventScroll: true });
  }

  function makeCard(project, version) {
    const item = document.createElement('li');
    item.className = 'file-card';

    const select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'file-select';
    select.checked = selected.has(project.id);
    select.dataset.projectId = project.id;
    select.setAttribute('aria-label', '选择项目 ' + project.name);
    select.addEventListener('change', () => {
      if (select.checked) selected.add(project.id);
      else selected.delete(project.id);
      syncSelection();
    });

    const link = document.createElement('a');
    link.className = 'file-link';
    link.href = fileLink(project.id);
    link.setAttribute('aria-label', project.name);
    link.dataset.projectId = project.id;
    const preview = document.createElement('div');
    preview.className = 'file-preview';
    preview.setAttribute('aria-hidden', 'true');
    const placeholder = document.createElement('span');
    placeholder.className = 'preview-document';
    preview.append(placeholder);
    link.append(preview);

    const detail = document.createElement('div');
    detail.className = 'file-detail';
    const heading = document.createElement('p');
    heading.className = 'file-name';
    heading.title = project.name;
    heading.textContent = project.name;
    const time = document.createElement('time');
    time.className = 'file-time';
    updateDate(time, project.updatedAt || project.createdAt);

    const actions = document.createElement('details');
    actions.className = 'file-actions';
    const trigger = document.createElement('summary');
    trigger.textContent = '⋯';
    trigger.title = '项目操作';
    trigger.setAttribute('aria-label', '项目操作 ' + project.name);
    const panel = document.createElement('div');
    panel.className = 'file-action-panel';
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.textContent = '重命名';
    rename.addEventListener('click', () => {
      actions.open = false;
      showForm(project, trigger);
    });
    const download = document.createElement('button');
    download.type = 'button';
    download.textContent = '下载备份';
    download.addEventListener('click', async () => {
      actions.open = false;
      trigger.focus();
      download.disabled = true;
      try { await local.exportProject(project); }
      catch (error) { showFeedback(error.message || '无法下载项目备份，请重试。'); }
      finally { download.disabled = false; }
    });
    actions.addEventListener('keydown', event => {
      if (event.key === 'Escape' && actions.open) {
        actions.open = false;
        trigger.focus();
      }
    });
    panel.append(rename, download);
    actions.append(trigger, panel);

    detail.append(heading, time);
    link.append(detail);
    item.append(select, link, actions);
    loadCover(preview, project, version);
    return item;
  }

  function render() {
    const projects = store.list();
    for (const id of [...selected]) {
      if (!projects.some(project => project.id === id)) selected.delete(id);
    }
    const query = search.value.trim().toLocaleLowerCase('zh-CN');
    const matches = projects.filter(project => project.name.toLocaleLowerCase('zh-CN').includes(query));
    if (sort.value === 'name') matches.sort((a, b) => compareNames(a.name, b.name));

    const version = ++coverVersion;
    releaseCovers();
    const cards = matches.map(project => makeCard(project, version));
    grid.replaceChildren(...cards);
    applyActivity(matches, cards, version);
    grid.hidden = !matches.length;
    empty.hidden = Boolean(matches.length);
    emptyTitle.textContent = query ? '找不到匹配的项目' : '还没有项目';
    emptyDescription.textContent = query ? '试试其他关键词。' : '画一张草图或导入图片，开始探索方案。';
    emptyAction.textContent = query ? '清除搜索' : '新建项目';
    syncSelection();
  }

  clearSelection.addEventListener('click', () => {
    selected.clear();
    syncSelection();
  });

  deleteSelected.addEventListener('click', () => {
    const names = store.list().filter(project => selected.has(project.id)).map(project => project.name);
    if (!names.length) return;
    deleteMessage.textContent = names.length === 1
      ? '确定要删除「' + names[0] + '」吗？删除后无法恢复。'
      : '确定要删除所选的 ' + names.length + ' 个项目吗？删除后无法恢复。';
    deleteError.hidden = true;
    deleteFocus = document.activeElement;
    deleteDialog.showModal();
  });

  document.getElementById('cancel-delete').addEventListener('click', () => deleteDialog.close());
  deleteDialog.addEventListener('close', () => {
    if (deleteFocus?.isConnected) deleteFocus.focus();
    deleteFocus = null;
  });
  deleteForm.addEventListener('submit', async event => {
    event.preventDefault();
    const targets = [...selected];
    confirmDelete.disabled = true;
    let removed = 0;
    let failure = null;
    for (const id of targets) {
      try {
        await store.remove(id);
        selected.delete(id);
        removed += 1;
      } catch (error) { failure = error; break; }
    }
    confirmDelete.disabled = false;
    render();
    if (removed) showFeedback(removed === 1 ? '已删除 1 个项目。' : '已删除 ' + removed + ' 个项目。');
    if (failure) {
      deleteError.textContent = failure.message || '无法删除项目，请重试。';
      deleteError.hidden = false;
      return;
    }
    deleteDialog.close();
  });

  newFile.addEventListener('click', () => showForm(null, newFile));
  emptyAction.addEventListener('click', () => {
    if (!search.value.trim()) {
      showForm(null, emptyAction);
      return;
    }
    search.value = '';
    render();
    search.focus();
  });
  search.addEventListener('input', render);
  sort.addEventListener('change', render);
  document.addEventListener('click', event => {
    for (const actions of grid.querySelectorAll('.file-actions[open]')) {
      if (!actions.contains(event.target)) actions.open = false;
    }
  });
  document.getElementById('cancel-file').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (previousFocus?.isConnected) previousFocus.focus();
    else if (editing) {
      const next = [...grid.querySelectorAll('[data-project-id]')].find(link => link.dataset.projectId === editing.id);
      (next || search).focus();
    }
    previousFocus = null;
  });
  canvasAspect?.addEventListener('change', syncCanvasFields);
  canvasWidth?.addEventListener('input', syncCanvasFields);
  canvasHeight?.addEventListener('input', syncCanvasFields);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    if (!name) {
      formError.textContent = '请输入项目名称。';
      formError.hidden = false;
      nameInput.focus();
      return;
    }

    let canvasSpec = null;
    if (!editing) {
      const aspect = canvasAspect ? canvasAspect.value : '4:3';
      try {
        canvasSpec = store.resolveCanvasSize({
          aspect,
          width: canvasWidth?.value,
          height: canvasHeight?.value
        });
      } catch (error) {
        formError.textContent = error.message || '请检查画布尺寸。';
        formError.hidden = false;
        if (aspect === 'custom') {
          const w = Number(canvasWidth?.value?.trim());
          const widthValid = Number.isInteger(w) && w >= 64 && w <= 4096;
          (widthValid && canvasHeight ? canvasHeight : canvasWidth)?.focus();
        }
        return;
      }
    }

    confirm.disabled = true;
    try {
      if (!editing) {
        const category = document.getElementById('brief-category').value.trim();
        const text = document.getElementById('brief-text').value.trim();
        const flowBrief = (category || text) ? { category, text } : null;
        const project = await store.create(name, { flowBrief, canvas: canvasSpec });
        // 产品方向同时存入项目记录与地址参数，确保工作台和后续所有阶段都能稳定读取并编辑。
        const brief = flowBrief ? '&brief=' + encodeURIComponent(JSON.stringify(flowBrief)) : '';
        window.location.assign(fileLink(project.id) + brief);
        return;
      }
      if (!await store.rename(editing.id, name)) throw new Error('这个项目已不存在。');
      showFeedback('已重命名为「' + name + '」。');
      render();
      dialog.close();
    } catch (error) {
      formError.textContent = error.message || '无法保存项目名称。';
      formError.hidden = false;
    } finally {
      confirm.disabled = false;
    }
  });
  window.addEventListener('pagehide', () => {
    ++coverVersion;
    releaseCovers();
  });
  function renderLegacy() {
    const missing = local.legacyList().filter(project => !store.get(project.id));
    legacySection.hidden = !missing.length;
    legacyList.replaceChildren(...missing.map(project => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = project.name;
      const actions = document.createElement('div');
      actions.className = 'legacy-item-actions';
      const save = document.createElement('button');
      save.className = 'button button-secondary';
      save.type = 'button';
      save.textContent = '下载备份';
      const migrate = save.cloneNode();
      migrate.textContent = '迁入工作区';
      save.setAttribute('aria-label', '下载「' + project.name + '」的备份');
      migrate.setAttribute('aria-label', '迁入「' + project.name + '」');
      save.addEventListener('click', () => legacyAction(async () => {
        await local.exportLegacy(project);
        showFeedback('已生成「' + project.name + '」的备份。');
      }, [save, migrate]));
      migrate.addEventListener('click', () => legacyAction(async () => {
        const result = await local.importLegacy(project);
        showFeedback(result.created ? '已迁入「' + result.project.name + '」。' : '此项目已在工作区。');
        renderLegacy();
        render();
      }, [save, migrate]));
      actions.append(save, migrate);
      row.append(label, actions);
      return row;
    }));
  }

  async function legacyAction(action, controls) {
    controls.forEach(button => button.disabled = true);
    try { await action(); }
    catch (error) { showFeedback(error.message); }
    finally { controls.forEach(button => button.disabled = false); }
  }

  importFile.addEventListener('click', () => backupFile.click());
  backupFile.addEventListener('change', () => {
    const file = backupFile.files[0];
    backupFile.value = '';
    if (!file) return;
    void legacyAction(async () => {
      const result = await local.importBackup(await local.readBackup(file));
      showFeedback(result.created ? '已导入「' + result.project.name + '」。' : '此项目已存在，已保留当前版本。');
      renderLegacy();
      render();
    }, [importFile]);
  });

  local.ready.then(() => {
    accountStatus.hidden = true;
    document.getElementById('local-files').hidden = false;
    renderLegacy();
    render();
  }).catch(error => { accountStatus.textContent = error.message; });
})();
