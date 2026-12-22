import fs from 'node:fs/promises';
import path from 'node:path';
import {API,SubscriptionAuth,BridgeError,check,sha,random,readJSON,writeJSON} from './auth.mjs';

const {version}=JSON.parse(await fs.readFile(new URL('../package.json',import.meta.url),'utf8'));
export const DEFAULT_SETTINGS={paused:false,max_chars:240000,max_calls_5h:20,max_calls_7d:200,week_start:1,max_concurrent:1};
export function bridgePlatform(platform=process.platform,env=process.env){
  if(platform==='android'||env?.TERMUX_VERSION)return 'android';
  if(platform==='darwin')return 'mac';
  if(platform==='win32'||env?.WSL_DISTRO_NAME||env?.WSL_INTEROP)return 'windows';
  return 'unknown';
}
const CLIENT_FIELDS={id:64,name:100,version:40,room_id:200,room_name:160,task_kind:40,task_name:200};
function normalizeClient(value){
  if(value===undefined)return null;
  check(value&&typeof value==='object'&&!Array.isArray(value),'CLIENT','호출 출처 정보는 객체여야 합니다.');
  check(Object.keys(value).every(key=>Object.hasOwn(CLIENT_FIELDS,key)),'CLIENT_FIELDS','지원하지 않는 호출 출처 필드가 있습니다.');
  const out={};for(const [key,limit] of Object.entries(CLIENT_FIELDS)){if(value[key]===undefined)continue;check(typeof value[key]==='string','CLIENT_VALUE','호출 출처 값은 문자열이어야 합니다.');const text=value[key].replace(/\s+/g,' ').trim();check(text.length<=limit,'CLIENT_VALUE','호출 출처 값이 너무 깁니다.');if(text)out[key]=text;}
  if(out.id)check(/^[A-Za-z0-9._-]+$/.test(out.id),'CLIENT_VALUE','호출 출처 ID 형식을 확인하세요.');
  return Object.keys(out).length?out:null;
}
export function normalizePayload(value){
  check(value&&typeof value==='object'&&!Array.isArray(value),'PAYLOAD','요청은 JSON 객체여야 합니다.');
  const allowed=new Set(['request_id','model','effort','instructions','input','client']);
  check(Object.keys(value).every(k=>allowed.has(k)),'PAYLOAD_FIELDS','호출 프로그램과 GPT 브리지 버전이 맞지 않거나 지원하지 않는 요청 필드가 있습니다. 브리지를 업데이트하거나 요청 필드를 확인하세요.');
  check(typeof value.request_id==='string'&&/^[A-Za-z0-9_-]{16,100}$/.test(value.request_id),'REQUEST_ID','요청마다 저장 가능한 고유 request_id가 필요합니다.');
  check(typeof value.model==='string'&&/^[A-Za-z0-9_.-]{1,100}$/.test(value.model),'MODEL','구독 목록에서 모델을 선택하세요.');
  const instructions=value.instructions??'';
  check(typeof instructions==='string'&&instructions.length<=100000,'INSTRUCTIONS','지침 크기를 확인하세요.');
  const input=typeof value.input==='string'?[{role:'user',content:value.input}]:value.input;
  check(Array.isArray(input)&&input.length>0&&input.length<=1000,'INPUT','문자열 또는 텍스트 메시지 배열이 필요합니다.');
  const messages=input.map(m=>{
    check(m&&Object.keys(m).every(k=>['role','content'].includes(k))&&['user','assistant'].includes(m.role)&&typeof m.content==='string','TEXT_ONLY','참고 서버는 user/assistant 텍스트만 지원합니다. 시스템 지침은 instructions로 보내세요.');
    return {role:m.role,content:m.content};
  });
  const chars=instructions.length+messages.reduce((n,m)=>n+m.content.length,0);
  check(chars>0&&chars<=1000000,'INPUT_SIZE','요청은 1~1,000,000자여야 합니다.');
  const result={model:value.model,instructions,input:messages};
  if(value.effort!==undefined){check(['none','low','medium','high','xhigh','max'].includes(value.effort),'EFFORT','지원되는 생각 강도를 선택하세요.');result.reasoning={effort:value.effort};}
  const client=normalizeClient(value.client);
  return {request_id:value.request_id,body:{...result,store:false,stream:true},chars,...(client?{client}:{})};
}

async function abortable(promise,signal){
  let abort;
  const cancelled=new Promise((_,reject)=>{abort=()=>reject(signal.reason);if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});});
  try{return await Promise.race([promise,cancelled]);}finally{signal.removeEventListener('abort',abort);}
}
export async function readCompleted(body,signal){
  let buffer='',text='',completed=null,total=0;
  const decoder=new TextDecoder();
  const event=block=>{
    const data=block.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
    if(!data||data==='[DONE]')return;
    let item;try{item=JSON.parse(data);}catch{throw new BridgeError('STREAM_JSON','응답 스트림을 읽지 못했습니다.',502);}
    if(item.type==='response.output_text.delta')text+=String(item.delta||'');
    check(text.length<2500000,'OUTPUT_SIZE','출력 크기가 참고 서버 한도를 넘었습니다.',502);
    if(item.type==='response.refusal.delta'||item.type==='response.refusal.done')throw new BridgeError('REFUSAL','모델이 요청을 거절했습니다. 원문에 적용하지 마세요.',422);
    if(item.type==='response.completed')completed=item.response;
    if(['response.failed','response.incomplete','error'].includes(item.type)){
      const code=String(item.response?.error?.code||item.error?.code||item.code||item.type).replace(/[^A-Za-z0-9_.-]/g,'').slice(0,100);
      throw new BridgeError(code,'AI 요청이 완료되지 않았습니다. 자동 재요청하지 않았습니다.',502);
    }
  };
  const reader=body.getReader(),abort=()=>{void reader.cancel().catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
  try{
    signal?.throwIfAborted();
    for(;;){
      const {value:chunk,done}=await reader.read();signal?.throwIfAborted();if(done)break;
      total+=chunk.byteLength;check(total<=20000000,'STREAM_SIZE','응답 스트림이 너무 큽니다.',502);
      buffer+=decoder.decode(chunk,{stream:true});buffer=buffer.replace(/\r\n/g,'\n');
      let at;while((at=buffer.indexOf('\n\n'))>=0){event(buffer.slice(0,at));buffer=buffer.slice(at+2);}
    }
    buffer+=decoder.decode();if(buffer.trim())event(buffer);
    check(completed&&completed.status==='completed','NOT_COMPLETED','완료 확인 전에 연결이 끝났습니다. 사용량이 소모됐을 수 있습니다.',502);
    check(!(completed.output||[]).some(m=>(m.content||[]).some(c=>c.type==='refusal')),'REFUSAL','모델이 요청을 거절했습니다.',422);
    const final=(completed.output||[]).filter(m=>m.type==='message').flatMap(m=>m.content||[]).filter(c=>c.type==='output_text').map(c=>c.text||'').join('');
    check((final||text).trim(),'EMPTY','완료 응답에 텍스트가 없습니다.',502);
    return {text:final||text,usage:completed.usage??null};
  }catch(error){if(signal?.aborted)error=signal.reason;error.partial_text=text;throw error;}
  finally{signal?.removeEventListener('abort',abort);abort();reader.releaseLock();}
}

export class JobBridge {
  constructor(dir,options={}){this.dir=dir;this.auth=new SubscriptionAuth(dir,options);this.now=options.clock||Date.now;this.jobs=new Map();this.closed=false;this.changes=Promise.resolve();
    this.parallelFor=null;
    this.trial=null;
    this.active=new Map();
    this.settingsWrites=Promise.resolve();
  }
  get running(){return !!this.trial||this.active.size>0;}
  get account(){
    const tokens=this.auth.tokens;
    return tokens?.subject?sha(JSON.stringify([tokens.subject,tokens.client_id])):null;
  }
  get verified(){return !!this.parallelFor&&this.parallelFor===this.account;}
  get limit(){return this.verified&&this.settings.max_concurrent===2?2:1;}
  async init(){
    await this.auth.init();await fs.mkdir(path.join(this.dir,'jobs'),{recursive:true,mode:0o700});
    this.usageState=await readJSON(path.join(this.dir,'usage-reset.json'),{epoch:null,reset_at:0});
    check(this.usageState&&((this.usageState.epoch===null&&this.usageState.reset_at===0)||(typeof this.usageState.epoch==='string'&&/^[A-Za-z0-9_-]{32,}$/.test(this.usageState.epoch)&&Number.isSafeInteger(this.usageState.reset_at)&&this.usageState.reset_at>=0)),'USAGE_STATE','로컬 사용량 초기화 기록을 확인해 주세요. 기존 기록은 보존합니다.');
    const saved=await readJSON(path.join(this.dir,'settings.json'),{});
    this.settings=Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key=>[key,Object.hasOwn(saved,key)?saved[key]:DEFAULT_SETTINGS[key]]));
    this.parallelFor=saved.parallel_for||null;
    if(!this.verified||this.settings.max_concurrent!==2)this.settings.max_concurrent=1;
    if(!Number.isInteger(this.settings.week_start)||this.settings.week_start<0||this.settings.week_start>6)this.settings.week_start=1;
    for(const file of await fs.readdir(path.join(this.dir,'jobs'))){
      if(!/^[a-f0-9]{64}\.json$/.test(file))continue;
      const job=await readJSON(path.join(this.dir,'jobs',file),null);if(!job)continue;
      check(file===sha(job.request_id)+'.json','JOB_FILE','작업 기록이 손상되었습니다. 기존 파일을 보존합니다.');
      // Only an explicitly paused, never-started queue can survive a restart.
      // It still requires an explicit unpause. Never replay an interrupted inference.
      if(job.status==='running'||(job.status==='queued'&&(job.parallel_test||!(this.settings.paused&&job.attempts===0&&job.started_at==null)))){job.status='error';job.error_code='INTERRUPTED';job.message='서버가 종료됐던 작업입니다. 자동으로 다시 보내지 않았습니다.';await this.save(job);}
      this.jobs.set(job.request_id,job);
    }
    return this;
  }
  save(job){const file=path.join(this.dir,'jobs',sha(job.request_id)+'.json'),snapshot=structuredClone(job),saved=(this.writes||Promise.resolve()).then(()=>writeJSON(file,snapshot));this.writes=saved.catch(()=>{});return saved;}
  queueState(job){
    if(job.status!=='queued')return {};
    const wait_reason=this.active.has(job.request_id)?'preparing':this.settings.paused?'paused':this.running?'waiting_turn':'queued';
    const wait_message=({preparing:'모델·인증을 확인하고 있습니다. 아직 AI 요청을 보내지 않았습니다.',paused:'요청이 일시정지되어 있습니다. 요청 재개를 누르면 대기 작업을 순서대로 실행합니다.',waiting_turn:'앞 작업이 끝나기를 기다리고 있습니다.',queued:'작업 실행 순서를 준비하고 있습니다.'})[wait_reason];
    return {wait_reason,wait_message,...(wait_reason==='waiting_turn'&&this.running?{waiting_for:this.active.keys().next().value}:{})};
  }
  canRetry(job){
    return job.status==='error'&&!job.parallel_test&&!!job.owner&&job.owner===this.account&&
      !job.partial_text&&!['CANCELLED','INTERRUPTED','CONNECTION_UNCERTAIN'].includes(job.error_code)&&
      !this.jobs.has(sha('retry:'+job.request_id));
  }
  publicJob(job){
    const {body,fingerprint,usage_epoch,owner,...publicFields}=job;
    return {...publicFields,...this.queueState(job),...(this.canRetry(job)?{can_retry:true}:{})};
  }
  retry(id){
    const job=this.jobs.get(id);
    check(job&&this.canRetry(job),'RETRY_UNAVAILABLE','이 작업은 다시 실행할 수 없습니다. 최근 작업을 확인하세요.',409);
    const {model,input,instructions,reasoning}=job.body;
    // One child per failure, including concurrent clicks in different tabs.
    return this.add({request_id:sha('retry:'+id),model,input,instructions,effort:reasoning?.effort,client:job.client},job.owner);
  }
  usageJobs(){return [...this.jobs.values()].filter(job=>!this.usageState.epoch||job.usage_epoch===this.usageState.epoch);}
  async resetUsage(){
    check(!this.closed&&!this.running&&!this.resettingUsage,'BUSY','실행 중인 작업을 완료하거나 종료한 뒤 사용량을 초기화하세요.',409);
    this.resettingUsage=true;
    try{const next={epoch:random(),reset_at:this.now()};await writeJSON(path.join(this.dir,'usage-reset.json'),next);this.usageState=next;return {reset_at:next.reset_at};}
    finally{this.resettingUsage=false;void this.drain();}
  }
  counts(){const times=this.usageJobs().map(j=>j.started_at).filter(Number.isFinite);return {five_hours:times.filter(t=>t>this.now()-18000000).length,seven_days:times.filter(t=>t>this.now()-604800000).length};}
  tokenUsage(){
    let input_tokens=0,output_tokens=0,recorded_jobs=0,unreported_calls=0;
    for(const job of this.usageJobs()){
      const input=job.usage?.input_tokens,output=job.usage?.output_tokens;
      if(!Number.isSafeInteger(input)||input<0||!Number.isSafeInteger(output)||output<0){if(Number.isFinite(job.started_at))unreported_calls++;continue;}
      input_tokens+=input;output_tokens+=output;recorded_jobs++;
    }
    return {input_tokens,output_tokens,total_tokens:input_tokens+output_tokens,recorded_jobs,unreported_calls};
  }
  windowUsage(start_at,end_at){
    const out={start_at,end_at,calls:0,completed_jobs:0,recorded_jobs:0,unreported_completed:0,unplaced_completed:0,input_tokens:0,output_tokens:0,total_tokens:0};
    const includes=value=>Number.isFinite(value)&&value>=start_at&&value<end_at;
    for(const job of this.usageJobs()){
      if(includes(job.started_at))out.calls++;
      if(job.status!=='completed')continue;
      if(!Number.isFinite(job.finished_at)){out.unplaced_completed++;continue;}
      if(!includes(job.finished_at))continue;
      out.completed_jobs++;
      const input=job.usage?.input_tokens,output=job.usage?.output_tokens;
      if(!Number.isSafeInteger(input)||input<0||!Number.isSafeInteger(output)||output<0){out.unreported_completed++;continue;}
      out.recorded_jobs++;out.input_tokens+=input;out.output_tokens+=output;
    }
    out.total_tokens=out.input_tokens+out.output_tokens;return out;
  }
  usageWindows({week_start_at,week_end_at}={}){
    const now=this.now(),start=new Date(now);start.setHours(0,0,0,0);start.setDate(start.getDate()-(start.getDay()-this.settings.week_start+7)%7);
    const end=new Date(start);end.setDate(end.getDate()+7);
    return {five_hours:this.windowUsage(now-18000000,now+1),week:this.windowUsage(week_start_at??start.getTime(),week_end_at??end.getTime())};
  }
  status(range){
    // Keep executing jobs visible even when more than 20 newer jobs are queued.
    const recent=[...this.jobs.values()].sort((a,b)=>Number(this.active.has(b.request_id))-Number(this.active.has(a.request_id))||b.created_at-a.created_at).slice(0,20);
    return {version,platform:bridgePlatform(),usage_reset_at:this.usageState.reset_at,usage_resetting:this.resettingUsage===true,connected:!!this.auth.tokens,running:this.running,settings:{...this.settings,max_concurrent:this.limit},parallel_verified:this.verified,parallel_testing:!!this.trial,calls:this.counts(),tokens:this.tokenUsage(),usage_windows:this.usageWindows(range),recent:recent.map(j=>({request_id:j.request_id,status:j.status,created_at:j.created_at,preparing_at:j.preparing_at,sent_at:j.sent_at,started_at:j.started_at||null,finished_at:j.finished_at||null,error_code:j.error_code||'',...this.queueState(j),model:j.body?.model||'',effort:j.body?.reasoning?.effort||'',usage:j.usage||null,client:j.client||null}))};}
  settingsChange(value,proof){
    const write=this.settingsWrites.then(()=>this.writeSettings(value,proof));
    this.settingsWrites=write.catch(()=>{});
    return write;
  }
  async writeSettings(value,proof=this.parallelFor){
    check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>Object.hasOwn(DEFAULT_SETTINGS,k)),'SETTINGS','설정 항목을 확인해 주세요.');
    const next={...this.settings,...value};
    if(!Object.hasOwn(value,'max_concurrent')&&(!proof||proof!==this.account))next.max_concurrent=1;
    check([1,2].includes(next.max_concurrent),'SETTINGS','동시 실행은 1개 또는 2개만 선택하세요.');
    check(next.max_concurrent!==2||(proof&&proof===this.account),'PARALLEL_UNVERIFIED','이 계정에서 먼저 병렬 실행 테스트를 완료하세요.',409);
    check(typeof next.paused==='boolean','SETTINGS','일시정지 값은 true/false여야 합니다.');
    for(const [key,minimum,maximum] of [['max_chars',1000,1000000],['max_calls_5h',1,200],['max_calls_7d',1,2000]])check(Number.isInteger(next[key])&&next[key]>=minimum&&next[key]<=maximum,'SETTINGS','설정 범위를 확인해 주세요: '+key);
    check(Number.isInteger(next.week_start)&&next.week_start>=0&&next.week_start<=6,'SETTINGS','주 시작 요일을 확인해 주세요.');
    await writeJSON(path.join(this.dir,'settings.json'),{...next,parallel_for:proof});
    this.settings=next;this.parallelFor=proof;
    if(!next.paused&&Object.keys(value).some(key=>key!=='week_start'))this.drain();
    return next;
  }
  async add(value,retryOwner){
    const create=async()=>{
      const payload=normalizePayload(value),fingerprint=sha(JSON.stringify(payload.body));
      const old=this.jobs.get(payload.request_id);
      if(old){check(old.fingerprint===fingerprint,'REQUEST_CHANGED','같은 request_id로 내용이 바뀌었습니다. 기존 결과를 먼저 확인하세요.',409);return this.publicJob(old);}
      check(payload.chars<=this.settings.max_chars,'LOCAL_SIZE','설정한 요청 크기를 넘었습니다.',413);
      const job={...payload,fingerprint,owner:retryOwner,status:'queued',created_at:this.now(),attempts:0};
      await this.save(job);this.jobs.set(job.request_id,job);void this.drain();return this.publicJob(job);
    };
    const promise=this.changes.then(create);this.changes=promise.catch(()=>{});return promise;
  }
  get(id){const job=this.jobs.get(id);check(job,'NOT_FOUND','해당 요청을 찾지 못했습니다. 이전 POST의 성공 여부가 불확실하면 자동 재전송하지 마세요.',404);return this.publicJob(job);}
  async resume(id){
    const job=this.jobs.get(id);check(job&&job.status==='blocked_budget'&&job.attempts===0,'RESUME','실제 AI 호출 전 로컬 한도에 걸린 작업만 재개할 수 있습니다.',409);
    job.status='queued';delete job.message;await this.save(job);void this.drain();return this.publicJob(job);
  }
  async cancel(id){
    const job=this.jobs.get(id);check(job,'NOT_FOUND','해당 요청을 찾지 못했습니다.',404);
    const active=this.active.get(id);
    if(job.error_code==='CANCELLED'){await (active?active.done:this.writes);return this.publicJob(job);}
    check(['queued','running','blocked_budget'].includes(job.status),'CANCEL_UNAVAILABLE','이미 끝난 작업은 강제 종료할 수 없습니다.',409);
    const reason=new BridgeError('CANCELLED','사용자가 작업을 강제 종료했습니다. 이미 사용된 사용량은 반환되지 않을 수 있으며 자동 재요청하지 않습니다.',409);
    if(active&&job.status!=='blocked_budget'){active.controller.abort(reason);await active.done;}
    else{job.status='error';job.error_code=reason.code;job.message=reason.message;job.finished_at=this.now();await this.save(job);}
    return this.publicJob(job);
  }
  nextJob(){
    // Preserve FIFO inside each priority. Every minute waiting promotes a job one level.
    const now=this.now();
    let next,best=Infinity;
    for(const job of this.jobs.values()){
      if(job.status!=='queued'||this.active.has(job.request_id))continue;
      const kind=job.client?.task_kind;
      const priority=kind==='select'?1:['extract','rescue'].includes(kind)?2:0;
      const rank=Math.max(0,priority-Math.floor(Math.max(0,now-job.created_at)/60000));
      if(rank<best||(rank===best&&job.created_at<next.created_at)){next=job;best=rank;}
    }
    return next;
  }
  remainingCalls(count=this.counts()){
    return Math.min(this.settings.max_calls_5h-count.five_hours,this.settings.max_calls_7d-count.seven_days);
  }
  async testParallel(input){
    const {model,confirm}=input||{};
    check(confirm===true,'CONFIRM','구독 요청 두 건을 보내는 테스트에 동의해 주세요.');
    check(this.account,'LOGIN_REQUIRED','ChatGPT 계정을 먼저 연결하세요.',401);
    check(!this.closed&&!this.settings.paused&&!this.running&&!this.resettingUsage&&
      ![...this.jobs.values()].some(job=>job.status==='queued'),'BUSY','요청을 재개하고 대기·실행 중인 작업이 끝난 뒤 테스트하세요.',409);
    check(this.remainingCalls()>=2,'LOCAL_BUDGET','테스트에는 로컬 호출 한도가 두 건 이상 남아 있어야 합니다.',409);
    const account=this.account;
    const jobs=['A','B'].map(label=>{
      const payload=normalizePayload({request_id:random(),model,input:'Reply with only '+label+'.',client:{name:'GPT 브리지',task_name:'병렬 실행 테스트 '+label}});
      return {...payload,fingerprint:sha(JSON.stringify(payload.body)),parallel_test:true,status:'queued',created_at:this.now(),attempts:0};
    });
    // Reserve both slots exclusively. Normal submissions stay queued during the trial.
    const trial=this.trial={inFlight:0,overlap:false};
    try{
      await this.settingsChange({max_concurrent:1},null);
      check(!this.closed&&this.account===account&&!this.settings.paused&&this.remainingCalls()>=2,'BUSY','계정과 호출 한도를 다시 확인하세요.',409);
      await Promise.all(jobs.map(job=>{
        this.jobs.set(job.request_id,job);
        return this.start(job,false);
      }));
      check(jobs.every(job=>job.status==='completed')&&account===this.account&&!this.closed&&!this.settings.paused,
        'PARALLEL_UNCONFIRMED','동시 실행을 확인하지 못해 1개로 유지합니다. 최근 작업에서 결과를 확인하세요.',409);
      check(trial.overlap,'PARALLEL_UNCONFIRMED','두 요청의 실행 시간이 겹치지 않아 1개로 유지합니다.',409);
      await this.settingsChange({},account);
      return {verified:true};
    }finally{
      this.trial=null;
      this.drain();
    }
  }
  drain(){
    while(!this.trial&&!this.closed&&!this.settings.paused&&!this.resettingUsage&&this.active.size<this.limit){
      const job=this.nextJob();
      if(!job)return;
      const counts=this.counts(),remaining=this.remainingCalls(counts);
      // A preparing job reserves a call until it starts (counts) or is cancelled.
      const reserved=[...this.active.keys()].filter(id=>this.jobs.get(id).status==='queued').length;
      if(remaining>0&&remaining<=reserved)return;
      this.start(job,remaining<=0?counts:null);
    }
  }
  start(job,blocked){
    const controller=new AbortController(),id=job.request_id;
    const active={controller};
    this.active.set(id,active);
    active.done=this.execute(job,controller,blocked).catch(error=>{
      this.settings.paused=true;
      console.error('브리지 작업 저장 실패',error.code||error.name);
    }).finally(()=>{
      this.active.delete(id);
      this.drain();
    });
    return active.done;
  }
  async execute(job,controller,blocked){
    const signal=controller.signal;
    const trial=job.parallel_test?this.trial:null;
    let timeout,sent=false;
    try{
      if(blocked){
        const limits=[];
        if(blocked.five_hours>=this.settings.max_calls_5h)limits.push(`최근 5시간 ${blocked.five_hours}/${this.settings.max_calls_5h}회`);
        if(blocked.seven_days>=this.settings.max_calls_7d)limits.push(`최근 7일 ${blocked.seven_days}/${this.settings.max_calls_7d}회`);
        job.status='blocked_budget';
        job.message=`요청 당시 브리지 보호 한도에 도달했습니다(${limits.join(', ')}). 공식 구독 잔여량과는 별개입니다.`;
        return;
      }
      job.preparing_at=this.now();
      job.owner??=this.account;
      check(job.owner===this.account,'ACCOUNT_CHANGED','원래 계정에서만 다시 시도할 수 있습니다.',409);
      if(trial)timeout=setTimeout(()=>controller.abort(),60000);
      const models=await abortable(this.auth.models({signal}),signal),selected=models.find(m=>m.slug===job.body.model);check(selected,'MODEL_UNAVAILABLE','이 계정의 구독 모델 목록에서 모델을 선택하세요.');
      const effort=job.body.reasoning?.effort;if(effort&&selected.efforts?.length)check(selected.efforts.includes(effort),'MODEL_EFFORT','선택한 모델이 지원하는 추론 강도를 골라 주세요.');
      const token=await abortable(this.auth.access(),signal);
      signal.throwIfAborted();
      check(job.owner===this.account,'ACCOUNT_CHANGED','연결 계정이 변경되어 전송하지 않았습니다.',409);
      if(this.settings.paused){
        check(!trial,'TEST_PAUSED','요청 일시정지로 테스트를 중단했습니다.',409);
        return;
      }
      job.status='running';job.started_at=this.now();job.attempts=1;job.usage_epoch=this.usageState.epoch;
      await this.save(job);signal.throwIfAborted();
      if(this.settings.paused||job.owner!==this.account){
        job.status='queued';job.attempts=0;delete job.started_at;delete job.usage_epoch;
        check(job.owner===this.account,'ACCOUNT_CHANGED','연결 계정이 변경되어 전송하지 않았습니다.',409);
        check(!trial,'TEST_PAUSED','요청 일시정지로 테스트를 중단했습니다.',409);
        return;
      }
      if(!trial)timeout=setTimeout(()=>controller.abort(),900000);
      job.sent_at=this.now();
      if(trial){sent=true;if(++trial.inFlight===2)trial.overlap=true;}
      const response=await abortable(this.auth.fetch(API+'/responses',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(job.body),signal}),signal);
      if(!response.ok){let data={};try{data=await abortable(response.json(),signal);}catch{}throw new BridgeError(String(data.error?.code||'HTTP_'+response.status).replace(/[^A-Za-z0-9_.-]/g,'').slice(0,100),'AI 요청이 거절됐습니다 ('+response.status+'). 자동 재요청하지 않았습니다.',response.status);}
      const result=await readCompleted(response.body,signal);signal.throwIfAborted();job.status='completed';job.text=result.text;job.usage=result.usage;job.finished_at=this.now();
    }catch(error){
      if(signal.aborted&&signal.reason?.code==='CANCELLED')error=signal.reason;
      job.status='error';job.error_code=error instanceof BridgeError?error.code:'CONNECTION_UNCERTAIN';
      job.message=error instanceof BridgeError?error.message:'연결 결과가 불확실합니다. 자동 재요청하지 않았습니다.';
      if(error.partial_text)job.partial_text=error.partial_text;
      job.finished_at=this.now();
      if(/^(?:concurrent_requests?_limit_exceeded|too_many_concurrent_requests|concurrency_limit_exceeded|parallel_requests?_limit_exceeded)$/i.test(job.error_code)){
        this.parallelFor=null;this.settings.max_concurrent=1;
        job.message='동시 실행이 거절되어 다음 요청부터 1개씩 실행합니다. 이 작업은 다시 보내지 않았습니다.';
        await this.settingsChange({max_concurrent:1},null);
      }
      else if(error.status===429||/usage_limit|usage_unavailable|429|PLAN_PERMISSION|LOGIN_REQUIRED|invalid_grant/.test(job.error_code)){
        this.settings.paused=true;
        await this.settingsChange({paused:true});
      }
    }finally{
      if(job.status==='queued')delete job.preparing_at;
      if(sent)trial.inFlight--;
      clearTimeout(timeout);
      await this.save(job);
    }
  }
  close(){
    this.closed=true;
    for(const {controller} of this.active.values())controller.abort();
  }
}
