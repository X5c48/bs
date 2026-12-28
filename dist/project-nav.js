(() => {
  'use strict';
  const params=new URLSearchParams(location.search);
  const project=params.get('project');
  const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  const back=document.getElementById('settingsReturn');
  const allowed=['workbench.html','image-studio.html','shape-studio.html'];
  if(back && allowed.includes(params.get('from')) && project){
    const url=new URL(params.get('from'),location.href);
    for(const key of ['project','asset','stage']) if(params.has(key))url.searchParams.set(key,params.get(key));
    back.href=url;
    back.textContent='返回编辑';
  }
  for(const a of document.querySelectorAll('a[href^="admin.html"]')){
    a.hidden=!local;
    if(!local || !project)continue;
    const update=()=>{
      const url=new URL(a.href);
      url.searchParams.set('from',location.pathname.split('/').pop());
      const current=new URLSearchParams(location.search);
      for(const key of ['asset','stage'])url.searchParams.delete(key);
      for(const key of ['project','asset','stage'])if(current.has(key))url.searchParams.set(key,current.get(key));
      const selected=document.querySelector('.wb-asset[data-selected=true]');
      if(selected?.dataset.asset)url.searchParams.set('asset',selected.dataset.asset);
      a.href=url;
    };
    update();
    a.addEventListener('click',update);
  }

  const saved=document.getElementById('navSaved');
  let pending=0,failed=false;
  function ready(){
    if(!saved)return;
    saved.textContent=pending?'正在保存':failed?'保存失败':'已保存';
    saved.dataset.state=pending?'saving':failed?'error':'saved';
  }
  function track(write){
    if(!saved)return;
    pending++;
    ready();
    function finish(error){pending--;failed=error;ready();}
    write.then(()=>finish(false),()=>finish(true));
  }
  if(saved)window.addEventListener('beforeunload',event=>{
    if(pending||failed){event.preventDefault();event.returnValue='';}
  });

  // Keep source files, saved variants and unpromoted generation outputs in one project view.
  function assets(read,store){
    const trigger=document.querySelector('.wy-assets');
    const drawer=document.createElement('dialog');
    drawer.id='projectAssets';
    drawer.className='wy-drawer';
    drawer.setAttribute('aria-labelledby','assetHeading');
    drawer.innerHTML='<header><strong id="assetHeading">项目资产</strong><button type="button" aria-label="关闭项目资产">×</button></header>'+
      '<input type="search" aria-label="搜索项目资产" placeholder="搜索方案或来源">'+
      '<div role="group" aria-label="资产分类"></div><p role="status"></p><ul></ul>';
    document.body.append(drawer);
    const search=drawer.querySelector('input'), filters=drawer.querySelector('div');
    const list=drawer.querySelector('ul'), status=drawer.querySelector('p');
    const urls=new Set();
    let tab='全部', rows=[], observer, revision=0;
    const route=(page,asset,options={})=>page+'.html?'+new URLSearchParams({project,asset,...options});
    function collect({assets,jobs}){
      const entries=[];
      for(const item of Object.values(assets)){
        const video=item.mediaType==='video';
        const parts=!!item.draft;
        const kind=video?'视频':parts?'部件方案':item.variant?'造型变体':item.jobId?'生成图':
          item.layers?.some(l=>l.kind==='image')?'参考图':'草图';
        const tags=['全部',item.jobId||item.variant||video?'生成记录':'草图与素材'];
        if(parts)tags.push('部件方案');
        if(item.adopted)tags.push('已采用');
        const actions=[];
        if(!video)actions.push(['继续编辑',route(parts?'shape-studio':'image-studio',item.id,parts?{}:{stage:'explore'})]);
        if(parts)actions.push(['部件对照',route('shape-studio',item.id)+'#shapeComparison']);
        const job=jobs[item.jobId];
        if(job && !video && assets[job.sourceId] && job.outputs?.some(o=>o.blobId&&!o.removedFromResults))
          actions.push(['对照',compareUrl(job,item.id)]);
        actions.push([video?'播放':'定位',route('workbench',item.id)]);
        const blob=()=>video?store.getBlob(item.videoBlobId):window.WuyingWorkspaceComposite.toPng(item,store,{includeDraft:parts});
        entries.push({name:item.name,kind,tags,actions,blob,video,time:item.updatedAt||item.createdAt,
          preview:()=>window.WuyingWorkspaceComposite.toFastBlob(item,store,{maxDim:256,includeDraft:parts})});
      }
      function compareUrl(job,compareOutput){
        return route('image-studio',job.sourceId,{compare:job.id,compareOutput,stage:job.kind==='view'?'render':'explore'});
      }
      for(const job of Object.values(jobs)){
        if(job.kind==='video')continue;
        for(const output of job.outputs||[]){
          if(!output.blobId||output.removedFromResults||assets[output.id])continue;
          const actions=assets[job.sourceId]?[['查看对照',compareUrl(job,output.id)]]:[];
          const blob=()=>store.getBlob(output.blobId);
          entries.push({name:output.name||'生成结果',kind:job.sourceName||'生成图',tags:['全部','生成记录'],
            actions,blob,preview:blob,time:job.createdAt});
        }
      }
      return entries.sort((a,b)=>(b.time||0)-(a.time||0));
    }
    function release(){
      revision++;
      observer?.disconnect();
      for(const url of urls)URL.revokeObjectURL(url);
      urls.clear();
      list.replaceChildren();
    }
    async function download(row,button){
      button.disabled=true;
      try{
        const blob=await row.blob();
        if(!blob)throw new Error('找不到素材');
        const a=document.createElement('a');
        a.href=URL.createObjectURL(blob);
        const ext=({'image/jpeg':'jpg','image/webp':'webp','video/webm':'webm','video/mp4':'mp4'})[blob.type]|| (row.video?'mp4':'png');
        a.download=row.name+'.'+ext;
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),5000);
      }catch(error){status.textContent='导出失败，'+error.message;}
      finally{button.disabled=false;}
    }
    function render(){
      release();
      const token=revision;
      const term=search.value.trim().toLowerCase();
      const visible=rows.filter(row=>row.tags.includes(tab)&&(row.name+' '+row.kind).toLowerCase().includes(term));
      for(const b of filters.children)b.setAttribute('aria-pressed',String(b.textContent===tab));
      status.textContent=visible.length?visible.length+' 项 · 最近更新优先':term?'没有匹配的资产':({
        '全部':'画草图或导入图片后，项目资产会显示在这里。',
        '草图与素材':'还没有草图或导入的图片。','生成记录':'生成候选或造型变体后，在这里查看。',
        '部件方案':'在造型推敲中创建部件后，在这里对照。','已采用':'在工作台选中方案，点击「标记为采用」。'
      })[tab];
      observer=new IntersectionObserver(entries=>{
        for(const entry of entries){
          if(!entry.isIntersecting||token!==revision)continue;
          const box=entry.target;
          observer.unobserve(box);
          const row=visible[box.dataset.index];
          row.preview().then(blob=>{
            if(token!==revision||!blob)return;
            const img=new Image();img.alt='';img.src=URL.createObjectURL(blob);
            urls.add(img.src);box.replaceChildren(img);
          }).catch(()=>{box.textContent='暂无预览';});
        }
      },{root:list,rootMargin:'100px'});
      visible.forEach((row,index)=>{
        const li=document.createElement('li');
        li.innerHTML='<div class="wy-thumb"></div><div><small></small><strong></strong><footer></footer></div>';
        li.querySelector('small').textContent=row.kind+(row.tags.includes('已采用')?' · 已采用':'');
        li.querySelector('strong').textContent=row.name;
        const footer=li.querySelector('footer');
        for(const [text,url] of row.actions){
          const a=document.createElement('a');a.href=url;a.textContent=text;footer.append(a);
        }
        const save=document.createElement('button');save.type='button';save.textContent='导出';
        save.onclick=()=>download(row,save);
        footer.append(save);
        list.append(li);
        const box=li.firstChild;
        if(row.video)box.textContent='视频';
        else{box.dataset.index=index;observer.observe(box);}
      });
      list.scrollTop=0;
    }
    for(const label of ['全部','草图与素材','生成记录','部件方案','已采用']){
      const button=document.createElement('button');
      button.textContent=label;button.type='button';
      button.onclick=()=>{tab=label;render();};
      filters.append(button);
    }
    search.oninput=render;
    drawer.onkeydown=e=>e.stopPropagation();
    drawer.querySelector('header button').onclick=()=>drawer.close();
    drawer.addEventListener('click',e=>{
      if(e.target===drawer&&e.clientX<drawer.getBoundingClientRect().left)drawer.close();
    });
    drawer.onclose=()=>{release();rows=[];trigger.focus();};
    trigger.setAttribute('aria-controls',drawer.id);
    trigger.disabled=false;
    trigger.onclick=()=>{
      rows=collect(read());search.value='';tab='全部';drawer.showModal();render();search.focus();
    };
  }
  window.WuyingNav={assets,track,ready};
})();
