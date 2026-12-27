'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {B9Launch}=require('../dist/research/b9Launch');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'launch-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL',amm='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const token={currency:'ABC',issuer,value:'10000'},root={Account:amm,AMMID:'B'.repeat(64),Balance:'1000000000'};
try{
  fs.mkdirSync(path.join(dir,'data'));
  let t=Date.UTC(2026,11,27),on=true;
  const cfg={allowed:()=>on,permit:c=>c!=='BAN',now:()=>t};
  const b=new B9Launch(dir,cfg);
  const event=(i,tx,nodes)=>({validated:true,hash:String(i).repeat(64),ledger_index:i,tx_json:tx,
    meta:{TransactionIndex:0,TransactionResult:'tesSUCCESS',AffectedNodes:nodes}});
  const launch=event(1,{TransactionType:'AMMCreate',Amount:token,Amount2:root.Balance,TradingFee:500},
    [{CreatedNode:{LedgerEntryType:'AccountRoot',NewFields:root}}]);
  b.observe({...launch,validated:false});
  b.observe({...launch,tx_json:{...launch.tx_json,Amount:{...token,currency:'BAN'}}});
  b.observe(launch);b.observe(launch);
  const swap=event(2,{TransactionType:'Payment'},[
    {ModifiedNode:{LedgerEntryType:'AccountRoot',PreviousFields:{Balance:root.Balance},FinalFields:{...root,Balance:'1100000000'}}},
    {ModifiedNode:{LedgerEntryType:'RippleState',PreviousFields:{Balance:{value:'10000'}},FinalFields:{
      LowLimit:{issuer:amm},HighLimit:{issuer},Balance:{currency:'ABC',value:'9000'}}}}]);
  t+=5000;b.observe(swap);b.observe(swap);
  const withdrawal=event(3,{TransactionType:'AMMWithdraw',Asset:token,Asset2:{currency:'XRP'}},
    [{ModifiedNode:{LedgerEntryType:'AccountRoot',PreviousFields:{Balance:'1100000000'},FinalFields:{...root,Balance:'110000000'}}}]);
  b.observe(withdrawal);b.observe(swap);
  t+=31000;b.observe({...swap,ledger_index:5});
  on=false;b.observe({...launch,hash:'F'.repeat(64)});
  assert.throws(()=>new B9Launch(dir,cfg));
  const f=path.join(dir,'data/b9-launch/2026-12-27.jsonl');
  const rows=fs.readFileSync(f,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r=>r.type),['session','launch','swap','withdraw','gap','pulse']);
  assert.equal(rows[2].xrp,1100);assert.equal(rows[3].xrpDrop,.9);
  assert.equal(fs.statSync(f).mode&0o077,0);
  console.log('PASS B9 validated pool creation, hash deduplication, exact swap, withdrawal, stream interruption and freeze');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
