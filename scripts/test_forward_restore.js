'use strict';
// Test recovery on a private snapshot, never open a live journal for writing.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {B5Observer,ObservationBudget}=require('../dist/research/b5Observer');
const {B53Coverage}=require('../dist/research/b53Coverage');
const {MarketTape}=require('../dist/research/marketTape');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hunterix-recovery-'));
try{
  fs.mkdirSync(path.join(tmp,'data'),{mode:0o700});
  for(const name of ['b5-observations','b53-observations']){
    const folder=path.join(tmp,'data',name);
    fs.mkdirSync(folder,{mode:0o700});
    for(let d=0;d<3;d++){
      const file=new Date(Date.now()-86400000*d).toISOString().slice(0,10)+'.jsonl';
      const src=path.join(process.argv[2],'data',name,file);
      if(!fs.existsSync(src))continue;
      const st=fs.lstatSync(src);
      if(!st.isFile()||st.nlink!==1||(st.mode&0o077)||st.size>4194304)throw Error('Unsafe observer history');
      fs.writeFileSync(path.join(folder,file),fs.readFileSync(src),{mode:0o600});
    }
  }
  const opts={allowed:()=>true,permit:()=>true,budget:new ObservationBudget(),
    fetch:()=>{throw Error('unexpected RPC')}};
  new B53Coverage(tmp,opts);
  new B5Observer(tmp,opts);
  new MarketTape(tmp,opts.allowed,opts.permit);
  console.log('PASS private journal recovery check');
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
