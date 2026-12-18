// 앱 아이콘(web-dist로 복사되는 src/web/ui/public/devwiki.ico·favicon.png)을 다시 만든다. 의존성 없이 PNG를 직접 쓴다.
// 사용: node scripts/make-icon.cjs src/web/ui/public <미리보기 폴더>
const zlib=require('zlib'),fs=require('fs');
function crc32(buf){let c,crc=0xffffffff;for(let n=0;n<buf.length;n++){c=(crc^buf[n])&0xff;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;crc=(crc>>>8)^c;}return (crc^0xffffffff)>>>0;}
function chunk(type,data){const l=Buffer.alloc(4);l.writeUInt32BE(data.length);const td=Buffer.concat([Buffer.from(type),data]);const c=Buffer.alloc(4);c.writeUInt32BE(crc32(td));return Buffer.concat([l,td,c]);}
function rr(x,y,x0,y0,x1,y1,r){const cx=Math.min(Math.max(x,x0+r),x1-r),cy=Math.min(Math.max(y,y0+r),y1-r);return x>=x0&&x<=x1&&y>=y0&&y<=y1&&((x-cx)**2+(y-cy)**2<=r*r);}
function color(u,v){ // u,v in 0..1
  const blue=[37,99,235],white=[255,255,255],line=[37,99,235];
  if(!rr(u,v,0.02,0.02,0.98,0.98,0.2)) return null;
  if(rr(u,v,0.27,0.18,0.73,0.82,0.05)){
    for(const y of [0.36,0.5,0.64]){ if(rr(u,v,0.35,y-0.035,y===0.64?0.55:0.65,y+0.035,0.03)) return line; }
    return white;
  }
  return blue;
}
function png(size){const ss=4,raw=Buffer.alloc((size*4+1)*size);
  for(let y=0;y<size;y++){raw[y*(size*4+1)]=0;for(let x=0;x<size;x++){let r=0,g=0,b=0,a=0;
    for(let sy=0;sy<ss;sy++)for(let sx=0;sx<ss;sx++){const c=color((x+(sx+.5)/ss)/size,(y+(sy+.5)/ss)/size);if(c){r+=c[0];g+=c[1];b+=c[2];a++;}}
    const o=y*(size*4+1)+1+x*4;const n=ss*ss;raw[o]=a?Math.round(r/a):0;raw[o+1]=a?Math.round(g/a):0;raw[o+2]=a?Math.round(b/a):0;raw[o+3]=Math.round(255*a/n);}}
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(size,0);ihdr.writeUInt32BE(size,4);ihdr[8]=8;ihdr[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);}
const sizes=[16,32,48,256],imgs=sizes.map(png);
const head=Buffer.alloc(6);head.writeUInt16LE(0,0);head.writeUInt16LE(1,2);head.writeUInt16LE(sizes.length,4);
let off=6+16*sizes.length;const dir=[];
sizes.forEach((s,i)=>{const e=Buffer.alloc(16);e[0]=s>=256?0:s;e[1]=s>=256?0:s;e.writeUInt16LE(1,4);e.writeUInt16LE(32,6);e.writeUInt32LE(imgs[i].length,8);e.writeUInt32LE(off,12);off+=imgs[i].length;dir.push(e);});
fs.writeFileSync(process.argv[2]+'/devwiki.ico',Buffer.concat([head,...dir,...imgs]));
fs.writeFileSync(process.argv[2]+'/favicon.png',png(64));
fs.writeFileSync(process.argv[3]+'/icon-preview.png',png(256));
