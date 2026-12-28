import {surfaceMesh} from './studio-surfaces.js';
import {draw} from './sculta-geometry.js';

// Build a camera-specific product reference from the edited drawing. Only
// visible surface indices and normals cross the rasterizer boundary.
export function projectGrip(pieces,parts,finishes,camera,width,height){
  const center=(axis,extent)=>(Math.min(...parts.map(p=>p[axis]-p[extent]/2))+
    Math.max(...parts.map(p=>p[axis]+p[extent]/2)))/2;
  const cx=center('x','width'),cy=center('y','height'),cz=center('z','depth');
  const palette=new Map(finishes.map(f=>[f.id,f]));
  let radius=1;
  const objects=pieces.map((p,i)=>{
    const part=parts[p.source],binding=palette.get(part.id);
    const control=/^按键 /.test(part.suggestedName||part.name)||p.surface==='paddle'||
      p.surface==='vessel'&&p.width<parts[pieces[0].source].width*.26;
    const hex=binding?.color||part.color||part.sampledColor;
    const color=/^#[0-9a-f]{6}$/i.test(hex)?hex.slice(1).match(/../g).map(c=>parseInt(c,16)):
      control?[61,65,74]:[230,225,212];
    const x=p.x-cx,y=p.y-cy,z=p.z-cz;
    radius=Math.max(radius,Math.hypot(Math.abs(x)+p.width/2,Math.abs(y)+p.height/2,Math.abs(z)+p.depth/2));
    const material=binding?.material||part.material||'';
    return {...surfaceMesh({...p,x,y,z},i),color,metal:/金属|钢|铝|metal|steel/i.test(material)};
  });
  const ids=new Int16Array(width*height),normals=new Float32Array(ids.length*3);
  draw(objects,{width,height,azimuth:camera.azimuth,elevation:camera.elevation,
    radius:radius*.86,fitView:true,partIds:ids,surfaceNormals:normals});
  return {ids,normals,objects,width,height};
}

export function studioReference({ids,normals,objects,width:w,height:h}){
  const pixels=new Uint8ClampedArray(w*h*4);
  const reach=Math.max(2,Math.round(Math.min(w,h)*.009));
  const offsets=[1,-1,w,-w];
  const weights=Array.from({length:reach},(_,d)=>.15*(1-d/reach)**2);
  const bottom=Math.floor(ids.findLastIndex(id=>id>=0)/w);
  for(let i=0;i<ids.length;i++){
    const id=ids[i],x=i%w,y=Math.floor(i/w),j=i*4;
    pixels[j+3]=255;
    if(id<0){
      const u=(x/w-.49),v=(y-bottom)/h;
      const shade=229-15*y/h-58*Math.exp(-u*u*11-v*v*74)-58*Math.exp(-u*u*40-v*v*1100);
      pixels[j]=shade;pixels[j+1]=shade+1;pixels[j+2]=shade+4;
      continue;
    }
    const {color,metal}=objects[id];
    const a=normals[3*i],b=normals[3*i+1],c=normals[3*i+2];
    const len=Math.max(.001,Math.sqrt(a*a+b*b+c*c)),nx=a/len,ny=b/len,nz=c/len;
    const key=Math.max(0,-.46*nx-.74*ny-.49*nz),fill=Math.max(0,.8*nx-.6*nz);
    const rim=(1-Math.min(1,Math.abs(nz)))**4;
    const shine=Math.exp(-((nx+.32)**2*7+(ny+.47)**2*(metal?110:25)));
    // Fade once from the nearest contact in each direction. Sampling only
    // two distances left a second hard contour across adjoining surfaces.
    let occlusion=0;
    for(const delta of offsets){
      const limit=delta===1?w-1-x:delta===-1?x:delta===w?h-1-y:y;
      for(let step=1;step<=reach&&step<=limit;step++){
        const other=ids[i+delta*step];
        if(other===id)continue;
        if(other>=0)occlusion+=weights[step-1];
        break;
      }
    }
    // A broad reflected strip light also reads on nearly planar metal.
    // Only surface shading changes; coverage and part IDs stay untouched.
    const strip=metal?Math.exp(-(((x/w-.36)+.22*nx+.12*ny)**2)*110):0;
    const diffuse=(.66+.32*key+.15*fill-.10*ny)*(1-occlusion);
    const spec=(shine*(metal?120:30)+rim*22+strip*70)*(1-occlusion);
    for(let k=0;k<3;k++)pixels[j+k]=color[k]*diffuse+spec;
  }
  return pixels;
}

export async function prepareGrip(pieces,parts,finishes,camera,size){
  const {width,height}=size;
  const aa=width*height<=1100000?2:1;
  const projection=projectGrip(pieces,parts,finishes,camera,width*aa,height*aa);
  const buffer=new OffscreenCanvas(projection.width,projection.height);
  buffer.getContext('2d').putImageData(new ImageData(studioReference(projection),projection.width),0,0);
  const canvas=new OffscreenCanvas(width,height);
  canvas.getContext('2d').drawImage(buffer,0,0,width,height);
  return canvas.convertToBlob({type:'image/png'});
}
