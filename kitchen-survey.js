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
  function createSurvey({date,meal,time=''}) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !['早餐','午餐','晚餐'].includes(meal) || (time && !isServeTime(time))) throw Error('请核对用餐日期和开饭时间。');
    const token=encode(crypto.getRandomValues(new Uint8Array(16)));
    const expiresAt=Date.now()+lifetime;
    const params=encode(encoder.encode(JSON.stringify({date,meal,time,exp:expiresAt,live:true})));
    return {token,expiresAt,url:viewer+'#ask=v1.'+token+'.'+params};
  }
  function readSurveyReply(text,token) {
    checkToken(token);
    const words=typeof text==='string' && text.length<4096 && text.match(/\bKITCHEN1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{1,1600})(?![A-Za-z0-9_-])/);
    if (!words) throw Error('请粘贴她发来的完整回复。');
    if (words[1]!==token) throw Error('这是另一张问卷的回复。');
    return answers(JSON.parse(decoder.decode(decode(words[2]))));
  }
  async function room(token) {
    checkToken(token);
    // The random secret stays in the shared URL fragment. The relay receives a separately derived topic.
    const derive = label => crypto.subtle.digest('SHA-256',encoder.encode('daily-kitchen/reply/v1/'+label+'/'+token));
    const [topicBytes,keyBytes]=await Promise.all([derive('topic'),derive('encryption')]);
    const topic='kitchen-'+encode(new Uint8Array(topicBytes));
    const key=await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['encrypt','decrypt']);
    return {url:relay+'/'+topic,key};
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
  globalThis.KitchenSurvey={createSurvey,readSurveyReply,sendReply,watchReply,hungerLabel,isValidHunger};
})();
