(() => {
  'use strict';
  const viewer = 'https://hpeng3538.github.io/menu-link/';
  const relay = 'https://ntfy.sh';
  const lifetime = 2 * 60 * 60 * 1000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const oldHungerLabels = new Map([['light','不太饿'],['normal','有点饿'],['hungry','饿了'],['veryHungry','很饿']]);
  function isValidHunger(value) {
    if (typeof value==='number') return Number.isInteger(value) && value>=1 && value<=10;
    return typeof value==='string' && (/^(?:[1-9]|10)$/.test(value) || oldHungerLabels.has(value));
  }
  function hungerLabel(value) {
    return isValidHunger(value) ? oldHungerLabels.get(value) || String(value)+'/10' : '';
  }
  const presets = ['随意','清淡','鲜香','酸甜','香辣','汤汤水水'];
  const isServeTime = value => typeof value==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  function decode(text) {
    if (!/^[A-Za-z0-9_-]+$/.test(text)) throw Error('回复格式有误。');
    return Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
  }
  function checkToken(token) {
    if (typeof token!=='string' || !/^[A-Za-z0-9_-]{22}$/.test(token) || encode(decode(token))!==token) throw Error('问卷标识无效。');
  }
  function answers(input) {
    if (!input || !isValidHunger(input.hunger) || !['preset','custom'].includes(input.tasteMode) || typeof input.taste!=='string') throw Error('请填好开饭时的饥饿程度和想吃的口味。');
    const taste=input.taste.trim();
    if (!taste || [...taste].length>80 || /[\u0000-\u001f\u007f]/u.test(taste) || (input.tasteMode==='preset' && !presets.includes(taste))) throw Error('口味内容无效。');
    if (input.serveTime!==undefined && input.serveTime!=='' && !isServeTime(input.serveTime)) throw Error('请核对预计开饭时间。');
    return {hunger:String(input.hunger),taste,tasteMode:input.tasteMode,...(input.serveTime?{serveTime:input.serveTime}:{})};
  }
  const meals=['早餐','午餐','晚餐'];
  const dayMs=86400000;
  const noTime=24*60;
  // #q layout: reply secret (16 bytes), UTC meal day (4), serving minute (2),
  // meal and delivery mode (1), and expiry in Unix milliseconds (6), big-endian.
  function createSurvey({date,meal,time='',live=true}) {
    const midnight=Date.parse(date+'T00:00:00Z');
    if (typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(midnight)||
        new Date(midnight).toISOString().slice(0,10)!==date||!meals.includes(meal)||
        (time!==''&&!isServeTime(time))||typeof live!=='boolean') throw Error('请核对用餐日期和开饭时间。');
    const bytes=new Uint8Array(29),view=new DataView(bytes.buffer);
    const secret=bytes.subarray(0,16);
    crypto.getRandomValues(secret);
    const expiresAt=Date.now()+lifetime;
    view.setInt32(16,midnight/dayMs);
    view.setUint16(20,time?Number(time.slice(0,2))*60+Number(time.slice(3)):noTime);
    view.setUint8(22,meals.indexOf(meal)+(live?3:0));
    view.setUint16(23,Math.floor(expiresAt/2**32));
    view.setUint32(25,expiresAt%2**32);
    return {token:encode(secret),expiresAt,url:viewer+'?3#q'+encode(bytes)};
  }
  function readCompactSurvey(hash) {
    const match=typeof hash==='string'&&/^#q([A-Za-z0-9_-]{39})(?:\.p[A-Za-z0-9_-]{39,7000}|\.t1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,4000})?$/.exec(hash);
    if(!match) throw Error('问卷链接无效。');
    const encoded=match[1],bytes=decode(encoded),view=new DataView(bytes.buffer);
    const day=view.getInt32(16),minute=view.getUint16(20),mode=view.getUint8(22);
    const exp=view.getUint16(23)*2**32+view.getUint32(25);
    const date=new Date(day*dayMs);
    if(encode(bytes)!==encoded||minute>noTime||mode>=6||!exp||
        !Number.isFinite(date.valueOf())||date.getUTCFullYear()<0||date.getUTCFullYear()>9999) throw Error('问卷链接无效。');
    const time=minute===noTime?'':[Math.floor(minute/60),minute%60].map(n=>String(n).padStart(2,'0')).join(':');
    return {token:encode(bytes.subarray(0,16)),date:date.toISOString().slice(0,10),meal:meals[mode%3],time,exp,live:mode>=3};
  }
  function readSurveyReply(text,token) {
    checkToken(token);
    const words=typeof text==='string' && text.length<4096 && text.match(/\bKITCHEN1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{1,1600})(?![A-Za-z0-9_-])/);
    if (!words) throw Error('请粘贴她发来的完整回复。');
    if (words[1]!==token) throw Error('这是另一张问卷的回复。');
    return answers(JSON.parse(decoder.decode(decode(words[2]))));
  }
  async function encryptionKey(token,purpose) {
    checkToken(token);
    const bytes=await crypto.subtle.digest('SHA-256',encoder.encode('daily-kitchen/'+purpose+'/v1/encryption/'+token));
    return crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);
  }
  async function room(token) {
    checkToken(token);
    // The invitation secret stays in the fragment. The reply relay sees a derived topic.
    const [topicBytes,key]=await Promise.all([
      crypto.subtle.digest('SHA-256',encoder.encode('daily-kitchen/reply/v1/topic/'+token)),
      encryptionKey(token,'reply')
    ]);
    return {url:relay+'/kitchen-'+encode(new Uint8Array(topicBytes)),key};
  }
  function tasteOptions(rows) {
    if(!Array.isArray(rows)||!rows.length||rows.length>8)throw Error('问卷口味选项无效。');
    const seen=new Set();
    return rows.map(row=>{
      const label=typeof row==='string'?row:row?.label;
      const taste=typeof row==='string'?row:row?.taste;
      if(![label,taste].every(s=>typeof s==='string'&&s.trim()&&[...s].length<=80&&!/[\u0000-\u001f\u007f]/u.test(s))||seen.has(taste))throw Error('问卷口味选项无效。');
      seen.add(taste);
      return {label,taste};
    });
  }
  // Option text cannot contain controls. Use single-byte delimiters and preset codes
  // so a few short Chinese answers fit in a link without shipping a private dictionary.
  function packTasteOptions(rows) {
    return encoder.encode(tasteOptions(rows).map(({label,taste})=>{
      const index=presets.indexOf(taste);
      if(index>=0&&label===taste)return String.fromCharCode(8+index);
      return label===taste?taste:taste+'\x01'+label;
    }).join('\x00'));
  }
  function unpackTasteOptions(bytes) {
    return tasteOptions(decoder.decode(bytes).split('\x00').map(option=>{
      if(option.length===1&&option.charCodeAt(0)>=8&&option.charCodeAt(0)<8+presets.length)
        return presets[option.charCodeAt(0)-8];
      const parts=option.split('\x01');
      if(parts.length>2)throw Error('口味数据有误。');
      return {label:parts[1]??parts[0],taste:parts[0]};
    }));
  }
  // Wire vocabulary for ordinary cooking terms. Keep the order stable across
  // releases. Which terms appear, their order and any free text stay in the invite.
  const tasteWords=[...presets,...('、 ， , / 和 有 想 要 不 少 多 微 重 特 别 偏 一点 口味 '+
    '清爽 爽口 清香 咸鲜 鲜甜 鲜辣 麻辣 酸辣 酸香 蒜香 葱香 姜香 酱香 奶香 椒香 孜然 咖喱 烟熏 '+
    '咸 甜 酸 苦 辣 麻 鲜 香 淡 浓 爽 吃 好吃 香脆 酥脆 软糯 滑嫩 入味 下饭 锅气 '+
    '红烧 清蒸 水煮 香煎 烧烤 小炒 炖汤 凉拌 热汤 干拌 面 汤 粥 饭 '+
    '白 黑 红 青 黄 绿 辣椒 花椒 胡椒 柠檬 青柠 番茄 菌菇 松露 海鲜 鱼子酱 '+
    '鸡肉 牛肉 和牛 猪肉 鸭肉 鱼肉 虾仁 豆腐 蔬菜 鸡蛋 芝士 奶油 黄油 蒜 葱 姜').split(' ')];
  const tasteCodes=new Map(tasteWords.map((word,index)=>[word,index+3]));
  const longestWords=[...tasteWords].sort((a,b)=>b.length-a.length);
  const literalDecoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  function packShortTastes(rows) {
    const options=tasteOptions(rows);
    if(options.length===presets.length&&options.every(({taste,label},i)=>taste===presets[i]&&label===taste))return new Uint8Array();
    const bytes=[];
    function writeField(text){
      let literal='';
      function flush(){
        if(literal){bytes.push(2,...encoder.encode(literal),0);literal='';}
      }
      for(let i=0;i<text.length;){
        const word=longestWords.find(word=>text.startsWith(word,i));
        if(word){flush();bytes.push(tasteCodes.get(word));i+=word.length;}
        else{literal+=text[i++];}
      }
      flush();
    }
    for(const {label,taste} of options){
      if(label===taste&&tasteCodes.has(taste)){bytes.push(tasteCodes.get(taste));continue;}
      bytes.push(0);
      writeField(taste);
      if(label!==taste){bytes.push(1);writeField(label);}
      bytes.push(0);
    }
    return Uint8Array.from(bytes);
  }
  function unpackShortTastes(bytes) {
    if(!bytes.length)return tasteOptions(presets);
    const rows=[];
    let i=0;
    function readWord(code){
      const word=tasteWords[code-3];
      if(!word)throw Error('口味数据有误。');
      return word;
    }
    function readField(){
      let value='';
      while(i<bytes.length&&bytes[i]>1){
        const code=bytes[i++];
        if(code===2){
          const end=bytes.indexOf(0,i);
          if(end<=i)throw Error('口味数据有误。');
          value+=literalDecoder.decode(bytes.subarray(i,end));
          i=end+1;
        } else value+=readWord(code);
      }
      return value;
    }
    while(i<bytes.length){
      const code=bytes[i++];
      if(code!==0){rows.push(readWord(code));}
      else{
        const taste=readField();
        let label=taste;
        if(bytes[i]===1){i++;label=readField();}
        if(bytes[i++]!==0)throw Error('口味数据有误。');
        rows.push({label,taste});
      }
      if(rows.length>8)throw Error('口味数据有误。');
    }
    return tasteOptions(rows);
  }
  async function embedTasteOptions(url,options) {
    if(typeof url!=='string'||!['?2#q','?3#q'].some(version=>url.startsWith(viewer+version)))throw Error('问卷链接无效。');
    const hash=url.slice(url.indexOf('#')),{token,exp}=readCompactSurvey(hash);
    if(Date.now()>=exp)throw Error('问卷已到期。');
    const base=hash.split('.')[0],iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await encryptionKey(token,'taste-options');
    const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(base)},key,packTasteOptions(options));
    const sealed=new Uint8Array(iv.length+cipher.byteLength);
    sealed.set(iv);
    sealed.set(new Uint8Array(cipher),iv.length);
    return viewer+'?3'+base+'.p'+encode(sealed);
  }
  async function readEmbeddedTasteOptions(hash) {
    const {token,exp}=readCompactSurvey(hash);
    const separator=hash.indexOf('.');
    if(separator<0)return [];
    if(Date.now()>=exp)throw Error('问卷已到期。');
    const key=await encryptionKey(token,'taste-options');
    if(hash.startsWith('.t1.',separator)){
      const [,iv,cipher]=hash.slice(separator+1).split('.');
      const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(iv)},key,decode(cipher));
      const data=JSON.parse(decoder.decode(plain));
      if(data.expiresAt!==exp)throw Error('口味数据有误。');
      return tasteOptions(data.choices);
    }
    const sealed=decode(hash.slice(separator+2));
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:sealed.subarray(0,12),
      additionalData:encoder.encode(hash.slice(0,separator))},key,sealed.subarray(12));
    return unpackTasteOptions(plain);
  }

  // One sealed packet per invitation. A newly generated secret is used once under
  // this purpose; reissuing an old invitation instead supplies a fresh random IV.
  async function sealInvitation(data,choices,reissue) {
    const {token,date,meal,time,exp,live}=data;
    checkToken(token);
    const day=Date.parse(date+'T00:00:00Z')/dayMs;
    if(!Number.isInteger(day)||new Date(day*dayMs).toISOString().slice(0,10)!==date||
        !meals.includes(meal)||(time!==''&&!isServeTime(time))||typeof live!=='boolean'||
        !Number.isSafeInteger(exp)||exp<=Date.now()||exp>=2**48)throw Error('问卷时间无效。');
    const offset=day-Math.floor(exp/dayMs);
    const extended=offset < -127 || offset > 127;
    const tastes=packShortTastes(choices);
    const header=extended?13:9;
    const plain=new Uint8Array(header+tastes.length),view=new DataView(plain.buffer);
    view.setUint16(0,Math.floor(exp/2**32));
    view.setUint32(2,exp%2**32);
    const minute=time?Number(time.slice(0,2))*60+Number(time.slice(3)):noTime;
    view.setUint16(6,minute+2048*(meals.indexOf(meal)+(live?3:0)));
    view.setInt8(8,extended?-128:offset);
    if(extended)view.setInt32(9,day);
    plain.set(tastes,header);
    const prefix=reissue?'#s.':'#s';
    const iv=reissue?crypto.getRandomValues(new Uint8Array(12)):new Uint8Array(12);
    const key=await encryptionKey(token,reissue?'reissued-invite':'single-invite');
    const cipher=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,tagLength:96},key,plain));
    const packet=new Uint8Array(16+(reissue?12:0)+cipher.length);
    packet.set(decode(token));
    if(reissue)packet.set(iv,16);
    packet.set(cipher,reissue?28:16);
    return viewer+'?4'+prefix+encode(packet);
  }
  async function createInvitation({date,meal,time='',live=true},choices){
    const token=encode(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt=Date.now()+lifetime;
    const url=await sealInvitation({token,date,meal,time,exp:expiresAt,live},choices,false);
    return {token,expiresAt,url};
  }
  async function readInvitation(hash){
    const match=typeof hash==='string' && /^#s(\.?)([A-Za-z0-9_-]{50,9000})$/.exec(hash);
    if(!match)throw Error('问卷链接无效。');
    const packet=decode(match[2]),reissue=Boolean(match[1]),offset=reissue?28:16;
    if(packet.length<offset+21||encode(packet)!==match[2])throw Error('问卷链接无效。');
    const token=encode(packet.subarray(0,16));
    const key=await encryptionKey(token,reissue?'reissued-invite':'single-invite');
    const iv=reissue?packet.subarray(16,28):new Uint8Array(12);
    const plain=new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv,tagLength:96},key,packet.subarray(offset)));
    const view=new DataView(plain.buffer);
    const exp=view.getUint16(0)*2**32+view.getUint32(2);
    const flags=view.getUint16(6),minute=flags%2048,mode=Math.floor(flags/2048);
    const days=view.getInt8(8),extended=days===-128;
    const day=extended?view.getInt32(9):Math.floor(exp/dayMs)+days;
    const date=new Date(day*dayMs);
    if(mode>=6||minute>noTime||!exp||!Number.isFinite(date.valueOf())||
        date.getUTCFullYear()<0||date.getUTCFullYear()>9999)throw Error('问卷链接无效。');
    const time=minute===noTime?'':[Math.floor(minute/60),minute%60].map(n=>String(n).padStart(2,'0')).join(':');
    const choices=unpackShortTastes(plain.subarray(extended?13:9));
    return {token,date:date.toISOString().slice(0,10),meal:meals[mode%3],time,live:mode>=3,exp,choices};
  }
  async function shortenInvitation(url,fallbackChoices,legacy={}){
    const parsed=new URL(url);
    if(parsed.origin+parsed.pathname!==viewer)throw Error('问卷链接无效。');
    const hash=parsed.hash;
    if(hash.startsWith('#s'))return url;
    let data,choices=fallbackChoices;
    if(hash.startsWith('#q')){
      data=readCompactSurvey(hash);
      if(hash.includes('.'))choices=await readEmbeddedTasteOptions(hash);
    }else{
      const match=/^#ask=v1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{1,512})$/.exec(hash);
      if(!match)throw Error('问卷链接无效。');
      const old=JSON.parse(decoder.decode(decode(match[2])));
      data={date:old.date,meal:old.meal,time:old.time??'',live:old.live===true,
        exp:old.exp??legacy.expiresAt,token:match[1]};
    }
    return sealInvitation(data,choices,true);
  }
  async function sendReply(token,input,{signal}={}) {
    const answer=answers(input), {url,key}=await room(token);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,encoder.encode(JSON.stringify(answer)));
    const body='k1.'+encode(iv)+'.'+encode(new Uint8Array(encrypted));
    const response=await fetch(url+'?firebase=no',{
      method:'POST',body,credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
      signal:signal?AbortSignal.any([signal,AbortSignal.timeout(18000)]):AbortSignal.timeout(18000)
    });
    if(!response.ok) throw Error('这次未能送达，请再试一次，或复制回复发给他。');
  }
  async function readEnvelope(message,key) {
    const parts=typeof message==='string' && message.length<=2400 && message.split('.');
    if(!parts || parts.length!==3 || parts[0]!=='k1') throw Error('格式有误');
    const iv=decode(parts[1]);
    if(iv.length!==12) throw Error('格式有误');
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv},key,decode(parts[2]));
    return answers(JSON.parse(decoder.decode(plain)));
  }
  function sleep(ms,signal) {
    return new Promise((resolve,reject)=>{
      if(signal.aborted){reject(signal.reason);return;}
      const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},ms);
      function cancel(){clearTimeout(timer);reject(signal.reason);}
      signal.addEventListener('abort',cancel,{once:true});
    });
  }
  async function watchReply(token,{signal,onStatus,expiresAt=Date.now()+lifetime}={}) {
    const {key,url}=await room(token);
    let until=Math.min(expiresAt-Date.now(),lifetime);
    if(!Number.isFinite(until) || until<=0)throw Error('问卷已到期，请再发一张。');
    // A cached encrypted answer also reaches an owner who refreshed or briefly lost connectivity.
    const deadline=AbortSignal.timeout(Math.ceil(until));
    const active=signal?AbortSignal.any([deadline,signal]):deadline;
    let since='2h', pause=0;
    try {
      for(;;) {
        active.throwIfAborted();
        if(pause)await sleep(pause,active);
        try {
          const response=await fetch(url+'/json?poll=1&since='+encodeURIComponent(since),{
            credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',redirect:'error',
            signal:AbortSignal.any([active,AbortSignal.timeout(14000)])
          });
          if(!response.ok)throw Error('relay');
          const text=await response.text();
          for(const line of text.trim().split('\n')) {
            if(!line || line.length>7500)continue;
            try {
              const event=JSON.parse(line);
              if(event.event!=='message')continue;
              if(/^[A-Za-z0-9]+$/.test(event.id)) since=event.id;
              return await readEnvelope(event.message,key);
            } catch { /* Ignore unrelated or unauthenticated messages in this room. */ }
          }
          onStatus?.('waiting');
          pause=6500;
        } catch(error) {
          if(active.aborted) throw error;
          onStatus?.('reconnecting');
          pause=Math.min(30000,Math.max(6500,pause*2));
        }
      }
    } catch(error) {
      if(deadline.aborted && !signal?.aborted)throw Error('这张问卷已到期，请重新邀请她。');
      throw error;
    }
  }
  globalThis.KitchenSurvey={createSurvey,readCompactSurvey,readSurveyReply,createInvitation,readInvitation,shortenInvitation,
    embedTasteOptions,readEmbeddedTasteOptions,sendReply,watchReply,hungerLabel,isValidHunger};
})();
