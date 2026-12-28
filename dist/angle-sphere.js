// 阶段 5：角度球。球面拖动控制水平方位角（0–360）与俯仰角（-85–85），
// 映射到现有 11 档视角预设，松手即按该视角渲染（Krea 式即拖即渲）。
(() => {
  'use strict';
  const svgNS = 'http://www.w3.org/2000/svg';
  // 8 个水平方位扇区（正视 = 0°，顺时针）。
  const directions = [
    [0, 'front'], [45, 'front-right'], [90, 'right'], [135, 'rear-right'],
    [180, 'rear'], [225, 'rear-left'], [270, 'left'], [315, 'front-left']
  ];
  const elevationBands = { overhead: 55, high: 25, low: -55 };

  function wrapAngle(value) {
    if (!Number.isFinite(value)) return 0;
    return ((value % 360) + 360) % 360;
  }
  function clampEl(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(-85, Math.min(85, Math.round(value)));
  }

  // 视角映射：俯仰超过 55° 直接顶视 / 底视；25–55° 且朝向前半区用「前上方」；
  // 其余按最近水平方位。返回的 view 与 WuyingWorkflow.viewPresets 的键一致。
  function mapToView(azimuth, elevation) {
    const az = wrapAngle(azimuth), el = clampEl(elevation);
    const dir = directions.reduce((best, [deg, key]) => {
      const delta = Math.min(Math.abs(az - deg), 360 - Math.abs(az - deg));
      return delta < best.delta ? { delta, key } : best;
    }, { delta: 999, key: 'front' });
    // 「前上方」只对前向扇区有意义；侧向 / 后向忽略俯仰，回落到水平方位。
    const facingFront = ['front', 'front-left', 'front-right'].includes(dir.key);
    if (el > elevationBands.overhead) return { view: 'top', azimuth: az, elevation: el, direction: dir.key };
    if (el < elevationBands.low) return { view: 'bottom', azimuth: az, elevation: el, direction: dir.key };
    if (el > elevationBands.high && facingFront) return { view: 'elevated', azimuth: az, elevation: el, direction: dir.key };
    return { view: dir.key, azimuth: az, elevation: el, direction: dir.key };
  }

  function normalize(value) {
    const az = wrapAngle(value?.azimuth), el = clampEl(value?.elevation);
    return { azimuth: az, elevation: el };
  }

  function signedAzimuth(azimuth) {
    const az = Math.round(wrapAngle(azimuth));
    return az > 180 ? az - 360 : az;
  }

  const directionNames = {
    front: '正视', 'front-right': '右前', right: '右侧', 'rear-right': '右后',
    rear: '后视', 'rear-left': '左后', left: '左侧', 'front-left': '左前',
    top: '顶视', bottom: '底视', elevated: '前上方'
  };

  function formatReadout(azimuth, elevation) {
    const mapped = mapToView(azimuth, elevation);
    const sAz = signedAzimuth(azimuth);
    const el = clampEl(elevation);
    const azStr = sAz > 0 ? '+' + sAz + '°' : sAz + '°';
    const elStr = el > 0 ? '+' + el + '°' : el + '°';
    const label = directionNames[mapped.view] || '正视';
    return label + ' ' + azStr + ' · 俯仰 ' + elStr;
  }

  // 将球面精确坐标（azimuth 0–360°、elevation -85–+85°）翻译为无歧义的相机方位、主体朝向与透视指令。
  // 约定与球体 3D 预览及 structureSketchBlob 完全一致：
  //   azimuth 0° = 正视；+45° = 相机向右前旋转 45°（看到正面与右侧面，主体前端朝画面左下方）；
  //   azimuth 90° = 右侧正视（主体朝左）；180° = 后视；270° = 左侧正视（主体朝右）；315° = 左前；
  //   elevation > 0° = 高机位俯拍（可见顶面）；0° = 严格平视；< 0° = 低机位仰拍（可见底面）。
  function describeCameraAngle(azimuth, elevation, { lang = 'zh' } = {}) {
    const az = Math.round(wrapAngle(azimuth));
    const el = clampEl(elevation);
    const signedAz = az > 180 ? az - 360 : az; // -180..+180，正值=相机偏右，负值=相机偏左
    const absAz = Math.abs(signedAz);
    const absEl = Math.abs(el);
    if(absEl>=65){
      if(lang==='en')return `Strict camera match — ${el>0?'overhead top-down view':'underside view'}, azimuth ${az} deg, elevation ${el} deg. Keep the ${el>0?'top':'bottom'} plane dominant with zero roll.`;
      return `${el>0?'高位俯视，以顶面为主':'低位仰视，以底面为主'}，水平方位 ${az}°，俯仰 ${el}°，保持零滚转。`;
    }
    if (lang === 'en') {
      let horiz;
      if (absAz <= 8) horiz = 'straight-on front view (azimuth 0 deg), camera directly in front of the product, symmetrical front face';
      else if (absAz >= 172) horiz = 'straight-on rear view (azimuth 180 deg), camera directly behind the product facing its back';
      else if (signedAz > 0 && absAz < 78) horiz = `front-right three-quarter view (camera orbited ${absAz} deg to the viewer's right of front, azimuth ${az} deg), showing both the front face and the right flank, with the product front angled toward the lower-left of the frame (do NOT mirror to the left side)`;
      else if (signedAz > 0 && absAz <= 102) horiz = `pure right-side profile view (camera at azimuth ${az} deg on the viewer's right), showing the full right profile with the product facing left`;
      else if (signedAz > 0) horiz = `rear-right three-quarter view (camera orbited ${az} deg to the rear-right), showing the back and right flank of the product`;
      else if (absAz < 78) horiz = `front-left three-quarter view (camera orbited ${absAz} deg to the viewer's left of front, azimuth ${az} deg), showing both the front face and the left flank, with the product front angled toward the lower-right of the frame (do NOT mirror to the right side)`;
      else if (absAz <= 102) horiz = `pure left-side profile view (camera at azimuth ${az} deg on the viewer's left), showing the full left profile with the product facing right`;
      else horiz = `rear-left three-quarter view (camera orbited to azimuth ${az} deg on the rear-left), showing the back and left flank of the product`;

      let pitch;
      if (absEl <= 6) pitch = 'strictly eye-level camera (elevation 0 deg), horizontal camera axis, zero upward or downward tilt';
      else if (el > 6) pitch = `elevated high-angle camera (elevation +${el} deg above eye level looking downward), clearly revealing the top surfaces with realistic downward perspective convergence`;
      else pitch = `low-angle camera (elevation ${el} deg below eye level looking upward), revealing lower surfaces with natural upward perspective`;

      return `Strict camera match — ${horiz}; ${pitch}. Exact spherical coordinates: azimuth ${az} deg, elevation ${el >= 0 ? '+' + el : el} deg, zero camera roll, consistent 70mm industrial studio lens perspective and ground plane.`;
    }

    let horizZh;
    if (absAz <= 8) horizZh = '正视机位（水平方位 0°），相机正对产品正面居中拍摄，左右严格对称';
    else if (absAz >= 172) horizZh = '后视机位（水平方位 180°），相机位于产品正后方，完整展示产品背面结构';
    else if (signedAz > 0 && absAz < 78) horizZh = `右前视角（相机向右水平旋转 ${absAz}°，方位角 ${az}°），同时展示产品正面与右侧面，产品前端朝向画面左下方，严禁左右镜像翻转`;
    else if (signedAz > 0 && absAz <= 102) horizZh = `右侧正侧视（水平方位 ${az}°），垂直展示产品完整右侧轮廓，产品前端朝左`;
    else if (signedAz > 0) horizZh = `右后视角（相机绕至右后方，水平方位 ${az}°），展示产品背面与右侧面`;
    else if (absAz < 78) horizZh = `左前视角（相机向左水平旋转 ${absAz}°，方位角 ${az}°），同时展示产品正面与左侧面，产品前端朝向画面右下方，严禁左右镜像翻转`;
    else if (absAz <= 102) horizZh = `左侧正侧视（水平方位 ${az}°），垂直展示产品完整左侧轮廓，产品前端朝右`;
    else horizZh = `左后视角（相机绕至左后方，水平方位 ${az}°），展示产品背面与左侧面`;

    let pitchZh;
    if (absEl <= 6) pitchZh = '严格平视高度（俯仰角 0°），视平线水平无俯仰倾斜';
    else if (el > 6) pitchZh = `高机位俯拍视角（俯仰角 +${el}° 向下俯视），清晰展现产品顶面与上方结构，呈现自然真实的俯视透视汇聚`;
    else pitchZh = `低机位仰拍视角（俯仰角 ${el}° 向上仰视），展现产品下部轮廓与仰视透视张力`;

    return `严格匹配指定相机机位（水平 ${az}°、俯仰 ${el >= 0 ? '+' + el : el}°）：${horizZh}；${pitchZh}。机身零滚转倾斜，采用专业 70mm 工业产品摄影透视与稳定地面透视关系，主体朝向、旋转角度与俯仰关系必须与目标角度完全一致。`;
  }

  // 球面正交投影：把手 x = cx + R·cos(el)·sin(az)，y = cy − R·sin(el)。
  // 正视（az 0）与后视（az 180）投影都落在圆心，用朝向深度区分把手大小。
  function handlePoint(azimuth, elevation, size) {
    const az = wrapAngle(azimuth) * Math.PI / 180, el = clampEl(elevation) * Math.PI / 180;
    const c = size / 2, radius = size * .38;
    return { x: c + radius * Math.cos(el) * Math.sin(az), y: c - radius * Math.sin(el) };
  }
  // 朝向深度：1 = 正对观察者（正视），-1 = 背对（后视）。
  function facing(azimuth, elevation) {
    const az = wrapAngle(azimuth) * Math.PI / 180, el = clampEl(elevation) * Math.PI / 180;
    return Math.cos(el) * Math.cos(az);
  }

  function create({ size = 148, onChange = () => {}, getParts = () => [], renderSubject, label = '视角球' } = {}) {
    size = Math.max(96, size);
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
    svg.setAttribute('role', 'application');
    svg.setAttribute('aria-label', label);
    svg.classList.add('angle-sphere');
    const circle = tag('circle', { cx: size / 2, cy: size / 2, r: size * .38, class: 'sphere-body' });
    const equator = tag('ellipse', { cx: size / 2, cy: size / 2, rx: size * .38, ry: size * .12, class: 'sphere-line' });
    const meridian = tag('ellipse', { cx: size / 2, cy: size / 2, rx: size * .12, ry: size * .38, class: 'sphere-line' });
    const crossV = tag('line', { x1: size / 2, y1: size * .12, x2: size / 2, y2: size * .88, class: 'sphere-line' });
    const crossH = tag('line', { x1: size * .12, y1: size / 2, x2: size * .88, y2: size / 2, class: 'sphere-line' });
    const handle = tag('circle', { r: Math.max(9, size * .075), class: 'sphere-handle' });
    const readout = tag('text', { x: size / 2, y: size - 6, class: 'sphere-readout', 'text-anchor': 'middle' });
    const subject=tag('g',{'class':'sphere-subject','aria-hidden':'true'});
    svg.append(circle,equator,meridian,crossV,crossH,subject,handle,readout);
    const state = { azimuth: 0, elevation: 0 };
    let pointerId=null;

    function tag(name, attrs) {
      const node = document.createElementNS(svgNS, name);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      return node;
    }
    // Curved assemblies need the actual depth buffer to show openings.
    // Coalesce drag events so thumbnails never build up behind the main mold.
    let pending,painting=false;
    async function paintSubject(){
      if(painting)return;
      painting=true;
      try{
        while(pending){
          const request=pending;
          let result;
          try{
            result=await request.paint();
            if(pending!==request)continue;
            if(!result?.bitmap){subject.replaceChildren();continue}
            const canvas=document.createElement('canvas');
            canvas.width=canvas.height=size;
            canvas.getContext('2d').drawImage(result.bitmap,0,0,size,size);
            subject.replaceChildren(tag('image',{x:size*.14,y:size*.14,width:size*.72,height:size*.72,href:canvas.toDataURL()}));
          }catch{
            if(pending===request)subject.replaceChildren();
          }finally{
            result?.bitmap?.close();
            if(pending===request)pending=null;
          }
        }
      }finally{painting=false}
    }
    function syncSubject(){
      const model=window.WuyingShapeModel,parts=getParts();
      const paint=renderSubject?.(parts,size,state.azimuth,state.elevation);
      pending=paint?{paint}:null;
      if(pending){void paintSubject();return}
      if(!model||!parts.length){subject.replaceChildren();return;}
      const boxes=parts.map(p=>model.outlineBounds(p)),depth=model.depthSpan(parts);
      const cx=(Math.min(...boxes.map(b=>b.x))+Math.max(...boxes.map(b=>b.x+b.width)))/2;
      const cy=(Math.min(...boxes.map(b=>b.y))+Math.max(...boxes.map(b=>b.y+b.height)))/2;
      const cz=(depth.min+depth.max)/2;
      const az=-state.azimuth*Math.PI/180,el=state.elevation*Math.PI/180;
      let radius=1;
      const faces=[];
      for(const part of parts){
        const centered={...part,x:part.x-cx,y:part.y-cy,z:part.z-cz};
        const farZ=Math.abs(centered.z)+centered.depth/2;
        for(const p of model.polygon(centered)) radius=Math.max(radius,Math.hypot(p.x,p.y,farZ));
        faces.push(...model.blockFaces(centered,az,el));
      }
      const scale=size*.33/radius;
      const depthOf=face=>face.points.reduce((sum,p)=>sum+p.d,0)/face.points.length;
      subject.replaceChildren(...faces.sort((a,b)=>depthOf(b)-depthOf(a)).map(face=>{
        const tone=Math.round(90+150*face.shade);
        return tag('polygon',{points:face.points.map(p=>[size/2+p.x*scale,size/2+p.y*scale].join(',')).join(' '),
          fill:'rgb('+tone+','+tone+','+Math.min(255,tone+10)+')',stroke:'#646675','stroke-width':.45});
      }));
    }
    function sync() {
      syncSubject();
      const point = handlePoint(state.azimuth, state.elevation, size);
      handle.setAttribute('cx', point.x);
      handle.setAttribute('cy', point.y);
      // 把手大小随朝向：朝向观察者最大，背对最小，避免正视/后视投影重合时无法分辨。
      const depth = facing(state.azimuth, state.elevation);
      handle.setAttribute('r', Math.max(5, size * .075 * (.55 + .45 * depth)));
      handle.setAttribute('fill-opacity', String(.55 + .45 * (depth + 1) / 2));
      readout.textContent = formatReadout(state.azimuth, state.elevation);
      svg.setAttribute('aria-valuetext', readout.textContent);
    }
    // 轨道球拖动：水平位移转方位角，竖直位移转俯仰角（0.55°/px，Shift 加速）。
    let last = null;
    function fromEvent(event) {
      if (!last) return;
      const step = event.shiftKey ? 1.1 : .55;
      state.azimuth = wrapAngle(state.azimuth + (event.clientX - last.x) * step);
      state.elevation = clampEl(state.elevation - (event.clientY - last.y) * step);
      last = { x: event.clientX, y: event.clientY };
      sync();
    }
    svg.addEventListener('pointerdown', event => {
      if (event.button !== 0||pointerId!==null) return;
      pointerId=event.pointerId;
      last = { x: event.clientX, y: event.clientY };
      svg.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    svg.addEventListener('pointermove', event => { if (pointerId===event.pointerId) fromEvent(event); });
    const release = event => {
      if(pointerId!==event.pointerId) return;
      pointerId=null;
      last = null;
      onChange(read());
    };
    svg.addEventListener('pointerup', release);
    const cancel=()=>{pointerId=null;last=null;};
    svg.addEventListener('lostpointercapture',cancel);
    svg.addEventListener('pointercancel',cancel);
    svg.addEventListener('keydown', event => {
      const step = event.shiftKey ? 15 : 5;
      let handled = true;
      if (event.key === 'ArrowLeft') state.azimuth = wrapAngle(state.azimuth - step);
      else if (event.key === 'ArrowRight') state.azimuth = wrapAngle(state.azimuth + step);
      else if (event.key === 'ArrowUp') state.elevation = clampEl(state.elevation + step);
      else if (event.key === 'ArrowDown') state.elevation = clampEl(state.elevation - step);
      else handled = false;
      if (handled) { sync(); onChange(read()); event.preventDefault(); }
    });
    svg.tabIndex = 0;
    sync();
    const read = () => ({ azimuth: wrapAngle(state.azimuth), elevation: clampEl(state.elevation) });
    const set = (azimuth, elevation) => {
      state.azimuth = wrapAngle(normalize({ azimuth, elevation }).azimuth);
      state.elevation = clampEl(elevation);
      sync();
    };
    return { root: svg, read, set };
  }

  window.WuyingAngleSphere = { create, mapToView, normalize, signedAzimuth, formatReadout, handlePoint, facing, describeCameraAngle, directions, elevationBands };
})();
