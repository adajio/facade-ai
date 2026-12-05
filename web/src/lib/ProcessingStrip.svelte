<script lang="ts">
  import { untrack } from 'svelte';
  import { ApiError, type Api } from './http';
  import { getIntakeTransfers } from './intake-transfers';
  import { scopedUrl, projectApi } from './workspace';
  import { mainStep, processTitle, processDetail, receiptPriority, stageNames, stateNames, uploadDisplay } from './process-status';
  import type { ProcessingStatus, ReceiptProcess } from '../../../src/modules/work-slice/processing-contract';

  let {api,projectId,scopeId,refreshKey,canEdit,packageReviews,confirmedStop=$bindable<string | undefined>()}: {
    api:Api; projectId:string; scopeId:string; refreshKey:number; canEdit:boolean; packageReviews:boolean; confirmedStop?:string;
  }=$props();
  const transfers=getIntakeTransfers();
  let receipts=$state<ReceiptProcess[]>([]);
  let stale=$state(false), forbidden=$state(false), expanded=$state(false);
  let checked=$state<number>(), selectedId=$state<string>();
  let poll=$state<() => void>();
  const transfer=$derived(transfers.status.get(projectId));
  const ordered = $derived([...receipts].sort((a,b) => receiptPriority(a) - receiptPriority(b) || b.number - a.number));
  const uploadReceipt = $derived(receipts.find(r => r.receiptId === transfer?.receiptId));
  const serverSettled = $derived(checked && transfer && checked >= transfer.updatedAt && transfer.receiptId &&
    (!uploadReceipt || uploadReceipt.steps.some(s => s.stage === 'upload' && s.state === 'done')));
  const local = $derived(!forbidden && transfer && (transfer.running || transfer.error && !serverSettled) ? transfer : undefined);
  const focused = $derived(ordered.find(r => r.receiptId === selectedId) ?? ordered[0]);
  const blocking = $derived(ordered.find(r => receiptPriority(r) <= 1));
  const otherStageBlocked = $derived(blocking?.steps.some(s => s.stage !== 'upload' && (s.state === 'failed' || s.state === 'stopped')));
  const localFirst = $derived(local && !selectedId && (!blocking || local.error ||
    blocking.receiptId === local.receiptId && !otherStageBlocked));
  const current = $derived(localFirst ? uploadReceipt : focused);
  const step = $derived(current && mainStep(current.steps));
  const latest = $derived(receipts[0]);
  const newerReceipt = $derived(!stale && !localFirst && current && latest && latest.number > current.number &&
    (step?.state === 'failed' || step?.state === 'stopped') ? latest : undefined);
  const newerUpload = $derived(newerReceipt && local?.receiptId === newerReceipt.receiptId ? uploadDisplay(local) : undefined);
  const localView = $derived(localFirst && local ? uploadDisplay(local) : undefined);
  const visibleState = $derived(localView?.state ?? (stale ? 'unknown' : step?.state ?? 'waiting'));
  const title = $derived(localView?.title ?? (stale ? 'Статус не обновлён' : processTitle(step)));
  const detail = $derived.by(() => {
    if (localView) return localView.detail;
    if (stale) return checked ? 'В ' + time(checked) + ' · ' + processTitle(step) : 'Не удалось получить сведения об обработке.';
    const message = processDetail(step,current?.steps);
    return local?.running && !newerUpload ? message + ' Параллельно идёт загрузка файлов.' : message;
  });
  const receiptId = $derived(localFirst ? local?.receiptId : current?.receiptId);
  const action = $derived.by(() => {
    if (stale || localFirst || !current || !step) return;
    if (canEdit && step.stage === 'archive' && ['archive_encrypted','archive_corrupt'].includes(step.reason ?? '')) {
      return { text:'Передать новый комплект', href:scopedUrl(projectId,'receipts',{scope:scopeId,upload:1}) };
    }
    if (packageReviews && current.reviewId && step.stage === 'reading' && ['done','stopped'].includes(step.state)) {
      return {text:step.state === 'done' ? 'Открыть разбор' : 'Сверить требования',
        href:scopedUrl(projectId,'completeness',{packageReview:current.reviewId})};
    }
  });
  const delayed = $derived(!localFirst && !stale && step?.changedAt && checked &&
    (visibleState === 'running' || visibleState === 'waiting') && checked - Date.parse(step.changedAt) >= 300_000);
  const visible = $derived(!forbidden && (local || receipts.length || stale));

  $effect(() => {
    confirmedStop = !stale && !localFirst && step?.stage === 'reading' && step.state === 'stopped' && current && step.reason
      ? current.receiptId + '/' + step.reason : undefined;
  });

  function time(value:number|string) { return new Date(value).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'}); }
  function eventTime(value:string) { return new Date(value).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}); }
  function receiptLink(id?:string) { return scopedUrl(projectId,'receipts',{scope:scopeId},id); }

  $effect(()=>{
    const project=projectId, lifetime=new AbortController();
    let timer:ReturnType<typeof setTimeout>, busy=false, again=false;
    const schedule=(ms:number)=>{clearTimeout(timer);timer=setTimeout(load,ms);};
    async function load() {
      if(lifetime.signal.aborted || document.hidden) return;
      if(busy){again=true;return;}
      busy=true;clearTimeout(timer);
      let delay=15_000;
      try {
        const res=await api.json<ProcessingStatus>(projectApi(project)+'/processing-status',
          {signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(12_000)])});
        if(lifetime.signal.aborted) return;
        if(res.projectId!==project || !Array.isArray(res.receipts)) throw new Error('invalid_status');
        receipts=res.receipts;stale=false;forbidden=false;checked=Date.now();
        if(res.receipts.some(r=>r.steps.some(s=>s.state!=='done'))) delay=6_000;
      } catch(error) {
        if(lifetime.signal.aborted) return;
        if(error instanceof ApiError && [401,403,404].includes(error.status)) {
          receipts=[];checked=undefined;forbidden=true;expanded=false;selectedId=undefined;
        } else stale=true;
      } finally {
        busy=false;
        if(!lifetime.signal.aborted && !document.hidden) schedule(again?300:delay);
        again=false;
      }
    }
    function onVisibility(){if(!document.hidden) void load();}
    function offline(){stale=true;}
    function refresh(){schedule(150);}
    poll=refresh;
    void load();
    window.addEventListener('online',onVisibility);window.addEventListener('offline',offline);
    document.addEventListener('visibilitychange',onVisibility);
    return ()=>{lifetime.abort();clearTimeout(timer);window.removeEventListener('online',onVisibility);
      window.removeEventListener('offline',offline);document.removeEventListener('visibilitychange',onVisibility);};
  });
  $effect(()=>{void refreshKey; void transfer?.running; untrack(()=>poll?.());});
</script>
{#if visible}
  <section class="process-strip" class:pinned={!expanded && visibleState!=='done'} data-state={visibleState} aria-label="Обработка комплектов">
    <div class="process-line">
      <span class="state-icon" aria-hidden="true">{visibleState==='done'?'✓':visibleState==='failed'?'!':visibleState==='stopped'?'Ⅱ':visibleState==='unknown'?'?':''}</span>
      <div class="copy"><div class="process-heading"><strong aria-live="polite" aria-atomic="true">{title}</strong>
        {#if current}<a class="receipt" aria-label={'Открыть поступление №'+current.number} href={receiptLink(receiptId)}>Поступление №{current.number}</a>
        {:else if receiptId}<a class="receipt" href={receiptLink(receiptId)}>К поступлению</a>{/if}
      </div>
      {#if detail}<p>{detail}</p>{/if}
      {#if newerReceipt}
        <p class="newer-receipt"><a href={receiptLink(newerReceipt.receiptId)}>Последнее поступление №{newerReceipt.number}</a>
          · {newerUpload?.title ?? processTitle(mainStep(newerReceipt.steps))}</p>
      {/if}
      {#if delayed && step?.changedAt}<p class="last-event">Последнее событие · {eventTime(step.changedAt)}</p>{/if}
      {#if action}<a class="next-action" href={action.href}>{action.text} →</a>{/if}</div>
      {#if stale}<button class="strip-action" onclick={()=>poll?.()}>Обновить статус</button>{/if}
      <button class="strip-action expand" aria-label="Этапы обработки" aria-expanded={expanded} onclick={()=>{expanded=!expanded;if(!expanded) selectedId=undefined;}}>Этапы{ordered.length>1?' ('+ordered.length+' пост.)':''} <span aria-hidden="true">{expanded?'⌃':'⌄'}</span></button>
    </div>
    {#if expanded}
      <div class="process-extra">
        {#if ordered.length>1 || local && !localFirst}
          <div class="other">{#each ordered as r (r.receiptId)}<button aria-pressed={current?.receiptId===r.receiptId} onclick={()=>selectedId=r.receiptId}>№{r.number} · {processTitle(mainStep(r.steps))}</button>{/each}
            {#if local && !localFirst}<span>{uploadDisplay(local).title} · {uploadDisplay(local).detail}</span>{/if}</div>
        {/if}
        {#if current && !stale}
          <ol>{#each Object.entries(stageNames).filter(([key])=>key!=='archive' || current?.steps.some(s=>s.stage==='archive')) as [key,label]}
            {@const stage=current.steps.find(s=>s.stage===key)}
            {@const liveUpload=key==='upload' && localView}
            <li class:muted={!stage && !liveUpload}><strong>{label}</strong><span>{liveUpload?localView?.title:stage?stateNames[stage.state]+(stage.running && stage.state!=='running'?' · в работе '+stage.running:''):'Начало не подтверждено'}{#if stage && stage.total>1} · {stage.done}/{stage.total}{/if}</span></li>
          {/each}</ol>
        {/if}
        {#if checked}<small>{#if step?.changedAt}<span>Последнее событие этапа · {eventTime(step.changedAt)}</span>{/if}<span>Статус проверен в {time(checked)}</span></small>{/if}
      </div>
    {/if}
  </section>
{/if}
<style>
  .process-strip{--accent:#335f9d;--tint:#edf3f9;--border:#cad7e4;margin:0 0 18px;border:1px solid var(--border);border-inline-start:3px solid var(--accent);border-radius:7px;background:var(--tint);color:var(--ink)}
  [data-state=stopped],[data-state=unknown]{--accent:#8a5a0b;--tint:#fff7e7;--border:#e6d2a8}
  [data-state=failed]{--accent:#a03526;--tint:#fcf0ed;--border:#eacbc4}
  [data-state=done]{--accent:#21665a;--tint:#f0f7f3;--border:#c7dbd2}
  .pinned{position:sticky;top:52px;z-index:2}
  @media(max-width:850px){.pinned{top:0}}
  .process-line{display:flex;align-items:center;gap:12px;padding:12px 17px;min-width:0}
  .state-icon{flex:0 0 21px;width:21px;height:21px;display:grid;place-items:center;border:1.6px solid var(--accent);color:var(--accent);border-radius:50%;font:700 13px/1 system-ui}
  [data-state=running] .state-icon{border-color:var(--border);border-top-color:var(--accent);border-right-color:var(--accent);animation:turn 1.3s linear infinite}
  [data-state=waiting] .state-icon::after{content:'';width:5px;height:6px;border-left:1.5px solid var(--accent);border-bottom:1.5px solid var(--accent);transform:translate(1px,-1px)}
  @keyframes turn{to{transform:rotate(360deg)}} @media(prefers-reduced-motion:reduce){[data-state=running] .state-icon{animation:none}}
  .copy{min-width:0;flex:1}.process-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 13px}.process-heading strong{font-size:1rem}.receipt{font-size:.83rem;color:var(--accent)}
  p{margin:3px 0 0;font-size:.88rem;overflow-wrap:anywhere}.strip-action,.other button{background:transparent;border:0;color:var(--accent);font-size:.85rem;padding:6px;min-height:32px;white-space:nowrap}.strip-action:hover,.other button:hover{text-decoration:underline}.expand span{padding-left:3px}
  .next-action{display:inline-block;margin-top:4px;font-weight:600;font-size:.87rem;color:var(--accent);text-underline-offset:3px}
  .newer-receipt{margin-top:6px}
  .last-event{font-size:.8rem;color:var(--muted)}
  .process-extra small{display:flex;gap:4px 16px;flex-wrap:wrap}
  .process-extra{border-top:1px solid var(--border);padding:12px 17px}.other{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:9px}.other [aria-pressed=true]{text-decoration:underline}
  ol{list-style:none;margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;padding:0}
  li{display:grid;align-content:start;gap:2px;border-left:2px solid var(--border);padding-left:9px;font-size:.85rem}li.muted,li span,small{color:var(--muted)}small{display:block;margin-top:9px}
  @media(max-width:680px){.process-line{flex-wrap:wrap;gap:6px 8px;padding:10px}.copy{flex-basis:55%}.process-heading{display:block}.receipt{display:block}.strip-action{padding:4px}.process-extra{padding:10px}ol{grid-template-columns:1fr 1fr}}
</style>
