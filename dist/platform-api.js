(() => {
  'use strict';
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function' && typeof crypto.getRandomValues === 'function') {
    crypto.randomUUID = () => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
      return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
    };
  }
  const isHttpPage = typeof window !== 'undefined' && window.location
    && (window.location.protocol === 'http:' || window.location.protocol === 'https:');
  const isRemoteHost = isHttpPage && !['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname);
  const useSameOriginProxy = isHttpPage && window.location.port !== '8882';
  const origin = useSameOriginProxy ? window.location.origin : 'http://127.0.0.1:8882';
  const apiPrefix = useSameOriginProxy ? '/api/image-api/' : origin + '/api/';

  async function request(route,body,{signal,image=false}={}){
    const options={cache:'no-store',signal,...(useSameOriginProxy?{credentials:'same-origin'}:{})};
    if(body!==undefined) Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    let response;
    try { response=await fetch(apiPrefix+route,options); }
    catch(error){
      signal?.throwIfAborted();
      throw new Error(isRemoteHost?'无法连接物映出图后台，请确认分享端已启动物映。':'无法连接物映后台，请启动「启动出图后台.cmd」。');
    }
    if(!response.ok){
      if(response.status===404&&route==='image-profiles') throw new Error('后台还未加载当前版本，请重新启动出图后台。');
      const payload=await response.json().catch(()=>null);
      throw new Error(payload?.error||'物映后台返回 HTTP '+response.status+'。');
    }
    return image?response.blob():response.json();
  }

  async function list(options){
    const result=await request('image-profiles',undefined,options);
    if(!Array.isArray(result.profiles)) throw new Error('无法读取图片接口列表。');
    return result.profiles;
  }

  async function getProfile(id,options){
    const profiles=await list(options);
    const profile=profiles.find(item=>item.id===id);
    if(!profile?.edit||!profile.ready) throw new Error('请在「设置」选择已配置密钥的图片编辑接口。');
    return profile;
  }

  async function getApilioProfile(preferred,options){
    const hosts=new Set(['apilio.ai','api.apilio.ai','apicn.apilio.ai']);
    const profiles=(await list(options)).filter(profile=>{
      if(!profile.ready||!profile.edit) return false;
      try{const url=new URL(profile.baseUrl);return url.protocol==='https:'&&hosts.has(url.hostname);}catch{return false;}
    });
    const profile=profiles.find(item=>item.id===preferred)||profiles[0];
    if(!profile) throw new Error('请在出图后台保存已启用图片编辑的 apilio.ai 接口与有效密钥。');
    return profile;
  }

  async function fillSelect(select,preferred,options){
    const profiles=await list(options);
    options?.signal?.throwIfAborted();
    select.replaceChildren(new Option('选择已添加的接口',''));
    for(const profile of profiles){
      const label=profile.name+' · '+profile.model+(!profile.ready?'（缺少密钥）':!profile.edit?'（仅文生图）':'');
      const option=new Option(label,profile.id);
      option.disabled=!profile.ready||!profile.edit;
      select.add(option);
    }
    const selected=profiles.find(profile=>profile.id===preferred&&profile.ready&&profile.edit)
      ||profiles.find(profile=>profile.ready&&profile.edit);
    select.value=selected?.id||'';
    return profiles;
  }

  window.WuyingPlatformApi={origin,request,list,getProfile,getApilioProfile,fillSelect};
})();

