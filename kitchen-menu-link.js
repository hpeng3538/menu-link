(() => {
  'use strict';
  const viewer = 'https://hpeng3538.github.io/menu-link/';
  const lifetimeSeconds = 12 * 60 * 60;
  const maxMenuBytes = 15000;
  // ntfy treats bodies above 4 KiB as attachments. Send bounded ASCII messages.
  const partSize = 3600;
  const maxParts = Math.ceil((maxMenuBytes + 32) * 4 / 3 / partSize);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const messages = {
    invalid: '选菜链接不完整，请重新复制。',
    expired: '这个菜单链接已过期，请让对方重新发一份。',
    unavailable: '暂时连不上选菜链接服务，请稍后重试。'
  };
  const fail = code => Object.assign(new Error(messages[code]), {code});
  const encode = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  function decode(text) {
    return Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
  }
  const textFits = (value,max) => typeof value==='string' && value.trim().length>0 && value.length<=max;
  function guestOptions(options) {
    if (!Array.isArray(options) || options.length<1 || options.length>3) throw fail('invalid');
    return options.map(option=>{
      if (!textFits(option?.name,64) || !Number.isInteger(option.minutes) || option.minutes<1 || option.minutes>720 ||
          !Array.isArray(option.steps) || !option.steps.length || option.steps.length>8 || !option.steps.every(step=>textFits(step,512))) throw fail('invalid');
      const guest = {name:option.name, minutes:option.minutes, steps:option.steps};
      const video = option.sourceVideo;
      if (video && /^BV[0-9A-Za-z]{10}$/.test(video.bvid) && textFits(video.title,200) && textFits(video.author,100)) {
        guest.sourceVideo = {bvid:video.bvid,title:video.title,author:video.author};
        if (textFits(option.sourceNote,512)) guest.sourceNote = option.sourceNote;
      }
      return guest;
    });
  }
  async function room(token) {
    const derive = purpose=>crypto.subtle.digest('SHA-256',encoder.encode('daily-kitchen/menu/v2/'+purpose+'/'+token));
    const [topicBytes,keyBytes] = await Promise.all([derive('topic'),derive('encryption')]);
    const topic = 'menu-'+encode(new Uint8Array(topicBytes));
    const key = await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['encrypt','decrypt']);
    return {topic, url:'https://ntfy.sh/'+topic, key};
  }
  async function withNetworkTimeout(work,signal) {
    if (signal?.aborted) throw signal.reason;
    const controller = new AbortController();
    const abort = ()=>controller.abort();
    signal?.addEventListener('abort',abort,{once:true});
    const timeout = setTimeout(abort,18000);
    try {
      return await work({signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store'});
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (Object.hasOwn(messages,error?.code)) throw error;
      throw fail('unavailable');
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort',abort);
      controller.abort();
    }
  }
  async function cachedMessages(url,topic,init) {
    const response=await fetch(url+'/json?poll=1&since=12h',init);
    if (!response.ok) throw fail('unavailable');
    const log=await response.text();
    if (log.length>65000) throw fail('invalid');
    return log.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
      .filter(event=>event.event==='message' && event.topic===topic).map(event=>event.message);
  }
  async function publish(parts,url,topic,init) {
    const bodies=parts.map((part,index)=>['m2',index,parts.length,part].join('.'));
    await Promise.all(bodies.map(async body=>{
      const response=await fetch(url+'?firebase=no',{...init,method:'POST',body});
      if (!response.ok) throw fail('unavailable');
      const receipt=await response.json();
      if (receipt?.topic!==topic || receipt.event!=='message' || receipt.message!==body || receipt.attachment ||
          !Number.isSafeInteger(receipt.time) || !Number.isSafeInteger(receipt.expires) || receipt.expires-receipt.time < lifetimeSeconds-60) throw fail('unavailable');
    }));
    // ntfy acknowledges the POST before its cache write becomes visible to another phone.
    for (const pause of [0,250,500,1000,2000,3000]) {
      if (pause) await new Promise(resolve=>setTimeout(resolve,pause));
      const cached=new Set(await cachedMessages(url,topic,init));
      if (bodies.every(body=>cached.has(body))) return;
    }
    throw fail('unavailable');
  }
  async function create(options,{signal}={}) {
    const payload = encoder.encode(JSON.stringify({v:1, options:guestOptions(options)}));
    if (payload.length>maxMenuBytes) throw Error('这组菜的做法太长，无法生成选菜链接。');
    const token = encode(crypto.getRandomValues(new Uint8Array(16)));
    const {url,topic,key} = await room(token);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const expires = Math.floor(Date.now()/1000)+lifetimeSeconds;
    const plain = new Uint8Array(4+payload.length);
    new DataView(plain.buffer).setUint32(0,expires);
    plain.set(payload,4);
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,plain));
    const sealed = new Uint8Array(iv.length+encrypted.length);
    sealed.set(iv);
    sealed.set(encrypted,iv.length);
    const encoded = encode(sealed);
    const parts = [];
    for (let offset=0;offset<encoded.length;offset+=partSize) parts.push(encoded.slice(offset,offset+partSize));
    await withNetworkTimeout(init=>publish(parts,url,topic,init),signal);
    return viewer+'?2#m'+token;
  }
  async function read(hash,{signal}={}) {
    if (!/^#m[A-Za-z0-9_-]{22}$/.test(hash)) throw fail('invalid');
    const token = hash.slice(2);
    if (encode(decode(token))!==token) throw fail('invalid');
    const {url,topic,key} = await room(token);
    const messages=await withNetworkTimeout(init=>cachedMessages(url,topic,init),signal);
    const parts = new Map();
    let count = 0;
    for (const message of messages) {
      const match = /^m2\.(\d)\.(\d)\.([A-Za-z0-9_-]+)$/.exec(message);
      if (!match) continue;
      const index=Number(match[1]), total=Number(match[2]), part=match[3];
      if (total<1 || total>maxParts || index>=total || part.length>partSize || (index<total-1 && part.length!==partSize) ||
          (count && count!==total) || (parts.has(index) && parts.get(index)!==part)) throw fail('invalid');
      count=total;
      parts.set(index,part);
    }
    if (!count) throw fail('expired');
    if (parts.size!==count) throw fail('unavailable');
    let menu;
    try {
      const sealed=decode(Array.from({length:count},(_,index)=>parts.get(index)).join(''));
      if (sealed.length<=32 || sealed.length>maxMenuBytes+32) throw fail('invalid');
      const decrypted=await crypto.subtle.decrypt({name:'AES-GCM',iv:sealed.subarray(0,12)},key,sealed.subarray(12));
      if (new DataView(decrypted).getUint32(0)*1000<=Date.now()) throw fail('expired');
      menu=JSON.parse(decoder.decode(new Uint8Array(decrypted,4)));
    } catch (error) {
      if (error?.code==='expired') throw error;
      throw fail('invalid');
    }
    if (menu?.v!==1) throw fail('invalid');
    return {v:1,options:guestOptions(menu.options)};
  }
  globalThis.KitchenMenuLink = {create,read};
})();
