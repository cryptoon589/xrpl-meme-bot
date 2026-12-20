'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {TelegramSender}=require('../dist/telegram/sender');
const {B5Observer,ObservationBudget}=require('../dist/research/b5Observer');
const {MarketTape,reserves}=require('../dist/research/marketTape');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'forward-test-'));
const issuer='rpYYe5GQWX7hEPkyMGuDnaCvYM74BxtBLL',amm='rPeUGJhb6DrrTSRA8WPnae8fv4x3P6G7HS';
const original=global.fetch;
async function test(){
  let body;
  global.fetch=async(url,o)=>{body=JSON.parse(o.body);return {ok:true,json:async()=>({ok:true,result:{message_id:123}})}};
  const sender=new TelegramSender('123:dummy');
  await sender.sendMessage('11','hi',{parse_mode:'HTML',disable_web_page_preview:true});
  assert.deepEqual(body,{chat_id:'11',text:'hi',parse_mode:'HTML',link_preview_options:{is_disabled:true}});
  for(const response of [{ok:false},{ok:true,json:async()=>({ok:false})},null]){
    global.fetch=async()=>{if(!response)throw Error('synthetic-secret');return response};
    await assert.rejects(sender.sendMessage('11','hello',{}),e=>e.message==='Telegram sendMessage failed');
  }
  const start=Date.UTC(2026,11,20,23,59);
  let at=start,calls=0;
  const options={now:()=>at,allowed:()=>true,fetch:async()=>{
    calls++;return {amount:'2000000000',amount2:{currency:'ABC',issuer,value:'100000'},trading_fee:500};
  }};
  const id='ABC:'+issuer+':2026-12-20';
  const issue={rawCurrency:'ABC',issuer,signalId:id};
  const b=new B5Observer(root,options);
  b.accept('signal',at,{...issue,signalAtMs:at,source:'burst_seen',
    signalQuote:{observedAtMs:at,source:'amm',poolXRP:2000,poolTokens:100000,tradingFeeUnits:500}});
  for(const n of [1,2])b.accept('validated_amm_flow',at+n,{...issue,side:'xrp_inflow',volumeXRP:20,txHash:String(n).repeat(64)});
  at+=30000;await b.tick();
  at+=60000;await b.tick();
  assert.equal(calls,2);
  at+=300000;
  const budget=new ObservationBudget();
  const restored=new B5Observer(root,{...options,budget});
  assert.equal(budget.starts.length,2);
  await restored.tick();assert.equal(calls,2);
  at=start+30000+900000;await restored.tick();assert.equal(calls,3);
  const again=new B5Observer(root,options);await again.tick();assert.equal(calls,3);
  const log=fs.readFileSync(path.join(root,'data/b5-observations/2026-12-21.jsonl'),'utf8');
  assert(log.includes('restart_gap'));
  const tx={validated:true,hash:'A'.repeat(64),tx_json:{TransactionType:'Payment'},
    meta:{TransactionResult:'tesSUCCESS',AffectedNodes:[
      {ModifiedNode:{LedgerEntryType:'AccountRoot',PreviousFields:{Balance:'1000000000'},FinalFields:{Balance:'1100000000',Account:amm,AMMID:'B'.repeat(64)}}},
      {ModifiedNode:{LedgerEntryType:'RippleState',PreviousFields:{Balance:{value:'10000'}},FinalFields:{LowLimit:{issuer:amm},HighLimit:{issuer},Balance:{currency:'ABC',value:'9000'}}}}
    ]}};
  assert.equal(reserves(tx)[0].xrp,1100);
  assert.equal(reserves({...tx,validated:false}).length,0);
  const tape=new MarketTape(root,()=>true,()=>true);
  tape.observe(tx,start);tape.observe(tx,start);
  tape.flush(start+60000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'data/market-tape/2026-12-20.jsonl'))).bars[0].swaps,1);
  delete tx.meta.AffectedNodes[0].ModifiedNode.FinalFields.AMMID;
  assert.equal(reserves(tx).length,0);
  console.log('PASS isolated Telegram transport, restart gap, budgets and independent AMM tape');
}
test().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{global.fetch=original;fs.rmSync(root,{recursive:true,force:true});});
