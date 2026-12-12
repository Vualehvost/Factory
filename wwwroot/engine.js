/* Factory v2. No dependencies. Improved strategy mirrored in ../Engine.cs.
   This is an independent teaching emulator, not the official competition arena. */
(function (root) {
  'use strict';
  const clone = value => JSON.parse(JSON.stringify(value));
  const COLORS = ['red', 'green', 'blue'];
  const SPECS = COLORS.flatMap(color => [false, true].map(handles => ({color, handles})));
  const key = spec => spec.color + ':' + spec.handles;
  function rng(seed) {
    let a = seed >>> 0;
    return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  function config(horizon = 600, capacity = 12) {
    const op = (id, inputs, output, duration, cost, inherit) => ({id, inputs, output, duration, cost, ...(inherit === undefined ? {} : {inherit})});
    return {
      mode: 'practice', horizon, eventTimeoutMs: 2000, idleEvery: 10, capacity,
      storageFee: {sheet: .1, control: .1, body: .2, robot: .5}, offerFee: 1,
      buyerCooldown: 8, priceCeiling: 100, buyers: ['b1', 'b2', 'b3', 'b4'],
      attributes: {color: COLORS, handles: [false, true]},
      machines: [
        {id: 'm-cut', ops: [op('cut', [{kind:'sheet'}], {kind:'body', props:{color:null, handles:false}}, 2, 1)]},
        {id: 'm-handles', ops: [op('add-handles', [{kind:'body', props:{color:null, handles:false}}], {kind:'body', props:{handles:true}}, 2, 2, 0)]},
        {id: 'm-paint', ops: COLORS.map(color => op('paint-' + color, [{kind:'body', props:{color:null}}], {kind:'body', props:{color}}, 3, 2, 0))},
        {id: 'm-assemble', ops: [op('assemble', [{kind:'body', props:{color:'*'}}, {kind:'control'}], {kind:'robot', props:{}}, 3, 3, 0)]}
      ]
    };
  }
  class BuyerModel {
    constructor(id, ceiling) {
      this.id = id; this.ceiling = ceiling;
      this.ranges = Object.fromEntries(SPECS.map(spec => [key(spec), {low:0, high:Math.min(75, ceiling), confirmed:false, refusals:0, last:null, offered:null}]));
    }
    update(spec, outcome, price, reason) {
      if (reason === 'cooldown') return;
      const r = this.ranges[key(spec)]; if (!r) return;
      if (outcome === 'sold' && Number.isFinite(price)) {
        r.last = price; r.confirmed = true; r.refusals = 0;
        r.low = Math.max(r.low, (price - .01) / 1.02); r.high = Math.min(r.high, (price + .01) / .98);
        if (price - .01 > 45.9) for (const other of SPECS) {
          const d = Number(other.color !== spec.color) + Number(other.handles !== spec.handles);
          const v = this.ranges[key(other)];
          if (d === 2) {v.low = 0; v.high = 0; v.confirmed = true;}
          else if (d === 1 && !v.confirmed) {v.low = Math.max(v.low, price * .29); v.high = Math.min(v.high, price * .62);}
        }
      } else if (outcome === 'refused' && reason === 'below_min_price') {
        r.refusals++;
        if (r.offered !== null) {
          r.high = Math.min(r.high, (r.offered + .01) / .98);
          if (r.offered <= 13.0) {r.low = 0; r.high = 0; r.confirmed = true;}
          else if (r.low >= r.high) r.low = Math.max(0, r.high - 3);
        }
      }
    }
    evaluate(spec, ticksLeft) {
      const r = this.ranges[key(spec)];
      if (r.high < 13.0) return {score:0, price:0};
      if (r.confirmed) return {score:(r.low+r.high)/2, price:Math.max(0,Math.floor(r.low*.98*100)/100)};
      const lo = Math.max(r.low, 13), hi = r.high;
      const price = hi > 45 && lo < 42 && r.refusals === 0 ? 42.5 : Math.floor((lo + hi) / 2);
      return {score:(lo + hi) / 2 + (ticksLeft > 50 && r.refusals < 3 ? (hi - lo) * .6 : 0), price:Math.max(13, Math.min(this.ceiling, price))};
    }
    potential(spec) {
      const r = this.ranges[key(spec)];
      if (r.high < 13.5) return 0;
      return r.confirmed ? (r.low+r.high)/2 : (Math.max(r.low, 13) + r.high) / 2;
    }
  }
  class LocalBot {
    constructor(cfg) {
      this.cfg = cfg; this.buyers = cfg.buyers.map(id => new BuyerModel(id, cfg.priceCeiling));
      this.arrivals = new Map(); this.pendingSpecs = new Map(); this.pendingOffers = new Map();
      this.pendingOfferSpecs = new Map();
      this.responses = new Map(); this.lastSeq = -1; this.lastCommands = [];
    }
    decide(req) {
      if(this.responses.has(req.seq))return this.responses.get(req.seq);
      if(req.seq<this.lastSeq)return {commands:[]};
      for(const report of req.report||[])if(!report.ok){
        const c=this.lastCommands[report.cmd];
        if(c?.cmd==='start')this.pendingSpecs.delete(c.machineId);
        if(c?.cmd==='offer')this.pendingOffers.delete(c.itemId);
      }
      const present=new Set(req.state.storage.items.map(i=>i.id));
      for(const id of this.pendingOffers.keys())if(!present.has(id))this.pendingOffers.delete(id);
      if(req.event.type==='sale_result'){
        const id=req.event.itemId??req.event.item?.id;
        if(id!=null)this.pendingOffers.delete(id);
        else for(const [itemId,buyerId] of this.pendingOffers)if(buyerId===req.event.buyerId)this.pendingOffers.delete(itemId);
      }
      const commands = [], t = req.t, left = Math.max(0, this.cfg.horizon - t), event = req.event;
      const duration = (machine,fallback) => this.cfg.machines.find(m=>m.id===machine)?.ops[0]?.duration??fallback;
      const assembleTicks=duration('m-assemble',3),paintTicks=duration('m-paint',3),cutTicks=duration('m-cut',2),handleTicks=duration('m-handles',2),rawTicks=paintTicks+assembleTicks,fullTicks=cutTicks+rawTicks;
      let items = req.state.storage.items.filter(i=>!this.pendingOffers.has(i.id)), free = req.state.storage.free;
      for (const i of items) if (!this.arrivals.has(i.id)) this.arrivals.set(i.id, t);
      const busyM = new Set(req.state.machines.filter(m => m.busyUntil != null).map(m => m.id));
      const busyB = new Set(req.state.buyers.filter(b => b.cooldownUntil != null).map(b => b.id));
      for(const id of this.pendingOffers.values())busyB.add(id);
      if (event.type === 'sale_result') {
        const item=event.item??req.state.storage.items.find(i=>i.id===event.itemId);
        const pending=this.pendingOfferSpecs.get(event.itemId);
        const fallback=pending?.buyerId===event.buyerId?pending:[...this.pendingOfferSpecs.values()].find(p=>p.buyerId===event.buyerId);
        const spec=item?.props??fallback?.spec;
        if(spec)this.buyers.find(b=>b.id===event.buyerId)?.update(spec,event.outcome,event.price,event.reason);
      }
      const remove = id => {items = items.filter(i => i.id !== id);};
      if (event.type === 'supply' && free > 0) {
        const i = event.item, sheets = items.filter(i => ['sheet','body'].includes(i.kind)).length, controls = items.filter(i => i.kind === 'control').length;
        const robots = items.filter(i => i.kind === 'robot').length;
        let accept = left >= assembleTicks && !(robots >= 3 && free <= 4);
        if (i.kind === 'sheet') accept &&= left >= fullTicks && sheets < 4 && !(free <= 2 && sheets > controls) && event.price <= 6;
        else if (i.kind === 'control') accept &&= controls < 4 && (left >= fullTicks || items.some(i=>i.kind==='body' && (i.props.color?assembleTicks:rawTicks)<=left) || req.state.machines.some(m=>m.busyUntil!=null && ['m-paint','m-handles','m-cut'].includes(m.id) && m.busyUntil-t+(m.id==='m-paint'?assembleTicks:rawTicks)<=left)) && !(free <= 2 && controls > sheets) && event.price <= 5;
        else accept &&= free > 2;
        if (accept) { commands.push({cmd:'accept', itemId:i.id}); items.push(i); this.arrivals.set(i.id,t); free--; }
      }
      const robots = items.filter(i => i.kind === 'robot');
      for (const robot of robots) {
        let best = null;
        for (const buyer of this.buyers) if (!busyB.has(buyer.id)) {
          const offer = buyer.evaluate(robot.props, left);
          if (offer.score > 13.5 && (!best || offer.score > best.score)) best = {...offer, buyer};
        }
        let wait=false; const current=best?.score||0;
        for(const b of this.buyers)if(busyB.has(b.id)){const delay=(req.state.buyers.find(x=>x.id===b.id)?.cooldownUntil||t)-t; if(delay>0&&delay<=left&&free>1&&b.evaluate(robot.props,left).score-delay*(this.cfg.storageFee.robot??.5) > current+2)wait=true;}
        if(wait)continue;
        if (best) {
          commands.push({cmd:'offer', buyerId:best.buyer.id, itemId:robot.id, minPrice:Math.round(best.price * 100) / 100});
          best.buyer.ranges[key(robot.props)].offered = best.price; busyB.add(best.buyer.id); remove(robot.id);
          this.pendingOffers.set(robot.id,best.buyer.id);
          this.pendingOfferSpecs.set(robot.id,{buyerId:best.buyer.id,spec:{...robot.props}});
        } else if (left < 8 || this.buyers.every(b => b.potential(robot.props) < 13.5) || (free <= 2 && t - this.arrivals.get(robot.id) > 20)) {
          commands.push({cmd:'discard', itemId:robot.id}); remove(robot.id); free++;
        }
      }
      for(const id of this.pendingSpecs.keys())if(!busyM.has(id))this.pendingSpecs.delete(id);
      const demand = Object.fromEntries(SPECS.map(spec => {
        const prices = this.buyers.map(b => b.potential(spec)).sort((a,b) => b-a);
        const count = items.filter(i => (i.kind === 'robot' || i.kind === 'body' && i.props.color) && i.props.color === spec.color && !!i.props.handles === spec.handles).length + [...this.pendingSpecs.values()].filter(s=>key(s)===key(spec)).length;
        return [key(spec), (prices[Math.min(count,prices.length-1)]||0) - Math.max(0,count-prices.length+1)*this.cfg.buyerCooldown*(this.cfg.storageFee.robot??.5)];
      }));
      const start = (machineId, opId, input) => {if(machineId==='m-paint')this.pendingSpecs.set(machineId,{color:opId.slice(6),handles:!!input[0].props.handles});else if(machineId==='m-assemble')this.pendingSpecs.set(machineId,{...input[0].props});commands.push({cmd:'start', machineId, opId, itemIds:input.map(i=>i.id)}); input.forEach(i=>remove(i.id));};
      if (!busyM.has('m-assemble') && left >= assembleTicks) {
        const bodies = items.filter(i => i.kind === 'body' && i.props.color).sort((a,b) => demand[key(b.props)] - demand[key(a.props)]);
        const control = items.find(i=>i.kind === 'control');
        if (bodies.length && control && robots.length < 3) {start('m-assemble','assemble',[bodies[0],control]);free++;}
      }
      if (!busyM.has('m-handles') && left >= handleTicks+rawTicks) {
        const body = items.find(i=>i.kind==='body' && !i.props.color && i.props.handles === false);
        if (body) {
          const withH = Math.max(...SPECS.filter(s=>s.handles).map(s=>demand[key(s)])), without = Math.max(...SPECS.filter(s=>!s.handles).map(s=>demand[key(s)]));
          if (withH > 18 && withH > without + 2) start('m-handles','add-handles',[body]);
        }
      }
      if (!busyM.has('m-paint') && left >= rawTicks) {
        let best = null;
        for (const body of items.filter(i=>i.kind==='body' && !i.props.color)) for (const color of COLORS) {
          const score = demand[key({color, handles:!!body.props.handles})];
          if (!best || score > best.score) best = {body,color,score};
        }
        if (best) start('m-paint','paint-'+best.color,[best.body]);
      }
      if (!busyM.has('m-cut') && left >= fullTicks) {
        const sheet = items.find(i=>i.kind==='sheet');
        if (sheet && items.filter(i=>i.kind==='body').length < 3) start('m-cut','cut',[sheet]);
      }
      if (free <= 1) {
        const sheets = items.filter(i=>i.kind==='sheet'), controls = items.filter(i=>i.kind==='control');
        const item = sheets.length > controls.length + 1 ? sheets[0] : controls.length > sheets.length + 1 ? controls[0] : null;
        if (item) commands.push({cmd:'discard', itemId:item.id});
      }
      const response={commands};this.lastCommands=commands;this.lastSeq=req.seq;this.responses.set(req.seq,response);
      for(const id of this.pendingOfferSpecs.keys())if(!this.pendingOffers.has(id))this.pendingOfferSpecs.delete(id);
      return response;
    }
    debug() {return {beliefs:this.buyers.flatMap(b=>SPECS.map(s=>({buyerId:b.id,...s,low:b.ranges[key(s)].low,high:b.ranges[key(s)].high}))), note:'Noise-aware ranges; pipeline-aware planning; buyer cooldown scheduling (v2)'};}
  }
  class RemoteBot {
    constructor(url, runId) {this.url = url.replace(/\/+$/, ''); this.runId = runId;this.lastDebug={beliefs:[]};}
    async request(path, body) {
      const r = await fetch(this.url + path, {method:body === undefined?'GET':'POST', headers:body===undefined?{}:{'Content-Type':'application/json'}, ...(body===undefined?{}:{body:JSON.stringify(body)}), signal:AbortSignal.timeout(8000)});
      if (!r.ok) throw new Error('API: HTTP ' + r.status + ' (' + path + ')');
      return r.json();
    }
    async check() {
      const health = await this.request('/v1/health');
      if (health.status !== 'ok') throw new Error('API не подтвердил готовность: ожидается status: ok.');
      const info = await this.request('/v1/info');
      if (!Array.isArray(info.specVersion) || !info.specVersion.includes('v1')) throw new Error('Нужен API Factory с протоколом v1.');
      return info;
    }
    path(suffix) {return '/v1/runs/' + encodeURIComponent(this.runId) + '/' + suffix;}
    start(cfg) {return this.request(this.path('start'), {...cfg,runId:this.runId});}
    async decide(req) {
      const result = await this.request(this.path('event'),req);
      if (!Array.isArray(result.commands)) throw new Error('API вернул ответ без массива commands.');
      return result;
    }
    async debug() {try {this.lastDebug = await this.request(this.path('debug'));} catch { /* Debug is optional; do not interrupt a run. */ } return this.lastDebug;}
    finish(stats) {return this.request(this.path('finish'),stats);}
  }
  class Arena {
    constructor({seed = 42, horizon = 600, capacity = 12, bot = null} = {}) {
      this.seed = seed; this.cfg = config(horizon,capacity);this.bot = bot || new LocalBot(this.cfg);
      this.supplyRandom = rng(seed);this.marketRandom = rng(seed + 100000);
      this.market = Object.fromEntries(this.cfg.buyers.map(id=>[id,{color:COLORS[Math.floor(this.marketRandom()*3)],handles:this.marketRandom()>.5,pmax:45+this.marketRandom()*30,f:.3+this.marketRandom()*.3}]));
      this.t = -1;this.seq=0;this.itemSeq=0;this.items=new Map();this.jobs=new Map();this.cooldowns={};this.nextSupply={sheet:0,control:0};
      this.cash=0;this.revenue=0;this.costs={supplies:0,operations:0,storage:0,offers:0};this.sold=0;this.refused=0;this.invalid=0;this.discarded=0;
      this.logs=[];this.history=[];this.replay=[];this.pending=[];this.report=[];this.finished=false;this.failed=false;
      this.machineStats=Object.fromEntries(this.cfg.machines.map(m=>[m.id,{busyTicks:0,completed:0}]));
      this.buyerStats=Object.fromEntries(this.cfg.buyers.map(id=>[id,{sold:0,refused:0,revenue:0}]));
      this.beliefs=[];this.debugAvailable=true;this.started=false;
    }
    async start() {if (this.started) return; if (this.bot.start) await this.bot.start(this.cfg);this.started=true;this.log('system','Новая смена','Горизонт ' + this.cfg.horizon + ' тактов · seed ' + this.seed);}
    newItem(kind,props={}) {return {id:'i-'+(++this.itemSeq),kind,props};}
    state() {return clone({cash:+this.cash.toFixed(6),storage:{capacity:this.cfg.capacity,free:this.cfg.capacity-this.items.size-this.jobs.size,items:[...this.items.values()]},machines:this.cfg.machines.map(m=>({id:m.id,busyUntil:this.jobs.get(m.id)?.until??null})),buyers:this.cfg.buyers.map(id=>({id,cooldownUntil:this.cooldowns[id]>this.t?this.cooldowns[id]:null}))});}
    log(type,title,detail='',extra={}) {this.logs.push({id:this.logs.length+1,t:Math.max(0,this.t),type,title,detail,...extra});}
    charge(type,value) {this.costs[type]+=value;this.cash-=value;}
    execute(c,e,accepted) {
      if (!c || typeof c !== 'object') return 'bad_command';
      if(c.cmd === 'accept') {
        if(e.type!=='supply'||e.item.id!==c.itemId||accepted.has(c.itemId))return 'not_offered';
        if(this.state().storage.free<=0)return 'storage_full';
        this.items.set(c.itemId,clone(e.item));accepted.add(c.itemId);this.charge('supplies',e.price);this.log('supply','Поставка принята',e.item.kind,{item:e.item,amount:-e.price});
      } else if(c.cmd === 'start') {
        const m=this.cfg.machines.find(m=>m.id===c.machineId),op=m?.ops.find(op=>op.id===c.opId);
        if(!m||!op)return 'unknown_operation';if(this.jobs.has(m.id))return 'machine_busy';
        const ids=c.itemIds||[],inputs=ids.map(id=>this.items.get(id));
        if(ids.length!==op.inputs.length||new Set(ids).size!==ids.length)return 'bad_inputs';
        if(inputs.some((i,index)=>!i||i.kind!==op.inputs[index].kind||Object.entries(op.inputs[index].props||{}).some(([k,v])=>v==='*'?i.props[k]==null:i.props[k]!==v)))return 'bad_inputs';
        const props={...(op.inherit===undefined?{}:inputs[op.inherit].props),...op.output.props};
        const item=this.newItem(op.output.kind,props);ids.forEach(id=>this.items.delete(id));
        this.jobs.set(m.id,{start:this.t,until:this.t+op.duration,duration:op.duration,item,opId:op.id});this.charge('operations',op.cost);this.log('machine','Операция запущена',op.id,{machineId:m.id,amount:-op.cost});
      } else if(c.cmd === 'offer') {
        const robot=this.items.get(c.itemId),target=this.market[c.buyerId];
        if(!robot||robot.kind!=='robot')return 'no_such_robot';if(!target)return 'unknown_buyer';
        if(!Number.isFinite(c.minPrice)||c.minPrice<0||c.minPrice>this.cfg.priceCeiling)return 'invalid_price';
        this.charge('offers',this.cfg.offerFee);
        const result={type:'sale_result',buyerId:c.buyerId,itemId:robot.id,item:clone(robot),outcome:'refused'};
        if(this.cooldowns[c.buyerId]>this.t) result.reason='cooldown';
        else {
          this.cooldowns[c.buyerId]=this.t+this.cfg.buyerCooldown;
          const d=Number(robot.props.color!==target.color)+Number(robot.props.handles!==target.handles);
          const price=target.pmax*(d===0?1:d===1?target.f:0)*(.98+this.marketRandom()*.04);
          if(price>=c.minPrice){result.outcome='sold';result.price=price;this.cash+=price;this.revenue+=price;this.items.delete(robot.id);this.sold++;this.buyerStats[c.buyerId].sold++;this.buyerStats[c.buyerId].revenue+=price;}
          else result.reason='below_min_price';
        }
        if(result.outcome==='refused'){this.refused++;this.buyerStats[c.buyerId].refused++;}
        this.pending.push(result);this.log(result.outcome==='sold'?'sale':'refused',result.outcome==='sold'?'Робот продан':'Предложение отклонено',c.buyerId,{buyerId:c.buyerId,item:robot,amount:result.price||0,offered:c.minPrice});
      } else if(c.cmd === 'discard') {
        const item=this.items.get(c.itemId);if(!item)return 'no_such_item';this.items.delete(c.itemId);this.discarded++;this.log('discard','Утилизация',item.kind,{item});
      } else return 'unknown_command';
      return null;
    }
    async emit(event) {
      this.pending.push(event);let guard=0;
      while(this.pending.length) {
        if(++guard>100)throw new Error('Слишком много событий за такт. Смена остановлена.');
        const e=this.pending.shift(),req={seq:this.seq++,t:this.t,event:clone(e),state:this.state(),report:this.report};
        const response=await this.bot.decide(clone(req));this.report=[];
        const commands=response.commands||[];if(commands.length>50)throw new Error('API превысил лимит команд (50).');
        const accepted=new Set();
        commands.forEach((c,cmd)=>{const reason=this.execute(c,e,accepted);this.report.push({cmd,ok:!reason,...(reason?{reason}:{})});if(reason){this.invalid++;this.log('error','Команда отклонена',reason);}});
        this.replay.push({request:req,response:clone(response)});
      }
    }
    async tick() {
      if(this.finished||this.failed)return;
      await this.start();this.t++;let hadEvent=false;
      try {
        const completed=[];
        for(const m of this.cfg.machines) {
          const job=this.jobs.get(m.id);
          if(job&&job.until<=this.t){this.jobs.delete(m.id);this.items.set(job.item.id,job.item);this.machineStats[m.id].completed++;this.log('done','Операция завершена',job.opId,{machineId:m.id,item:job.item});completed.push({type:'machine_done',machineId:m.id,opId:job.opId,item:job.item});hadEvent=true;}
        }
        // All machines due at this tick become free before the bot sees the first event.
        // Engine.cs treats busyUntil <= t as free, so partial completion would be inconsistent.
        for(const event of completed)await this.emit(event);
        for(const kind of ['sheet','control']) if(this.nextSupply[kind]===this.t){this.nextSupply[kind]+=2+Math.floor(this.supplyRandom()*3);const item=this.newItem(kind);await this.emit({type:'supply',item,price:kind==='sheet'?4:3});hadEvent=true;}
        if(!hadEvent&&this.t%this.cfg.idleEvery===0)await this.emit({type:'idle'});
        this.charge('storage',[...this.items.values()].reduce((v,i)=>v+this.cfg.storageFee[i.kind],0));
        for(const id of this.jobs.keys())this.machineStats[id].busyTicks++;
        this.history.push({t:this.t,profit:this.cash,revenue:this.revenue,sold:this.sold,storage:this.items.size+this.jobs.size});
        if(this.t%4===0||this.t===this.cfg.horizon){const debug=await this.bot.debug();this.beliefs=Array.isArray(debug?.beliefs)?debug.beliefs:[];this.debugAvailable=this.beliefs.length>0;}
        if(this.t>=this.cfg.horizon){this.finished=true;this.log('system','Смена завершена',this.sold+' роботов продано');if(this.bot.finish)await this.bot.finish(this.stats());}
      }catch(error){this.failed=true;this.log('error','Смена остановлена',error.message);throw error;}
    }
    stats(){return {profit:+this.cash.toFixed(2),sold:this.sold,refused:this.refused,invalidCommands:this.invalid,events:this.seq};}
    export(){return {format:'factory-local/v1',createdAt:new Date().toISOString(),source:this.bot instanceof RemoteBot?'Factory API':'LocalBot — JS port of Engine.cs',arena:'Independent local teaching emulator; not the official competition arena',seed:this.seed,config:this.cfg,t:this.t,finished:this.finished,stats:this.stats(),costs:this.costs,history:this.history,beliefs:this.beliefs,logs:this.logs,replay:this.replay};}
  }
  root.FactoryCore={Arena,LocalBot,RemoteBot,BuyerModel,config,SPECS,COLORS};
})(globalThis);
