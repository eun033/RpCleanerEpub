const test = require('node:test');
const assert = require('node:assert/strict');
const {DEFAULT,buildFiles,zip,zipParts,writeZipFile} = require('../main/crack-log-backup.user.js');

const a='https://wrtn.ai/a.png', b='https://wrtn.ai/b.png', c='https://wrtn.ai/c.png';
const raw=[{no:1,replies:[{content:'<test> ![]('+a+') '+b,images:[c]}],alts:[]}];
async function build(options,turns=raw) {
  const calls=[];
  const fetchImage=async url=>{
    calls.push(url);
    return {data:new Blob(['abc'],{type:'image/png'}),extension:'png'};
  };
  const {files}=await buildFiles({}, {title:'방'},turns,{...DEFAULT,formats:['html'],...options},
    1,new Date(),null,null,new AbortController().signal,null,{fetchImage});
  return {calls,files,html:await files[0].data.text()};
}
test('archive stores one original per URL and refers to it by relative path',async()=>{
  const {calls,files,html}=await build({archive:true,archiveImages:true},[...raw,{...raw[0],no:2}]);
  assert.deepEqual(calls,[a,b,c]);
  assert.equal(files.length,4);
  assert.equal(html.match(/src="images\/0001.png"/g).length,2);
  assert.doesNotMatch(html,/srcset|base64/);
  assert.equal((await build({archive:true,archiveImages:false})).calls.length,0);
});
for(const [imageMarkdown,imageUrls,expected] of [
  [true,true,[]],[false,true,[a]],[true,false,[b,c]],[false,false,[a,b,c]]
]){
  test('single HTML image cleanup '+imageMarkdown+' / '+imageUrls,async()=>{
    const {calls,files,html}=await build({imageMarkdown,imageUrls});
    assert.deepEqual(calls,expected);
    assert.equal(files.length,1);
    assert.match(html,/&lt;test&gt;/);
    assert.equal((html.match(/src="data:image\/png;base64,YWJj"/g)||[]).length,expected.length);
    assert.doesNotMatch(html,/https:|src="images\//);
  });
}
test('split volumes keep names and file boundaries',async()=>{
  const entries=Array.from({length:5},(_,i)=>({name:'방/'+i,data:new Blob(['abcd']),store:true}));
  const parts=zipParts(entries,210);
  assert.deepEqual(parts.map(p=>p.length),[2,2,1]);
  assert.deepEqual(parts.flat(),entries);
  for(const part of parts)assert.ok((await zip(part)).size<=210);
});
test('failed or cancelled writes abort without committing',async()=>{
  for(const cancel of [false,true]){
    const controller=new AbortController();
    let aborted=false,closed=false;
    const handle={createWritable:async()=>({
      async write(){if(cancel)controller.abort();else throw new Error('disk full');},
      async abort(){aborted=true;},async close(){closed=true;}
    })};
    await assert.rejects(writeZipFile(handle,[{name:'a',data:'abc'}],controller.signal),cancel?/aborted/i:/disk full/);
    assert.equal(aborted,true);
    assert.equal(closed,false);
  }
});
for(const archive of [true,false]){
  test('image progress counts unique URLs and failures, archive='+archive,async()=>{
    const events=[];
    const opts={...DEFAULT,formats:['html'],archive,imageMarkdown:false,imageUrls:false};
    const context={
      onProgress:event=>events.push(event),
      fetchImage:async url=>url===b?{error:'HTTP 404'}:{data:new Blob(['abc'],{type:'image/png'}),extension:'png'}
    };
    await buildFiles({}, {title:'방'},[...raw,{...raw[0],no:2}],opts,1,new Date(),null,null,undefined,null,context);
    assert.deepEqual(events.map(e=>e.done),[0,1,2,3]);
    assert.ok(events.every(e=>e.total===3));
    assert.equal(events.at(-1).failed,1);
    events.length=0;
    await buildFiles({}, {title:'방'},[],opts,1,new Date(),null,null,undefined,null,context);
    assert.deepEqual(events,[]);
  });
}
