// ==UserScript==
// @name         Crack Log Backup
// @namespace    local.crack.log-backup
// @version      0.8.1
// @description  현재 채팅방과 선택한 전체 채팅방의 대화록을 로컬에 백업합니다.
// @match        https://crack.wrtn.ai/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==
(() => {
  'use strict';
  const VERSION = '0.8.1';
  const BASE = 'https://crack-api.wrtn.ai';
  const PREFIX = 'crack-log-backup:v1:';
  const FORMAT = ['txt', 'html', 'md', 'json', 'epub'];
  const DEFAULT = Object.freeze({
    excludePrologue: true, wish: true, lore: true, imageMarkdown: true, imageUrls: true,
    comments: true, blankLines: true, markdown: false, profile: false, userNote: false,
    memories: false, alts: false, ooc: true, formats: Object.freeze(['txt']), code: 'keep', split: false,
    splitSize: 1000, zip: true, archive: false, archiveImages: true
  });
  const TEXT = new TextEncoder();
  const idOf = v => String(typeof v === 'string' ? v : v?._id ?? v?.id ?? '');
  const validId = id => /^[a-f0-9]{24}$/i.test(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const xml = v => esc(String(v ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')).replace(/&#39;/g, '&apos;');
  const guard = s => s?.throwIfAborted();
  const sleep = (ms, s) => new Promise((resolve, reject) => {
    guard(s);
    const done = () => { s?.removeEventListener('abort', stop); resolve(); };
    const stop = () => { clearTimeout(timer); reject(s.reason || new DOMException('취소', 'AbortError')); };
    const timer = setTimeout(done, ms);
    s?.addEventListener('abort', stop, {once:true});
  });
  const safeName = name => {
    let n = String(name || '크랙 대화').normalize('NFC').replace(/[\x00-\x1F\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[ .]+$/g,'');
    n = Array.from(n).slice(0, 50).join('').replace(/[ .]+$/g,'') || '크랙 대화';
    return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(n) ? '_' + n : n;
  };
  const titleKey = title => safeName(title).toLocaleLowerCase('ko-KR');
  const titleOf = r => String(r.title || r.story?.name || r.character?.name || '크랙 대화');
  const sourceTimeOf = r => Date.parse(r.messagedAt || r.updatedAt || '') || 0;
  const timeOf = r => sourceTimeOf(r)||Date.parse(r.createdAt || '')||0;
  const stamp = date => {
    const p = n => String(n).padStart(2,'0');
    return date.getFullYear()+p(date.getMonth()+1)+p(date.getDate())+'_'+p(date.getHours())+p(date.getMinutes())+p(date.getSeconds());
  };
  function readLocal(k, fallback) { try { return JSON.parse(localStorage.getItem(PREFIX+k)) ?? fallback; } catch { return fallback; } }
  function writeLocal(k,v) { localStorage.setItem(PREFIX+k, JSON.stringify(v)); }
  function normalizeOptions(saved = {}) {
    const o = {...DEFAULT, ...saved};
    const wanted=Array.isArray(saved.formats)?saved.formats:[saved.format];
    o.formats=FORMAT.filter(f=>wanted.includes(f));
    if(!o.formats.length)o.formats=['txt'];
    o.archive = o.archive === true;
    o.archiveImages = o.archiveImages === true;
    delete o.format;delete o.stats;
    if (!['keep','fences','blocks'].includes(o.code)) o.code='keep';
    o.splitSize = Math.max(10, Math.min(100000, Math.trunc(Number(o.splitSize)||1000)));
    return o;
  }
  function archiveJobOptions(opts, delivery, scope) {
    return opts.archive ? {delivery:'zip',scope:'full'} : {delivery,scope};
  }
  function options(){return normalizeOptions(readLocal('options', {}));}
  // Numbering is stable per normalized, filename-safe title and room ID.
  // A renamed room gets a number in the new title group; old assignments stay reserved.
  function allocateNumbers(records, prior = {}) {
    const groups = new Map(Object.entries(prior).map(([key,value]) => [key, new Map(Object.entries(value || {}))]));
    const result = new Map();
    for (const room of [...records].sort((a,b)=>(Date.parse(a.createdAt)||0)-(Date.parse(b.createdAt)||0)||a.id.localeCompare(b.id))) {
      const key=titleKey(room.title);
      if (!groups.has(key)) groups.set(key,new Map());
      const group=groups.get(key);
      if (!Number.isSafeInteger(group.get(room.id)) || group.get(room.id)<1) {
        const max = Math.max(0,...[...group.values()].filter(n=>Number.isSafeInteger(n)&&n>0));
        group.set(room.id,max+1);
      }
      result.set(room.id,group.get(room.id));
    }
    return {numbers:result, mapping:Object.fromEntries([...groups].map(([k,v])=>[k,Object.fromEntries(v)]))};
  }

  // Authorized current-page GETs only. Do not persist or expose session credentials.
  function token() {
    const m=document.cookie.match(/(?:^|;\s*)access_token=([^;]+)/);
    if (!m) throw new Error('크랙 로그인 세션을 확인할 수 없습니다. 로그인 후 새로고침해 주세요.');
    return decodeURIComponent(m[1]);
  }
  const errorWith = (message,status) => Object.assign(new Error(message),{status});
  function makeClient(signal) {
    const auth=token();
    let last=0;
    return async (path, params={}) => {
      if (!/^\/crack-(?:gen|api)\//.test(path)) throw new Error('허용되지 않은 읽기 API');
      const url=new URL(BASE+path);
      for (const [k,v] of Object.entries(params)) if(v!==undefined) url.searchParams.set(k,String(v));
      for(let attempt=0;attempt<4;attempt++){
        guard(signal);
        if(token()!==auth) throw errorWith('로그인 세션이 변경되었습니다. 다시 실행해 주세요.',401);
        await sleep(Math.max(0,160-(Date.now()-last)),signal);last=Date.now();
        let response;
        try {
          const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
          response=await fetch(url.href,{method:'GET',headers:{accept:'application/json',authorization:'Bearer '+auth,platform:'web','wrtn-locale':'ko-KR'},signal:requestSignal,cache:'no-store'});
        } catch (e) {
          guard(signal);
          if(attempt===3) throw errorWith('네트워크 또는 시간 초과',503);
          await sleep(800*2**attempt,signal);continue;
        }
        guard(signal);
        if(response.ok){
          let body;try {body=await response.json();}catch{throw new Error('JSON 응답 형식 오류');}
          if(!body || body.success===false || (body.result&&body.result!=='SUCCESS')) throw new Error('API 조회 실패');
          return body.data??body;
        }
        if(response.status===429) {
          // Pause this queue rather than repeatedly hitting a throttled service.
          const r=response.headers.get('retry-after');
          throw errorWith('요청 제한(429). '+(r?'Retry-After: '+r+' · ':'')+'잠시 후 실패 항목을 재시도하세요.',429);
        }
        if(response.status>=500&&attempt<3){await sleep(800*2**attempt,signal);continue;}
        throw errorWith('크랙 API HTTP '+response.status,response.status);
      }
    };
  }
  async function account(get) {
    const x=await get('/crack-api/profiles');
    const p=Array.isArray(x)?(x.length===1?x[0]:null):x?.profile??x;
    const id=idOf(p);if(!validId(id)) throw new Error('계정 프로필 ID를 확인하지 못했습니다.');
    return id;
  }
  // A cursor belongs to exactly one source. Unknown termination is not success.
  async function pages(get,path,params,key,{onProgress=()=>{},max=100,signal,allowMissingCursor=false}={}) {
    const items=new Map(), seen=new Set();let cursor, expectedTotal=null;
    for(let i=0;i<max;i++){
      guard(signal);
      const data=await get(path,{...params,cursor});
      if(!Array.isArray(data?.[key])) throw new Error(key+' 배열 누락');
      if(Number.isInteger(data.totalCount)&&data.totalCount>=0){if(expectedTotal!==null&&expectedTotal!==data.totalCount)throw new Error('조회 중 전체 개수 변경');expectedTotal=data.totalCount;}
      let fresh=0;
      for(const item of data[key]){
        const id=idOf(item);if(!validId(id)) throw new Error(key+' 항목 ID 오류');
        if(!items.has(id)){items.set(id,item);fresh++;}
      }
      onProgress(items.size,i+1);
      const next=data.nextCursor??data.pageInfo?.nextCursor??data.pagination?.nextCursor;
      const explicit=('nextCursor' in data)||('nextCursor' in (data.pageInfo??{}))||('nextCursor' in (data.pagination??{}));
      if(data.hasNext===false&&next) throw new Error('페이지 종료 정보 불일치');
      if(!next){
        if(data.hasNext===true||(!allowMissingCursor&&!explicit&&data.hasNext!==false)) throw new Error('페이지 종료를 확인하지 못했습니다.');
        if(expectedTotal!==null&&items.size!==expectedTotal)throw new Error(key+' 전체 개수 불일치');
        return [...items.values()];
      }
      if(typeof next!=='string'||seen.has(next)||fresh===0) throw new Error('반복 커서 또는 중복 페이지');
      seen.add(next);cursor=next;
    }
    throw new Error('안전 페이지 상한 도달: 전체 조회 미완료');
  }
  const roomRecord = (room,folder='일반')=>({id:idOf(room), title:titleOf(room), work:String(room.story?.name||room.character?.name||''), folder,
    createdAt:String(room.createdAt||''),time:timeOf(room),sourceTime:sourceTimeOf(room),storyId:idOf(room.story)||String(room.storyId||''),characterId:idOf(room.character)||String(room.characterId||''),pinned:!!room.pinnedAt});
  async function listRooms(get,signal,progress) {
    const warnings=[], map=new Map();let folders=[];
    try {folders=await pages(get,'/crack-gen/chat-folders',{limit:40},'folders',{signal,onProgress:n=>progress('보관함 '+n+'개 확인')});}
    catch(e){guard(signal);if([401,403,429].includes(e.status)) throw e;warnings.push('보관함: '+e.message);}
    const sources=[{id:'null',name:'일반'},...folders.map(f=>({id:idOf(f),name:String(f.name||'보관함'),count:f.chatCount}))];
    for(const [i,source] of sources.entries()){
      try{
        const rooms=await pages(get,'/crack-gen/v3/chats',{folderId:source.id,limit:40},'chats',{signal,onProgress:n=>progress('목록 '+(i+1)+'/'+sources.length+' · '+source.name+' '+n+'개')});
        if(Number.isInteger(source.count)&&source.count!==rooms.length) warnings.push(source.name+': 방 수 불일치');
        for(const r of rooms){
          if(!map.has(idOf(r)))map.set(idOf(r),roomRecord(r,source.name));
          else if(!map.get(idOf(r)).folder.split(' / ').includes(source.name)) map.get(idOf(r)).folder+=' / '+source.name;
        }
      }catch(e){guard(signal);if([401,403,429].includes(e.status))throw e;warnings.push(source.name+': '+e.message);}
    }
    return {rooms:[...map.values()].sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.time-a.time||a.id.localeCompare(b.id)),warnings};
  }
  async function messages(get,room,signal,progress){
    // Use the verified story API only; other room types are not silently treated as story rooms.
    if(room.characterId&&!room.storyId)throw new Error('캐릭터 전용 방 API는 아직 검증되지 않았습니다.');
    const limits=[5000,2000,500,200,100,20];let idx=0,cursor, seen=new Set(),map=new Map();
    for(let page=0;page<10000;){
      guard(signal);let data;
      try{data=await get('/crack-gen/v3/chats/'+room.id+'/messages',{limit:limits[idx],cursor});}
      catch(e){if(idx<limits.length-1&&[400,413,422,500,502,503,504].includes(e.status)){idx++;continue;}throw e;}
      if(!Array.isArray(data?.messages))throw new Error('메시지 응답 형식 불일치');
      page++;let fresh=0;
      for(const m of data.messages){
        const id=idOf(m);if(!id||!m.turnId)throw new Error('메시지 ID 또는 turnId 누락');
        if(!map.has(id)){map.set(id,m);fresh++;}
      }
      progress('메시지 '+map.size.toLocaleString('ko-KR')+'개 · '+page+'페이지');
      const next=data.nextCursor;
      if(data.hasNext===false&&next)throw new Error('메시지 종료 정보 불일치');
      if(!next){
        if(data.hasNext===true||(!('nextCursor' in data)&&data.hasNext!==false))throw new Error('메시지 종료를 확인하지 못했습니다.');
        return [...map.values()];
      }
      if(typeof next!=='string'||seen.has(next)||!fresh)throw new Error('메시지 반복 커서');
      seen.add(next);cursor=next;
    }
    throw new Error('메시지 페이지 상한 도달');
  }
  function toThread(raw){
    if(!raw.length)return [];
    const byTurn=new Map(), byParent=new Map();
    for(const m of raw){
      if(!['user','assistant'].includes(m.role))throw new Error('지원되지 않은 메시지 역할: '+m.role);
      if(!m.turnId||byTurn.has(m.turnId))throw new Error('중복 또는 누락된 turnId');
      byTurn.set(m.turnId,m);
      const p=m.parentTurnId||'';
      if(!byParent.has(p))byParent.set(p,[]);
      byParent.get(p).push(m);
    }
    const chain=[], used=new Set();let next=raw[0];
    while(next){
      if(used.has(next.turnId))throw new Error('정사 체인 순환');
      used.add(next.turnId);chain.push(next);
      const parent=next.parentTurnId;
      if(!parent)break;
      next=byTurn.get(parent);
      if(!next)throw new Error('대화 첫 지점까지 연결하지 못했습니다. 부분 저장하지 않습니다.');
    }
    chain.reverse();
    const turns=[];let t;let count=0;
    for(const m of chain){
      if(m.role==='user'){t={no:++count,prologue:false,user:m,replies:[],alts:[]};turns.push(t);}
      else {
        if(!t){if(m.parentTurnId&&!m.isPrologue)throw new Error('첫 응답의 프롤로그 여부 미확인');t={no:0,prologue:true,user:null,replies:[],alts:[]};turns.push(t);}
        t.replies.push(m);
      }
    }
    for(const t of turns){
      const candidates=new Map();
      for(const reply of t.replies)for(const m of byParent.get(reply.parentTurnId||'')||[]){
        if(m.role==='assistant'&&!used.has(m.turnId))candidates.set(m.turnId,m);
      }
      t.alts=[...candidates.values()];
    }
    return turns;
  }
  // Remove only paired hidden blocks. Keep unmatched Wish markers and surrounding story.
  function stripHidden(text,kind){
    const rules=kind==='wish'?[
      [/(?:<|&lt;)!--\s*(RP_CONTEXT_MANAGER|WISH_SESSION_SETUP|RP_CTX)(?:_START)?\b(?:(?!(?:<|&lt;)!--\s*\1(?:_START)?\b)[\s\S])*?\1_END\s*--(?:>|&gt;)/gi,''],
      [/(?:<|&lt;)rp_context_manager\b(?:(?!(?:<|&lt;)rp_context_manager\b)[\s\S])*?(?:<|&lt;)\/rp_context_manager\s*(?:>|&gt;)/gi,''],
      [/^[ \t]*\[\/\/\]:[ \t]*#[ \t]*\(RP_COG_V1\|[^\n]*\)[ \t]*$/gim,'']
    ]:[ [/(?:<|&lt;)ooc_lore_context\b(?:(?!(?:<|&lt;)ooc_lore_context\b)[\s\S])*?(?:<|&lt;)\/ooc_lore_context\s*(?:>|&gt;)/gi,''] ];
    for(let i=0;i<8;i++){let before=text;for(const [re,to] of rules)text=text.replace(re,to);if(before===text)break;}
    return text;
  }
  const IMAGE_MD=/\[!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)\]\((?:[^()\n]|\([^()\n]*\))*\)|!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/g;
  const IMG_URL=/https?:\/\/[^\s<>"'\]\)]+?\.(?:png|jpe?g|webp|gif|avif|svg|bmp)(?:\?[^\s<>"'\]\)]*)?(?=$|[\s<>"'\]\)])/gi;
  const IMG_LINE=/^\s*https?:\/\/\S+\.(?:png|jpe?g|webp|gif|avif|svg|bmp)(?:\?\S*)?\s*$/i;
  function stripOoc(text){
    // Remove matched tag pairs, then standalone tags, without deleting unpaired prose.
    const token=/\[\/?ooc\]|<\/?ooc>|&lt;\/?ooc&gt;/gi;
    const stack=[],spans=[];
    for(const match of text.matchAll(token)){
      const tag=match[0].toLowerCase().replace('&lt;','<').replace('&gt;','>');
      const type=tag[0],closing=tag[1]==='/';
      if(!closing){stack.push({type,start:match.index});continue;}
      if(stack.at(-1)?.type===type){
        const start=stack.pop().start;
        spans.push([start,match.index+match[0].length]);
      }
    }
    spans.sort((a,b)=>a[0]-b[0]||b[1]-a[1]);
    let out='',at=0;
    for(const [start,end] of spans){if(start<at)continue;out+=text.slice(at,start);at=end;}
    return (out+text.slice(at)).replace(token,'');
  }
  function cleanText(value,o) {
    let text=String(value??'').replace(/\r\n?/g,'\n').replace(/\uFEFF/g,'');
    if(o.wish)text=stripHidden(text,'wish');if(o.lore)text=stripHidden(text,'lore');
    if(o.ooc)text=stripOoc(text);
    const comment=/<!--(?!\s*(?:RP_CONTEXT_MANAGER|WISH_SESSION_SETUP|RP_CTX)(?:_START|_END)?\b)[\s\S]*?-->/gi;
    if(o.comments)text=text.replace(comment,'');
    const lines=text.split('\n'), out=[];let held=null, inside=false;
    for(let line of lines){
      if(o.comments&&/^\s*\[(?:\/\/|comment)\]:\s*#\s*\(.*\)\s*$/i.test(line))continue;
      if(o.imageMarkdown)line=line.replace(IMAGE_MD,'');
      if(o.imageUrls){if(IMG_LINE.test(line))continue;line=line.replace(IMG_URL,'');}
      const inlineFence=/^\s*```(.+?)```\s*$/;
      if(o.code==='blocks'){
        if(held){held.push(line);if(/^\s*```\s*$/.test(line))held=null;continue;}
        if(inlineFence.test(line))continue;
        if(/^\s*```/.test(line)&&!line.slice(3).includes('```')){held=[line];continue;}
      }
      if(/^\s*```/.test(line)){
        if(inlineFence.test(line)){if(o.code==='fences')line=line.match(inlineFence)[1];}
        else {inside=!inside;if(o.code==='fences')continue;}
      }else if(o.markdown&&!inside){
        // Shield URLs and inline-code so underscores inside them are not interpreted as decoration.
        const slots=[];line=line.replace(/https?:\/\/[^\s<>]+|`[^`\n]+`/g,v=>'\uE000'+(slots.push(v)-1)+'\uE001');
        line=line.replace(/^\s{0,3}#{1,6}\s+/,'').replace(/^\s{0,3}>\s?/,'').replace(/\*\*([^*]+)\*\*/g,'$1').replace(/\*([^*]+)\*/g,'$1').replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?![\p{L}\p{N}_])/gu,'$1$2').replace(/~~([^~]+)~~/g,'$1').replace(/\uE000(\d+)\uE001/g,(_,i)=>slots[i]);
      }
      out.push(line.replace(/[ \t]+$/,''));
    }
    if(held)out.push(...held); // unmatched code fence is never discarded
    const result=out.join('\n');
    return o.blankLines?result.replace(/\n{3,}/g,'\n\n').trim():result;
  }
  function msg(m,o){
    const urls=[];
    for(const list of [m.situationImages,m.images,m.imageUrls])if(Array.isArray(list))for(const item of list){
      const u=typeof item==='string'?item:item?.url||item?.imageUrl||item?.src;
      if(typeof u==='string'&&/^https?:\/\//i.test(u))urls.push(u);
    }
    const id=idOf(m);
    const date=validId(id)?new Date(parseInt(id.slice(0,8),16)*1000).toISOString():null;
    return {id,role:m.role,content:cleanText(m.content,o),model:m.crackerModel||'',createdAt:date,images:o.imageUrls?[]:[...new Set(urls)]};
  }
  const validTurnId=id=>typeof id==='string'&&id.length>0&&id.length<=200;
  function checkpointValid(h){
    const c=h?.checkpoint;
    if(!c||!Number.isSafeInteger(c.count)||c.count<0||c.count!==h.count||!validTurnId(c.lastTurnId))return false;
    if(c.version===3)return c.count===0?c.userTurnId===null:validTurnId(c.userTurnId);
    return [1,2].includes(c.version)&&typeof c.digest==='string'&&/^[0-9a-f]{64}$/.test(c.digest);
  }
  function sameCheckpoint(a,b){
    if(!checkpointValid(a)||!checkpointValid(b))return false;
    const left=a.checkpoint,right=b.checkpoint;
    return left.version===right.version&&left.count===right.count&&left.lastTurnId===right.lastTurnId&&
      (left.version===3?left.userTurnId===right.userTurnId:left.digest===right.digest);
  }
  class FullBackupRequired extends Error {}
  function makeCheckpoint(thread,signal){
    guard(signal);
    const tail=thread.at(-1),leaf=tail?.replies.at(-1)||tail?.user;
    if(!leaf)return null;
    return {version:3,count:tail.no,userTurnId:tail.user?.turnId??null,lastTurnId:leaf.turnId};
  }
  function incrementalRange(thread,h,signal){
    guard(signal);
    if(!checkpointValid(h))throw new FullBackupRequired('저장해 둔 기준이 없습니다. 전체 저장을 해 주세요.');
    const c=h.checkpoint;
    // Chat Tool anchors by the user turn (or prologue), and includes it again when its last reply changed.
    // Older Log Backup records have only the leaf ID. Resolve it from a reply or a retained alternate.
    const saved=c.version===3
      ? thread.find(t=>c.userTurnId===null?t.prologue:t.user?.turnId===c.userTurnId)
      : thread.find(t=>t.user?.turnId===c.lastTurnId||
          t.replies.some(m=>m.turnId===c.lastTurnId)||t.alts.some(m=>m.turnId===c.lastTurnId));
    if(!saved)throw new FullBackupRequired('저장해 둔 턴을 현재 대화에서 찾지 못했습니다. 전체 저장을 해 주세요.');
    const lastReply=saved.replies.at(-1);
    const from=saved.no+(lastReply&&lastReply.turnId!==c.lastTurnId?0:1);
    const to=thread.at(-1).no;
    return from<=to?{from,to}:null;
  }
  function cleanThread(turns,o){
    return turns.filter(t=>!o.excludePrologue||!t.prologue).map(t=>({no:t.no,prologue:t.prologue,user:t.user?msg(t.user,o):null,replies:t.replies.map(m=>msg(m,o)),alts:o.alts?t.alts.map(m=>msg(m,o)):[]}));
  }
  async function getProfileCatalog(get,accountId,signal){
    guard(signal);
    const p=await get('/crack-api/profiles/'+accountId+'/chat-profiles');
    if(!Array.isArray(p.chatProfiles))throw new Error('대화 프로필 목록 형식 오류');
    return new Map(p.chatProfiles.map(x=>[idOf(x),{name:String(x.name??''),information:String(x.information??'')}]));
  }
  function profileFor(detail,catalog){
    const a=idOf(detail.chatProfile),b=idOf(detail.chatProfileId);
    if(a&&b&&a!==b)return null; // never substitute a representative or a different profile
    const id=a||b;
    if(!validId(id)||!catalog?.has(id))return null;
    const profile=catalog.get(id);
    return profile&&(profile.name?.trim()||profile.information?.trim())?profile:null;
  }
  async function getMemories(get,id,signal){
    // The existing long-term endpoint can omit the cursor at the end, including empty rooms.
    // Only this optional endpoint accepts the omission; explicit hasNext/totalCount contradictions still fail.
    const rows=await pages(get,'/crack-gen/v3/chats/'+id+'/summaries',{limit:20,type:'longTerm',orderBy:'oldest',filter:'all'},'summaries',{signal,max:500,allowMissingCursor:true});
    return rows.map(m=>({title:String(m.title??''),summary:String(m.summary??'')})).filter(m=>m.title.trim()||m.summary.trim());
  }
  function optionalFailure(e,signal){
    guard(signal);
    if([401,403,429].includes(e?.status))throw e;
  }
  async function loadProfileCatalog(get,acct,signal){
    try{return await getProfileCatalog(get,acct,signal);}
    catch(e){optionalFailure(e,signal);return null;}
  }
  async function optionalExtras(get,detail,id,opts,catalog,signal){
    const profile=opts.profile?profileFor(detail,catalog):null;
    const profileMissing=Boolean(opts.profile&&!profile);
    let memories=[],memoryWarning=false;
    if(opts.memories){
      try{memories=await getMemories(get,id,signal);}
      catch(e){optionalFailure(e,signal);memoryWarning=true;}
    }
    return {profile,memories,profileMissing,memoryWarning};
  }
  function extraNotice(row){
    return [row.profileMissing?'프로필 미확보':'',row.memoryWarning?'장기기억 조회 오류 · 제외':''].filter(Boolean).join(' · ');
  }
  function extraNoticeSummary(rows){
    const finished=rows.filter(r=>['ready','handed'].includes(r.status));
    const profile=finished.filter(r=>r.profileMissing).length,memory=finished.filter(r=>r.memoryWarning).length;
    return (profile?' · 프로필 미확보 '+profile+'방':'')+(memory?' · 장기기억 조회 오류 '+memory+'방':'');
  }
  function metadata(room,detail,o,raw,now,profile,memories){
    const m={title:titleOf(detail),work:String(detail.story?.name||detail.character?.name||room.work||''),turnCount:raw.filter(t=>!t.prologue).length,savedAt:now.toISOString(),formatVersion:1};
    if(o.profile&&profile)m.profile=profile;
    const note=typeof detail.story?.userNote==='string'?detail.story.userNote:detail.story?.userNote?.content;
    if(o.userNote&&typeof note==='string'&&note.trim())m.userNote=note;
    if(o.memories&&Array.isArray(memories)&&memories.length)m.memories=memories;
    return m;
  }
  function header(meta){
    const out=['[채팅방 정보]','채팅방명: '+meta.title,'작품명: '+meta.work,'전체 턴수: '+meta.turnCount,'저장: '+meta.savedAt];
    if(meta.scope==='incremental')out.push('저장 범위: 마지막 저장 이후');
    if(meta.range?.length)out.push('범위: '+meta.range.join('~')+'턴');
    if(meta.profile)out.push('','[대화 프로필]',meta.profile.name+'\n'+meta.profile.information);
    if(meta.userNote)out.push('','[유저노트]',meta.userNote);
    if(meta.memories?.length)out.push('','[장기기억]',...meta.memories.map(m=>'- '+(m.title?m.title+': ':'')+m.summary));
    return out.join('\n');
  }
  function messageText(m){return m.content+(m.images.length?'\n'+m.images.join('\n'):'');}
  function turnText(t){
    const b=['===== TURN '+t.no+' ====='];
    if(t.user)b.push('[USER]\n'+messageText(t.user));
    for(const m of t.replies)b.push('[CHARACTER]\n'+messageText(m));
    for(const [i,m] of t.alts.entries())b.push('(다른 버전 '+(i+1)+')\n'+messageText(m));
    return b.join('\n\n');
  }
  function htmlTurn(t,escape=esc){
    return '<section class="turn"><h2>TURN '+t.no+'</h2>'+[...(t.user?[{m:t.user,label:'USER'}]:[]),...t.replies.map(m=>({m,label:'CHARACTER'})),...t.alts.map((m,i)=>({m,label:'다른 버전 '+(i+1)}))].map(({m,label})=>'<article><h3>'+escape(label)+'</h3><p class="body">'+escape(m.content).replace(/\n/g,'<br/>')+'</p>'+m.images.map(url=>'<p><a href="'+escape(url)+'">이미지 링크</a></p>').join('')+'</article>').join('')+'</section>';
  }
  const CRC_TABLE=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
  async function zip(entries,signal,sink=null){
    if(entries.length>=65535)throw new Error('ZIP32 파일 수 한도 초과');
    const dataParts=[],centralParts=[];let offset=0,centralSize=0;const seen=new Set();
    for(const entry of entries){
      guard(signal);
      if(seen.has(entry.name)||entry.name.includes('../')||entry.name.startsWith('/'))throw new Error('ZIP 파일명 충돌 또는 잘못된 경로');
      seen.add(entry.name);
      const name=TEXT.encode(entry.name);
      const raw=entry.data instanceof Blob?entry.data:new Blob([entry.data]);
      if(raw.size>=0xffffffff||name.length>=65535)throw new Error('ZIP 항목 한도 초과');
      const method=entry.store?0:8;
      let crc=0xffffffff;
      const checksum=new TransformStream({
        transform(chunk,controller){
          guard(signal);
          for(const b of chunk)crc=CRC_TABLE[(crc^b)&255]^(crc>>>8);
          controller.enqueue(chunk);
        }
      });
      let stream=raw.stream().pipeThrough(checksum);
      if(method)stream=stream.pipeThrough(new CompressionStream('deflate-raw'));
      const local=new DataView(new ArrayBuffer(30)),central=new DataView(new ArrayBuffer(46));
      const u16=(v,p,n)=>v.setUint16(p,n,true),u32=(v,p,n)=>v.setUint32(p,n,true);
      const now=new Date();const dt=((Math.max(1980,now.getFullYear())-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate(),tm=(now.getHours()<<11)|(now.getMinutes()<<5)|(now.getSeconds()>>1);
      // Streamed entries carry sizes and CRC in a trailing ZIP data descriptor.
      const flags=sink?0x808:0x800;
      u32(local,0,0x04034b50);u16(local,4,20);u16(local,6,flags);u16(local,8,method);u16(local,10,tm);u16(local,12,dt);u16(local,26,name.length);
      let size=0;
      if(sink){
        await sink.write(new Blob([local.buffer,name]));
        await stream.pipeTo(new WritableStream({async write(chunk){
          guard(signal);
          size+=chunk.byteLength;
          if(offset+size>=0xffffffff)throw new Error('ZIP32 용량 한도 초과');
          await sink.write(chunk);
        }}),{signal});
        const descriptor=new DataView(new ArrayBuffer(16));
        u32(descriptor,0,0x08074b50);u32(descriptor,4,crc^0xffffffff);u32(descriptor,8,size);u32(descriptor,12,raw.size);
        await sink.write(descriptor.buffer);
      }else{
        // Keep stored images as Blob references, even on browsers without a disk picker.
        let payload=raw;
        if(method)payload=await new Response(stream).blob();
        else await stream.pipeTo(new WritableStream(),{signal});
        size=payload.size;
        u32(local,14,crc^0xffffffff);u32(local,18,size);u32(local,22,raw.size);
        dataParts.push(local.buffer,name,payload);
      }
      guard(signal);
      u32(central,0,0x02014b50);u16(central,4,20);u16(central,6,20);u16(central,8,flags);u16(central,10,method);u16(central,12,tm);u16(central,14,dt);u32(central,16,crc^0xffffffff);u32(central,20,size);u32(central,24,raw.size);u16(central,28,name.length);u32(central,42,offset);
      centralParts.push(central.buffer,name);offset+=30+name.length+size+(sink?16:0);centralSize+=46+name.length;
      if(offset+centralSize+22>=0xffffffff)throw new Error('ZIP32 용량 한도 초과');
    }
    const end=new DataView(new ArrayBuffer(22));end.setUint32(0,0x06054b50,true);end.setUint16(8,entries.length,true);end.setUint16(10,entries.length,true);end.setUint32(12,centralSize,true);end.setUint32(16,offset,true);
    if(sink)return sink.write(new Blob([...centralParts,end.buffer]));
    return new Blob([...dataParts,...centralParts,end.buffer],{type:'application/zip'});
  }
  // Each volume is an ordinary ZIP. Preserve paths across volumes for extraction into one directory.
  function zipParts(entries,limit=ZIP_LIMIT){
    const parts=[];
    let part=[],size=22;
    for(const entry of entries){
      const bytes=entry.data.size+76+2*TEXT.encode(entry.name).length;
      if(part.length&&(size+bytes>limit||part.length===65534)){
        parts.push(part);
        part=[];size=22;
      }
      part.push(entry);
      size+=bytes;
    }
    if(part.length)parts.push(part);
    return parts;
  }
  async function writeZipFile(handle,entries,signal){
    const sink=await handle.createWritable();
    try{
      await zip(entries,signal,sink);
      guard(signal);
      await sink.close();
    }catch(error){
      await sink.abort().catch(()=>{});
      throw error;
    }
  }
  async function epub(meta,turns,signal){
    const id='urn:uuid:'+crypto.randomUUID(),title=xml(meta.title),chapters=[];
    const wrap=(t,body)=>'<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" lang="ko"><head><title>'+xml(t)+'</title></head><body>'+body+'</body></html>';
    chapters.push({name:'OEBPS/info.xhtml',data:wrap(meta.title,'<h1>'+title+'</h1><p>'+xml(header(meta)).replace(/\n/g,'<br/>')+'</p>')});
    for(let i=0;i<turns.length;i+=50){
      guard(signal);chapters.push({name:'OEBPS/ch'+i+'.xhtml',data:wrap('TURN '+turns[i].no,turns.slice(i,i+50).map(t=>htmlTurn(t,xml)).join(''))});
    }
    const items=chapters.map((c,i)=>'<item id="c'+i+'" href="'+c.name.slice(6)+'" media-type="application/xhtml+xml"/>').join('');
    const spine=chapters.map((_,i)=>'<itemref idref="c'+i+'"/>').join('');
    const nav='<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>목차</title></head><body><nav epub:type="toc"><h1>목차</h1><ol>'+chapters.map((c,i)=>'<li><a href="'+c.name.slice(6)+'">'+(i===0?'정보':'챕터 '+i)+'</a></li>').join('')+'</ol></nav></body></html>';
    const opf='<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">'+id+'</dc:identifier><dc:title>'+title+'</dc:title><dc:language>ko</dc:language><meta property="dcterms:modified">'+new Date().toISOString().replace(/\.\d+Z$/,'Z')+'</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'+items+'</manifest><spine>'+spine+'</spine></package>';
    const result=await zip([{name:'mimetype',data:'application/epub+zip',store:true},{name:'META-INF/container.xml',data:'<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'},{name:'OEBPS/book.opf',data:opf},{name:'OEBPS/nav.xhtml',data:nav},...chapters],signal);
    return new Blob([result],{type:'application/epub+zip'});
  }
  async function renderFile(meta,turns,format,signal,sections=null){
    guard(signal);const h=header(meta);
    if(format==='txt')return new Blob(['\uFEFF',h,'\n\n',...turns.map(t=>turnText(t)+'\n\n')],{type:'text/plain;charset=utf-8'});
    if(format==='md')return new Blob(['# '+meta.title+'\n\n',h,'\n\n',...turns.map(t=>'## TURN '+t.no+'\n\n'+[...(t.user?['**USER**\n\n'+messageText(t.user)]:[]),...t.replies.map(m=>'**CHARACTER**\n\n'+messageText(m)),...t.alts.map((m,i)=>'**다른 버전 '+(i+1)+'**\n\n'+messageText(m))].join('\n\n')+'\n\n')],{type:'text/markdown;charset=utf-8'});
    if(format==='json'){
      const rows=[];for(const t of turns){for(const m of [t.user,...t.replies].filter(Boolean))rows.push({...m,turn:t.no,prologue:t.prologue});}
      return new Blob([JSON.stringify({title:meta.title,meta,messages:rows,alternates:turns.filter(t=>t.alts.length).map(t=>({turn:t.no,messages:t.alts}))},null,2)],{type:'application/json;charset=utf-8'});
    }
    if(format==='epub')return epub(meta,turns,signal);
    return new Blob(['<!doctype html><html lang="ko"><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><title>'+esc(meta.title)+'</title><style>body{font:16px/1.75 system-ui,sans-serif;max-width:840px;margin:auto;padding:24px;color:#242424;background:#fff}pre{white-space:pre-wrap}.turn{border-top:1px solid #ddd;padding:18px 0}article{margin:14px 0;padding:12px;background:#f4f6f5;border-radius:8px}h3{font-size:13px;color:#43635a}p{overflow-wrap:anywhere}img{max-width:100%;height:auto}input{width:100%;padding:10px;box-sizing:border-box} @media(prefers-color-scheme:dark){body{color:#eee;background:#171b1a}article{background:#252c29}h3{color:#9dd8c4}}</style><h1>'+esc(meta.title)+'</h1><pre>'+esc(h)+'</pre><label>대화 검색 <input id="q" type="search"></label>',...(sections??turns.map(t=>htmlTurn(t))),'<script>document.getElementById("q").addEventListener("input",e=>{let q=e.target.value.toLowerCase();document.querySelectorAll(".turn").forEach(t=>t.hidden=!t.textContent.toLowerCase().includes(q));});</script></html>'],{type:'text/html;charset=utf-8'});
  }

  const ZIP_LIMIT = 512 * 1024 * 1024;
  const standaloneHtml = o => !o.archive && o.formats.length===1 && o.formats[0]==='html';
  const IMAGE_LIMIT = 12 * 1024 * 1024;
  const IMAGE_TYPES = new Map([
    ['image/png', ['png', /^\x89PNG\r\n\x1a\n/]],
    ['image/jpeg', ['jpg', /^\xff\xd8\xff/]],
    ['image/gif', ['gif', /^GIF8[79]a/]],
    ['image/webp', ['webp', /^RIFF[\s\S]{4}WEBP/]],
    ['image/avif', ['avif', /^[\s\S]{4}ftyp(?:avif|avis)/]]
  ]);
  function archiveImageUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !/(?:^|\.)wrtn\.ai$/.test(url.hostname)) return null;
      url.hash = '';
      return url.href;
    } catch { return null; }
  }
  async function fetchArchiveImage(url, signal, request = fetch, timeout = 10000) {
    guard(signal);
    const target = archiveImageUrl(url);
    if (!target) return {error:'허용되지 않은 이미지 주소'};
    for (let attempt=0; attempt<2; attempt++) {
      guard(signal);
      const controller = new AbortController();
      const stop = () => controller.abort(signal.reason);
      signal?.addEventListener('abort', stop, {once:true});
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      let response, reader, finished = false;
      try {
        response = await request(target, {
          credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:controller.signal
        });
        if (!response.ok) {
          if (!attempt && [500, 502, 503, 504].includes(response.status)) continue;
          return {error:'HTTP '+response.status};
        }
        const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!IMAGE_TYPES.has(mime)) return {error:'지원하지 않는 이미지 형식'};
        if (Number(response.headers.get('content-length')) > IMAGE_LIMIT) return {error:'이미지 용량 한도 초과'};
        if (!response.body) return {error:'이미지 본문 없음'};
        reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        while (true) {
          const {done, value} = await reader.read();
          if (done) { finished = true; break; }
          size += value.byteLength;
          if (size > IMAGE_LIMIT) return {error:'이미지 용량 한도 초과'};
          chunks.push(value);
        }
        guard(signal);
        guard(controller.signal);
        const data = new Blob(chunks, {type:mime});
        const prefix = new Uint8Array(await data.slice(0, 16).arrayBuffer());
        const [extension, signature] = IMAGE_TYPES.get(mime);
        if (!signature.test(String.fromCharCode(...prefix))) return {error:'이미지 내용과 MIME 불일치'};
        return {data, extension};
      } catch {
        guard(signal);
        if (!controller.signal.aborted) return {error:'네트워크 또는 CORS 오류'};
        if (attempt) return {error:'이미지 요청 시간 초과'};
      } finally {
        clearTimeout(timeoutId);
        signal?.removeEventListener('abort', stop);
        if (!finished) controller.abort();
      }
    }
  }
  async function archiveImageDataUrl(blob, prefix, signal) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    guard(signal);
    if (typeof bytes.toBase64 === 'function') return prefix+bytes.toBase64();
    const chunks = [];
    // Each chunk except the last must be divisible by 3 so padding only appears at the end.
    const size = 24 * 1024;
    for (let i=0; i<bytes.length; i+=size) {
      guard(signal);
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(i,i+size))));
    }
    return prefix+chunks.join('');
  }
  function archiveMessage(raw, opts, assets, turn) {
    const standalone=standaloneHtml(opts);
    // Parse Markdown before removing bare image URLs so each cleanup option is independent.
    const m = msg(raw, opts.archiveImages ? {...opts,imageMarkdown:standalone&&opts.imageMarkdown,imageUrls:false} : opts);
    const attached = new Set(standalone&&opts.imageUrls?[]:m.images);
    const inline = new Set();
    function image(value) {
      const url = archiveImageUrl(value) || value;
      if (!assets.has(url)) assets.set(url, {index:assets.size+1, turns:new Set()});
      const asset = assets.get(url);
      asset.turns.add(turn);
      return asset;
    }
    const parts = [];
    if (opts.archiveImages) {
      const matches = new RegExp(IMAGE_MD.source+'|'+IMG_URL.source, 'gi');
      let start = 0;
      for (const match of m.content.matchAll(matches)) {
        parts.push(m.content.slice(start, match.index));
        start = match.index + match[0].length;
        if(standalone&&opts.imageUrls&&/^https?:/i.test(match[0]))continue;
        const url = /^https?:/i.test(match[0])
          ? match[0] : (match[0].match(/!\[[^\]\n]*\]\(((?:[^()\n]|\([^()\n]*\))*)\)/)?.[1].trim().match(/^<?([^\s<>]+)>?/)?.[1] || '');
        inline.add(archiveImageUrl(url) || url);
        parts.push(image(url));
      }
      parts.push(m.content.slice(start));
      for (const url of attached) if (!inline.has(archiveImageUrl(url) || url)) parts.push(image(url));
    } else {
      parts.push(messageText(m));
    }
    return parts;
  }
  function renderArchive(meta, turns) {
    const label = no => no===0 ? '프롤로그' : no+'턴';
    const groups = [];
    for (let i=0; i<turns.length; i+=20) {
      const group = turns.slice(i,i+20);
      const first = label(group[0].no), last = label(group.at(-1).no);
      groups.push('<details><summary>'+first+(first===last?'':' ~ '+last)+'</summary><ul>'+
        group.map(t=>'<li><a href="#turn-'+t.no+'">'+label(t.no)+'</a></li>').join('')+'</ul></details>');
    }
    const sections = turns.map(t=>'<section id="turn-'+t.no+'"><h2>'+label(t.no)+'</h2>'+
      t.messages.map(({role, parts})=>'<article><h3>'+esc(role)+'</h3><div class="prose">'+
        parts.map(part=>typeof part==='string' ? esc(part) : part.path
          ? '<img src="'+esc(part.path)+'" alt="상황 이미지" loading="lazy" decoding="async">'
          : '<span class="missing">오프라인 이미지 없음 · '+esc(part.error)+'</span>').join('')+'</div></article>').join('')+'</section>');
    const extras = [];
    if (meta.profile) extras.push(['대화 프로필',meta.profile.name+'\n'+meta.profile.information]);
    if (meta.userNote) extras.push(['유저노트',meta.userNote]);
    if (meta.memories?.length) extras.push(['장기기억',meta.memories.map(m=>[m.title,m.summary].filter(Boolean).join(' · ')).join('\n\n')]);
    return new Blob(['<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: file:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">',
      '<title>'+esc(meta.title)+'</title><style>',
      'html{color-scheme:light;--paper:#f8f5ee;--ink:#28251f;--line:#c8beac;--accent:#59432b;--size:1.12rem;--leading:1.85}',
      'html:has(#night:checked){color-scheme:dark;--paper:#201f23;--ink:#f1e8da;--line:#716659;--accent:#e9c99d}',
      'html:has(#large:checked){--size:1.38rem}html:has(#airy:checked){--leading:2.28}',
      'body{margin:0;background:var(--paper);color:var(--ink);font-family:system-ui,sans-serif;overflow-wrap:anywhere}',
      'main{box-sizing:border-box;width:min(100%,48rem);margin:auto;padding:clamp(1rem,5vw,3rem)}',
      'header{text-align:center;padding:clamp(2rem,10vw,6rem) 0;border-block:1px solid var(--line)}',
      'h1{font:700 clamp(2rem,7vw,3.5rem)/1.2 Georgia,serif;margin:.7em 0}.controls{display:flex;flex-wrap:wrap;gap:.4rem 1.1rem;margin:1rem 0}',
      '.controls label{min-height:2.75rem;display:flex;align-items:center;gap:.35rem}a,h3{color:var(--accent)}',
      'nav ul{display:flex;flex-wrap:wrap;list-style:none;padding:0;gap:.25rem .9rem}nav a{display:inline-block;padding:.45rem .25rem}',
      'summary{cursor:pointer;padding:.6rem 0}section{border-top:1px solid var(--line);margin-top:2.5rem;scroll-margin-top:1rem}',
      'article{margin:1.75rem 0}h3{font-size:.86rem;margin:0 0 .65rem}.prose{white-space:pre-wrap;font:var(--size)/var(--leading) Georgia,"Batang",serif}',
      'img,.missing{display:block;margin:.7rem 0;max-width:100%;height:auto}.missing{font:1rem/1.5 system-ui,sans-serif;color:var(--accent)}',
      '</style></head><body><main><header><p>'+esc(meta.work)+'</p><h1>'+esc(meta.title)+'</h1><p>'+esc(meta.turnCount)+'턴 · <time datetime="'+esc(meta.savedAt)+'">'+esc(meta.savedAt.slice(0,10))+'</time></p></header>',
      '<div class="controls" role="group" aria-label="읽기 설정"><label><input type="checkbox" id="large"> 큰 글자</label><label><input type="checkbox" id="airy"> 넓은 줄간격</label><label><input type="checkbox" id="night"> 어두운 배경</label></div>',
      '<nav aria-label="목차"><h2>목차</h2>',...groups,'</nav>',
      ...extras.map(([name, value])=>'<details><summary>'+esc(name)+'</summary><div class="prose">'+esc(value)+'</div></details>'),
      ...sections,'</main></body></html>'],{type:'text/html;charset=utf-8'});
  }
  async function buildArchive(meta, raw, opts, base, signal, fetchImage = fetchArchiveImage, onProgress, part = 1, parts = 1) {
    const assets = new Map();
    const turns = [];
    for (const t of raw) {
      guard(signal);
      if (opts.excludePrologue && t.prologue) continue;
      const messages = [];
      const add = (m,role) => messages.push({role,parts:archiveMessage(m,opts,assets,t.no)});
      if (t.user) add(t.user,'유저');
      for (const m of t.replies) add(m,'AI');
      if (opts.alts) t.alts.forEach((m,i)=>add(m,'다른 버전 '+(i+1)));
      turns.push({no:t.no,messages});
    }
    const queue = assets.entries(), files = [];
    const inline=standaloneHtml(opts);
    let done=0, failed=0;
    const report=()=>onProgress?.({done,total:assets.size,failed,part,parts});
    async function worker() {
      for (const [url, asset] of queue) {
        guard(signal);
        const result = await fetchImage(url,signal);
        guard(signal);
        if(result.error){
          asset.error=result.error;
          failed++;
        }else if(inline){
          const {data}=result;
          const dataUrl=await archiveImageDataUrl(data,'data:'+data.type+';base64,',signal);
          asset.image=new Blob(['<img loading="lazy" decoding="async" alt="상황 이미지" src="',dataUrl,'">']);
        }else{
          asset.path='images/'+String(asset.index).padStart(4,'0')+'.'+result.extension;
          files.push({name:base+'/'+asset.path,data:result.data,store:true});
        }
        done++;
        report();
      }
    }
    guard(signal);
    if(assets.size)report();
    const results = await Promise.allSettled([worker(),worker()]);
    guard(signal);
    const rejected = results.find(r=>r.status==='rejected');
    if (rejected) throw rejected.reason;
    const failures = [...assets.values()].filter(a=>a.error);
    if(inline){
      const sections=turns.map(t=>{
        const parts=['<section class="turn"><h2>TURN '+t.no+'</h2>'];
        for(const m of t.messages){
          parts.push('<article><h3>'+esc(m.role)+'</h3><p class="body">');
          for(const part of m.parts)parts.push(typeof part==='string'?esc(part).replace(/\n/g,'<br/>'):
            part.image||'<span>오프라인 이미지 없음 · '+esc(part.error)+'</span>');
          parts.push('</p></article>');
        }
        return new Blob([...parts,'</section>']);
      });
      const data=await renderFile(meta,[], 'html',signal,sections);
      return {files:[{name:base+'.html',data}],count:meta.turnCount,imageFailures:failures.length};
    }
    files.sort((a,b)=>a.name.localeCompare(b.name));
    if (failures.length) {
      const report = failures.map(a=>'이미지 '+a.index+' · '+[...a.turns].map(n=>n===0?'프롤로그':n+'턴').join(', ')+' · '+a.error);
      files.push({name:base+'/이미지-저장-실패.txt',data:new Blob(['\uFEFF',report.join('\n'),'\n'],{type:'text/plain;charset=utf-8'})});
    }
    files.unshift({name:base+'/소장본.html',data:renderArchive(meta,turns)});
    return {files,count:meta.turnCount,imageFailures:failures.length};
  }
  async function buildFiles(room,detail,raw,opts,number,now,profile,memories,signal,incremental=null,archiveContext={}){
    if (opts.archive) {
      const meta = metadata(room,detail,opts,raw,now,profile,memories);
      const base = safeName(meta.title)+'_'+String(number).padStart(3,'0')+'_'+meta.turnCount+'턴';
      let folder = base;
      for (let i=2; archiveContext.folders?.has(folder.toLocaleLowerCase('ko-KR')); i++) folder = base+'_'+i;
      const result = await buildArchive(meta,raw,opts,folder,signal,archiveContext.fetchImage,archiveContext.onProgress);
      archiveContext.folders?.add(folder.toLocaleLowerCase('ko-KR'));
      return result;
    }
    const selection=incremental?raw.filter(t=>t.no>=incremental.from&&t.no<=incremental.to):raw;
    if(incremental&&(!selection.length||selection.length!==incremental.to-incremental.from+1))throw new Error('증분 저장 범위가 올바르지 않습니다.');
    const inline=standaloneHtml(opts);
    const turns=inline?selection.filter(t=>!opts.excludePrologue||!t.prologue):cleanThread(selection,opts),meta=metadata(room,detail,opts,raw,now,profile,memories);
    if(incremental)meta.scope='incremental';
    const n=opts.split?opts.splitSize:Infinity;
    const size=Number.isFinite(n)?n:Math.max(1,turns.length);
    const chunks=[];const lead=turns[0]?.prologue?1:0;if(turns.length<=lead)chunks.push(turns);else for(let i=lead;i<turns.length;i+=size)chunks.push(turns.slice(i===lead?0:i,i+size));
    const base=safeName(meta.title)+'_'+String(number).padStart(3,'0')+'_'+meta.turnCount+'턴'+(incremental?'_T'+incremental.from+'-T'+incremental.to:'');
    const files=[];let imageFailures=0;
    for(let i=0;i<chunks.length;i++){
      const part=chunks.length>1?'_part'+String(i+1).padStart(3,'0'):'';
      const chunk=chunks[i],partMeta={...meta,range:chunk.length?[chunk[0].no,chunk.at(-1).no]:[]};
      if(inline){
        const result=await buildArchive(partMeta,chunk,{...opts,archiveImages:true},base+part,signal,archiveContext.fetchImage,archiveContext.onProgress,i+1,chunks.length);
        files.push(...result.files);
        imageFailures+=result.imageFailures;
        continue;
      }
      for(const format of opts.formats){
        guard(signal);files.push({name:base+part+'.'+format,data:await renderFile(partMeta,chunk,format,signal)});
      }
    }
    return {files,count:meta.turnCount,imageFailures};
  }

  // The selection control applies to the currently visible list; global clear is separate.
  function selectionState(visibleRooms, chosen, filtered) {
    const allVisible=visibleRooms.length>0&&visibleRooms.every(r=>chosen.has(r.id));
    const outside=chosen.size-visibleRooms.filter(r=>chosen.has(r.id)).length;
    const clearVisible=filtered&&allVisible;
    return {
      label:filtered?(clearVisible?'검색 결과 해제':'검색 결과 선택'):'전체 선택',
      clearLabel:clearVisible&&outside===0?'검색 결과 해제':'전체 해제',
      clearVisible,
      disabled:!visibleRooms.length||(!filtered&&allVisible),
      showSelect:visibleRooms.length>0&&(!allVisible||(filtered&&outside>0)),
      showClearAll:chosen.size>0
    };
  }
  function applyVisibleSelection(visibleRooms, chosen, filtered) {
    const next=new Set(chosen),status=selectionState(visibleRooms,chosen,filtered);
    if(status.disabled)return next;
    for(const r of visibleRooms)status.clearVisible?next.delete(r.id):next.add(r.id);
    return next;
  }

  function jobOverview(rows){
    const handed=rows.filter(r=>r.status==='handed').length;
    const ready=rows.filter(r=>r.status==='ready').length;
    const failed=rows.filter(r=>['failed','cancelled'].includes(r.status)).length;
    const skipped=rows.filter(r=>r.status==='unchanged').length;
    const partial=rows.filter(r=>r.status==='partial').length;
    const pending=rows.length-handed-ready-failed-skipped-partial;
    const retryable=rows.filter(r=>['failed','cancelled','waiting','partial'].includes(r.status)).length;
    const complete=rows.length>0&&handed===rows.length;
    const notices=extraNoticeSummary(rows).replace(/(\d+)방/g,'$1개');
    const parts=[];
    if(handed)parts.push(handed+'개 방 '+(complete?'파일 전달 완료':'전달'));
    if(partial)parts.push('본문 전달 · 이미지 누락 '+partial+'개 방');
    if(ready)parts.push('생성 완료 '+ready+'개(미전달)');
    if(failed)parts.push('실패/중지 '+failed+'개');
    if(pending)parts.push('미처리 '+pending+'개');
    if(skipped)parts.push('추가 대화 없음');
    return {handed,ready,failed,pending,retryable,complete,processed:handed+ready+failed+skipped+partial,summary:(parts.join(' · ')||'준비')+notices,notice:!!notices||partial>0};
  }

  function backupState(room,history){
    const h=history[room.id];
    if(!h)return 'unbacked';
    if(!room.sourceTime||!h.sourceTime)return 'unknown';
    return room.sourceTime>h.sourceTime?'changed':room.sourceTime===h.sourceTime?'same':'unknown';
  }
  function filterRooms(rooms,chosen,history,{query='',folder='',selected=false,backup='',sort='recent'}={}){
    const q=query.trim().toLowerCase();
    const rows=rooms.filter(r=>(!q||(r.title+' '+r.work).toLowerCase().includes(q))&&(!folder||r.folder.split(' / ').includes(folder))&&(!selected||chosen.has(r.id))&&(!backup||backupState(r,history)===backup));
    const recent=(a,b)=>Number(b.pinned)-Number(a.pinned)||b.time-a.time||a.id.localeCompare(b.id);
    const title=(a,b)=>a.title.localeCompare(b.title,'ko',{numeric:true})||recent(a,b);
    return rows.sort(sort==='title'?title:sort==='backup'?(a,b)=>(Date.parse(history[b.id]?.at)||0)-(Date.parse(history[a.id]?.at)||0)||recent(a,b):recent);
  }
  const routeInfo=(path,title)=>{
    const m=path.match(/^\/stories\/([^/]+)\/episodes\/([a-f0-9]{24})\/?$/i);
    return m?{id:m[2],storyId:m[1],title:title.replace(/\s*\|\s*크랙\s*$/,'')||'현재 채팅방'}:null;
  };
  // Persist only room-list metadata and handoff/attempt summaries, never messages or credentials.
  const CACHE_TTL=15*60*1000, HISTORY_LIMIT=200;
  function readRoomCache(value,now=Date.now()){
    if(!value||value.version!==1||!Number.isFinite(value.at)||value.at<=0||value.at>now||!Array.isArray(value.rooms)||value.rooms.length>20000)return null;
    const ids=new Set(),rooms=[];
    for(const r of value.rooms){
      if(!r||typeof r.id!=='string'||!validId(r.id)||ids.has(r.id)||!['title','work','folder','createdAt','storyId','characterId'].every(k=>typeof r[k]==='string')||!Number.isFinite(r.time)||!Number.isFinite(r.sourceTime))return null;
      ids.add(r.id);rooms.push({id:r.id,title:r.title,work:r.work,folder:r.folder,createdAt:r.createdAt,time:r.time,sourceTime:r.sourceTime,storyId:r.storyId,characterId:r.characterId,pinned:!!r.pinned});
    }
    return {version:1,at:value.at,rooms,stale:now-value.at>=CACHE_TTL};
  }
  function appendHistory(events,event){
    return [event,...(Array.isArray(events)?events:[])].slice(0,HISTORY_LIMIT);
  }
  function historyView(events,latest,rooms){
    const names=new Map(rooms.map(r=>[r.id,r.title]));
    const rows=(Array.isArray(events)?events:[]).filter(e=>e&&validId(e.id)&&['handed','failed','cancelled','partial'].includes(e.status)&&Number.isFinite(Date.parse(e.at)));
    const handed=new Set(rows.filter(e=>e.status==='handed').map(e=>e.id+'|'+e.at));
    for(const [id,h] of Object.entries(latest||{})){
      if(validId(id)&&h&&Number.isFinite(Date.parse(h.at))&&!handed.has(id+'|'+h.at))
        rows.push({id,title:names.get(id)||'이전 백업',status:'handed',at:h.at,count:h.count,formats:[],legacy:true});
    }
    return rows.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at)).slice(0,HISTORY_LIMIT);
  }
  // Node tests use a deliberately separate entry point; no browser globals are exposed.
  if(typeof module==='object'&&module.exports){module.exports={DEFAULT,safeName,allocateNumbers,pages,listRooms,toThread,cleanText,cleanThread,stripOoc,normalizeOptions,backupState,filterRooms,routeInfo,readRoomCache,appendHistory,historyView,jobOverview,checkpointValid,makeCheckpoint,incrementalRange,CACHE_TTL,HISTORY_LIMIT,profileFor,getMemories,loadProfileCatalog,optionalExtras,extraNotice,extraNoticeSummary,metadata,renderFile,buildFiles,archiveJobOptions,archiveImageUrl,fetchArchiveImage,zip,writeZipFile,zipParts,selectionState,applyVisibleSelection};return;}
  const root=document.createElement('div');root.id='crack-log-backup-root';
  if(document.getElementById(root.id))return;
  document.documentElement.appendChild(root);
  const shadow=root.attachShadow({mode:'open'});
  shadow.innerHTML=`<style>
    :host{all:initial;--ui-font:"Pretendard Variable",Pretendard,"Noto Sans KR","Apple SD Gothic Neo","Malgun Gothic","Segoe UI",system-ui,sans-serif;font-family:var(--ui-font);--paper:#f6f4ed;--surface:#fffefa;--surface-muted:#edebe3;--ink:#24241f;--ink-soft:#4f4f47;--muted:#66665c;--line:#d8d5c9;--line-strong:#aaa79b;--accent:#a84027;--accent-dark:#83301e;--accent-soft:#f4ded4;--selection:#f8e9e3;--scroll-thumb:#c4bfb2;--scroll-hover:#969184;--disabled:#eceae2;--control:30px;--radius:6px;--space-1:4px;--space-2:8px;--space-3:12px;--focus:2px solid var(--accent)}
    *{box-sizing:border-box}[hidden]{display:none!important}
    button,input,select{font-family:var(--ui-font);font-size:12px;font-weight:400;letter-spacing:inherit;color:inherit}button,select,input[type=search],input[type=number]{height:var(--control);min-height:var(--control);border:1px solid var(--line);border-radius:var(--radius);background:var(--surface);padding:0 var(--space-2);line-height:1.3}
    select{appearance:none;padding-right:22px;background-color:var(--surface);background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 11px) center,calc(100% - 7px) center;background-size:4px 4px;background-repeat:no-repeat;text-overflow:ellipsis}
    select:disabled,input[type=number]:disabled{background-color:var(--disabled);color:var(--muted)}input::placeholder{color:var(--muted)}
    button{cursor:pointer;transition:background-color 120ms,color 120ms,transform 100ms}button:active:not(:disabled){transform:scale(.98)}button:disabled{background:var(--disabled);color:var(--muted);cursor:default;opacity:.7}button.primary{background:var(--ink);color:var(--surface);border-color:var(--ink);font-weight:500;height:36px}button.primary:disabled{background:var(--disabled);color:var(--muted);border-color:var(--line)}
    button:hover:not(:disabled){background:var(--surface-muted)}button.primary:hover:not(:disabled){background:var(--ink-soft)}:focus-visible{outline:var(--focus);outline-offset:2px}
    input[type=checkbox],input[type=radio]{appearance:none;display:inline-grid;place-content:center;width:14px;height:14px;flex:0 0 14px;margin:0;border:1px solid var(--line-strong);border-radius:3px;background:var(--surface);cursor:pointer;transition:background-color 120ms,border-color 120ms}
    input[type=checkbox]::before{content:"";width:7px;height:4px;border:solid var(--surface);border-width:0 0 1.5px 1.5px;transform:translateY(-1px) rotate(-45deg);visibility:hidden}
    input[type=checkbox]:checked{background:var(--accent);border-color:var(--accent)}input[type=checkbox]:checked::before{visibility:visible}
    input[type=checkbox]:disabled:not(:checked){background:var(--disabled);opacity:.65}input:disabled{cursor:default}input[type=radio]{border-radius:50%}input[type=radio]:checked{border:4px solid var(--accent)}
    label:has(input:disabled){cursor:default}
    svg{display:block;flex-shrink:0;pointer-events:none}
    #launch{position:fixed;z-index:2147483000;right:12px;bottom:calc(88px + env(safe-area-inset-bottom));width:34px;height:34px;min-height:34px;border-radius:8px;display:grid;place-items:center;padding:0;border:1px solid var(--line-strong);background:var(--paper);color:var(--accent);box-shadow:0 2px 7px #24241f20}
    #launch:hover:not(:disabled){background:var(--accent-soft)}
    #scrim{position:fixed;inset:0;z-index:2147483001;background:transparent;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);place-items:center;padding:calc(8px + env(safe-area-inset-top)) calc(8px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) calc(8px + env(safe-area-inset-left));--viewport-height:100dvh}
    #scrim::before{content:"";position:absolute;inset:0;pointer-events:none;background:#24241f26;-webkit-backdrop-filter:blur(10px) saturate(.82);backdrop-filter:blur(10px) saturate(.82)}
    #panel{position:relative;z-index:1;color:var(--ink);color-scheme:light;background:rgba(246,244,237,.8);-webkit-backdrop-filter:blur(26px) saturate(.92);backdrop-filter:blur(26px) saturate(.92);width:min(400px,100%);min-width:0;min-height:0;height:min(560px,calc(var(--viewport-height) - 16px - env(safe-area-inset-top) - env(safe-area-inset-bottom)));display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--line);border-radius:12px;box-shadow:0 8px 30px #24241f26;font:400 13px/1.45 var(--ui-font);letter-spacing:normal;text-align:left;animation:panel-in 180ms ease-out}
    #panel[data-tab=current]{height:auto;max-height:min(560px,calc(var(--viewport-height) - 16px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))}
    #panel[data-tab=options]{height:auto;max-height:min(560px,calc(var(--viewport-height) - 16px - env(safe-area-inset-top) - env(safe-area-inset-bottom)))}
    #panel[data-tab=current] .layout,#panel[data-tab=options] .layout{flex:0 1 auto}
    #panel[data-tab=options] footer:has(#jobpanel[hidden]){display:none}
    .box.current-room-card{padding:var(--space-3)}#currentHistory{font-size:11px;color:var(--muted);margin-top:4px}
    #scopeOptions{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:8px 0 0;padding-top:4px;border-top:1px solid var(--surface-muted)}#scopeOptions label{font-size:12px;min-height:28px}#scopeHint{font-size:11px;color:var(--muted);margin-top:2px}
    .option-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:10px 0 6px}.option-heading b{font-size:12px;font-weight:500}#currentNotice,.option-heading .muted{font-size:10px;color:var(--muted)}#currentNotice{color:var(--accent-dark)}
    .option-stack{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);overflow:hidden;min-width:0}.option-group{overflow:hidden}.option-group+.option-group{border-top:1px solid var(--surface-muted)}
    .option-group summary{display:grid;grid-template-columns:14px auto minmax(0,1fr) 12px;align-items:center;gap:6px;padding:0 8px;min-height:36px;list-style:none;cursor:pointer;line-height:1.3;user-select:none;font-size:12px;font-weight:500}.option-group summary::-webkit-details-marker{display:none}.option-group summary::marker{content:""}.option-group summary:hover{background:var(--surface-muted)}.option-group summary:focus-visible{outline-offset:-2px}
    .option-group summary svg{width:14px;height:14px;color:var(--muted)}.option-group summary .group-chevron{width:12px;height:12px;transition:transform 240ms cubic-bezier(.22,.8,.25,1)}.option-group[open]:not([data-closing])>summary .group-chevron{transform:rotate(180deg)}.option-group[open]>summary .group-icon{color:var(--accent-dark)}
    .option-group .group-meta{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;font-size:11px;font-weight:400;color:var(--muted)}.option-body{padding:0 8px 8px;min-width:0}.option-body label.opt{min-height:28px;font-size:12px}.option-body .settings-bottom{gap:12px}.option-body fieldset{margin:0}
    #scrim[data-closing] #panel{animation:panel-out 120ms ease-in forwards}
    @keyframes panel-in{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:scale(1)}}
    @keyframes panel-out{to{opacity:0;transform:scale(.98)}}
    select option{background:var(--surface);color:var(--ink)}
    header{padding:var(--space-2) var(--space-3) var(--space-1);flex-shrink:0}header h2{font-size:15px;font-weight:600;margin:0;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}header small{font-size:10px;color:var(--muted);font-weight:400}header svg{color:var(--accent)}
    #close{width:30px;padding:0;display:grid;place-items:center;border-color:transparent;background:transparent;color:var(--muted)}#close svg{color:inherit}
    .row{display:flex;gap:var(--space-2);align-items:center;flex-wrap:wrap}.grow{flex:1;min-width:0}.layout{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:hidden}
    .tabs{position:relative;display:flex;flex-shrink:0;height:32px;margin:0 var(--space-3) var(--space-1);border-bottom:1px solid var(--line);--tab-count:2;--tab-index:0;isolation:isolate}
    .tab-indicator{position:absolute;bottom:-1px;left:0;width:calc(100% / var(--tab-count));height:2px;background:var(--accent);transform:translateX(calc(var(--tab-index) * 100%));transition:transform 300ms cubic-bezier(.22,1.24,.48,1);pointer-events:none}
    .tabs button{position:relative;z-index:1;flex:1;min-width:0;height:31px;min-height:31px;padding:0 4px;background:transparent;border:0;border-radius:0;white-space:nowrap;color:var(--muted);font-size:13px}.tabs button:hover:not(:disabled){background:transparent;color:var(--ink)}.tabs button[aria-selected=true]{color:var(--accent-dark);font-weight:500}
    main{padding:var(--space-1) var(--space-3) var(--space-2);overflow:auto;overscroll-behavior:contain;flex:1;min-height:0;min-width:0}
    main>section:not([hidden]){animation:tab-in 150ms ease-out}@keyframes tab-in{from{opacity:.7;transform:translateY(2px)}to{opacity:1;transform:translateY(0)}}
    .box{padding:var(--space-2);border:1px solid var(--line);border-radius:var(--radius);margin:0;min-width:0;background:var(--surface)}
    .muted{color:var(--muted);font-size:11px}.toolbar{display:grid;gap:var(--space-1);margin-bottom:var(--space-1);flex-shrink:0}.filter-fields{display:flex;align-items:center;gap:var(--space-1);min-width:0}.filter-fields select{width:76px;min-width:0;flex:0 1 76px;font-size:12px;padding-left:var(--space-2)}
    .search-wrap{position:relative;display:flex;align-items:center;min-width:0}.search-wrap input{width:100%;padding-right:29px;font-size:12px}.search-wrap input::-webkit-search-cancel-button{appearance:none;display:none}
    #clearSearch{position:absolute;right:2px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:var(--muted);width:26px;height:26px;min-height:26px;padding:0;font-size:18px}#clearSearch:active:not(:disabled){transform:translateY(-50%) scale(.98)}
    #load{display:flex;align-items:center;justify-content:center;gap:4px;padding:0 7px;min-width:88px;flex-shrink:0;color:var(--ink-soft);font-size:12px;white-space:nowrap}#load svg{width:13px;height:13px}#load[data-loading=true] svg{animation:spin 800ms linear infinite}#load[data-loading=true]{opacity:1;color:var(--accent-dark)}@keyframes spin{to{transform:rotate(360deg)}}
    #summary,#cacheInfo{margin:0}#summary{font-size:11px}#cacheInfo{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:45%;font-size:10px;opacity:.9}
    .selection-row{justify-content:space-between;gap:3px}.selection-row button{height:28px;min-height:28px;background:transparent;border-color:transparent;font-size:11px;padding:0 4px;color:var(--accent-dark)}.selection-row button:disabled{color:var(--muted)}.selection-row .opt{font-size:11px}
    #all:not([hidden]){display:flex;flex-direction:column;height:100%;min-height:0}main[data-active-tab=all]{overflow:hidden}
    .rooms{padding:0;margin:0;overflow:auto;min-height:0;flex:1;overscroll-behavior:contain}
    .room{display:flex;gap:6px;align-items:center;border-bottom:1px solid var(--surface-muted);padding:0 7px;height:30px;min-height:30px;cursor:pointer;white-space:nowrap}.room:last-child{border:0}.room[data-selected=true]{background:var(--selection)}.room:hover{background:var(--surface-muted)}.room[data-selected=true]:hover{background:var(--selection)}
    .room-select{display:flex;flex:1;min-width:0;align-items:center;gap:6px;height:100%;cursor:pointer}.room-title{display:flex;align-items:center;min-width:0;flex:1;gap:4px;overflow:hidden}.room-title b{display:block;min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;font-size:13px}.room-pin{color:var(--accent);width:12px;height:12px;flex:0 0 12px}.room-number{font-size:10px;color:var(--muted);font-variant-numeric:tabular-nums;flex-shrink:0;min-height:26px;height:26px;padding:0 3px;border:0;background:transparent;text-decoration:underline dotted var(--line-strong);text-underline-offset:2px}.room-number:hover:not(:disabled){color:var(--accent-dark);background:transparent}.room-history{text-align:right;flex-shrink:0;font-size:10px;color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap}.room-history .changed{color:var(--accent-dark);font-weight:500}.room-history{display:flex;align-items:center;gap:2px;cursor:pointer;height:100%}#roomInfo{flex-shrink:0;max-height:100px;overflow:auto;margin-bottom:var(--space-1);padding:var(--space-2);background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);font-size:11px;overflow-wrap:anywhere}#roomInfoTitle{font-size:12px;font-weight:500}#roomInfoClose{height:24px;min-height:24px;width:24px;padding:0;background:transparent;border:0;color:var(--muted)}
    .empty{padding:12px;color:var(--muted);text-align:center}
    #currentName{font-size:14px;overflow-wrap:anywhere}#currentFormats{margin-top:5px}
    fieldset{padding:var(--space-1) 0 var(--space-2);border:0;border-bottom:1px solid var(--line);margin:0 0 var(--space-2);min-width:0}legend{padding:0;color:var(--ink);font-weight:500;font-size:12px}
    .options-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 var(--space-2)}label.opt{display:flex;gap:6px;align-items:center;min-height:30px;cursor:pointer;overflow-wrap:anywhere;font-size:12px}.ext-settings{margin-top:var(--space-1);padding-top:var(--space-1);border-top:1px solid var(--line)}.settings-bottom{display:grid;grid-template-columns:1fr 1fr;gap:var(--space-2)}.settings-bottom fieldset{border:0;margin-bottom:0}.settings-bottom select{max-width:100%;width:100%;font-size:12px}.settings-bottom input[type=number]{width:65px;max-width:60%}.settings-bottom .opt{min-height:30px}
    footer{flex-shrink:0;border-top:1px solid var(--line);padding:var(--space-2) var(--space-3) var(--space-3);background:var(--paper);container-type:inline-size;container-name:save-footer}.save-controls{display:flex;gap:var(--space-2);align-items:center;flex-wrap:wrap}.save-controls .primary{width:100%;display:flex;align-items:center;justify-content:center;gap:6px;font-size:13px}.save-controls .primary svg{width:15px;height:15px}
    .archive-mode{display:flex;flex-wrap:wrap;align-items:center;gap:0 10px;margin-bottom:4px}.archive-mode[hidden],.archive-mode [hidden]{display:none}.archive-mode .muted{font-size:11px}
    .formats{display:flex;align-items:center;justify-content:space-between;flex:1 0 auto;min-width:0;gap:5px}.formats label{display:flex;gap:3px;align-items:center;justify-content:center;min-height:30px;cursor:pointer;font-size:11px;white-space:nowrap}.formats label:has(input:checked){color:var(--accent-dark);font-weight:500}
    #saveOptionsBar{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin-bottom:var(--space-2)}#zipHint{text-align:right;flex:1 0 100%;font-size:11px;line-height:1.3;color:var(--accent-dark)}#deliveryRow{flex:0 0 auto;min-width:0}#deliveryRow:not([hidden])+.formats{border-left:1px solid var(--line-strong);padding-left:8px}
    @container save-footer (max-width:340px){#deliveryRow:not([hidden])+.formats{flex-basis:100%;border-left:0;padding-left:0}}
    .delivery-choices{display:flex;align-items:center;gap:6px;flex-shrink:0}.delivery-choices label{display:flex;align-items:center;gap:3px;min-height:30px;font-size:11px;white-space:nowrap;cursor:pointer;color:var(--muted);transition:color 120ms}.delivery-choices label:has(input:checked){color:var(--ink);font-weight:500}.delivery-choices label:has(input:disabled){opacity:.65;cursor:default}.delivery-choices input[type=radio]{width:14px;height:14px;flex:0 0 14px;border-radius:50%;border:1px solid var(--line-strong);appearance:none;background:var(--surface);display:inline-grid;place-content:center}.delivery-choices input[type=radio]::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--accent);visibility:hidden}.delivery-choices input[type=radio]:checked{border-color:var(--accent)}.delivery-choices input[type=radio]:checked::before{visibility:visible}
    .status{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;font-size:11px;line-height:1.35;color:var(--ink-soft);min-width:0;flex:1}#jobNotice{display:flex;align-items:center;gap:4px;min-height:24px;min-width:0}#jobNotice[data-kind=ok] .status{color:#35633e}#jobNotice[data-kind=warning] .status,#jobNotice[data-kind=error] .status{color:var(--accent-dark)}#jobToggle{display:inline-grid;grid-template-columns:12px auto 12px;align-items:center;justify-content:center;justify-items:center;gap:4px;flex-shrink:0;height:28px;min-height:28px;padding:0 6px;border:1px solid var(--line-strong);background:var(--surface);color:var(--ink-soft);font-size:11px;line-height:1;white-space:nowrap;text-align:center}#jobToggle span{display:block;line-height:1;align-self:center}#jobToggle svg{display:block;width:12px;height:12px;align-self:center}#jobToggle .detail-chevron{transition:transform 120ms}#jobToggle[aria-expanded=true]{border-color:var(--accent);color:var(--accent-dark);background:var(--accent-soft)}#jobToggle[aria-expanded=true] .detail-chevron{transform:rotate(180deg)}#jobDismiss{flex-shrink:0;display:grid;place-items:center;height:28px;min-height:28px;width:24px;padding:0;border:0;background:transparent;color:var(--muted);font-size:16px}#jobMessage{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted);font-size:11px;margin:0 0 4px}#jobdetails{max-height:96px;overflow:auto;overscroll-behavior:contain}
    #jobpanel{margin-top:var(--space-1);padding-top:var(--space-1);border-top:1px solid var(--line)}#progressMeta{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--muted);font-variant-numeric:tabular-nums;margin-top:4px}progress{display:block;width:100%;height:5px;accent-color:var(--accent);margin:4px 0;border:0;border-radius:4px;overflow:hidden;background:var(--surface-muted)}progress::-webkit-progress-bar{background:var(--surface-muted)}progress::-webkit-progress-value{background:var(--accent);border-radius:4px;transition:width 120ms}progress::-moz-progress-bar{background:var(--accent);border-radius:4px}
    #jobrows{max-height:none}.jobrow{font-size:11px;padding:4px 0;border-bottom:1px solid var(--line)}.jobrow-head{display:flex;align-items:center;gap:6px;min-height:22px}.jobrow-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.jobrow-chips{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:4px;flex-shrink:0;max-width:70%}.jobrow-state{display:inline-flex;align-items:center;justify-content:center;font-size:10px;line-height:1;min-height:18px;background:var(--surface-muted);padding:3px 5px;border-radius:4px;white-space:nowrap;color:var(--ink-soft)}.jobrow-state.error,.jobrow-state.warning{color:var(--accent-dark);background:var(--selection)}.jobrow-state.ok{color:#35633e;background:#e6eee3}.jobrow-message{color:var(--accent-dark);overflow-wrap:anywhere;margin-top:2px}.job-actions{margin-top:var(--space-1);gap:var(--space-1)}.job-actions button{height:28px;min-height:28px;font-size:11px}#retry{color:var(--accent-dark)}
    /* Keep the scroll affordance, remove the browser's arrow buttons and heavy track. */
    :is(main,.rooms,#roomInfo,#jobdetails){scrollbar-width:thin;scrollbar-color:var(--scroll-thumb) transparent}
    @supports selector(::-webkit-scrollbar){
      :is(main,.rooms,#roomInfo,#jobdetails){scrollbar-width:auto;scrollbar-color:auto}
      :is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar{width:4px;height:4px}
      :is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-track,:is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-corner{background:transparent}
      :is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-thumb{background:var(--scroll-thumb);border-radius:999px;min-height:20px}
      :is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-thumb:hover{background:var(--scroll-hover)}
      :is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-button,:is(main,.rooms,#roomInfo,#jobdetails)::-webkit-scrollbar-button:single-button{display:none;width:0;height:0;background:transparent}
    }
    @supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){#panel{background:rgba(246,244,237,.96)}}
    @media(forced-colors:active){input[type=checkbox],input[type=radio],select{appearance:auto}select{background-image:none}input[type=checkbox]::before{display:none}.delivery-choices input[type=radio]{appearance:auto}.delivery-choices input[type=radio]::before{display:none}}
    @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  </style>
  <button id="launch" title="대화 백업" aria-label="Crack Log Backup 열기"><svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v12h14V8M10 12h4"/></svg></button>
  <div id="scrim" hidden><div id="panel" role="dialog" aria-modal="true" aria-label="Crack Log Backup">
    <header><div class="row"><svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v12h14V8M10 12h4"/></svg><h2>Crack Log Backup <small>v${VERSION}</small></h2><button id="close" aria-label="닫기"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button></div></header>
    <div class="layout">
      <nav class="tabs" role="tablist" aria-label="백업 메뉴"><span class="tab-indicator" aria-hidden="true"></span><button id="tab-current" data-tab="current" role="tab" aria-controls="current" hidden aria-selected="false" tabindex="-1">현재 방</button><button id="tab-all" data-tab="all" role="tab" aria-controls="all" aria-selected="true">전체 방</button><button id="tab-options" data-tab="options" role="tab" aria-controls="options" aria-selected="false" tabindex="-1">설정</button></nav>
      <main>
        <section id="current" role="tabpanel" aria-labelledby="tab-current" hidden>
          <div class="box current-room-card"><b id="currentName">현재 채팅방</b><div id="currentHistory" class="muted">백업 이력 확인 중</div>
          <div id="scopeOptions" role="radiogroup" aria-label="저장 범위"><label class="opt"><input type="radio" name="currentScope" value="full" checked> 전체 저장</label><label class="opt"><input type="radio" name="currentScope" value="delta" id="currentDelta" disabled> 마지막 저장 이후</label></div><div id="scopeHint" class="muted" hidden></div></div>
          <div class="option-heading"><b>저장 옵션</b><span id="currentNotice">이번 저장에만 적용</span></div>
          <div class="option-stack"><details class="option-group" id="currentCleanSection"><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/><circle cx="7" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg><span>메시지 정리</span><span class="group-meta" id="currentCleanSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="options-grid" id="currentCleanOpts"></div><div class="options-grid ext-settings" id="currentExtensionOpts"></div></div></details><details class="option-group" id="currentExtraSection" open><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10l-7-7Z"/><path d="M13 3v7h7M12 12v6M9 15h6"/></svg><span>추가 정보</span><span class="group-meta" id="currentExtraSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="options-grid" id="currentExtraOpts"></div></div></details><details class="option-group" id="currentAdvancedSection"><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="var(--surface)"/><circle cx="16" cy="12" r="2" fill="var(--surface)"/><circle cx="10" cy="18" r="2" fill="var(--surface)"/></svg><span>고급 옵션</span><span class="group-meta" id="currentAdvancedSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="settings-bottom"><fieldset><legend>코드블록</legend><select id="currentCode"><option value="keep">유지</option><option value="fences">경계 기호만 제거</option><option value="blocks">블록 전체 제거</option></select></fieldset><fieldset><legend>파일 분할</legend><label class="opt"><input id="currentSplit" type="checkbox"> 턴 단위 분할</label><input id="currentSplitSize" type="number" min="10" max="100000" aria-label="파일당 턴 수"> 턴마다</fieldset></div></div></details></div>
        </section>
        <section id="all" role="tabpanel" aria-labelledby="tab-all"><div class="toolbar">
          <div class="filter-fields"><select id="folder" aria-label="보관함 검색"><option value="">전체</option></select><div class="grow search-wrap"><input id="search" type="search" placeholder="검색" aria-label="채팅방 또는 작품 검색"><button type="button" id="clearSearch" aria-label="검색어 초기화" hidden>×</button></div><button id="load" title="리스트 갱신" aria-label="리스트 갱신"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M6 7a8 8 0 0 1 14 5M18 17a8 8 0 0 1-14-5"/></svg><span id="loadLabel">리스트 갱신</span></button></div>
          <div class="row selection-row"><label class="opt"><input id="selectedOnly" type="checkbox"> 선택한 방만</label><span class="grow"></span><button id="selectAll">전체 선택</button><button id="clearAll" hidden>전체 해제</button></div>
          <div class="row"><p id="summary" class="muted grow">목록을 불러와 주세요.</p><p id="cacheInfo" class="muted"></p></div>
        </div><div id="roomInfo" hidden role="region" aria-label="채팅방 상세"><div class="row"><b id="roomInfoTitle" class="grow"></b><button id="roomInfoClose" aria-label="방 정보 닫기">×</button></div><div id="roomInfoMeta" class="muted"></div><div id="roomInfoBackup" class="muted"></div></div><div class="box rooms" id="rooms"></div></section>
        <section id="options" role="tabpanel" aria-labelledby="tab-options" hidden>
          <div class="option-heading"><b>기본 저장 옵션</b><span class="muted">자동 저장</span></div>
          <div class="option-stack"><details class="option-group" id="defaultCleanSection" open><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/><circle cx="7" cy="6" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/></svg><span>메시지 정리</span><span class="group-meta" id="defaultCleanSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="options-grid" id="cleanOpts"></div><div class="options-grid ext-settings" id="extensionOpts"></div></div></details><details class="option-group" id="defaultExtraSection" open><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10l-7-7Z"/><path d="M13 3v7h7M12 12v6M9 15h6"/></svg><span>추가 정보</span><span class="group-meta" id="defaultExtraSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="options-grid" id="extraOpts"></div></div></details><details class="option-group" id="defaultAdvancedSection" open><summary><svg class="group-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="var(--surface)"/><circle cx="16" cy="12" r="2" fill="var(--surface)"/><circle cx="10" cy="18" r="2" fill="var(--surface)"/></svg><span>고급 옵션</span><span class="group-meta" id="defaultAdvancedSummary"></span><svg class="group-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><div class="option-body"><div class="settings-bottom"><fieldset><legend>코드블록</legend><select id="code"><option value="keep">유지</option><option value="fences">경계 기호만 제거</option><option value="blocks">블록 전체 제거</option></select></fieldset><fieldset><legend>파일 분할</legend><label class="opt"><input id="split" type="checkbox"> 턴 단위 분할</label><input id="splitSize" type="number" min="10" max="100000" aria-label="파일당 턴 수"> 턴마다</fieldset></div></div></details></div>
        </section>
      </main>
    </div>
    <footer>
      <div class="archive-mode" id="archiveModeRow"><label class="opt"><input type="checkbox" id="archiveMode"> HTML 소장본</label><label class="opt" id="archiveImagesLabel" hidden><input type="checkbox" id="archiveImages"> 이미지 함께 저장</label><span class="muted" id="archiveHint" hidden>기본 모드 · ZIP 전체 저장</span></div>
      <div id="saveOptionsBar"><div id="deliveryRow"><div class="delivery-choices" role="radiogroup" aria-label="저장 방식"><label title="ZIP 압축"><input type="radio" name="delivery" value="zip" aria-label="ZIP 압축" checked> ZIP</label><label><input type="radio" name="delivery" value="individual"> 개별 파일</label></div></div><div class="formats" id="formats" role="group" aria-label="저장 형식"></div><span id="zipHint" hidden>대량 저장은 ZIP 권장</span></div>
      <div id="currentActions" class="save-controls" hidden><button class="primary" id="currentSave"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></svg><span>현재 방 저장</span></button></div>
      <div id="bulkActions" class="save-controls"><button id="bulkSave" class="primary"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4"/></svg><span id="bulkSaveLabel">선택 방 저장</span></button></div>
      <div id="jobpanel" hidden><div id="jobNotice"><div class="status" id="status" role="status" aria-live="polite">준비</div><button id="jobToggle" aria-controls="jobdetails" aria-expanded="false" aria-label="작업 내역 펼치기" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/></svg><span>작업 내역</span><svg class="detail-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button><button id="jobDismiss" aria-label="작업 안내 닫기" hidden>×</button></div><div id="progressMeta" hidden><span>처리 진행률</span><span id="progressText"></span></div><progress id="progress" aria-label="채팅방 처리 진행률" value="0" max="1" hidden></progress><div id="jobdetails" hidden><p id="jobMessage" hidden></p><div id="jobrows"></div></div><div class="row job-actions" id="jobActions" hidden><button id="cancel" hidden>작업 중지</button><button id="retry" hidden>실패 항목 재시도</button><button id="savePart" hidden>분할 ZIP 저장</button><button id="saveReady" hidden>생성 완료 ZIP 저장</button></div></div>
    </footer>
  </div></div>`;
  const $=id=>shadow.getElementById(id);
  const setStatus=(t,summary=false,kind='')=>{state.statusKind=kind;state.rawStatus=t;state.statusIsSummary=summary;state.noticeDismissed=false;refreshJobPanel();};
  const state={rooms:[],chosen:new Set(),account:null,numbers:new Map(),history:{},busy:false,loadingRooms:false,rawStatus:"준비",statusIsSummary:false,noticeDismissed:false,jobDismissed:false,detailsOpen:false,abort:null,warnings:[],job:null,opts:options(),currentOpts:null,currentDraftId:null,currentDraftScope:'full',tab:'all',loaded:false,cacheAt:0,cacheMode:false,events:[],verified:false};
  const cleanOpts=[['excludePrologue','프롤로그 제외'],['imageMarkdown','이미지 마크다운 제거'],['imageUrls','이미지 URL 제거'],['comments','주석 제거'],['ooc','OOC 태그 / 블록 제거'],['blankLines','연속 빈 줄 정리'],['markdown','마크다운 장식 제거']];
  const extensionOpts=[['wish','Wish Core 주입 블록 제거'],['lore','Lore OOC 제거']];
  const extraOpts=[['profile','대화 프로필 (각 채팅방 기준)'],['userNote','유저노트'],['memories','장기기억'],['alts','선택되지 않은 리롤 답변']];
  state.currentOpts=normalizeOptions(state.opts);
  const optionGroups=[['cleanOpts','currentCleanOpts',cleanOpts],['extensionOpts','currentExtensionOpts',extensionOpts],['extraOpts','currentExtraOpts',extraOpts]];
  function activeOpts(){return state.tab==='current'?state.currentOpts:state.opts;}
  function optionSummaries(o){
    const clean=[...cleanOpts,...extensionOpts].filter(([key])=>o[key]).length,extra=extraOpts.filter(([key])=>o[key]).length;
    return {clean:clean?clean+'개 적용':'적용 없음',extra:extra?extra+'개 포함':'포함 없음',advanced:({keep:'코드 유지',fences:'경계 제거',blocks:'코드 제거'}[o.code]||'코드 유지')+' · '+(o.split?o.splitSize.toLocaleString('ko-KR')+'턴 분할':'분할 OFF')};
  }
  function refreshOptionSummaries(){
    for(const [prefix,o] of [['default',state.opts],['current',state.currentOpts]]){
      const labels=optionSummaries(o);
      for(const kind of ['clean','extra','advanced']){const el=$(prefix+kind[0].toUpperCase()+kind.slice(1)+'Summary');el.textContent=labels[kind];el.title=labels[kind];}
    }
  }
  const accordionMotion=new WeakMap();
  function finishAccordion(group,open){
    const running=accordionMotion.get(group);
    if(running){accordionMotion.delete(group);running.animation.cancel();}
    group.open=open;delete group.dataset.closing;group.querySelector('.option-body').inert=false;
  }
  function toggleAccordion(group){
    const running=accordionMotion.get(group),next=!(running?running.open:group.open);
    if(!group.animate||matchMedia('(prefers-reduced-motion: reduce)').matches){finishAccordion(group,next);return;}
    const start=group.getBoundingClientRect().height;
    if(running){accordionMotion.delete(group);running.animation.cancel();}
    group.open=next;
    const end=group.getBoundingClientRect().height;
    if(Math.abs(start-end)<1){finishAccordion(group,next);return;}
    group.open=true;
    const body=group.querySelector('.option-body');
    if(next)delete group.dataset.closing;else group.dataset.closing='true';
    body.inert=!next;
    const animation=group.animate([{height:start+'px'},{height:end+'px'}],{duration:240,easing:'cubic-bezier(.22,.8,.25,1)',fill:'both'});
    accordionMotion.set(group,{animation,open:next});
    animation.onfinish=()=>{if(accordionMotion.get(group)?.animation===animation)finishAccordion(group,next);};
  }
  function resetAccordion(prefix){
    for(const kind of ['Clean','Extra','Advanced'])finishAccordion($(prefix+kind+'Section'),prefix==='default'||kind==='Extra');
  }

  function checkbox(container,key,label,temporary){const l=document.createElement('label'),c=document.createElement('input');l.className='opt';c.type='checkbox';c.checked=(temporary?state.currentOpts:state.opts)[key];c.id=(temporary?'opt-current-':'opt-')+key;l.append(c,document.createTextNode(label));container.append(l);c.onchange=()=>{(temporary?state.currentOpts:state.opts)[key]=c.checked;if(!temporary)saveOptions();refreshOptionSummaries();};}
  for(const group of shadow.querySelectorAll('.option-group'))group.querySelector('summary').addEventListener('click',e=>{e.preventDefault();toggleAccordion(group);});
  for(const [id,currentId,rows] of optionGroups)for(const [k,l] of rows){checkbox($(id),k,l,false);checkbox($(currentId),k,l,true);}
  for(const format of FORMAT){
    const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.id='fmt-'+format;input.checked=state.opts.formats.includes(format);
    label.append(input,document.createTextNode(format.toUpperCase()));$('formats').append(label);
    input.onchange=()=>{const chosen=FORMAT.filter(f=>$('fmt-'+f).checked);if(!chosen.length){input.checked=true;return;}activeOpts().formats=chosen;if(state.tab!=='current')saveOptions();refreshControls();};
  }
  for(const [k,defaultId,currentId] of [['code','code','currentCode'],['splitSize','splitSize','currentSplitSize'],['split','split','currentSplit']]){
    for(const [temporary,id] of [[false,defaultId],[true,currentId]]){
      const el=$(id),o=temporary?state.currentOpts:state.opts;if(k==='split')el.checked=o[k];else el.value=o[k];
      el.onchange=()=>{const target=temporary?state.currentOpts:state.opts;target[k]=k==='split'?el.checked:k==='splitSize'?Math.max(10,Math.min(100000,Math.trunc(Number(el.value)||1000))):el.value;if(k==='splitSize')el.value=target[k];if(!temporary)saveOptions();refreshControls();};
    }
  }
  $('archiveMode').onchange=()=>{
    activeOpts().archive=$('archiveMode').checked;
    if(state.tab!=='current')saveOptions();
    syncFooterOptions();refreshControls();
  };
  $('archiveImages').onchange=()=>{
    activeOpts().archiveImages=$('archiveImages').checked;
    if(state.tab!=='current')saveOptions();
  };
  shadow.querySelectorAll('input[name=currentScope]').forEach(el=>el.onchange=()=>{
    state.currentDraftScope=el.value;
  });
  const delivery=()=>shadow.querySelector('input[name=delivery]:checked').value;
  const currentScope=()=>shadow.querySelector('input[name=currentScope]:checked').value;
  function syncFooterOptions(){
    const o=activeOpts();
    $('archiveMode').checked=o.archive;
    $('archiveImages').checked=o.archiveImages;
    for(const f of FORMAT)$('fmt-'+f).checked=!o.archive&&o.formats.includes(f);
    shadow.querySelector('input[name=delivery][value='+(o.archive||o.zip?'zip':'individual')+']').checked=true;
  }
  function resetCurrentDraft(id){
    state.currentDraftId=id||null;state.currentDraftScope='full';state.currentOpts=normalizeOptions(state.opts);
    for(const [,,rows] of optionGroups)for(const [k] of rows)$('opt-current-'+k).checked=state.currentOpts[k];
    $('currentCode').value=state.currentOpts.code;$('currentSplit').checked=state.currentOpts.split;$('currentSplitSize').value=state.currentOpts.splitSize;
    shadow.querySelector('input[name=currentScope][value=full]').checked=true;
    resetAccordion('current');refreshOptionSummaries();
    if(state.tab==='current')syncFooterOptions();
  }
  shadow.querySelectorAll('input[name=delivery]').forEach(e=>e.onchange=()=>{activeOpts().zip=delivery()==='zip';if(state.tab!=='current')saveOptions();refreshControls();});
  function saveOptions(){try{writeLocal('options',state.opts);}catch{setStatus('설정 저장 실패: 브라우저 저장 공간을 확인해 주세요.');}}
  const route=()=>routeInfo(location.pathname,document.title);
  const main=shadow.querySelector('main'),currentTab=shadow.querySelector('[data-tab=current]'),tabs=shadow.querySelector('.tabs');
  function syncTabs(){
    const visibleTabs=[...tabs.querySelectorAll('[data-tab]')].filter(b=>!b.hidden);
    tabs.style.setProperty('--tab-count',String(visibleTabs.length));
    tabs.style.setProperty('--tab-index',String(Math.max(0,visibleTabs.findIndex(b=>b.dataset.tab===state.tab))));
    for(const b of tabs.querySelectorAll('[data-tab]')){const active=b.dataset.tab===state.tab&&!b.hidden;b.setAttribute('aria-selected',String(active));b.tabIndex=active?0:-1;}
  }
  function syncRoute(){
    const current=route();
    currentTab.hidden=!current;
    if(state.currentDraftId!==(current?.id||null))resetCurrentDraft(current?.id);
    if(current)$('currentName').textContent=state.rooms.find(r=>r.id===current.id)?.title||current.title;
    if(!current&&state.tab==='current'){showTab('all');if(!state.busy&&(!state.loaded||(state.cacheAt&&Date.now()-state.cacheAt>=CACHE_TTL)))loadAccountView(false);}
    else{syncTabs();refreshControls();}
  }
  function showTab(name){
    if(!['current','all','options'].includes(name)||(name==='current'&&!route()))name='all';
    if(name==='current'){const r=route();if(state.currentDraftId!==r?.id)resetCurrentDraft(r?.id);if(r)$('currentName').textContent=state.rooms.find(x=>x.id===r.id)?.title||r.title;}
    if(name==='options'&&state.tab!==name)resetAccordion('default');
    state.tab=name;main.dataset.activeTab=name;$('panel').dataset.tab=name;syncFooterOptions();if(name!=='all')hideRoomInfo();
    for(const n of ['current','all','options'])$(n).hidden=n!==name;
    $('currentActions').hidden=name!=='current';$('bulkActions').hidden=name!=='all';
    $('saveOptionsBar').hidden=name==='options';$('archiveModeRow').hidden=name==='options';syncTabs();
    main.scrollTop=0;refreshControls();
  }
  function syncViewport(){
    if(window.visualViewport){const v=window.visualViewport,s=$('scrim');s.style.setProperty('--viewport-height',v.height+'px');s.style.top=v.offsetTop+'px';s.style.left=v.offsetLeft+'px';s.style.width=v.width+'px';s.style.height=v.height+'px';}
  }
  let openTimer=null,closeTimer=null,focusBefore=null;
  function open(){
    clearTimeout(closeTimer);clearInterval(openTimer);delete $('scrim').dataset.closing;
    focusBefore=shadow.activeElement||document.activeElement;
    if(!state.busy){state.verified=false;clearAccountView();setStatus('계정 확인 중');}
    resetCurrentDraft(route()?.id);resetAccordion('default');$('scrim').hidden=false;syncViewport();currentTab.hidden=!route();showTab(route()?'current':'all');syncRoute();$('close').focus();
    if(!state.busy)loadAccountView(false);
    let last=location.pathname+'|'+document.title;
    openTimer=setInterval(()=>{const next=location.pathname+'|'+document.title;if(next!==last){last=next;syncRoute();}},350);
  }
  function close(){
    if($('scrim').hidden||$('scrim').dataset.closing)return;
    clearInterval(openTimer);openTimer=null;
    const finish=()=>{$('scrim').hidden=true;delete $('scrim').dataset.closing;closeTimer=null;focusBefore?.focus();};
    if(matchMedia('(prefers-reduced-motion: reduce)').matches)finish();else{$('scrim').dataset.closing='true';closeTimer=setTimeout(finish,120);}
  }
  $('launch').onclick=open;$('close').onclick=close;shadow.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{showTab(b.dataset.tab);if(!state.busy&&(!state.verified||(b.dataset.tab==='all'&&(!state.loaded||(state.cacheAt&&Date.now()-state.cacheAt>=CACHE_TTL)))))loadAccountView(false);});
  $('scrim').onclick=e=>{if(e.target===$('scrim'))close();};
  tabs.addEventListener('keydown',e=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
    const buttons=[...tabs.querySelectorAll('[data-tab]')].filter(b=>!b.hidden),i=buttons.indexOf(shadow.activeElement);if(i<0)return;
    e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowRight'?1:-1)+buttons.length)%buttons.length;buttons[next].click();buttons[next].focus();
  });
  window.visualViewport?.addEventListener('resize',syncViewport);window.visualViewport?.addEventListener('scroll',syncViewport);
  shadow.addEventListener('keydown',e=>{
    if($('scrim').hidden)return;
    if(e.key==='Escape'){e.stopPropagation();close();}
    if(e.key==='Tab'){
      const controls=[...$('panel').querySelectorAll('button,input,select,summary')].filter(el=>{const closed=el.closest('details:not([open])');return !el.disabled&&el.tabIndex>=0&&!el.closest('[inert]')&&el.getClientRects().length&&(!closed||el===closed.querySelector('summary'));});
      if(!controls.length)return;
      if(e.shiftKey&&shadow.activeElement===controls[0]){e.preventDefault();controls.at(-1).focus();}
      else if(!e.shiftKey&&shadow.activeElement===controls.at(-1)){e.preventDefault();controls[0].focus();}
    }
  });
  function filterOptions(){return {query:$('search').value,folder:$('folder').value,selected:$('selectedOnly').checked};}
  const filterActive=()=>{const f=filterOptions();return Boolean(f.query.trim()||f.folder||f.selected);};
  const visible=()=>filterRooms(state.rooms,state.chosen,state.history,filterOptions());
  function refreshJobPanel(){
    const raw=state.rawStatus;
    const idle=/^(?:준비|계정 확인 완료|저장된 목록에서 불러왔습니다\.|목록 확인 완료|\d+개 방 확인 · 목록 저장 완료)$/.test(raw);
    const job=state.job;
    const pendingJob=Boolean(job?.rows.some(r=>['failed','cancelled','waiting','fetching','partial'].includes(r.status)||(job.delivery==='zip'&&r.status==='ready'&&r.files?.length)));
    const contextMatches=state.tab!=='current'||(job?.origin==='current'&&job.rows[0]?.room.id===state.currentDraftId);
    const rows=job&&!state.jobDismissed&&(state.verified||!job.account)&&(contextMatches||state.busy||pendingJob)?job.rows:[];
    const overview=jobOverview(rows),hasRows=rows.length>0,active=state.busy&&!state.loadingRooms&&hasRows;
    const pendingActions=pendingJob;
    const showSummary=hasRows&&!state.busy&&(state.statusIsSummary||idle);
    const text=showSummary?overview.summary:raw;
    const showMessage=!idle&&!state.statusIsSummary&&raw!==overview.summary;
    const hasDetail=hasRows||showMessage;
    const show=state.busy||pendingActions||hasRows||(!state.noticeDismissed&&(!idle&&!state.statusIsSummary||state.warnings.length&&!state.statusIsSummary));
    $('jobpanel').hidden=!show;
    if($('status').textContent!==text)$('status').textContent=text;
    $('status').title=text;
    $('jobNotice').dataset.kind=state.busy?'busy':state.statusKind||(!idle&&!state.statusIsSummary?'error':overview.failed||overview.pending?'error':overview.notice||overview.ready||state.warnings.length?'warning':overview.complete?'ok':'idle');
    $('jobToggle').hidden=!hasDetail;
    $('jobToggle').setAttribute('aria-label',state.detailsOpen?'작업 내역 접기':'작업 내역 펼치기');$('jobToggle').setAttribute('aria-expanded',String(hasDetail&&state.detailsOpen));
    $('jobDismiss').hidden=state.busy||pendingActions||!show;
    $('jobdetails').hidden=!(show&&hasDetail&&state.detailsOpen);
    $('jobMessage').hidden=!showMessage;$('jobMessage').textContent=showMessage?raw:'';
    $('jobrows').hidden=!hasRows;
    $('progress').hidden=!active;$('progressMeta').hidden=!active;
    if(active){
      const images=job.imageProgress;
      const done=images?.done??overview.processed,total=images?.total??rows.length;
      const label=images?'이미지 '+done+'/'+total+'장':done+'/'+total+'방';
      const part=images?.parts>1?'분할 '+images.part+'/'+images.parts+' · ':'';
      const failed=images?.failed?' · 실패 '+images.failed+'장':'';
      $('progress').max=total;
      $('progress').value=done;
      $('progressText').textContent=part+label+' · '+Math.floor(100*done/total)+'%'+failed;
    }
  }
  $('jobToggle').onclick=()=>{state.detailsOpen=!state.detailsOpen;refreshJobPanel();};
  $('jobDismiss').onclick=()=>{if($('jobDismiss').hidden)return;state.noticeDismissed=true;state.jobDismissed=true;state.detailsOpen=false;refreshJobPanel();};
  function refreshControls(rows=visible()){
    $('load').disabled=state.busy;$('load').dataset.loading=String(state.loadingRooms);$('load').setAttribute('aria-busy',String(state.loadingRooms));$('loadLabel').textContent=state.loadingRooms?'갱신 중…':'리스트 갱신';$('rooms').setAttribute('aria-busy',String(state.loadingRooms));$('currentSave').disabled=state.busy||!route();$('bulkSave').disabled=state.busy||!state.verified||!state.chosen.size;
    $('cancel').hidden=!state.busy;
    const overview=jobOverview(state.job?.rows||[]);$('retry').hidden=!overview.retryable||state.busy;$('retry').disabled=state.busy;$('retry').textContent=state.job?.rows.some(r=>r.needsFull)?'전체 저장으로 다시 시도':'미완료 '+overview.retryable+'개 방 재시도';
    $('saveReady').hidden=state.busy||state.job?.delivery!=='zip'||!state.job?.rows.some(r=>r.status==='ready'&&r.files?.length);$('saveReady').disabled=state.busy;
    if(!state.verified&&state.job?.account){$('retry').hidden=true;$('saveReady').hidden=true;}
    const plan=state.job?.zipPlan;
    $('savePart').hidden=$('saveReady').hidden||!plan||plan.parts.length<2;
    if(plan){
      $('savePart').textContent='분할 ZIP 저장 ('+(plan.index+1)+'/'+plan.parts.length+')';
      $('saveReady').textContent='ZIP 하나로 스트리밍 저장';
      if(!canStreamZip()||plan.index||!plan.single)$('saveReady').hidden=true;
      if(plan.index)$('retry').hidden=true;
    }else $('saveReady').textContent='생성 완료 ZIP 저장';
    $('jobActions').hidden=['cancel','retry','savePart','saveReady'].every(id=>$(id).hidden);
    for(const id of ['code','split','splitSize'])$(id).disabled=state.busy||(id!=='code'&&state.opts.archive)||(id==='splitSize'&&!state.opts.split);
    for(const id of ['currentCode','currentSplit','currentSplitSize'])$(id).disabled=state.busy||(id!=='currentCode'&&state.currentOpts.archive)||(id==='currentSplitSize'&&!state.currentOpts.split);
    const selection=selectionState(rows,state.chosen,filterActive());
    $('selectAll').textContent=selection.label;
    $('selectAll').hidden=!selection.showSelect;$('selectAll').disabled=state.busy||selection.disabled;
    $('clearAll').hidden=!selection.showClearAll;$('clearAll').textContent=selection.clearLabel;
    $('clearAll').disabled=state.busy;
    $('clearSearch').hidden=!$('search').value;
    $('bulkSaveLabel').textContent=state.chosen.size?'선택 '+state.chosen.size+'개 방 저장':'선택 방 저장';
    const current=state.tab==='current',count=current?1:state.chosen.size,o=activeOpts();
    const h=state.verified?state.history[state.currentDraftId]:null,canDelta=!state.currentOpts.archive&&checkpointValid(h);
    $('currentHistory').textContent=!state.verified?'백업 이력 확인 중':h?'최근 백업 · '+backupDate(h.at)+' · '+h.count+'턴':'미백업';
    $('scopeHint').hidden=state.currentOpts.archive||!state.verified||canDelta;$('scopeHint').textContent='최초 전체 저장 후 증분 저장 가능';
    $('currentDelta').disabled=state.busy||!canDelta;
    shadow.querySelector('input[name=currentScope][value=full]').disabled=state.busy||state.currentOpts.archive;
    const scope=canDelta&&state.currentDraftScope==='delta'?'delta':'full';
    shadow.querySelector('input[name=currentScope][value='+scope+']').checked=true;
    $('archiveMode').disabled=state.busy;
    $('archiveImages').disabled=state.busy||!o.archive;
    $('archiveImagesLabel').hidden=!o.archive;
    $('archiveHint').hidden=!o.archive&&!standaloneHtml(o);
    $('archiveHint').textContent=o.archive?'기본 모드 · ZIP 전체 저장 · 압축 해제 후 images 폴더와 함께 열기':'단일 HTML 모드 · 이미지 제거 설정 적용';
    const singleCurrent=current&&!o.archive&&!o.split&&o.formats.length===1;
    $('deliveryRow').hidden=singleCurrent;
    const estimated=count*o.formats.length,zipHint=delivery()==='individual'&&estimated>=20;
    $('zipHint').hidden=!zipHint;
    $('zipHint').title=zipHint?'개별 파일을 20개 이상 저장할 때는 브라우저의 다운로드 제한에 걸릴 수 있습니다. ZIP 압축을 권장합니다.':'';
    shadow.querySelectorAll('input[name=delivery],input[id^=opt-]').forEach(e=>e.disabled=state.busy);
    if(o.archive)shadow.querySelectorAll('input[name=delivery]').forEach(e=>e.disabled=true);
    for(const f of FORMAT){const el=$('fmt-'+f);el.disabled=state.busy||o.archive||(el.checked&&o.formats.length===1);el.title=el.checked&&o.formats.length===1?'최소 한 가지 저장 형식이 필요합니다.':'';}
    $('load').title='서버에서 전체 채팅방 목록 갱신';
    $('cacheInfo').textContent=state.cacheAt?(state.cacheMode?'캐시 ':'갱신 ')+backupDateTime(state.cacheAt):'';
    $('summary').textContent=state.loaded?(state.warnings.length?(state.cacheMode?'이전 목록 · ':'부분 목록 · '):'')+'전체 '+state.rooms.length+'개'+(filterActive()?' · 결과 '+rows.length+'개':'')+' · 선택 '+state.chosen.size+'개':'목록을 불러와 주세요.';
    refreshOptionSummaries();refreshJobPanel();
  }
  function persistSelection(){if(state.account)try{writeLocal(state.account+':selected',[...state.chosen]);}catch{setStatus('선택 상태 저장 실패');}}
  const backupDateTime=at=>{const d=new Date(at);return Number.isNaN(d.getTime())?'—':d.toLocaleString('ko-KR',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});};
  const backupDate=at=>{const d=new Date(at);return Number.isNaN(d.getTime())?'날짜 미확인':d.toLocaleDateString('ko-KR',{year:'2-digit',month:'2-digit',day:'2-digit'});};
  function roomRow(r){
    const row=document.createElement('div');row.className='room';row.dataset.selected=String(state.chosen.has(r.id));
    const number='#'+String(state.numbers.get(r.id)||0).padStart(3,'0');
    const cb=document.createElement('input');cb.type='checkbox';cb.id='clb-room-'+r.id;cb.checked=state.chosen.has(r.id);cb.disabled=state.busy;
    const text=document.createElement('span');text.className='room-title';
    if(r.pinned){
      const ns='http://www.w3.org/2000/svg',pin=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
      pin.setAttribute('class','room-pin');pin.setAttribute('viewBox','0 0 24 24');pin.setAttribute('fill','none');pin.setAttribute('stroke','currentColor');pin.setAttribute('stroke-width','1.8');pin.setAttribute('stroke-linecap','round');pin.setAttribute('stroke-linejoin','round');pin.setAttribute('aria-hidden','true');
      path.setAttribute('d','M16 3H8l1 7-3 4v2h12v-2l-3-4 1-7ZM12 16v5');pin.append(path);text.append(pin);
    }
    const b=document.createElement('b');b.textContent=r.title;text.append(b);
    const d=document.createElement('button');d.type='button';d.className='room-number';d.textContent=number;d.title='방 정보 보기';d.setAttribute('aria-label',r.title+' '+number+' 방 정보 보기');d.setAttribute('aria-controls','roomInfo');d.setAttribute('aria-expanded','false');
    const count=document.createElement('label'),h=state.history[r.id];count.htmlFor=cb.id;count.className='room-history';
    let backupInfo='미백업';
    if(h){
      const status=backupState(r,state.history),full=({changed:'변경 감지',same:'시각 동일',unknown:'변경 미확인'})[status];
      count.append(document.createTextNode(h.count+'턴 · '));
      const label=document.createElement('span');label.textContent=({changed:'변경',same:'시각 동일',unknown:'미확인'})[status];if(status==='changed')label.className='changed';count.append(label);
      backupInfo=h.count+'턴 · '+backupDate(h.at)+' · '+full;
    }else count.textContent='미백업';
    const info=[(r.pinned?'고정 · ':'')+r.title,number+' · '+r.folder+(r.work&&r.work!==r.title?' · '+r.work:''),backupInfo];
    row.title=info.join('\n');cb.setAttribute('aria-label',info.join(', ')+' 선택');
    count.title=backupInfo+' — 브라우저 파일 전달 기록 기준이며, 실제 디스크 저장 및 메시지 내용의 일치 여부는 확인할 수 없습니다.';
    const select=document.createElement('label');select.className='room-select';select.htmlFor=cb.id;select.append(cb,text);row.append(select,d,count);
    d.onclick=()=>{if(!$('roomInfo').hidden&&$('roomInfo').dataset.room===r.id){hideRoomInfo();return;}hideRoomInfo();d.setAttribute('aria-expanded','true');$('roomInfoTitle').textContent=info[0];$('roomInfoMeta').textContent=info[1];$('roomInfoBackup').textContent=info[2];$('roomInfo').dataset.room=r.id;$('roomInfo').hidden=false;};
    cb.onchange=()=>{cb.checked?state.chosen.add(r.id):state.chosen.delete(r.id);row.dataset.selected=String(cb.checked);persistSelection();if($('selectedOnly').checked)renderRooms();else refreshControls();};
    return row;
  }
  function hideRoomInfo(){const info=$('roomInfo'),id=info.dataset.room;if(id){const trigger=shadow.getElementById('clb-room-'+id)?.closest('.room')?.querySelector('.room-number');trigger?.setAttribute('aria-expanded','false');}info.hidden=true;delete info.dataset.room;}
  $('roomInfoClose').onclick=()=>{const id=$('roomInfo').dataset.room;hideRoomInfo();if(id)shadow.getElementById('clb-room-'+id)?.closest('.room')?.querySelector('.room-number')?.focus();};
  function renderRooms(resetScroll=false){
    hideRoomInfo();if(!state.chosen.size)$('selectedOnly').checked=false;
    const list=$('rooms'),rows=visible(),fragment=document.createDocumentFragment();
    for(const room of rows)fragment.append(roomRow(room));
    if(!rows.length){const empty=document.createElement('div');empty.className='empty';empty.textContent=state.loaded?'표시할 채팅방이 없습니다.':'리스트 갱신을 눌러 주세요.';fragment.append(empty);}
    list.replaceChildren(fragment);
    if(resetScroll){main.scrollTop=0;list.scrollTop=0;}
    refreshControls(rows);
  }
  $('search').oninput=()=>renderRooms(true);
  for(const id of ['folder','selectedOnly'])$(id).onchange=()=>renderRooms(true);
  $('clearSearch').onclick=()=>{$('search').value='';renderRooms(true);$('search').focus();};
  $('selectAll').onclick=()=>{if(state.busy)return;state.chosen=applyVisibleSelection(visible(),state.chosen,filterActive());persistSelection();renderRooms();};
  $('clearAll').onclick=()=>{if(state.busy)return;state.chosen.clear();persistSelection();renderRooms();};
  function assign(rooms,accountId){
    const key=accountId+':numbers';
    const {numbers,mapping}=allocateNumbers(rooms,readLocal(key,{}));writeLocal(key,mapping);return numbers;
  }
  async function exclusive(task){
    if(state.busy)return;
    state.busy=true;state.statusKind='';state.noticeDismissed=false;state.detailsOpen=false;state.statusIsSummary=false;state.abort=new AbortController();renderRooms();
    try{
      if(navigator.locks)await navigator.locks.request(PREFIX+'job',{ifAvailable:true},async lock=>{if(!lock)throw new Error('다른 탭에서 백업 작업 중입니다.');await task(state.abort.signal);});
      else await task(state.abort.signal);
    }catch(e){setStatus(state.abort.signal.aborted?'작업 중지됨':e.message||'실행 실패');}
    finally{state.busy=false;state.abort=null;renderRooms();}
  }
  $('cancel').onclick=()=>state.abort?.abort();
  function clearAccountView(){
    state.rooms=[];state.chosen.clear();state.numbers.clear();state.history={};state.events=[];state.warnings=[];state.loaded=false;state.cacheAt=0;state.cacheMode=false;state.verified=false;
    $('folder').replaceChildren(new Option('전체',''));
    renderRooms(true);
  }
  function useAccount(acct){
    if(state.account&&state.account!==acct){
      state.job=null;state.detailsOpen=false;state.noticeDismissed=false;state.jobDismissed=false;clearAccountView();resetCurrentDraft(route()?.id);
      $('search').value='';$('selectedOnly').checked=false;
    }
    if(state.job?.account&&state.job.account!==acct)state.job=null;
    state.account=acct;state.verified=true;
    state.history=readLocal(acct+':history',{});state.events=readLocal(acct+':events',[]);
    renderJob();
  }
  function applyRoomList(rooms,acct,{at=0,cache=false,warnings=[]}={}){
    const oldFolder=$('folder').value;
    state.rooms=rooms;state.warnings=warnings;state.loaded=true;state.cacheAt=at;state.cacheMode=cache;
    state.numbers=assign(rooms,acct);
    const exists=new Set(rooms.map(r=>r.id));state.chosen=new Set(readLocal(acct+':selected',[]).filter(id=>exists.has(id)));
    $('folder').replaceChildren(new Option('전체',''));
    for(const folder of new Set(rooms.flatMap(r=>r.folder.split(' / '))))$('folder').append(new Option(folder,folder));
    if([...$('folder').options].some(o=>o.value===oldFolder))$('folder').value=oldFolder;
    renderRooms(true);
  }
  function loadAccountView(force){
    if(state.busy)return;
    state.loadingRooms=true;
    return exclusive(async signal=>{
      setStatus('계정 확인 중');let get,acct;
      try{get=makeClient(signal);acct=await account(get);guard(signal);}catch(e){clearAccountView();throw e;}
      useAccount(acct);
      const cached=readRoomCache(readLocal(acct+':roomCache',null));
      if(cached&&!state.loaded){
        applyRoomList(cached.rooms,acct,{at:cached.at,cache:true});
        setStatus(cached.stale?'이전 목록 표시 · 최신 목록 새로고침 중':'저장된 목록에서 불러왔습니다.');
      }
      const needList=force||(state.tab==='all'&&(!state.loaded||(state.cacheAt&&Date.now()-state.cacheAt>=CACHE_TTL)));
      if(!needList){setStatus(state.loaded?(state.cacheMode?'저장된 목록에서 불러왔습니다.':'목록 확인 완료'):'계정 확인 완료');return;}
      let found;
      try{found=await listRooms(get,signal,setStatus);guard(signal);}
      catch(e){
        if([401,403].includes(e.status))clearAccountView();
        else if(cached&&state.loaded){state.cacheMode=true;state.warnings=['새로고침 실패: '+e.message];renderRooms();}
        throw e;
      }
      if(found.warnings.length&&cached){
        state.warnings=found.warnings;state.cacheMode=true;
        setStatus('부분 조회 · 이전 전체 목록 유지: '+found.warnings.join(' / '));renderRooms();return;
      }
      const at=Date.now();
      applyRoomList(found.rooms,acct,{at,cache:false,warnings:found.warnings});
      let cacheFailed=false;
      if(!found.warnings.length){
        try{writeLocal(acct+':roomCache',{version:1,at,rooms:found.rooms});}
        catch{cacheFailed=true;}
      }
      setStatus(found.warnings.length?'부분 조회: '+found.warnings.join(' / '):found.rooms.length+'개 방 확인'+(cacheFailed?' · 캐시 저장 실패':' · 목록 저장 완료'));
    }).finally(()=>{state.loadingRooms=false;refreshControls();});
  }
  $('load').onclick=()=>loadAccountView(true);
  function download(file){
    const u=URL.createObjectURL(file.data),a=document.createElement('a');a.href=u;a.download=file.name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),120000);
  }
  function renderJob(){
    const div=$('jobrows');div.replaceChildren();const rows=state.job?.rows||[];
    for(const r of rows){
      const line=document.createElement('div');line.className='jobrow';
      const head=document.createElement('div');head.className='jobrow-head';
      const name=document.createElement('span');name.className='jobrow-name';name.textContent=r.room.title;name.title=r.room.title;
      const chips=document.createElement('span');chips.className='jobrow-chips';
      const chip=(label,kind='',description='')=>{const el=document.createElement('span');el.className='jobrow-state'+(kind?' '+kind:'');el.textContent=label;if(description){el.title=description;el.setAttribute('aria-label',label+' — '+description);}chips.append(el);};
      if(r.profileMissing)chip('프로필 미확보','warning','프로필을 확보하지 못해 해당 항목을 제외했습니다.');
      if(r.memoryWarning)chip('장기기억 조회 오류','warning','장기기억 조회 오류로 해당 항목을 제외했습니다.');
      if(r.status==='waiting'||r.status==='fetching')chip(r.status==='waiting'?'대기':'조회 중');
      if(r.status==='unchanged')chip('추가 없음');
      else if(r.status==='partial')chip('본문 저장 · 이미지 누락','warning');
      else if(r.status==='handed')chip('저장','ok','브라우저에 파일 다운로드를 요청했습니다. 실제 디스크 저장 여부는 확인할 수 없습니다.');
      else chip('미저장',['failed','cancelled'].includes(r.status)?'error':'',r.status==='ready'?'파일 생성 완료, 아직 브라우저에 전달하지 않았습니다.':'아직 브라우저에 파일을 전달하지 않았습니다.');
      head.append(name,chips);line.append(head);
      const message=r.error||({failed:'조회 실패',cancelled:'작업 중지'}[r.status]||'');if(message){const note=document.createElement('div');note.className='jobrow-message';note.textContent=message;line.append(note);}div.append(line);
    }
    refreshControls();
  }
  const jobRows=rooms=>rooms.map(room=>({room,status:'waiting',error:'',files:null}));
  function recordAttempt(job,row,status){
    const at=new Date().toISOString(),event={id:row.room.id,title:row.title||row.room.title,status,at,formats:job.opts.archive?['HTML 소장본']:[...job.opts.formats],mode:job.delivery};
    if(status==='handed'&&row.backup){
      state.history[row.room.id]={...row.backup,at,lastFullAt:job.scope==='delta'?state.history[row.room.id]?.lastFullAt||null:at};
      event.count=row.backup.count;event.fileCount=row.fileCount;event.scope=job.scope||'full';
      try{writeLocal(job.account+':history',state.history);}catch(e){console.warn('Crack Log Backup: 최근 백업 이력 저장 실패',e);}
    }
    if(status!=='handed')event.error=String(row.error||'').slice(0,240);
    else if(extraNotice(row))event.warning=extraNotice(row);
    if(status==='handed'&&job.origin==='current'&&state.currentDraftId===row.room.id)resetCurrentDraft(row.room.id);
    state.events=appendHistory(state.events,event);
    try{writeLocal(job.account+':events',state.events);}catch(e){console.warn('Crack Log Backup: 작업 이력 저장 실패',e);}
  }
  function recordHandoff(job,row){
    row.files=null;
    row.status=row.imageFailures?'partial':'handed';
    if(row.imageFailures)row.error='이미지 '+row.imageFailures+'개 누락 · '+(job.opts.archive?'ZIP의 이미지-저장-실패.txt 참조':'HTML 본문 참조');
    recordAttempt(job,row,row.status);
  }
  function canStreamZip(){return typeof window.showSaveFilePicker==='function';}
  function zipName(job){
    const partial=job.rows.some(r=>r.imageFailures||!['ready','handed'].includes(r.status));
    return 'Crack_Backup_'+stamp(new Date())+(partial?'_partial':'')+'.zip';
  }
  async function packageReady(job,signal,handle=null,split=false){
    const ready=job.rows.filter(r=>r.status==='ready'&&r.files?.length);
    if(!ready.length)return false;
    const entries=ready.flatMap(r=>r.files);
    if(!job.zipPlan){
      const parts=zipParts(entries);
      const size=entries.reduce((n,f)=>n+f.data.size,0);
      if(parts.length>1||size>ZIP_LIMIT){
        const single=entries.length<65535&&size<0xffffffff;
        if(parts.length>1||(single&&canStreamZip())){
          job.zipPlan={parts,index:0,single,name:zipName(job).slice(0,-4)};
          setStatus(parts.length>1?'대용량 ZIP · 분할 저장 시 모든 ZIP을 같은 폴더에 풀어 주세요.':'대용량 파일 · ZIP 저장 위치를 선택해 주세요.',false,'warning');
          return false;
        }
      }
    }
    const plan=job.zipPlan;
    const incomplete=job.rows.some(r=>r.status!=='ready'&&r.status!=='handed'&&r.status!=='partial');
    if(incomplete&&!plan?.index&&!confirm('완료된 채팅방만 ZIP으로 저장할까요? 실패 항목은 별도 재시도할 수 있습니다.'))return false;
    if(split){
      const number=plan.index+1,total=plan.parts.length;
      setStatus('분할 ZIP 생성 중 · '+number+'/'+total);
      const files=plan.parts[plan.index];
      let data=await zip(files,signal);
      // Incompressible DEFLATE data can grow slightly. STORE fits the exact planned size.
      if(data.size>ZIP_LIMIT&&files.length>1)data=await zip(files.map(f=>({...f,store:true})),signal);
      guard(signal);
      download({name:plan.name+'_part'+String(number).padStart(3,'0')+'_of_'+total+'.zip',data});
      if(++plan.index<total){
        setStatus(number+'/'+total+' 다운로드 요청 완료 · 다음 분할 ZIP을 저장해 주세요.',false,'warning');
        return false;
      }
    }else if(handle){
      setStatus('ZIP을 디스크에 기록 중…');
      await writeZipFile(handle,entries,signal);
    }else{
      setStatus('ZIP DEFLATE 압축 중…');
      const blob=await zip(entries,signal);
      guard(signal);
      download({name:zipName(job),data:blob});
    }
    job.zipPlan=null;
    for(const row of ready)recordHandoff(job,row);
    renderJob();return true;
  }
  async function runJob(job,signal){
    job.zipPlan=null;
    let get,acct;try{get=makeClient(signal);acct=await account(get);guard(signal);}catch(e){clearAccountView();throw e;}
    if(job.account&&job.account!==acct){state.job=null;clearAccountView();throw new Error('계정이 변경되었습니다. 전체 목록을 다시 불러와 주세요.');}
    job.account=acct;useAccount(acct);state.job=job;renderJob();
    const archiveContext={folders:new Set(),onProgress(progress){
      job.imageProgress=progress;
      refreshJobPanel();
    }};
    if(job.opts.archive)for(const row of job.rows)if(row.status==='ready'&&row.files?.length){
      archiveContext.folders.add(row.files[0].name.split('/')[0].toLocaleLowerCase('ko-KR'));
    }
    let catalog=null;
    try{if(job.opts.profile&&job.scope!=='delta')catalog=await loadProfileCatalog(get,acct,signal);}
    catch(e){for(const row of job.rows)if(['waiting','failed','cancelled','partial'].includes(row.status)){row.status=signal.aborted?'cancelled':'failed';row.error=e.message||'프로필 조회 실패';recordAttempt(job,row,row.status);}renderJob();throw e;}
    let stopped=false;
    for(const row of job.rows){
      if(!['waiting','failed','cancelled','partial'].includes(row.status))continue;
      if(signal.aborted||stopped){row.status='cancelled';row.error='요청 중지';recordAttempt(job,row,row.status);continue;}
      row.status='fetching';row.error='';row.needsFull=false;row.profileMissing=false;row.memoryWarning=false;renderJob();
      try{
        const detail=await get('/crack-gen/v3/chats/'+row.room.id);
        if(idOf(detail)!==row.room.id)throw new Error('채팅방 응답 ID 불일치');
        const actual=roomRecord(detail,row.room.folder||'일반');row.title=actual.title;
        if(!actual.storyId&&row.room.storyId)actual.storyId=row.room.storyId;
        const number=assign([actual],acct).get(actual.id);
        state.numbers.set(actual.id,number);
        const existing=state.rooms.find(r=>r.id===actual.id);
        if(existing&&actual.sourceTime&&actual.sourceTime>=existing.sourceTime){existing.sourceTime=actual.sourceTime;existing.time=actual.time;}
        const raw=await messages(get,actual,signal,msg=>setStatus(actual.title+' · '+msg));
        const thread=toThread(raw);
        let range=null;
        if(job.scope==='delta'){
          if(!sameCheckpoint(state.history[actual.id],job.baseline))throw new Error('마지막 백업 기준점이 변경되었습니다. 현재 방에서 새로 저장을 시작해 주세요.');
          range=incrementalRange(thread,job.baseline,signal);
          if(range?.from===0&&job.opts.excludePrologue)range=range.to>0?{from:1,to:range.to}:null;
          if(!range){row.status='unchanged';row.files=null;if(job.origin==='current'&&state.currentDraftId===row.room.id)resetCurrentDraft(row.room.id);renderJob();continue;}
        }
        const checkpoint=makeCheckpoint(thread,signal);
        if(job.scope==='delta'&&job.opts.profile)catalog=await loadProfileCatalog(get,acct,signal);
        const extras=await optionalExtras(get,detail,actual.id,job.opts,catalog,signal);
        row.profileMissing=extras.profileMissing;row.memoryWarning=extras.memoryWarning;
        setStatus(actual.title+' · '+(job.opts.archive?'HTML 소장본':job.opts.formats.map(f=>f.toUpperCase()).join(' / '))+' 생성 중');
        let result;
        try{
          result=await buildFiles(actual,detail,thread,job.opts,number,job.now,extras.profile,extras.memories,signal,range,archiveContext);
        }finally{
          job.imageProgress=null;
          refreshJobPanel();
        }
        guard(signal);row.files=result.files;row.status='ready';row.imageFailures=result.imageFailures||0;
        row.backup={count:result.count,sourceTime:actual.sourceTime||row.room.sourceTime||0,checkpoint};row.fileCount=result.files.length;
        if(job.delivery==='individual'){
          for(const [i,f] of row.files.entries()){if(i)await sleep(420,signal);guard(signal);download(f);}
          recordHandoff(job,row);
          await sleep(420,signal);
        }
      }catch(e){
        if(row.status==='handed')continue;
        row.status=signal.aborted?'cancelled':'failed';row.error=signal.aborted?'작업 중지':e.message||'조회 실패';row.files=null;
        row.needsFull=!signal.aborted&&e instanceof FullBackupRequired;
        recordAttempt(job,row,row.status);
        if([401,403,429].includes(e.status))stopped=true;
      }
      renderJob();
    }
    renderJob();
    if(job.delivery==='zip'&&!signal.aborted&&job.rows.some(r=>r.status==='ready')){
      if(!await packageReady(job,signal))return;
    }
    setStatus(jobOverview(job.rows).summary+(signal.aborted?' · 중지됨':''),true);
  }
  function startJob(rooms,mode,acct,jobOpts=state.opts,scope='full',origin='bulk'){
    if(state.busy)return;
    if(state.job?.rows.some(r=>r.status==='ready')&&!confirm('이전 작업에 아직 저장하지 않은 파일이 있습니다. 새 작업으로 바꿀까요?'))return;
    const opts=normalizeOptions(jobOpts);
    ({delivery:mode,scope}=archiveJobOptions(opts,mode,scope));
    const job={rows:jobRows(rooms),opts,delivery:mode,account:acct,scope,origin,baseline:scope==='delta'?{count:state.history[rooms[0].id].count,checkpoint:{...state.history[rooms[0].id].checkpoint}}:null,now:new Date()};state.job=job;state.detailsOpen=false;state.noticeDismissed=false;state.jobDismissed=false;state.rawStatus='백업 준비 중';state.statusIsSummary=false;renderJob();
    return exclusive(signal=>runJob(job,signal));
  }
  $('currentSave').onclick=()=>{const r=route();if(!r)return setStatus('스토리 채팅방에서 실행해 주세요.');if(state.currentDraftId!==r.id){resetCurrentDraft(r.id);refreshControls();return setStatus('현재 방이 변경되었습니다. 저장 옵션을 확인해 주세요.');}const o=state.currentOpts,scope=currentScope();if(scope==='delta'&&(!state.verified||!checkpointValid(state.history[r.id])))return setStatus('검증된 기준이 없습니다. 전체 저장을 해 주세요.');startJob([r],(o.split||o.formats.length>1)&&o.zip?'zip':'individual',state.verified?state.account:null,o,scope,'current');};
  $('bulkSave').onclick=()=>{
    if(state.warnings.length&&!confirm('전체 방 목록이 일부만 확인됐습니다. 선택한 방만 저장할까요?'))return;
    const rooms=state.rooms.filter(r=>state.chosen.has(r.id));if(rooms.length)startJob(rooms,delivery(),state.account);
  };
  $('retry').onclick=()=>{
    const job=state.job;
    if(!job||state.busy)return;
    const row=job.rows.find(r=>r.needsFull);
    if(row){
      if(route()?.id!==row.room.id)return setStatus('이전에 저장하던 채팅방에서 전체 저장을 실행해 주세요.');
      return startJob([row.room],job.delivery,job.account,job.opts,'full','current');
    }
    state.rawStatus='미완료 방 재시도 준비 중';
    return exclusive(signal=>runJob(job,signal));
  };
  async function savePrepared(split){
    const job=state.job;
    if(!job||state.busy)return;
    // Pick the destination during the click, before account verification consumes user activation.
    let handle=null;
    if(!split&&job.zipPlan&&canStreamZip()){
      try{handle=await window.showSaveFilePicker({suggestedName:zipName(job)});}
      catch(e){return setStatus(e.name==='AbortError'?'저장 취소 · 다시 저장할 수 있습니다.':e.message);}
    }
    if(job!==state.job||state.busy)return;
    return exclusive(async signal=>{
      const acct=await account(makeClient(signal));
      if(acct!==job.account){state.job=null;clearAccountView();throw new Error('계정 변경: 보류 파일 저장 중지');}
      useAccount(acct);
      if(await packageReady(job,signal,handle,split)){
        if(split)setStatus('분할 ZIP을 같은 폴더에 모두 풀어 주세요. · '+jobOverview(job.rows).summary,false,jobOverview(job.rows).complete?'ok':'warning');
        else setStatus(jobOverview(job.rows).summary,true);
      }
    });
  }
  $('saveReady').onclick=()=>savePrepared(false);
  $('savePart').onclick=()=>savePrepared(true);
  showTab('all');renderRooms();
})();
