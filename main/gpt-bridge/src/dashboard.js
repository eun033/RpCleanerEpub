'use strict';
const el=id=>document.getElementById(id);
const themeKey='gpt-bridge-theme-v1';
const systemTheme=matchMedia('(prefers-color-scheme: dark)');
const themeSelect=el('theme');
function applyTheme(){
  const theme=themeSelect.value;
  document.documentElement.dataset.theme=theme==='system'?(systemTheme.matches?'dark':'light'):theme;
}
try{
  const saved=localStorage.getItem(themeKey);
  if(saved==='light'||saved==='dark')themeSelect.value=saved;
}catch{}
applyTheme();
systemTheme.addEventListener('change',()=>{if(themeSelect.value==='system')applyTheme();});
themeSelect.addEventListener('change',()=>{
  applyTheme();
  try{
    if(themeSelect.value==='system')localStorage.removeItem(themeKey);
    else localStorage.setItem(themeKey,themeSelect.value);
  }catch{}
});
const ICON_PATHS={close:'m6 6 12 12 M18 6 6 18',refresh:'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8 M21 3v5h-5 M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16 M8 16H3v5',restart:'M3 10a9 9 0 1 1 2.6 8.4 M3 4v6h6',chevron:'m9 6 6 6-6 6',download:'M12 3v12 m-5-5 5 5 5-5 M5 16v5h14v-5',spinner:'M21 12a9 9 0 1 1-9-9',check:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M8 12l3 3 5-6',triangle:'M12 3 2 21h20L12 3Z M12 9v5 M12 17h.01',alert:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M12 7v6 M12 17h.01',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M12 7v5l3 2',info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z M12 11v5 M12 7.5h.01',chat:'M3 4h18v12H8l-5 4z M7 8h10 M7 12h7',code:'m8 6-6 6 6 6 m8-12 6 6-6 6 M14 4l-4 16',library:'M3 5h5v14H3z M8 5h5v14H8z M14 6l4-2 5 13-4 2z',external:'M14 3h7v7 M21 3l-9 9 M10 3H3v18h18v-7'};
function icon(name){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');for(const [key,value] of Object.entries({viewBox:'0 0 24 24',width:'20',height:'20',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false',class:'ui-icon '+name}))svg.setAttribute(key,value);const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',ICON_PATHS[name]);if(name==='check'){const circle=document.createElementNS(svg.namespaceURI,'circle');for(const [key,value] of Object.entries({cx:'12',cy:'12',r:'10',fill:'currentColor',stroke:'none'}))circle.setAttribute(key,value);svg.append(circle);path.setAttribute('d','m7.5 12 3 3 6-6');path.setAttribute('stroke','#fff');path.setAttribute('stroke-width','2.25');}svg.append(path);return svg;}
el('restart').prepend(icon('restart'));
for(const id of ['usageRefresh','refreshJobs'])el(id).replaceChildren(icon('refresh'));
for(const summary of document.querySelectorAll('.fold>summary,.advanced>summary'))summary.prepend(icon('chevron'));
document.querySelector('.usage-link').replaceChildren(document.createTextNode('ChatGPT 공식 한도 확인'),icon('external'));
el('partnerIcon').append(icon('library'));
el('partnerLink').append(icon('external'));
for(const box of document.querySelectorAll('.usage-note,.jobs-help'))box.prepend(icon('info'));
for(const control of document.querySelectorAll('.select-control'))control.append(icon('chevron'));
function buttonFace(button,...content){
  const face=document.createElement('span');
  face.className='button-face';
  face.append(...content);
  button.replaceChildren(face);
}
for(const button of document.querySelectorAll('.btn,.icon-button'))buttonFace(button,...button.childNodes);
const PAIR_SESSION='gpt-bridge-pair-session-v1',PAIR_LOCAL='gpt-bridge-pair-local-v1',LAST_REFRESH='gpt-bridge-last-refresh-v1',MODEL_CACHE='gpt-bridge-model-cache-v1',UPDATE_STARTED='gpt-bridge-update-started-v1';
const storage={get:(area,key)=>{try{return area.getItem(key)||'';}catch{return '';}},set:(area,key,value)=>{try{value?area.setItem(key,value):area.removeItem(key);}catch{}}};
const fragmentPair=new URLSearchParams(location.hash.slice(1)).get('pair')||'',savedPair=storage.get(localStorage,PAIR_LOCAL);
function readModelCache(){try{const value=JSON.parse(storage.get(localStorage,MODEL_CACHE)||'null');return value&&Array.isArray(value.models)?{models:value.models.filter(model=>model&&model.slug),at:Number(value.at)||0}:{models:[],at:0};}catch{return {models:[],at:0};}}
let pair=fragmentPair||storage.get(sessionStorage,PAIR_SESSION)||savedPair,state=null,updateStates={git:null,zip:null},busy=false,modelCache=readModelCache();
let updateChecking=false,updateCheckFailed=false,modelChecking=false,modelFresh=false,modelFailed=false,localConnected=false;
let connectionTime=Number(storage.get(sessionStorage,'gpt-bridge-connection-time-v1'))||0;
function readRecovery(){
  for(const raw of [history.state?.bridgeRecovery,storage.get(localStorage,UPDATE_STARTED),storage.get(sessionStorage,UPDATE_STARTED)])try{
    const value=typeof raw==='string'?JSON.parse(raw||'null'):raw;
    if(typeof value==='number'&&value>0)return {kind:'legacy',started_at:value};
    if(['update','restart'].includes(value?.kind)&&Number.isFinite(value.started_at)&&value.started_at>0&&value.started_at<=Date.now()+60000)return value;
  }catch{}
  return null;
}
let recovery=readRecovery(),reconnecting=false;
function saveRecovery(value){recovery=value;for(const area of [localStorage,sessionStorage])storage.set(area,UPDATE_STARTED,value?JSON.stringify(value):'');try{history.replaceState({...history.state,bridgeRecovery:value},'',location.href);}catch{}}
const pendingRecovery=()=>recovery&&recovery.kind!=='legacy'&&recovery.phase!=='complete';
if(pair)storage.set(sessionStorage,PAIR_SESSION,pair);
if(location.hash&&(storage.get(sessionStorage,PAIR_SESSION)===pair||savedPair===pair))history.replaceState(history.state,'',location.pathname);
el('pair').value=pair;el('rememberPair').checked=!!savedPair&&savedPair===pair;
renderLocal();
let messageTimer=null;
function message(text,error=false,sticky=false,progress=false,tone=''){
  clearTimeout(messageTimer);const toast=el('status'),body=document.createElement('span'),close=document.createElement('button');
  body.className='toast-body';body.textContent=text;if(progress)body.prepend(icon('spinner'));
  close.type='button';close.className='icon-button toast-close';close.setAttribute('aria-label','알림 닫기');buttonFace(close,icon('close'));close.onclick=()=>{toast.hidden=true;clearTimeout(messageTimer);};
  toast.className='notice'+(error?' error':progress?' progress':tone?' '+tone:'');toast.setAttribute('role',error?'alert':'status');toast.setAttribute('aria-live',error?'assertive':'polite');toast.replaceChildren(body,close);toast.hidden=false;
  if(!error&&!sticky)messageTimer=setTimeout(()=>{toast.hidden=true;},3000);
}
function feedback(id,text,tone=''){const node=el(id);node.textContent=text;node.hidden=!text;node.className='inline-state '+tone;}
function updateFailure(error=null){el('updateFailure').hidden=!error;el('updateFailure').open=false;el('updateFailureText').textContent=error?String(error.message||error):'';}
function connectionState(connected,checked=false){
  const wasConnected=localConnected;localConnected=connected;
  if(checked){connectionTime=Date.now();storage.set(sessionStorage,'gpt-bridge-connection-time-v1',String(connectionTime));}
  if(!connected||!wasConnected)el('localDetails').open=!connected;
  if(!connected){
    el('serverAccount').classList.remove('connected');
    el('serverAccount').textContent='미확인';
    renderParallel();
  }
  renderLocal();
}
function renderLocal(){
  el('localState').textContent=localConnected?'로컬 연결됨':'로컬 연결 필요';el('localState').className='chip'+(localConnected?' connected':' warning');
  el('connectionTime').textContent=connectionTime?'마지막 연결 확인 '+confirmationTime(connectionTime):'확인 기록 없음';
  el('pairSaved').textContent=pair&&storage.get(localStorage,PAIR_LOCAL)===pair?'이 브라우저에 저장됨':'브라우저 저장 안 함';el('copy').disabled=!pair;el('disconnectLocal').hidden=!pair;
}
function weekBounds(day=state?.settings?.week_start??1){const start=new Date();start.setHours(0,0,0,0);start.setDate(start.getDate()-(start.getDay()-day+7)%7);const end=new Date(start);end.setDate(end.getDate()+7);return {start_at:start.getTime(),end_at:end.getTime()};}
function statusRoute(day){const range=weekBounds(day);return '/api/status?week_start_at='+range.start_at+'&week_end_at='+range.end_at;}
function serverState(label,kind=''){
  const paused=label==='정상'&&localConnected&&state?.settings.paused,node=el('serverState');
  node.className='server-state '+(paused?'paused':kind);node.querySelector('span').textContent=paused?'요청 일시정지':label;
  node.replaceChild(icon(paused?'triangle':kind==='online'?'check':kind==='busy'?'spinner':['error','warning'].includes(kind)?'alert':'clock'),node.firstElementChild);
  el('serverHealth').hidden=label!=='중지';el('serverHealth').textContent=label==='중지'?'연결이 끊겼어요. 브리지 실행 화면을 확인해 주세요.':'';
}
function parsePair(value){
  const raw=value.trim();if(!raw.startsWith('http'))return raw;
  const url=new URL(raw);if(url.origin!==location.origin||url.hostname!=='127.0.0.1')throw Error('현재 관리 화면과 같은 주소의 코드를 넣으세요.');
  return new URLSearchParams(url.hash.slice(1)).get('pair')||'';
}
function remember(){storage.set(sessionStorage,PAIR_SESSION,pair);storage.set(localStorage,PAIR_LOCAL,el('rememberPair').checked?pair:'');if(pair&&storage.get(sessionStorage,PAIR_SESSION)!==pair&&storage.get(localStorage,PAIR_LOCAL)!==pair)history.replaceState(history.state,'',location.pathname+'#pair='+encodeURIComponent(pair));}
async function api(route,body,signal){
  if(!pair)throw Error('브리지 실행 화면의 연결 코드를 먼저 넣으세요.');
  const statusRequest=route.split('?')[0]==='/api/status',defaultRange=route==='/api/status';if(defaultRange)route=statusRoute();
  try{
  const response=await fetch(route,{method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+pair,'Content-Type':'application/json'},cache:'no-store',signal,...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await response.json();if(!response.ok)throw Object.assign(Error(data.message||data.code||'연결에 실패했습니다.'),{status:response.status,code:data.code});
  if(statusRequest){if(defaultRange&&data.usage_windows?.week&&data.usage_windows.week.start_at!==weekBounds(data.settings?.week_start??1).start_at)return api(statusRoute(data.settings?.week_start??1),undefined,signal);connectionState(true,true);}
  return data;
  }catch(error){if(statusRequest||error.status===401||!error.status){connectionState(false);if(!reconnecting)serverState(error.status===401?'연결 필요':error.status?'오류':'중지',error.status?'error':'warning');}throw error;}
}
function formatTime(value){if(!value)return '—';return new Intl.DateTimeFormat('ko-KR',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(value);}
function formatDateTime(value){if(!value)return '없음';return new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(value);}
function today(value){const date=new Date(value),now=new Date();return date.getFullYear()===now.getFullYear()&&date.getMonth()===now.getMonth()&&date.getDate()===now.getDate();}
function confirmationTime(value){return today(value)?formatTime(value):new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(value);}
function jobTime(value){if(!value)return '—';if(today(value))return formatTime(value);const date=new Date(value),stamp=String(date.getMonth()+1).padStart(2,'0')+'.'+String(date.getDate()).padStart(2,'0');return date.getFullYear()===new Date().getFullYear()?stamp:date.getFullYear()+'\n'+stamp;}
function spanTime(start,end){
  const seconds=Math.max(0,Math.floor((end-start)/1000)),minutes=Math.floor(seconds/60);
  return minutes?minutes+'분 '+String(seconds%60).padStart(2,'0')+'초':seconds+'초';
}
function duration(job){
  const end=job.finished_at||(job.status==='running'?Date.now():null);
  return job.started_at&&end?spanTime(job.sent_at||job.started_at,end):'시간 미상';
}
function jobTiming(node,job){
  const parts=[],end=job.finished_at||Date.now(),prepared=job.preparing_at;
  if(prepared&&job.created_at)parts.push('대기 '+spanTime(job.created_at,prepared));
  else if(job.status==='queued'&&job.created_at)parts.push('대기 '+spanTime(job.created_at,end));
  if(prepared)parts.push('준비 '+spanTime(prepared,job.sent_at||job.started_at||end));
  if(job.started_at)parts.push('응답 '+duration(job));
  node.textContent=parts.join('  ·  ');
}
function renderCalls(node,used,limit){
  const unit=document.createElement('span');
  unit.className='usage-unit';
  unit.textContent='회';
  node.replaceChildren(used.toLocaleString('ko-KR')+' / '+limit,unit);
}
function updateMeter(prefix,used,limit){
  const safeLimit=Math.max(1,Number(limit)||1),percent=Math.min(100,Math.max(0,used/safeLimit*100)),meter=el(prefix+'Meter');
  const text=el(prefix+'Text');if(text)renderCalls(text,used,safeLimit);meter.setAttribute('aria-valuemin','0');meter.setAttribute('aria-valuemax',String(safeLimit));meter.setAttribute('aria-valuenow',String(used));meter.setAttribute('aria-valuetext',used+'회 사용 / 기준 '+safeLimit+'회');
  requestAnimationFrame(()=>{meter.querySelector('.meter-fill').style.width=percent+'%';});
}
function updateWeekUsage(){
  const week=state?.usage_windows?.week;
  if(week)renderCalls(el('weekCalls'),week.calls,Math.max(1,Number(state.settings.max_calls_7d)||1));
  else el('weekCalls').textContent='집계 미지원';
  const dates=week?[new Date(week.start_at),new Date(week.end_at-1)]:[];el('weekRange').textContent=week?dates.map(date=>String(date.getMonth()+1).padStart(2,'0')+'.'+String(date.getDate()).padStart(2,'0')).join(' ~ '):'집계 미지원';el('weekRange').title=dates.map(date=>new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'2-digit',day:'2-digit'}).format(date)).join(' ~ ');
}
function updateTokens(){
  const range=state?.usage_windows?.[el('tokenScope').value];
  const scope=el('tokenScope').value==='week'?'이번 주':'최근 5시간';
  if(!range){for(const id of ['tokenInput','tokenOutput','tokenTotal'])el(id).textContent='—';el('tokenNote').textContent=state?'구간별 토큰 집계 미지원':'집계 확인 전';return;}
  const tokens=range;
  for(const [id,key] of [['tokenInput','input_tokens'],['tokenOutput','output_tokens'],['tokenTotal','total_tokens']])el(id).textContent=(Number(tokens[key])||0).toLocaleString('ko-KR');
  const recorded=Number(tokens.recorded_jobs)||0,missing=Number(tokens.unreported_completed)||0,unplaced=Number(tokens.unplaced_completed)||0;
  el('tokenNote').textContent=scope+' 완료 '+tokens.completed_jobs+'건 · 토큰 기록 '+recorded+'건'+(missing?' · 사용량 미확인 '+missing+'건 제외':'')+'. 호출 시작·토큰 완료 시각 기준.'+(unplaced?' 완료 시각이 없는 '+unplaced+'건은 구간 미확인으로 제외.':'');
}
el('tokenScope').onchange=updateTokens;
const validTokens=value=>Number.isSafeInteger(value)&&value>=0;
const formatTokens=value=>validTokens(value)?value.toLocaleString('ko-KR'):'미제공';
function renderJobUsage(node,job){
  const usage=job.usage,input=usage?.input_tokens,output=usage?.output_tokens;
  if(!validTokens(input)||!validTokens(output)){
    node.textContent=['running','queued'].includes(job.status)?'응답 완료 후 실제 사용량을 표시합니다.':'토큰 사용량 추정 못함';
    return;
  }
  const metrics=document.createElement('dl');
  metrics.className='token-metrics detail-metrics';
  for(const [label,value] of [['총 토큰',input+output],['입력',input],['출력',output]]){
    const tile=document.createElement('div'),term=document.createElement('dt'),amount=document.createElement('dd');
    term.textContent=label;
    amount.textContent=formatTokens(value);
    tile.append(term,amount);
    metrics.append(tile);
  }
  node.replaceChildren(metrics);
  const cached=usage.input_tokens_details?.cached_tokens,reasoning=usage.output_tokens_details?.reasoning_tokens;
  const parts=[];
  if(validTokens(cached))parts.push('캐시 '+formatTokens(cached));
  if(validTokens(reasoning))parts.push('추론 '+formatTokens(reasoning));
  if(parts.length){
    const counts=document.createElement('p'),note=document.createElement('p');
    counts.className=note.className='sub';
    counts.textContent=parts.join(' · ');
    note.textContent='캐시는 입력, 추론은 출력에 포함됩니다.';
    node.append(counts,note);
  }
}
function statusLabel(value,code){return code==='CANCELLED'?'종료':({completed:'완료',running:'진행 중',queued:'대기',error:'오류',blocked_budget:'한도 대기'})[value]||value;}
let testingParallel=false;
function renderParallel(){
  const verified=state?.parallel_verified,testing=testingParallel||state?.parallel_testing;
  const model=el('trialModel'),button=el('parallelTest'),limit=el('max_concurrent');
  const connected=state?.connected&&localConnected;
  const models=connected?modelCache.models:[];
  const selected=[...models].reverse().find(item=>/luna/i.test(item.slug+" "+item.name))||models.at(-1);
  model.replaceChildren(new Option(selected?.name||selected?.slug||"모델 확인 필요",selected?.slug||""));
  model.disabled=true;
  limit.options[1].disabled=!verified;
  if(!verified)limit.value='1';
  limit.disabled=testing||!connected;
  button.disabled=testing||!model.value||!connected||state.settings.paused||state.update_busy;
  buttonFace(button,...(testing?[icon('spinner'),'테스트 중…']:['병렬 실행 테스트']));
  el('parallelStatus').textContent=testing?'두 요청을 동시에 보내 확인하고 있어요.':
    !connected?'ChatGPT 계정을 연결해 주세요.':state.settings.paused?'요청을 재개하면 테스트할 수 있어요.':
    verified?'이 계정에서 병렬 테스트를 통과했어요. 동시 실행이 거절되면 1개로 돌아갑니다.':
    '테스트를 통과하면 2개를 선택할 수 있어요.';
}
function renderAccount(){
  renderParallel();
  const connected=!!state?.connected,models=modelCache.models;
  const account=el('serverAccount');
  account.textContent=localConnected&&state?(connected?'연결됨':'연결 필요'):'미확인';
  account.classList.toggle('connected',localConnected&&connected);
  if(localConnected&&state)account.prepend(icon(connected?'check':'alert'));
  el('accountState').textContent=connected?'연결됨':'연결 필요';el('accountState').className='chip '+(connected?'connected':'warning');buttonFace(el('login'),connected?'재연결':'계정 연결');el('models').disabled=!connected||modelChecking;buttonFace(el('models'),...(modelChecking?[icon('spinner')]:[]),document.createTextNode(modelChecking?'확인 중...':'모델 확인'));el('logout').hidden=!connected;
  if(connected&&models.length)el('modelList').textContent=models.map(model=>{
    let efforts='추론 정보 미확인';
    if(Array.isArray(model.efforts))efforts=model.efforts.length?'추론 '+model.efforts.join(', '):'추론 정보 없음';
    return (model.name||model.slug)+' · '+model.slug+' · '+efforts;
  }).join('\n');
  else if(connected&&modelCache.at)el('modelList').textContent='마지막 확인에서 사용 가능한 모델이 없었습니다. [모델 확인]으로 다시 가져올 수 있습니다.';
  else if(connected)el('modelList').textContent='ChatGPT 계정에 연결되었습니다. 모델 정보를 가져오는 중이거나 [모델 확인]을 눌러 갱신할 수 있습니다.';
  else el('modelList').textContent='ChatGPT 계정 연결이 필요합니다.';
  el('modelRefresh').textContent=modelCache.at?'마지막 모델 확인 '+confirmationTime(modelCache.at):'확인 기록 없음';
  el('modelState').textContent=modelChecking?'확인 중':modelFailed?'확인 실패':modelCache.at?(modelFresh?'새로 확인함':'저장된 목록'):'모델 미확인';el('modelState').className=modelFailed?'chip warning':'metadata';
  const summary=el('modelSummary');
  summary.textContent=connected?(modelCache.at?'사용 가능 모델':'모델 확인 필요'):'계정 연결이 필요합니다.';
  if(connected&&modelCache.at){
    const count=document.createElement('b');
    count.textContent=models.length+'개';
    summary.append(' ',count);
  }
}
function availableUpdate(){const method=state?.install_method,item=updateStates[method];return !updateCheckFailed&&state?.update_methods?.includes(method)&&item?.status==='available'?method:'';}
function renderUpdate(){
  const labels={current:'최신 버전',available:'업데이트 있음',local_changes:'로컬 수정이 있어 자동 업데이트할 수 없습니다.',local_ahead:'설치본이 더 새롭습니다.',diverged:'저장소 기록을 확인하세요.'},methods=new Set(state?.update_methods||[]),installed=state?.install_method||'unknown',item=updateStates[installed],available=availableUpdate(),pending=pendingRecovery();
  el('installMethod').textContent=state?({git:'Git',zip:'ZIP',unknown:'확인 불가'}[installed]||installed):'확인 중';
  el('updateResult').textContent=methods.size?item?(labels[item.status]||'확인하지 못했습니다.'):'업데이트를 확인해 주세요.':['git','zip'].includes(installed)?'관리 화면에서 업데이트하려면 감독 실행이 필요합니다.':'설치 상태를 확인하세요.';
  if(recovery?.kind==='update')el('updateResult').textContent=({applying:'업데이트 적용 중',restarting:'브리지 재시작 중',verifying:'업데이트 결과 확인 중',unknown:'업데이트 결과 미확인',complete:'업데이트 완료'})[recovery.phase]||'업데이트 결과 확인 중';
  else if(updateChecking)el('updateResult').textContent='업데이트 확인 중';else if(updateCheckFailed)el('updateResult').textContent='업데이트 확인 불가';
  el('updateResult').classList.toggle('warning',updateCheckFailed||recovery?.phase==='unknown'||!!item&&!['current','available'].includes(item.status));
  el('updateResult').hidden=!state||!!methods.size&&!updateCheckFailed&&(!item||['current','available'].includes(item.status));
  const button=el('checkUpdate');button.dataset.action=pending?'recover':available?'apply':'check';button.className='btn '+(available&&!pending?'primary':'secondary');
  button.disabled=updateChecking||reconnecting||(!pending&&(!methods.size||!!state?.update_busy||!!available&&!!state?.restart_busy));
  buttonFace(button,icon(updateChecking||reconnecting?'spinner':available&&!pending?'download':'refresh'),document.createTextNode(updateChecking?'확인 중...':pending?(recovery.kind==='restart'?'연결 다시 확인':'결과 다시 확인'):available?'업데이트':'업데이트 확인'));
  const badge=el('updateBadge');
  badge.textContent=state&&!methods.size&&!pending?'지원 안 함':pending?(recovery.phase==='unknown'?'결과 미확인':'진행 중'):updateChecking?'확인 중':updateCheckFailed?'확인 불가':available?'v'+item.latest_version+' 업데이트 가능':item&&(['current','available'].includes(item.status))?'최신 버전':'미확인';
  if(updateCheckFailed||pending)badge.className='chip warning';
  else if(!updateChecking&&(available||item&&['current','available'].includes(item.status)))badge.className='chip success';
  else badge.className='metadata';
  el('usageReset').disabled=usageResetDisabled();
}
async function checkUpdates(announce=true){
  if(updateChecking||reconnecting||pendingRecovery()||state?.update_busy)return;
  updateChecking=true;updateCheckFailed=false;updateFailure();renderUpdate();
  try{for(const method of state?.update_methods||[])updateStates[method]=await api('/api/update/check?method='+method);if(announce){feedback('serverFeedback','');message(Object.values(updateStates).some(item=>item?.status==='available')?'새 버전을 확인했습니다.':'업데이트 확인을 마쳤습니다.');}}
  catch(error){updateCheckFailed=true;updateFailure(error);if(announce){feedback('serverFeedback','업데이트 확인 불가 · 잠시 후 다시 확인해 주세요.','warning');message('업데이트를 확인하지 못했어요. 잠시 후 다시 확인해 주세요.',false,false,false,'warning');}}
  finally{updateChecking=false;renderUpdate();}
}
function saveModels(models){
  modelCache={models:models.map(model=>({
    name:String(model.name||model.display_name||model.slug||''),
    slug:String(model.slug||''),
    efforts:Array.isArray(model.efforts)?model.efforts.filter(effort=>typeof effort==='string'):[]
  })).filter(model=>model.slug),at:Date.now()};
  storage.set(localStorage,MODEL_CACHE,JSON.stringify(modelCache));renderAccount();
}
async function refreshModels(announce=true){
  if(modelChecking)return modelCache.models;modelChecking=true;modelFailed=false;renderAccount();
  try{const models=await api('/api/models');if(!Array.isArray(models))throw Error('모델 목록 형식을 확인하지 못했습니다.');saveModels(models);modelFresh=true;feedback('modelFeedback','');if(announce)message('모델 정보와 확인 시간을 저장했습니다.');return models;}
  catch(error){modelFailed=true;feedback('modelFeedback','모델 확인에 실패했어요. 이전 목록과 확인 시각은 유지됩니다.','error');throw error;}
  finally{modelChecking=false;renderAccount();}
}
const compactJobs=matchMedia('(max-width:599px)');
compactJobs.addEventListener('change',()=>{for(const cell of document.querySelectorAll('.job-span'))cell.colSpan=compactJobs.matches?3:4;const title=document.querySelector('.job-title-column');if(title)title.textContent=compactJobs.matches?'작업 / 모델':'작업명';});
const jobGroup=status=>status==='running'?'live':['queued','blocked_budget'].includes(status)?'queue':status==='completed'?'done':'error';
let liveTimers=[];
let statusRevision=0;
// A detail read started during a slower status refresh can already be newer.
const detailRevision=new WeakMap();
function renderJobs(){
  el('jobsPaused').hidden=!state?.settings.paused;
  const recent=state?.recent||[],jobs=el('jobs');
  const expanded=jobs.querySelector('.job-row.expanded');
  const focused=document.activeElement,focusRow=focused.closest('.job-row,.job-detail');
  const focusId=(focusRow?.classList.contains('job-detail')?focusRow.previousElementSibling:focusRow)?.dataset.requestId;
  const folds=expanded?.nextElementSibling.querySelectorAll('details');
  const live=document.createElement('div'),queue=document.createElement('section'),queueHead=document.createElement('h3'),history=document.createElement('div');
  live.className='job-live';live.setAttribute('role','group');live.setAttribute('aria-label','실행 중인 작업');
  queue.className='job-queue';queue.append(queueHead);
  history.className='job-history';
  liveTimers=[];
  for(const id of ['activeCount','queuedCount','doneCount','errorCount'])el(id).textContent='0';
  jobs.replaceChildren();
  if(!recent.length){const empty=document.createElement('div');empty.className='empty';empty.textContent='아직 요청한 작업이 없습니다.';jobs.append(empty);return;}
  const table=document.createElement('table');table.className='job-table';
  const caption=document.createElement('caption');caption.className='sr-only';caption.textContent='최근 작업 목록';table.append(caption);
  const head=document.createElement('thead'),headRow=document.createElement('tr');
  for(const [text,className] of [[compactJobs.matches?'작업 / 모델':'작업명','job-title-column'],['모델','model-column'],['상태','status-column'],['시간','time-column']]){
    const cell=document.createElement('th');cell.scope='col';cell.className=className;cell.textContent=text;headRow.append(cell);
  }
  head.append(headRow);table.append(head);
  let openButton=null,openRow=null,index=0;
  const close=()=>{if(openRow){
    if(openRow.contains(document.activeElement))openButton.focus();
    openRow.previousElementSibling.classList.remove('expanded');
    openRow.hidden=true;openButton.setAttribute('aria-expanded','false');}openRow=null;openButton=null;};
  jobs.onkeydown=event=>{if(event.key==='Escape'&&openRow){const target=openButton;close();target.focus();event.preventDefault();}};
  function historyGroup(){
    const section=document.createElement('tbody'),header=document.createElement('tr'),cell=document.createElement('th');
    header.className='job-group';cell.className='job-span';cell.scope='rowgroup';header.append(cell);section.append(header);table.append(section);
    return section;
  }
  const groups={live,queue,done:historyGroup(),error:historyGroup()};
  history.append(table);jobs.append(live,queue,history);
  const rowsById=new Map();
  function recount(){
    for(const [key,id] of Object.entries({live:'activeCount',queue:'queuedCount',done:'doneCount',error:'errorCount'})){
      const section=groups[key],count=section.querySelectorAll('.job-row').length;
      section.hidden=!count;el(id).textContent=count;
      if(key==='queue')queueHead.textContent='대기 · '+count;
      if(section.rows){
        const cell=section.rows[0].cells[0];
        cell.colSpan=compactJobs.matches?3:4;cell.textContent=(key==='done'?'완료':'오류')+' · '+count;
      }
    }
    history.hidden=groups.done.hidden&&groups.error.hidden;
  }
  let reopen,restoreFocus;
  for(const job of recent){
      let row,detailRow,tile;
      const toggle=document.createElement('button');
      const client=job.client||{},title=[client.room_name,client.task_name].filter(Boolean).join(' · ')||client.name||job.model||'AI 요청';
      const name=document.createElement('span'),meta=document.createElement('span'),mobileModel=document.createElement('span'),text=document.createElement('span');
      name.className='job-name';name.textContent=title;name.title=title;
      const clientName=document.createElement('span'),elapsed=document.createElement('span');clientName.className='job-client-name';clientName.textContent=client.name||'클라이언트 미지정';elapsed.className='job-duration';
      meta.className='job-meta job-meta-line';meta.append(clientName,elapsed);
      mobileModel.className='mobile-model';mobileModel.textContent=' · '+[job.model,job.effort].filter(Boolean).join(' · ');meta.append(mobileModel);meta.title=[client.name,job.model,job.effort].filter(Boolean).join(' · ');
      text.className='job-title-text';text.append(name,meta);toggle.type='button';toggle.className='job-toggle';toggle.setAttribute('aria-expanded','false');toggle.append(icon('chevron'),text);
      const model=document.createElement('span'),effort=document.createElement('span'),status=document.createElement('span'),time=document.createElement('time');
      model.className='job-model';model.title=job.model||'';effort.className='job-meta';effort.textContent=job.effort||'';
      time.textContent=jobTime(job.created_at);if(job.created_at)time.dateTime=new Date(job.created_at).toISOString();time.title=formatDateTime(job.created_at);time.setAttribute('aria-label',time.title);
      let revision=0,loading=false,saved=null;
      function updateSummary(){
        const running=job.status==='running',queued=job.status==='queued';
        elapsed.textContent=running?duration(job):'('+(job.started_at?duration(job):'실행 전')+')';
        toggle.setAttribute('aria-label',title+' '+statusLabel(job.status,job.error_code)+' 상세');
        status.className='job-status chip '+(job.status==='completed'?'success':running||queued||job.status==='blocked_budget'?'warning':'error');
        status.title=status.textContent=queued&&job.wait_reason==='preparing'?'준비 중':statusLabel(job.status,job.error_code);
        if(running)status.prepend(icon('spinner'));
        const current=row.querySelector('.cancel-job');
        if(!queued&&!running){current?.remove();return;}
        if(current)return;
        const cancel=document.createElement('button');
        cancel.type='button';
        cancel.className='btn danger cancel-job';
        buttonFace(cancel,'강제 종료');
        cancel.setAttribute('aria-label',title+' 강제 종료');
        cancel.addEventListener('click',event=>{
          event.stopPropagation();
          if(busy||!confirm('이 작업을 강제 종료할까요? 진행 중인 요청의 사용량은 반환되지 않을 수 있습니다. 자동 재요청하지 않습니다.'))return;
          cancel.disabled=true;
          run(async()=>{
            try{
              await changeJob('cancel');
            }catch(error){
              cancel.disabled=false;
              if(event.detail===0)cancel.focus();
              throw error;
            }
            try{
              await refresh(false);
            }catch(error){
              throw Error('작업은 종료되었지만 목록을 갱신하지 못했습니다. 최근 작업 상태를 다시 확인해 주세요.',{cause:error});
            }
            if(event.detail===0&&!jobs.contains(document.activeElement))el('refreshJobs').focus();
            message('작업을 강제 종료했습니다.');
          },'jobsFeedback');
        });
        row.append(cancel);
      }
      const body=document.createElement('div');
      body.className='job-body';body.id='job-detail-'+index++;toggle.setAttribute('aria-controls',body.id);
      // Reuse the detail and its controls when a live tile becomes a history row.
      function place(){
        const group=jobGroup(job.status),section=groups[group],isTable=!!section.rows;
        const opened=!!detailRow&&openRow===detailRow;
        tile?.remove();row?.remove();detailRow?.remove();
        row=document.createElement(isTable?'tr':'div');row.dataset.requestId=job.request_id;
        row.className='job-row '+job.status+(opened?' expanded':'');
        detailRow=document.createElement(isTable?'tr':'div');detailRow.className='job-detail';detailRow.hidden=!opened;
        if(opened)openRow=detailRow;
        meta.replaceChildren(clientName);
        if(group==='live'){
          tile=document.createElement('article');tile.className='job-tile';
          model.textContent=[job.model===title?'':job.model,job.effort].filter(Boolean).join(' · ');
          row.append(status,elapsed,time,toggle,model);
          tile.append(row,detailRow);
        }else if(group==='queue'){
          meta.prepend(time);meta.append(mobileModel);row.append(toggle,status);
        }else{
          meta.append(elapsed,mobileModel);
          model.textContent=job.model||'—';
          row.insertCell().append(toggle);
          for(const [col,nodes] of [['model-column',[model,effort]],['status-column',[status]],['time-column',[time]]]){
            const cell=row.insertCell();cell.className=col;cell.append(...nodes);
          }
        }
        if(isTable){
          const cell=detailRow.insertCell();cell.className='job-span';cell.colSpan=compactJobs.matches?3:4;cell.append(reveal);
        }else detailRow.append(reveal);
        row.addEventListener('click',event=>{if(!event.target.closest('button'))expand();});
        const next=recent.slice(recent.indexOf(job)+1).find(j=>jobGroup(j.status)===group&&rowsById.has(j.request_id));
        const before=rowsById.get(next?.request_id)||null;
        const root=group==='live'?tile:row;
        rowsById.set(job.request_id,root);
        section.insertBefore(root,before);
        if(group!=='live')section.insertBefore(detailRow,before);
        updateSummary();
      }
      const heading=document.createElement('p'),headingTitle=document.createElement('strong'),overview=document.createElement('span');
      heading.className='job-heading';
      headingTitle.textContent='작업 상세';
      overview.className='job-overview';
      const statusSummary=entry=>statusLabel(entry.status,entry.error_code);
      const timing=document.createElement('div');timing.className='job-timing';
      jobTiming(timing,job);
      overview.textContent=statusSummary(job);
      heading.append(headingTitle,overview);
      const usage=document.createElement('div'),feedback=document.createElement('p');
      usage.className='job-usage';
      renderJobUsage(usage,job);
      feedback.className='job-feedback';
      feedback.setAttribute('role','status');
      feedback.textContent='저장된 결과를 조회합니다.';
      const responseDetails=document.createElement('details'),responseTitle=document.createElement('summary'),responseText=document.createElement('pre');
      responseDetails.className='fold response-details';
      responseTitle.append(icon('chat'),'응답 내용',icon('chevron'));
      responseText.textContent='조회 중입니다.';
      responseDetails.append(responseTitle,responseText);
      const rawDetails=document.createElement('details'),rawTitle=document.createElement('summary'),rawText=document.createElement('pre');
      rawDetails.className='fold raw-details';
      rawTitle.append(icon('code'),'원본 로그',icon('chevron'));
      rawDetails.append(rawTitle,rawText);
      const created=document.createElement('p'),stamp=document.createElement('time');
      created.className='job-date';
      stamp.textContent=formatDateTime(job.created_at);
      if(job.created_at)stamp.dateTime=new Date(job.created_at).toISOString();
      created.append('요청 시각',stamp);
      const accordion=document.createElement('div');
      accordion.className='job-accordion';
      accordion.append(responseDetails,rawDetails);
      const reveal=document.createElement('div'),clip=document.createElement('div');
      reveal.className='job-reveal';
      body.append(heading,timing,usage,created,feedback,accordion);
      clip.append(body);
      reveal.append(clip);

      function showDetail(data,readAt){
          if(data.request_id!==job.request_id||!data.status)throw Error('작업 상세를 확인하지 못했습니다.');
          detailRevision.set(job,readAt);
          const active=document.activeElement,hadFocus=row.contains(active)||detailRow.contains(active);
          const changedGroup=jobGroup(data.status)!==jobGroup(job.status);
          const previousStatus=job.status;
          job.status=data.status;
          job.error_code=data.error_code||'';
          for(const key of ['preparing_at','sent_at','started_at','finished_at','usage','wait_reason'])if(key in data)job[key]=data[key];
          if(changedGroup){place();recount();}else{row.classList.replace(previousStatus,job.status);updateSummary();}
          jobTiming(timing,job);
          body.querySelector('.retry-job')?.remove();
          body.querySelector('.resume-job')?.remove();

          saved=data;
          const fresh={...job,...data};
          const partialWarning=data.partial_text&&data.status!=='completed'?'미완료 부분 응답입니다. 원문에 적용하지 마세요.':'';
          feedback.textContent=[data.message||data.wait_message,partialWarning].filter(Boolean).join('\n');
          feedback.hidden=!feedback.textContent;
          feedback.classList.toggle('error',fresh.status==='error');
          feedback.classList.toggle('warning-box',fresh.status==='blocked_budget'||!!partialWarning);
          renderJobUsage(usage,fresh);
          overview.textContent=statusSummary(fresh);
          responseText.textContent=data.status==='completed'?(data.text||'응답 내용이 없습니다.'):data.partial_text?'미완료 부분 응답입니다. 원문에 적용하지 마세요.\n'+data.partial_text:data.message||'완료된 응답이 없습니다.';
          if(rawDetails.open)rawText.textContent=JSON.stringify(data,null,2);
          if(data.status==='error'&&data.can_retry){
            const retry=document.createElement('button');retry.className='btn secondary retry-job';
            buttonFace(retry,'새 요청으로 다시 시도');
            retry.onclick=()=>run(async()=>{
              if(!confirm('같은 내용을 새 요청으로 보낼까요? 구독 사용량이 추가로 차감될 수 있습니다. 결과는 브리지에만 저장되며 원래 앱에는 자동으로 반영되지 않습니다.'))return;
              retry.disabled=true;
              try{await api('/api/jobs/'+job.request_id+'/retry',{});}
              catch(error){retry.disabled=false;throw error;}
              await refresh(false);message('새 요청을 접수했습니다.');
            },'jobsFeedback');
            body.append(retry);
          }
          if(data.status==='blocked_budget'){
            const resume=document.createElement('button');resume.className='btn secondary resume-job';
            buttonFace(resume,'설정 확인 후 작업 재개');
            resume.addEventListener('click',()=>run(async()=>{await changeJob('resume');await refresh();},'jobsFeedback'));
            body.append(resume);
          }
          if(hadFocus&&active!==document.activeElement)(active.isConnected?active:toggle).focus({preventScroll:true});
      }
      async function changeJob(action){
        const token=++revision,readAt=statusRevision;
        loading=true;
        try{
          const data=await api('/api/jobs/'+job.request_id+'/'+action,{});
          if(token===revision&&row.isConnected)showDetail(data,readAt);
        }finally{if(token===revision)loading=false;}
      }
      rawDetails.addEventListener('toggle',()=>{if(rawDetails.open&&saved)rawText.textContent=JSON.stringify(saved,null,2);});
      const expand=()=>{
        if(openRow===detailRow){close();return;}close();detailRow.hidden=false;row.classList.add('expanded');toggle.setAttribute('aria-expanded','true');openRow=detailRow;openButton=toggle;
        if(loading||(saved&&['completed','error'].includes(saved.status)))return;
        const token=++revision,readAt=statusRevision;
        loading=true;
        api('/api/jobs/'+job.request_id).then(data=>{
          if(token===revision&&row.isConnected)showDetail(data,readAt);
        }).catch(error=>{
          if(token!==revision||!row.isConnected)return;
          feedback.hidden=false;feedback.classList.add('error');feedback.textContent=error.message;
        }).finally(()=>{if(token===revision)loading=false;});
      };
      toggle.addEventListener('click',expand);
      place();
      liveTimers.push(()=>{
        if(job.status==='running')elapsed.textContent=duration(job);
        if(!detailRow.hidden&&['running','queued'].includes(job.status))jobTiming(timing,job);
      });
      if(expanded?.dataset.requestId===job.request_id)reopen=()=>{
        expand();
        responseDetails.open=folds[0].open;rawDetails.open=folds[1].open;
      };
      if(focusId===job.request_id)restoreFocus=()=>{
        const target=focused.matches('.cancel-job')?row.querySelector('.cancel-job'):
          focused.closest('.response-details')?responseTitle:focused.closest('.raw-details')?rawTitle:toggle;
        (target||toggle).focus({preventScroll:true});
      };
  }
  recount();
  reopen?.();restoreFocus?.();
}
function usageResetDisabled(){return !Number.isFinite(state?.usage_reset_at)||!!state.running||!!state.usage_resetting||!!state.update_busy||!!pendingRecovery()||reconnecting||updateChecking;}
function render(redrawJobs=true){
  for(const key of ['max_chars','max_calls_5h','max_calls_7d'])el(key).value=state.settings[key];
  el('week_start').value=String(state.settings.week_start??1);
  el('max_concurrent').value=String(state.settings.max_concurrent??1);
  el('week_start').disabled=!state.usage_windows?.week;
  el('bridgeVersion').textContent='v'+state.version;document.title='GPT 브리지 '+state.version;
  el('pause').classList.toggle('warning',!state.settings.paused);
  buttonFace(el('pause'),state.settings.paused?'요청 재개':'요청 일시정지');el('restart').disabled=!state.can_restart||state.restart_busy||!!pendingRecovery()||reconnecting;
  renderLocal();renderAccount();renderUpdate();serverState('정상','online');el('usage5Meter').hidden=false;updateMeter('usage5',state.calls.five_hours,state.settings.max_calls_5h);el('usage7Meter').hidden=!state.usage_windows?.week;if(state.usage_windows?.week)updateMeter('usage7',state.usage_windows.week.calls,state.settings.max_calls_7d);updateWeekUsage();updateTokens();if(redrawJobs)renderJobs();else el('jobsPaused').hidden=!state.settings.paused;
  el('usageReset').disabled=usageResetDisabled();
  el('rollingLimit').textContent='최근 7일 보호 한도 '+state.calls.seven_days+'/'+state.settings.max_calls_7d+'회 · ';
  el('usageResetInfo').textContent=state.usage_reset_at?' · '+formatDateTime(state.usage_reset_at)+' 초기화 이후 집계':'';

}
function saveRefreshTime(){const now=Date.now();storage.set(localStorage,LAST_REFRESH,String(now));el('lastRefresh').textContent='마지막 갱신 '+formatTime(now);}
async function refresh(announce=true,background=false){
  const token=++statusRevision;
  try{
    const next=await api('/api/status');
    if(token!==statusRevision)return state;
    const newer=new Map((state?.recent||[]).filter(job=>detailRevision.get(job)===token).map(job=>[job.request_id,job]));
    if(newer.size&&next.recent)next.recent=next.recent.map(job=>newer.get(job.request_id)||job);
    const changed=JSON.stringify(state?.recent)!==JSON.stringify(next.recent);
    if(background&&state){
      const dirty=settingKeys.filter(key=>Number(el(key).value)!==(state.settings[key]??1)).map(key=>[key,el(key).value]);
      state=next;
      render(changed);
      for(const [key,value] of dirty)if(key!=='max_concurrent'||next.parallel_verified)el(key).value=value;
    }else{state=next;render();}
    saveRefreshTime();
    if(pendingRecovery()&&!reconnecting){
      if(recoveryConfirmed(state))recoveryComplete(state,true);else recoveryUnknown(state);
    }else if(announce)message('서버 상태와 로컬 사용량을 갱신했습니다.');
    return state;
  }catch(error){
    if(token!==statusRevision)return state;
    serverState(error.status===401?'연결 필요':error.status?'오류':'중지',error.status?'error':'warning');
    throw error;
  }
}
async function run(task,target='serverFeedback'){if(busy)return;busy=true;feedback(target,'');try{await task();}catch(error){feedback(target,error.message,'error');message(error.message,true);}finally{busy=false;}}
const tabs=[...document.querySelectorAll('[data-tab]')];
const tabBar=document.querySelector('.tabs');
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
let selectedTab=-1,panelMotion;
reducedMotion.addEventListener('change',()=>{if(reducedMotion.matches)panelMotion?.cancel();});
function selectTab(name){
  const next=tabs.findIndex(tab=>tab.dataset.tab===name);
  if(next===selectedTab||next<0)return;
  const previous=selectedTab,offset=next>previous?12:-12;
  selectedTab=next;
  panelMotion?.cancel();
  if(previous>=0)tabBar.dataset.motion='';
  tabBar.style.setProperty('--tab-index',next);
  for(const [index,tab] of tabs.entries())tab.setAttribute('aria-selected',String(index===next));
  const activePanel=el(name+'Panel');
  for(const panel of document.querySelectorAll('.tab-panel'))panel.hidden=panel!==activePanel;
  if(previous<0||reducedMotion.matches)return;
  panelMotion=activePanel.animate([
    {transform:'translateX('+offset+'px)',opacity:.65,easing:'ease-out'},
    {transform:'translateX('+(-offset/6)+'px)',opacity:.96,offset:.75,easing:'ease-out'},
    {transform:'translateX(0)',opacity:1}
  ],{duration:260});
}
for(const tab of tabs)tab.addEventListener('click',()=>selectTab(tab.dataset.tab));
selectTab(pair?'server':'settings');
el('rememberPair').addEventListener('change',()=>{remember();renderLocal();});
el('disconnectLocal').onclick=()=>run(async()=>{
  ++statusRevision;pair='';el('pair').value='';el('rememberPair').checked=false;for(const area of [sessionStorage,localStorage])storage.set(area,area===sessionStorage?PAIR_SESSION:PAIR_LOCAL,'');
  saveRecovery(null);state=null;updateStates={git:null,zip:null};connectionState(false);renderAccount();renderUpdate();el('restart').disabled=true;el('bridgeVersion').textContent='v—';document.title='GPT 브리지';serverState('연결 필요','warning');
  feedback('localFeedback','브리지 실행 화면의 주소로 다시 연결할 수 있어요.');message('로컬 연결을 해제했어요.',false,false,false,'info');el('pair').focus();
  try{history.replaceState(history.state,'',location.pathname);}catch{throw Error('주소의 연결 코드를 지우지 못했어요. 이 탭을 닫아 주세요.');}
},'localFeedback');
el('connect').onclick=()=>run(async()=>{const next=parsePair(el('pair').value);if(!next)throw Error('연결 코드가 비어 있습니다.');if(next!==pair){modelCache={models:[],at:0};modelFresh=false;modelFailed=false;storage.set(localStorage,MODEL_CACHE,'');saveRecovery(null);connectionState(false);}pair=next;remember();await refresh();selectTab('server');if(state.connected&&!modelCache.models.length)await refreshModels(false);},'localFeedback');
el('copy').onclick=()=>run(async()=>{if(!pair)throw Error('연결 코드를 먼저 넣으세요.');await navigator.clipboard.writeText(location.origin+'/#pair='+pair);message('이 기기의 연결 주소를 복사했습니다.');},'localFeedback');
el('login').onclick=()=>run(async()=>{message('ChatGPT 구독 연결 화면을 여는 중입니다.',false,false,false,'info');const result=await api('/api/login',{});location.assign(result.url);},'modelFeedback');
el('models').onclick=()=>run(async()=>{await refreshModels();el('modelDetails').open=true;},'modelFeedback');
el('logout').onclick=()=>run(async()=>{await api('/api/logout',{});modelCache={models:[],at:0};modelFresh=false;modelFailed=false;storage.set(localStorage,MODEL_CACHE,'');await refresh();message('계정 연결을 해제했습니다.');},'modelFeedback');
const settingKeys=['max_chars','max_calls_5h','max_calls_7d','week_start','max_concurrent'];
el('parallelTest').onclick=async()=>{
  const model=el('trialModel').value;
  if(busy||testingParallel||!model||!confirm(model+' 모델에 짧은 요청 두 건을 동시에 보낼까요? 구독 사용량과 로컬 호출 2회가 차감될 수 있습니다. 테스트 후에는 1개로 설정됩니다.'))return;
  const connection=pair;
  testingParallel=true;renderParallel();feedback('trialFeedback','');
  try{
    const result=await api('/api/parallel/test',{model,confirm:true});
    if(connection===pair&&result.verified)message('테스트를 통과했어요. 2개를 선택한 뒤 설정을 저장하세요.');
  }catch(error){if(connection===pair)feedback('trialFeedback',error.message,'error');}
  finally{
    testingParallel=false;
    if(connection===pair){
      el('max_concurrent').value=String(state?.settings.max_concurrent??1);
      try{await refresh(false,true);}catch(error){feedback('trialFeedback',error.message,'error');}
    }
    renderParallel();
  }
};
let polling=false;
setInterval(()=>{
  if(!document.hidden&&!el('jobsPanel').hidden)for(const tick of liveTimers)tick();
},1000);
setInterval(async()=>{
  if(polling||busy||!state?.settings.max_concurrent||!localConnected||document.hidden||reconnecting||pendingRecovery())return;
  if(el('jobsPanel').hidden&&!(state.parallel_testing&&!testingParallel))return;
  polling=true;
  try{await refresh(false,true);}catch(error){feedback('jobsFeedback',error.message,'error');}
  finally{polling=false;}
},4000);
el('save').onclick=()=>run(async()=>{if(!state||!localConnected)throw Error('로컬 연결을 먼저 확인해 주세요.');await api('/api/settings',Object.fromEntries(settingKeys.map(key=>[key,Number(el(key).value)]).filter(([key,value])=>value!==(state.settings[key]??(['week_start','max_concurrent'].includes(key)?1:undefined)))));await refresh();},'advancedFeedback');
el('pause').onclick=()=>run(async()=>{if(!state)await refresh();await api('/api/settings',{paused:!state.settings.paused});await refresh();},'advancedFeedback');
el('resumeJobs').onclick=()=>run(async()=>{const button=el('resumeJobs');button.disabled=true;try{await api('/api/settings',{paused:false});await refresh(false);message('요청을 재개했습니다. 대기 작업을 순서대로 실행합니다.');}finally{button.disabled=false;}},'jobsFeedback');
el('usageReset').onclick=()=>run(async()=>{if(!confirm('브리지의 로컬 사용량과 보호 횟수를 0으로 초기화할까요? 작업 기록·최근 완료 응답·계정과 ChatGPT 공식 한도는 유지됩니다.'))return;const button=el('usageReset');button.disabled=true;try{await api('/api/usage/reset',{});await refresh(false);message('브리지 로컬 사용량을 초기화했습니다.');}finally{button.disabled=usageResetDisabled();}});
el('usageRefresh').onclick=()=>run(refresh);el('refreshJobs').onclick=()=>run(refresh,'jobsFeedback');
el('checkUpdate').onclick=()=>run(()=>pendingRecovery()?reconnectAfterRestart(true,true):availableUpdate()?startControl('update',availableUpdate()):checkUpdates());
function versionAtLeast(current,target){
  if(!/^\d+\.\d+\.\d+$/.test(current||'')||!/^\d+\.\d+\.\d+$/.test(target||''))return false;
  const a=current.split('.').map(Number),b=target.split('.').map(Number);
  for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]>b[i];
  return true;
}
function recoveryConfirmed(next){return !!(recovery?.previous_instance&&next.instance_id&&next.instance_id!==recovery.previous_instance&&!next.update_busy&&(recovery.kind==='restart'||versionAtLeast(next.version,recovery.target_version)));}
function recoveryProgress(phase){
  saveRecovery({...recovery,phase});reconnecting=true;
  if(state)render();else renderUpdate();
  el('restart').disabled=true;
  serverState(phase==='applying'?'업데이트 중':phase==='restarting'?'재시작 중':'결과 확인 중','busy');
  message(phase==='applying'?'업데이트를 적용하고 있어요.':phase==='restarting'?'브리지를 다시 시작하고 있어요.':recovery.kind==='update'?'업데이트 결과를 확인하고 있어요.':'브리지 연결을 확인하고 있어요.',false,true,true);
  feedback('serverFeedback',el('status').textContent);
}
async function timedApi(route,body,timeout=4000){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout);
  try{return await api(route,body,controller.signal);}finally{clearTimeout(timer);}
}
function recoveryComplete(next,reload){
  updateFailure();
  state=next;reconnecting=false;if(recovery.kind==='update'&&next.install_method)updateStates[next.install_method]={status:'current',current_version:next.version,latest_version:next.version};saveRecovery({...recovery,phase:'complete'});render();saveRefreshTime();
  message(recovery.kind==='update'?'v'+next.version+' 새 버전으로 업데이트했어요.':'브리지를 다시 시작했어요.');
  feedback('serverFeedback',el('status').textContent);
  if(!reload){saveRecovery(null);return;}
  try{remember();history.replaceState(history.state,'',location.pathname+'#pair='+encodeURIComponent(pair));location.reload();}
  catch{message('브리지는 정상 실행 중이에요. 페이지를 다시 열지 못했습니다. 현재 페이지를 새로고침해 주세요.',false,true,false,'unknown');feedback('serverFeedback',el('status').textContent,'warning');}
}
function recoveryUnknown(next,unauthorized=false){
  reconnecting=false;saveRecovery({...recovery,phase:'unknown'});
  if(next){state=next;render();}else{if(state)render();else renderUpdate();serverState(unauthorized?'연결 필요':'중지',unauthorized?'error':'warning');}
  const text=recovery.kind==='update'?'업데이트 결과를 아직 확인하지 못했어요.':'브리지 연결을 아직 확인하지 못했어요.';
  message(text+(unauthorized?' 브리지 실행 화면의 연결 주소 전체를 다시 열어 주세요.':next?' 현재 v'+next.version+'가 응답하고 있어요. ['+(recovery.kind==='update'?'결과 다시 확인':'연결 다시 확인')+']으로 다시 확인할 수 있어요.':' 브리지 실행 화면을 확인한 뒤 다시 확인해 주세요.'),recovery.kind==='restart',true,false,'unknown');
  feedback('serverFeedback',el('status').textContent,'warning');
}
async function reconnectAfterRestart(reload=true,manual=false){
  // Reloading keeps the original deadline; an explicit recheck gets a short GET-only window.
  const deadline=manual?Date.now()+15000:recovery.started_at+300000;
  let next=null,first=true,applying=recovery.phase==='applying';
  recoveryProgress(recovery.phase==='restarting'?'restarting':'verifying');
  while(first||Date.now()<deadline){
    if(!first)await new Promise(resolve=>setTimeout(resolve,2000));first=false;next=null;
    try{next=await timedApi('/api/status');}
    catch(error){if(error.status===401){recoveryUnknown(null,true);return false;}}
    if(next){
      if(recoveryConfirmed(next)){recoveryComplete(next,reload);return true;}
      state=next;recoveryProgress(applying&&next.update_busy&&next.instance_id===recovery.previous_instance?'applying':next.instance_id===recovery.previous_instance||next.update_busy?'restarting':'verifying');
    }
    if(Date.now()>=deadline)break;
  }
  recoveryUnknown(next);return false;
}
async function startControl(kind,method){
  if(pendingRecovery())return reconnectAfterRestart(true,true);
  if(kind==='update'&&updateStates[method]?.status!=='available')throw Error('먼저 업데이트 확인을 눌러 주세요.');
  if(!confirm(kind==='update'?'새 버전을 받고 브리지를 다시 시작할까요? 진행 중인 요청이 있으면 실행되지 않습니다.':'진행 중인 요청이 없을 때 브리지를 다시 시작할까요?'))return;
  saveRecovery({kind,started_at:Date.now(),previous_instance:state.instance_id,target_version:kind==='update'?updateStates[method].latest_version:'',phase:kind==='update'?'applying':'restarting'});
  updateFailure();
  recoveryProgress(recovery.phase);
  let result;
  try{result=await timedApi(kind==='update'?'/api/update':'/api/restart',kind==='update'?{method}:{},120000);}
  catch(error){
    if(error.status){
      let next=null;try{next=await timedApi('/api/status');}catch{}
      if(next&&recoveryConfirmed(next)){recoveryComplete(next,true);return;}
      updateFailure(error);
      reconnecting=false;saveRecovery(null);if(next){state=next;render();}else{render();serverState(error.status===401?'연결 필요':'중지',error.status===401?'error':'warning');}
      message((kind==='update'?'업데이트하지 못했어요.':'브리지를 다시 시작하지 못했어요.')+(error.code==='BUSY'?' 진행 중인 작업이 끝나면 다시 시도해 주세요.':error.status===401?' 브리지 실행 화면의 연결 주소 전체를 다시 열어 주세요.':' 연결 상태를 확인한 뒤 다시 시도해 주세요.'),true,true);feedback('serverFeedback',el('status').textContent,'error');return;
    }
  }
  if(result?.updated===false){reconnecting=false;saveRecovery(null);await refresh(false);await checkUpdates(false);message('적용할 업데이트가 없어요.',false,false,false,'info');return;}
  recoveryProgress('restarting');await reconnectAfterRestart();
}
el('restart').onclick=()=>run(()=>startControl('restart'));
const last=Number(storage.get(localStorage,LAST_REFRESH));if(Number.isFinite(last)&&last>0)el('lastRefresh').textContent='마지막 갱신 '+formatTime(last);
if(pair){storage.set(sessionStorage,PAIR_SESSION,pair);run(async()=>{try{
  if(recovery&&recovery.kind!=='legacy'){if(!await reconnectAfterRestart(false))return;}
  else{await refresh(false);if(recovery?.kind==='legacy'){saveRecovery(null);message('현재 v'+state.version+' 브리지가 응답하고 있어요. 이전 업데이트 결과는 기록이 부족해 확인할 수 없어요.',false,true,false,'unknown');feedback('serverFeedback',el('status').textContent,'warning');}}
  try{await checkUpdates(false);}catch{renderUpdate();}if(state.connected&&!modelCache.models.length)await refreshModels(false);
}catch(error){selectTab('settings');throw error;}});}else{serverState('연결 필요');renderAccount();message('브리지 실행 화면의 주소 전체를 열거나 연결 코드를 넣으세요.',true);}
