// Only outbound sendMessage. Callers retain the existing chat allowlist.
export class TelegramSender {
  constructor(private readonly token:string){
    if(!/^\d+:[A-Za-z0-9_-]+$/.test(token))throw Error('Invalid Telegram token format');
  }
  async sendMessage(chat:string,text:string,opts:{parse_mode?:string;disable_web_page_preview?:boolean}){
    try{
      const res=await fetch('https://api.telegram.org/bot'+this.token+'/sendMessage',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({chat_id:chat,text,parse_mode:opts.parse_mode,
          link_preview_options:opts.disable_web_page_preview?{is_disabled:true}:undefined})
      });
      if(!res.ok)throw Error();
      const response=await res.json() as {ok?:boolean;result?:{message_id?:number}};
      if(response.ok!==true||!Number.isInteger(response.result?.message_id))throw Error();
    }catch{throw Error('Telegram sendMessage failed');}
  }
}
