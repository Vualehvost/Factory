(function () {
  'use strict';
  const {Arena, RemoteBot, SPECS, config} = FactoryCore;
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt = (n, decimals = 0) => Number(n || 0).toLocaleString('ru-RU', {minimumFractionDigits:decimals, maximumFractionDigits:decimals});
  const icon = name => '<svg aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  const safeNumber = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const COLOR_HEX = {red:'#e8a395',green:'#9cc2a8',blue:'#8cb9dd'};
  const COLOR_NAMES = {red:'Красный',green:'Зелёный',blue:'Синий'};
  const ITEM_NAMES = {sheet:'Лист металла',control:'Контроллер',body:'Корпус',robot:'Робот'};
  const ITEM_ICONS = {sheet:'sheet',control:'chip',body:'handles',robot:'robot'};
  const MACHINES = {
    'm-cut': {name:'Резка',icon:'cut',duration:2,description:'Превращает лист металла в заготовку корпуса.',idle:'Ожидание листа',tip:'Новые корпуса запускаются, пока в запасе меньше трёх заготовок.'},
    'm-handles': {name:'Установка ручек',icon:'handles',duration:2,description:'Добавляет ручки, если такой вариант выгоднее на рынке.',idle:'Ожидание решения',tip:'Резервирует корпус перед покраской, когда спрос покрывает дополнительные затраты.'},
    'm-paint': {name:'Покраска',icon:'paint',duration:3,description:'Выбирает цвет корпуса с учётом ожидаемого спроса.',idle:'Ожидание корпуса',tip:'Узкое место: алгоритм отдаёт покраске и сборке высший приоритет.'},
    'm-assemble': {name:'Сборка',icon:'robot',duration:3,description:'Соединяет окрашенный корпус с контроллером.',idle:'Ожидание компонентов',tip:'Готовые роботы направляются покупателю с лучшей оценкой предложения.'}
  };
  let arena = new Arena(), running = true, speed = 1, timer = null, ticking = false;
  let selectedMachine = 'm-paint', view = 'production', chartMetric = 'profit', inventoryFilter = 'all', eventFilter = 'all';
  let sourceMode = 'local', sourceUrl = '', modalWasRunning = false, toastTimer = null, submitting = false;

  function operationName(id) {
    return ({cut:'Резка листа', 'add-handles':'Установка ручек', assemble:'Сборка робота','paint-red':'Покраска · красный','paint-green':'Покраска · зелёный','paint-blue':'Покраска · синий'})[id] || id;
  }
  function buyerName(id) {const index = arena.cfg.buyers.indexOf(id);return index < 0 ? id : 'Покупатель ' + String.fromCharCode(65 + index);}
  function itemName(item) {return (ITEM_NAMES[item?.kind] || item?.kind || '') + (item?.props?.color ? ' · ' + (COLOR_NAMES[item.props.color] || item.props.color).toLowerCase() : '') + (item?.props?.handles ? ' · с ручками' : '');}
  function pluralItems(n) {const mod=n%100;return fmt(n)+' '+(mod>=11&&mod<=14?'предметов':n%10===1?'предмет':n%10>=2&&n%10<=4?'предмета':'предметов');}
  function toast(message) {clearTimeout(toastTimer);$('toast').textContent=message;$('toast').hidden=false;toastTimer=setTimeout(()=>$('toast').hidden=true,3500);}
  function changeView(next, changeHash = true) {
    if (!['production','analytics','demand','journal'].includes(next)) next='production';
    view=next;
    document.querySelectorAll('.view').forEach(el=>{el.hidden=el.id!=='view-'+view;el.classList.toggle('active',!el.hidden);});
    document.querySelectorAll('.main-nav [data-view]').forEach(el=>{const active=el.dataset.view===view;el.classList.toggle('active',active);if(active)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');});
    if(changeHash&&location.hash!=='#'+next) {try {history.replaceState(null,'','#'+next);} catch {location.hash=next;}}
    renderView();
  }
  function renderMetrics() {
    $('metric-profit').textContent=fmt(arena.cash,2);$('metric-sold').textContent=fmt(arena.sold);$('metric-refused').textContent=fmt(arena.refused);
    $('metric-busy').textContent=arena.jobs.size;
    const stored=arena.items.size+arena.jobs.size,free=arena.cfg.capacity-stored;
    $('metric-storage').textContent=stored;$('metric-capacity').textContent='/ '+arena.cfg.capacity;
    $('storage-note').textContent=free===0?'Склад заполнен':fmt(free)+' свободных мест';
    $('busy-bars').querySelectorAll('i').forEach((el,i)=>el.classList.toggle('active',i<arena.jobs.size));
    $('storage-ticks').innerHTML=Array.from({length:arena.cfg.capacity},(_,i)=>'<i'+(i<stored?' class="filled"':'')+'></i>').join('');
    $('storage-ticks').classList.toggle('full',free<=2);
    $('nav-log-count').textContent=fmt(arena.logs.length);
    $('seed-label').textContent=arena.seed;
    $('source-label').textContent=sourceMode==='api'?'Решения Factory API':'Локальная симуляция';
    $('source-label').classList.toggle('remote',sourceMode==='api');
    const ratio=arena.t<0?0:arena.t/arena.cfg.horizon;
    $('tick-value').textContent=String(Math.max(0,arena.t)).padStart(3,'0');$('tick-horizon').textContent='/ '+arena.cfg.horizon;
    $('timeline-progress').style.width=Math.min(100,ratio*100)+'%';
    $('shift-label').textContent=arena.finished?'Смена завершена':ratio>.9?'Завершение производства':ratio>.6?'Оптимизация продаж':ratio>.25?'Производство и продажи':'Изучение покупателей';
    renderPlayback();
  }
  function renderPlayback() {
    const finished=arena.finished,failed=arena.failed;
    $('play-button').innerHTML=icon(running?'pause':finished?'reset':'play')+'<span>'+(finished?'Новая смена':failed?'Остановлено':running?'Пауза':'Продолжить')+'</span>';
    $('play-button').disabled=failed;
    $('step-button').disabled=running||ticking||finished||failed;
    $('run-state').className='run-state'+(finished?' finished':!running||failed?' paused':'');
    $('run-state').querySelector('span').textContent=finished?'Смена завершена':failed?'Ошибка API':running?'Линия запущена':'На паузе';
    document.body.classList.toggle('paused',!running||finished||failed);
  }
  function renderInspector() {
    const id=selectedMachine,meta=MACHINES[id],job=arena.jobs.get(id),stats=arena.machineStats[id];
    document.querySelectorAll('.station').forEach(el=>{el.classList.toggle('working',arena.jobs.has(el.dataset.machine));el.classList.toggle('selected',el.dataset.machine===id);el.setAttribute('aria-pressed',el.dataset.machine===id?'true':'false');});
    const paintJob=arena.jobs.get('m-paint');
    document.querySelector('.paint-body').setAttribute('color',COLOR_HEX[paintJob?.item?.props?.color]||'#7fb7e0');
    $('machine-symbol').innerHTML=icon(meta.icon);$('machine-id').textContent=id.toUpperCase();$('machine-name').textContent=meta.name;$('machine-description').textContent=meta.description;
    $('machine-status').textContent=job?'В работе':'Ожидает';$('machine-status').className='tag'+(job?' orange':' idle');
    $('machine-operation').textContent=job?operationName(job.opId):meta.idle;
    $('machine-progress').style.width=job?Math.max(0,Math.min(100,(arena.t-job.start)/job.duration*100))+'%':'0%';
    $('machine-timing').textContent=job?'Осталось '+Math.max(0,job.until-arena.t)+' такт.':'Станок свободен';$('machine-duration').textContent=meta.duration+' такта';
    $('machine-completed').textContent=fmt(stats.completed);$('machine-utilization').textContent=fmt(arena.t<0?0:Math.min(100,stats.busyTicks/(arena.t+1)*100))+'%';$('machine-tip').textContent=meta.tip;
    document.querySelectorAll('.travel-item').forEach(el=>el.style.visibility=arena.jobs.size?'visible':'hidden');
  }
  function drawChart(target,metric='profit') {
    const el=$(target),width=Math.max(280,Math.round(el.getBoundingClientRect().width)||600),height=Math.max(160,Math.round(el.getBoundingClientRect().height)||184);
    const pad={left:48,right:12,top:15,bottom:29},w=width-pad.left-pad.right,h=height-pad.top-pad.bottom;
    const data=arena.history,values=data.map(d=>d[metric]);
    let min=Math.min(0,...values),max=Math.max(50,...values);
    const margin=(max-min)*.09;max+=margin;if(min<0)min-=margin;
    const maxT=Math.max(60,arena.t),x=t=>pad.left+t/maxT*w,y=v=>pad.top+(max-v)/(max-min)*h;
    let grid='',labels='';
    for(let i=0;i<4;i++){const value=min+(max-min)*i/3,yy=y(value);grid+='<line x1="'+pad.left+'" x2="'+(width-pad.right)+'" y1="'+yy+'" y2="'+yy+'" stroke="#3b424b" stroke-dasharray="3 5"/>';labels+='<text x="'+(pad.left-10)+'" y="'+(yy+4)+'" text-anchor="end">'+esc(Math.abs(value)>=1000?fmt(value/1000,1)+'k':fmt(value))+'</text>';}
    for(let i=0;i<5;i++){const t=Math.round(maxT*i/4);labels+='<text x="'+x(t)+'" y="'+(height-4)+'" text-anchor="'+(i===0?'start':i===4?'end':'middle')+'">'+t+'</text>';}
    const path=data.map((d,i)=>(i?'L':'M')+x(d.t).toFixed(2)+','+y(d[metric]).toFixed(2)).join(' ');
    const last=data.at(-1),gradientId='gradient-'+target;
    const area=path&&last?path+' L'+x(last.t).toFixed(2)+','+y(0).toFixed(2)+' L'+x(data[0].t).toFixed(2)+','+y(0).toFixed(2)+' Z':'';
    const marker=last?'<circle cx="'+x(last.t)+'" cy="'+y(last[metric])+'" r="3" fill="#ffb18a"/>':'';
    el.innerHTML='<svg viewBox="0 0 '+width+' '+height+'" aria-hidden="true"><defs><linearGradient id="'+gradientId+'" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff9b72" stop-opacity=".2"/><stop offset="1" stop-color="#ff9b72" stop-opacity="0"/></linearGradient></defs>'+grid+'<path d="'+area+'" fill="url(#'+gradientId+')"/><path d="'+path+'" fill="none" stroke="#ffa576" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'+marker+'<g font-family="monospace" font-size="11" fill="#9da8b5">'+labels+'</g></svg>';
    el.setAttribute('aria-label',(metric==='profit'?'Прибыль':'Выручка')+' по тактам. Сейчас '+fmt(last?.[metric]||0,2)+' единиц.');
  }
  function renderInventory() {
    const items=[...arena.items.values()],filtered=items.filter(i=>inventoryFilter==='all'||i.kind===inventoryFilter);
    $('inventory-count').textContent=pluralItems(items.length);$('in-machines').textContent=pluralItems(arena.jobs.size);
    $('inventory-items').innerHTML=filtered.length?filtered.map(i=>{
      const color=COLOR_HEX[i.props?.color];
      const title=itemName(i)+' · '+i.id;
      return '<div class="inventory-tile'+(color?' colored':'')+'" tabindex="0" role="img" title="'+esc(title)+'" aria-label="'+esc(title)+'"'+(color?' style="--item-color:'+color+'"':'')+'>'+icon(ITEM_ICONS[i.kind]||'box')+(i.props?.handles?'<span class="item-dot" title="С ручками"></span>':'')+'</div>';
    }).join(''):'<div class="inventory-empty">'+icon('box')+'<span>'+(items.length?'Таких предметов пока нет':'На складе свободно')+'</span><small>'+(items.length?'Выберите другой фильтр':'Материалы поступают по ходу смены')+'</small></div>';
  }
  function renderBuyerPreviews() {
    $('buyer-previews').innerHTML=arena.cfg.buyers.map((id,i)=>{
      const stats=arena.buyerStats[id],cooldown=Math.max(0,(arena.cooldowns[id]||0)-Math.max(0,arena.t));
      return '<div class="buyer-preview"><div class="buyer-preview-top"><span class="buyer-initial">'+String.fromCharCode(65+i)+'</span>'+esc(buyerName(id))+'</div><div class="buyer-preview-meta"><strong>'+stats.sold+'</strong> покупок · '+fmt(stats.revenue)+' ед.</div><span class="buyer-preview-state'+(cooldown?' cooldown':'')+'">'+(cooldown?'Пауза · '+cooldown+' такт.':'Готов к предложению')+'</span></div>';
    }).join('');
  }
  function renderAnalytics() {
    drawChart('analytics-chart');$('analytics-tick').textContent=Math.max(0,arena.t)+' / '+arena.cfg.horizon+' тактов';
    const totalCosts=Object.values(arena.costs).reduce((a,b)=>a+b,0);
    const costs=[['supplies','Закупка материалов'],['operations','Работа станков'],['storage','Хранение на складе'],['offers','Предложения покупателям']];
    $('cost-breakdown').innerHTML='<div class="cost-row revenue"><span>Выручка</span><strong>+ '+fmt(arena.revenue,2)+'</strong></div>'+costs.map(([k,label])=>'<div class="cost-row"><span>'+label+'</span><strong>− '+fmt(arena.costs[k],2)+'</strong></div><div class="cost-bar"><span style="width:'+(totalCosts?arena.costs[k]/totalCosts*100:0)+'%"></span></div>').join('');
    $('balance-profit').textContent=fmt(arena.cash,2)+' ед.';
    $('utilization-grid').innerHTML=Object.entries(MACHINES).map(([id,m])=>{
      const stats=arena.machineStats[id],p=arena.t<0?0:Math.min(100,stats.busyTicks/(arena.t+1)*100);
      return '<div class="utilization-item"><div class="util-top"><span>'+m.name+'</span><strong>'+fmt(p)+'%</strong></div><div class="util-bar"><span style="width:'+p+'%"></span></div><small>'+stats.completed+' завершённых операций</small></div>';
    }).join('');
    const attempts=arena.sold+arena.refused;
    $('analytics-summary').innerHTML='<div class="summary-item"><span>Средняя цена продажи</span><strong>'+fmt(arena.sold?arena.revenue/arena.sold:0,2)+'</strong><small>Выручка / проданные роботы, ед.</small></div><div class="summary-item"><span>Успешные предложения</span><strong>'+fmt(attempts?arena.sold/attempts*100:0)+'%</strong><small>'+fmt(arena.sold)+' продаж из '+fmt(attempts)+' предложений</small></div><div class="summary-item"><span>Ошибки команд</span><strong>'+fmt(arena.invalid)+'</strong><small>Отклонены эмулятором · утилизация: '+arena.discarded+'</small></div>';
  }
  function renderDemand() {
    $('belief-source').textContent=sourceMode==='api'?'Оценки Factory API':'Оценки LocalBot';
    $('demand-buyers').innerHTML=arena.cfg.buyers.map((id,i)=>{
      const stats=arena.buyerStats[id],cooldown=Math.max(0,(arena.cooldowns[id]||0)-Math.max(0,arena.t));
      const beliefs=arena.beliefs.filter(b=>b.buyerId===id);
      const rows=SPECS.map(spec=>{
        const b=beliefs.find(b=>b.color===spec.color&&b.handles===spec.handles);
        const low=b?Math.max(0,Math.min(100,safeNumber(b.low))):0,high=b?Math.max(low,Math.min(100,safeNumber(b.high))):75;
        const status=b?high===0?'zero':high-low<10?'known':'unknown':'unknown';
        return '<tr><td><span class="belief-spec"><i class="color-swatch" style="--swatch:'+COLOR_HEX[spec.color]+'"></i>'+COLOR_NAMES[spec.color]+'</span></td><td class="handles-text">'+(spec.handles?'С ручками':'Без ручек')+'</td><td class="range-cell"><div class="range-track '+status+'" title="'+(b?'Диапазон '+fmt(low,1)+'–'+fmt(high,1):'Нет данных')+'"><span style="left:'+low+'%;width:'+Math.max(0,high-low)+'%"></span></div></td><td class="belief-values '+(status==='zero'?'zero':'')+'">'+(b?fmt(low,1)+'–'+fmt(high,1):'—')+'</td></tr>';
      }).join('');
      return '<section class="demand-card"><div class="demand-card-header"><span class="buyer-initial">'+String.fromCharCode(65+i)+'</span><div><h3>'+esc(buyerName(id))+'</h3><small>'+stats.sold+' покупок · '+stats.refused+' отказов</small></div><span class="tag '+(cooldown?'idle':'')+'">'+(cooldown?'Пауза '+cooldown+' т.':'Доступен')+'</span></div><table class="belief-table"><thead><tr><th>Цвет</th><th>Ручки</th><th>Вилка · 0–100</th><th class="numeric">Цена, ед.</th></tr></thead><tbody>'+rows+'</tbody></table>'+(beliefs.length?'':'<p class="view-footnote">Оценки появятся после первых событий. Для API необходим метод /debug.</p>')+'</section>';
    }).join('');
  }
  function logDetail(log) {
    if(log.type==='sale'||log.type==='refused') return buyerName(log.buyerId)+' · '+itemName(log.item)+(log.type==='refused'?' · запрос '+fmt(log.offered,2):'');
    if(log.machineId)return (MACHINES[log.machineId]?.name||log.machineId)+' · '+operationName(log.detail);
    if(log.item)return itemName(log.item)+' · '+log.item.id;
    return log.detail;
  }
  function renderJournal() {
    const query=$('log-search').value.trim().toLowerCase();
    const matches=arena.logs.filter(log=>(eventFilter==='all'||eventFilter==='machine'&&['machine','done'].includes(log.type)||eventFilter==='sale'&&['sale','refused'].includes(log.type)||log.type===eventFilter)&&(!query||[log.title,logDetail(log),log.t].join(' ').toLowerCase().includes(query)));
    const icons={system:'settings',supply:'sheet',machine:'settings',done:'check',sale:'robot',refused:'close',discard:'box',error:'info'};
    $('log-body').innerHTML=matches.slice(-120).reverse().map(log=>'<tr><td class="log-tick">'+String(log.t).padStart(3,'0')+'</td><td><span class="log-type '+esc(log.type)+'">'+icon(icons[log.type]||'info')+esc(log.title)+'</span></td><td>'+esc(logDetail(log))+'</td><td class="numeric '+(log.amount>0?'positive':log.amount<0?'negative':'')+'">'+(log.amount?(log.amount>0?'+ ':'− ')+fmt(Math.abs(log.amount),2):'—')+'</td></tr>').join('')||'<tr><td colspan="4" class="log-empty">Событий по этому фильтру пока нет.</td></tr>';
    $('log-count').textContent='Найдено: '+fmt(matches.length)+' · всего: '+fmt(arena.logs.length);
  }
  function renderView() {
    if(view==='production') {
      renderInspector();renderInventory();renderBuyerPreviews();drawChart('main-chart',chartMetric);
      $('chart-caption').textContent=chartMetric==='profit'?'Прибыль после затрат':'Сумма успешных продаж';$('chart-total').textContent=fmt(chartMetric==='profit'?arena.cash:arena.revenue,2)+' ед.';
    }else if(view==='analytics') renderAnalytics();else if(view==='demand') renderDemand();else renderJournal();
  }
  function render() {renderMetrics();renderView();}

  function schedule() {
    clearTimeout(timer);
    if(running&&!arena.finished&&!arena.failed&&!$('settings-dialog').open)timer=setTimeout(advance,700/speed);
  }
  async function advance() {
    if(ticking||arena.finished||arena.failed)return;
    ticking=true;renderPlayback();
    try {await arena.tick();}
    catch(error) {
      running=false;$('error-text').textContent='Смена остановлена. '+error.message+' Проверьте адрес и доступность API; затем начните новую смену.';$('error-banner').hidden=false;
    }finally{ticking=false;if(arena.finished)running=false;render();schedule();}
  }
  function setRunning(next) {running=next;renderPlayback();schedule();}
  function exportRun() {
    const data=JSON.stringify(arena.export(),null,2),blob=new Blob([data],{type:'application/json'}),url=URL.createObjectURL(blob);
    const link=document.createElement('a');link.href=url;link.download='factory-seed-'+arena.seed+'-tick-'+Math.max(0,arena.t)+'.json';document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);toast('Смена сохранена в JSON.');
  }
  async function openSettings(api = false) {
    if($('settings-dialog').open)return;
    modalWasRunning=running;setRunning(false);
    // Let an in-flight API event finish before allowing a new run to replace it.
    while(ticking)await new Promise(resolve=>setTimeout(resolve,30));
    $('seed-input').value=arena.seed;$('horizon-input').value=arena.cfg.horizon;$('api-url').value=sourceUrl||'http://localhost:4001';
    $('settings-form').elements.source.value=api?'api':sourceMode;
    $('api-fields').hidden=$('settings-form').elements.source.value!=='api';$('settings-error').hidden=true;$('api-check-result').hidden=true;
    $('settings-dialog').showModal();
  }
  function closeSettings() {$('settings-dialog').close();}
  function validateUrl(value) {
    let url;try {url=new URL(value);}catch{throw new Error('Введите полный адрес API, например http://localhost:4001.');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('Укажите HTTP(S)-адрес без логина, пароля, параметров и якоря.');
    return url.href.replace(/\/+$/,'');
  }
  async function newRun(e) {
    e.preventDefault();
    if(submitting)return;submitting=true;
    const button=$('apply-settings');button.disabled=true;$('close-settings').disabled=true;button.textContent='Подготовка смены…';$('settings-error').hidden=true;
    try {
      const seed=Number($('seed-input').value),horizon=Number($('horizon-input').value),mode=$('settings-form').elements.source.value;
      if(!Number.isInteger(seed)||seed<1||seed>999999||![300,600,1200].includes(horizon))throw new Error('Seed должен быть целым числом от 1 до 999999.');
      let bot=null,url='';
      if(mode==='api'){url=validateUrl($('api-url').value.trim());bot=new RemoteBot(url,'factory-web-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8));await bot.check();}
      const next=new Arena({seed,horizon,bot});await next.start();
      const previous=arena;
      arena=next;sourceMode=mode;sourceUrl=url;running=true;modalWasRunning=true;inventoryFilter='all';
      document.querySelectorAll('[data-inventory]').forEach(el=>el.classList.toggle('active',el.dataset.inventory==='all'));
      $('error-banner').hidden=true;submitting=false;closeSettings();render();schedule();
      // Only our own retired run is finished. No arbitrary run IDs are accepted by the UI.
      if(previous.bot instanceof RemoteBot&&!previous.finished)previous.bot.finish(previous.stats()).catch(()=>{});
      toast(mode==='api'?'Подключено. Решения принимает Factory API.':'Новая локальная смена запущена.');
    }catch(error){$('settings-error').textContent=error.message;$('settings-error').hidden=false;}
    finally{submitting=false;button.disabled=false;$('close-settings').disabled=false;button.textContent='Начать новую смену';}
  }
  $('play-button').addEventListener('click',()=>{if(arena.finished)openSettings();else setRunning(!running);});
  $('step-button').addEventListener('click',()=>{if(!running)advance();});
  $('reset-button').addEventListener('click',()=>openSettings());$('open-settings').addEventListener('click',()=>openSettings());
  $('open-connection').addEventListener('click',()=>openSettings(true));$('error-settings').addEventListener('click',()=>openSettings(true));
  $('close-settings').addEventListener('click',closeSettings);
  $('settings-dialog').addEventListener('cancel',e=>{if(submitting)e.preventDefault();});
  $('settings-dialog').addEventListener('close',()=>{if(modalWasRunning&&!arena.failed&&!arena.finished)setRunning(true);});
  $('settings-dialog').addEventListener('click',e=>{if(!submitting&&e.target===$('settings-dialog')){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)closeSettings();}});
  $('settings-form').addEventListener('submit',newRun);
  $('settings-form').addEventListener('change',e=>{if(e.target.name==='source'){$('api-fields').hidden=e.target.value!=='api';$('settings-error').hidden=true;}});
  $('check-api').addEventListener('click',async()=>{
    const button=$('check-api');button.disabled=true;button.textContent='Проверка…';const result=$('api-check-result');result.hidden=true;
    try {const bot=new RemoteBot(validateUrl($('api-url').value.trim()),'health-check');const info=await bot.check();result.textContent='Доступен: '+(info.name||'Factory')+' · '+(info.version||'v1');result.className='api-check-result';}
    catch(error){result.textContent='Не удалось подключиться. '+error.message;result.className='api-check-result failed';}
    finally{result.hidden=false;button.disabled=false;button.textContent='Проверить';}
  });
  document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>changeView(button.dataset.view)));
  document.querySelectorAll('[data-speed]').forEach(button=>button.addEventListener('click',()=>{speed=Number(button.dataset.speed);document.querySelectorAll('[data-speed]').forEach(el=>{const active=el===button;el.classList.toggle('active',active);el.setAttribute('aria-pressed',String(active));});schedule();}));
  document.querySelectorAll('[data-chart]').forEach(button=>button.addEventListener('click',()=>{chartMetric=button.dataset.chart;document.querySelectorAll('[data-chart]').forEach(el=>el.classList.toggle('active',el===button));renderView();}));
  document.querySelectorAll('[data-inventory]').forEach(button=>button.addEventListener('click',()=>{inventoryFilter=button.dataset.inventory;document.querySelectorAll('[data-inventory]').forEach(el=>el.classList.toggle('active',el===button));renderInventory();}));
  document.querySelectorAll('[data-event]').forEach(button=>button.addEventListener('click',()=>{eventFilter=button.dataset.event;document.querySelectorAll('[data-event]').forEach(el=>el.classList.toggle('active',el===button));renderJournal();}));
  document.querySelectorAll('.station').forEach(el=>{
    const select=()=>{selectedMachine=el.dataset.machine;renderInspector();};el.addEventListener('click',select);el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select();}});
  });
  document.querySelectorAll('.export-button').forEach(el=>el.addEventListener('click',exportRun));$('settings-export').addEventListener('click',exportRun);
  $('log-search').addEventListener('input',renderJournal);
  $('expand-button').addEventListener('click',()=>{const expanded=$('production-panel').classList.toggle('expanded');$('expand-button').setAttribute('aria-label',expanded?'Свернуть схему':'Развернуть схему');$('expand-button').title=expanded?'Свернуть схему':'Развернуть схему';});
  document.addEventListener('keydown',e=>{if(e.key==='Escape')$('production-panel').classList.remove('expanded');});
  window.addEventListener('hashchange',()=>changeView(location.hash.slice(1),false));
  let resizeTimer;window.addEventListener('resize',()=>{clearTimeout(resizeTimer);resizeTimer=setTimeout(renderView,120);});
  changeView(location.hash.slice(1)||'production',false);render();advance();
})();
