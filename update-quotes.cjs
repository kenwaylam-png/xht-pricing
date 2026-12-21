"use strict";
// 同一套报价解析、单位和合约校验规则，独立运行于 GitHub Actions。
const modules={"./price-board": function(module,require){
// 业务换月以北京时间为准，1–15 日取本月，16 日起取次月。
function period(ms = Date.now()) {
  const local = new Date(ms + 8 * 3600000);
  const next = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + (local.getUTCDate() > 15 ? 1 : 0), 1));
  const month = next.toISOString().slice(2, 7).replace("-", "");
  return { day: local.toISOString().slice(0, 10), month };
}
// 钯只取不早于业务月份的首个双月合约。
function palladiumMonth(month) {
  if (!/^\d{2}(0[1-9]|1[0-2])$/.test(month)) throw Error("合约月份无效。");
  const m = Number(month.slice(2));
  return month.slice(0,2) + String(m + m % 2).padStart(2,"0");
}
function instruments(month) {
  const pd = palladiumMonth(month);
  return [
    {key:"auPrice", name:"黄金9999", code:"Au99.99", unit:"元/克"},
    {key:"agPrice", name:"沪银 " + month, code:"AG" + month, unit:"元/千克"},
    {key:"pdPrice", name:"钯 " + pd, code:"PD" + pd, unit:"元/克"},
    {key:"cuPrice", name:"沪铜 " + month, code:"CU" + month, unit:"元/吨"}
  ];
}
// 用字符串移动小数点，避免千克和克来回切换时产生浮点误差。
function convertSilver(text, toKg) {
  if (!text) return "";
  const parts = String(text).split(".");
  if (!/^([0-9]+|[0-9]*\.[0-9]+)$/.test(text) || (parts[1]||"").length > (toKg ? 6 : 3))
    throw Error(toKg ? "每克银价最多六位小数" : "每千克银价最多三位小数");
  const whole=parts[0]||"0", fraction=parts[1]||"";
  const a=toKg ? whole+fraction.padEnd(3,"0").slice(0,3) : whole.slice(0,-3)||"0";
  const b=toKg ? fraction.slice(3) : whole.slice(-3).padStart(3,"0")+fraction;
  return (a.replace(/^0+(?=\d)/,"")+"."+b.replace(/0+$/,"")).replace(/\.$/,"");
}
module.exports = { period, instruments, convertSilver, palladiumMonth };

},
"./public-quotes": function(module,require){
// 金属报价采集器。小程序和本地核对脚本共用同一份匹配、单位与日期规则。
const {period,instruments} = require("./price-board");
const sources = [
  {id:"sge",name:"上金所",label:"上金所 · 延时价",url:"https://www.sge.com.cn/sjzx/yshqbg",keys:["auPrice"]},
  {id:"shfe",name:"上期所",label:"上期所 · 延时价",url:"https://www.shfe.com.cn/data/tradedata/future/delaymarket/delaymarket_all.dat",keys:["agPrice","cuPrice"]},
  {id:"sina",name:"新浪财经",label:"新浪财经 · 5分钟收盘价",keys:["agPrice","pdPrice","cuPrice"]}
];
// 路径只从本地的换月规则生成，报价结果不能指定下载地址。
function requests(now=Date.now(), wanted=sources) {
  const rows=instruments(period(now).month);
  return wanted.flatMap(s=>s.id!=="sina"?[s]:rows.filter(r=>s.keys.includes(r.key)).map(row=>({
    ...s,keys:[row.key],row,
    url:"https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20"+row.code.toLowerCase()+
        "=/InnerFuturesNewService.getFewMinLine?symbol="+row.code+"&type=5"
  })));
}
const ids = {cuPrice:"cu",agPrice:"ag"};
const pad = n => String(n).padStart(2,"0");
function chinaTime(ms) { return new Date(ms+28800000).toISOString().slice(0,19).replace("T"," "); }
function stamp(value){
  const ms=Date.parse(value.replace(" ","T")+"+08:00");
  if(!Number.isFinite(ms)||!chinaTime(ms).startsWith(value))throw Error("报价时间无效");
  return ms;
}
function positive(value) {
  const s=String(value).trim();
  if(!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,6})?$/.test(s))throw Error("未公布有效价格");
  const price=s.replace(/,/g,"");
  if (!(+price>0 && +price<=1e8)) throw Error("未公布有效价格");
  return price;
}
function table(html, columns, matches) {
  const found=[];
  for (const t of html.replace(/<!--[\s\S]*?-->/g,"").match(/<table\b[^>]*>[\s\S]*?<\/table>/gi)||[]) {
    let header;
    for (const tr of t.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)||[]) {
      const cells=(tr.match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi)||[]).map(value=>value.replace(/<[^>]+>/g,"").replace(/&nbsp;/g," ").trim());
      if(columns.every(k=>cells.includes(k))){header=cells;continue;}
      if(!header||cells.length!==header.length)continue;
      const row=Object.create(null);
      header.forEach((key,i)=>row[key]=cells[i]);
      if(matches(row))found.push(row);
    }
  }
  if(found.length!==1)throw Error("未找到唯一匹配品种");
  return found[0];
}
function parse(source,body,now=Date.now()){
  const {day,month}=period(now);
  const quotes={},missing={};
  const text=String(body);
  if(text.length>1500000)throw Error("响应过大");
  function put(key,code,unit,price,time,at){
    if(at>now+60000 || time.slice(0,10)>day)throw Error("报价时间异常");
    quotes[key]={key,code,unit,price:positive(price),time,at,fetched:now,name:source.label,provider:source.id};
  }
  if(source.id==="sge"){
    const m=text.match(/上海黄金交易所(\d{4})年(\d{1,2})月(\d{1,2})日延时行情/);
    if(!m)throw Error("未找到金价日期");
    const d=m[1]+"-"+pad(m[2])+"-"+pad(m[3]);
    stamp(d+" 00:00:00");
    const row=table(text,["合约","最新价","最高价","最低价"],r=>r["合约"]==="Au99.99");
    const price=positive(row["最新价"]);
    if(+price<+positive(row["最低价"])||+price>+positive(row["最高价"]))throw Error("金价与日内范围不符");
    put("auPrice","Au99.99","元/克",price,d,null);
  }else if(source.id==="sina"){
    // 仅解析与本次合约名称相符的 JSON 数组，绝不执行网页脚本。
    const row=source.row;
    const header="var "+row.code.toLowerCase()+"=(";
    const clean=text.replace(/^\s*\/\*[\s\S]*?\*\//,"").trim();
    if(!clean.startsWith(header)||!clean.endsWith(");"))throw Error("行情合约不一致");
    const bars=JSON.parse(clean.slice(header.length,-2));
    if(!Array.isArray(bars))throw Error("行情格式无效");
    for(let i=bars.length-1;i>=0;i--){
      const bar=bars[i];
      if(!bar||!/^\d{4}-\d\d-\d\d \d\d:\d[05]:00$/.test(bar.d))throw Error("行情时间无效");
      const at=stamp(bar.d);
      if(at>now)continue; // 当前五分钟尚未结束。
      const close=positive(bar.c);
      if(+close<+positive(bar.l)||+close>+positive(bar.h))throw Error("行情价格超出区间");
      put(row.key,row.code,row.unit,String(+close),bar.d,at);
      break;
    }
    if(!quotes[row.key])throw Error("尚无已完成行情");
  }else if(source.id==="shfe"){
    const groups=JSON.parse(text).delaymarket;
    if(!Array.isArray(groups))throw Error("上期所行情结构异常");
    const markets=[].concat(...groups);
    for(const key of source.keys){
      const sym=ids[key], code=sym+month;
      const hits=markets.filter(t=>t&&String(t.contractname).toLowerCase()===code&&String(t.instrumentid).toLowerCase()===sym);
      if(hits.length!==1){missing[key]="未匹配到 "+code.toUpperCase();continue;}
      const row=hits[0];
      try{
        if(!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.updatetime))throw Error("报价时间无效");
        const price=positive(row.lastprice);
        if(+price<+positive(row.lowerprice)||+price>+positive(row.highprice))throw Error("超出日内范围");
        put(key,code.toUpperCase(),key==="agPrice"?"元/千克":"元/吨",price,row.updatetime,stamp(row.updatetime));
      }catch(_){missing[key]="合约暂无有效报价";}
    }
  }
  return {quotes,missing};
}
async function collect(download,now=Date.now(),wanted=sources){
  const results=await Promise.all(requests(now,wanted).map(async source=>{
    try {
      const body=await download(source.url,source.id);
      return parse(source,body,now);
    } catch(e){
      const message=String(e.errMsg||e.message||"");
      const reason=/domain list|合法域名|url not in/i.test(message)?"微信域名未配置":"暂未取得报价";
      return {error:source.name+" · "+reason,keys:source.keys};
    }
  }));
  const data={quotes:{},missing:{},failures:[]};
  const failed = {};
  for(const result of results) {
    if(result.error) {
      for(const key of result.keys)failed[key]=result.error;
      continue;
    }
    Object.assign(data.missing,result.missing);
    for(const [key,q] of Object.entries(result.quotes)) {
      // 铜、银比较交易所延时价与已收盘的五分钟行情，同时间优先交易所。
      if(!data.quotes[key] || q.time>data.quotes[key].time)data.quotes[key]=q;
    }
  }
  for(const key of Object.keys(data.quotes))delete data.missing[key];
  for(const [key,reason] of Object.entries(failed)) {
    if(data.quotes[key])continue;
    data.missing[key]=reason;
    if(!data.failures.includes(reason))data.failures.push(reason);
  }
  return data;
}
module.exports={sources,requests,parse,collect,chinaTime};

},
"./collector": function(module,require){
"use strict";

const https = require("https");
const {period, instruments} = require("./price-board");
const {collect, sources, chinaTime} = require("./public-quotes");

const week = 7 * 86400000;


// 仅从 public-quotes 预设的公开 HTTPS 地址采集，不转发客户端参数。
function downloadPage(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {headers:{"Accept-Encoding":"identity"}}, response=>{
      response.on("error",reject);
      if (response.statusCode !== 200) {
        response.destroy();
        reject(Error("行情来源暂时不可达"));
        return;
      }
      response.setEncoding("utf8");
      let text = "";
      response.on("data",part=>{
        text += part;
        if (text.length>1500000) request.destroy(Error("行情响应过大"));
      });
      response.on("end",()=>resolve(text));
    });
    const deadline = setTimeout(()=>request.destroy(Error("行情请求超时")), 7000);
    request.on("close",()=>clearTimeout(deadline));
    request.on("error",reject);
  });
}

function validQuote(row, value, now) {
  if (!value) return;
  const source = sources.find(s=>s.id===value.provider && s.keys.includes(row.key));
  if (!source || source.id!==value.provider || value.key!==row.key ||
      value.code!==row.code || value.unit!==row.unit ||
      typeof value.price!=="string" || !/^\d+(?:\.\d{1,6})?$/.test(value.price) ||
      !(+value.price>0 && +value.price<=1e8)) return;
  const {fetched, time, at, price} = value;
  if (!Number.isSafeInteger(fetched) || fetched>now+60000 || fetched<now-week ||
      typeof time!=="string") return;
  const day = period(now).day, quotedDay = time.slice(0,10);
  if (quotedDay>day || quotedDay<period(now-week).day || quotedDay>period(fetched).day) return;
  if (source.id==="sge") {
    const date = Date.parse(time+"T00:00:00+08:00");
    if (at!==null || !Number.isFinite(date) || period(date).day!==time) return;
  } else {
    if (!Number.isSafeInteger(at) || at<now-week || at>fetched+60000 || at>now+60000 ||
        !/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(time) ||
        !chinaTime(at).startsWith(time)) return;
  }
  const stale = !!value.stale || !!value.cached || quotedDay!==day;
  return {key:row.key,code:row.code,unit:row.unit,price,time,at,fetched,
    provider:source.id,name:source.label,stale};
}

// 读取时再次按北京时间确认日期与合约，不把上次采集时间改写成读取时间。
function current(snapshot, now = Date.now()) {
  const {day, month} = period(now);
  const quotes = {}, missing = {};
  const input = snapshot || {};
  const fetched = Number.isSafeInteger(input.fetched) && input.fetched>0 &&
    input.fetched<=now+60000 ? input.fetched : 0;
  const failures = Array.isArray(input.failures) ? input.failures.filter(v=>typeof v==="string").slice(0,3) : [];
  for (const row of instruments(month)) {
    const q = validQuote(row, input.quotes && input.quotes[row.key], now);
    if (q && q.fetched<=fetched) quotes[row.key]=q;
    if (!quotes[row.key] || q.stale) {
      const reason = input.day===day && input.missing && input.missing[row.key];
      missing[row.key] = typeof reason==="string" ? reason :
        "暂无本日有效行情";
    }
  }
  return {day,month,fetched,quotes,missing,failures};
}

async function refresh(previous, now = Date.now(), download = downloadPage) {
  const result = await collect(download, now);
  const next = current({...period(now), fetched:now, ...result}, now);
  const prior = current(previous, now);
  for (const [key, last] of Object.entries(prior.quotes)) {
    const incoming = next.quotes[key];
    if (incoming && incoming.time>=last.time) continue;
    if (incoming) next.missing[key]="来源报价时间早于上次";
    next.quotes[key]={...last,stale:true};
  }
  return next;
}

module.exports = {refresh, current};

}};
const loaded=new Map();
function local(name){
  if(name==="https") return require("node:https");
  if (!Object.hasOwn(modules,name)) throw Error("Unknown module");
  if(!loaded.has(name)){
    const m={exports:{}};
    modules[name](m,local);
    loaded.set(name,m.exports);
  }
  return loaded.get(name);
}
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {refresh,current} = local("./collector");
const {chinaTime,parse,requests} = local("./public-quotes");
const {execFile} = require("node:child_process");
const curl = require("node:util").promisify(execFile);

// 托管运行器可能跨境取数。只允许内置的公开地址，给网络延迟留出余量。
async function downloadPublic(url, id) {
  const source = requests().find(item => item.id === id && item.url === url);
  if (!source) throw Error("无此行情来源");
  for (let attempt=1; attempt<=3; attempt++) {
    try {
      const {stdout} = await curl("curl",[
        "--disable","--proto","=https","--silent","--show-error","--fail",
        "--compressed","--ipv4","--connect-timeout","12","--max-time",id==="shfe"?"13":"25",
        "--max-filesize","1500000",url
      ],{maxBuffer:1500000,timeout:33000});
      parse(source,stdout);
      console.log(source.name+" 已取得可解析行情");
      return stdout;
    } catch (e) {
      console.warn(source.name+" 第 "+attempt+" 次请求失败", e.code ? "curl "+e.code+" "+String(e.stderr||"").slice(0,160) : e.message);
      if (attempt===3 || (id==="shfe" && attempt===2)) throw e;
      await new Promise(resolve=>setTimeout(resolve,attempt*2000));
    }
  }
}

async function update(file, now = Date.now(), download) {
  let prior;
  try { prior = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch(err) { if (err.code !== "ENOENT") throw err; }
  const next = await refresh(prior, now, download);
  const state = current(next, now);
  const count = Object.values(state.quotes).filter(q=>!q.stale).length;
  state.checked = chinaTime(state.fetched);
  state.schedule = "北京时间每日 09:15–16:45，每半小时计划采集。延时行情仅供参考。";
  state.status = count ? "本日有效报价 " + count + " 项" : "尚未取得本日有效报价";
  if (state.failures.length) state.status += "，" + state.failures.join("，");
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", {mode:0o644});
  fs.renameSync(tmp, file);
  return state;
}
module.exports = { update };
if (require.main === module) {
  update(path.resolve(__dirname, "quotes.json"),Date.now(),downloadPublic).then(state=>{
    console.log(state.checked, state.status);
    for (const row of Object.values(state.quotes)) console.log(row.code, row.time, row.stale?"历史":"本日");
    if (state.failures.length) console.log("::warning::部分来源连接失败，请检查来源访问是否正常");
    if (state.failures.length && !Object.values(state.quotes).some(q=>q.fetched===state.fetched)) process.exitCode = 1;
  }).catch(e=>{console.error(e.message);process.exitCode=1;});
}
