<script lang="ts" module>
  import type { SourceAddress } from './copilot';
  import type { ReadingStopReason } from './reading-stop';
  export type TerraReading = {
    enabled: boolean;
    receipt: { receiptId: string; receiptNumber: number; inventoryOpen: boolean; acceptedVersions: number; rootFiles: number; rootArchives: number; directChildren: number; deeperChildren: number; officeParts: number;
      preparation?: { available: number; total: number; archives: number; technical: number } | null;
      primaryRequest?: { status: string; totalFiles?: number; evidenceFiles?: number; visualFiles?: number } | null } | null;
    report: { id: string; createdAt: string; summary: { present: number; partial: number; notFound: number; unassessed: number }; draftAvailable: boolean; hasQuestions?: boolean | null } | null;
    progress: { totalWindows: number; mappedVersions: number; completed: number; covered: number; partial?: number; noMatch: number; refused: number; held: number; reading: number; queued: number; unassigned: number; heldReasons: { reason: string; count: number }[]; observations: number;
      deep?: { status: string; reason: string | null; started: number; limit: number } | null;
      directed?: { mode: 'ordinary' | 'waiting_report' | 'waiting_index' | 'planning' | 'enough_evidence' | 'no_new_targets' | 'directed' | ReadingStopReason; openRequirements: number;
        indexPendingVersions: number; indexCompleteVersions: number; indexPendingUnits: number; indexUnknownVersions: number; pendingTargets: number;
        callCount?: number; callLimit?: number; stagnantWindows?: number };
    } | null;
    activity: { kind: string; documentId: string; versionId: string; label: string; anchor: SourceAddress | null; text: string | null; quote: string | null; value: string | null; unit: string | null; limitation: string | null; createdAt: string }[];
  };
</script>
<script lang="ts">
  import { originalUrl, renderAddress } from './copilot';
  import StartDecision from './StartDecision.svelte';
  import type { Snippet } from 'svelte';
  import type { Api } from './http';
  import { preliminaryStatusLabels, type PreliminaryStatus } from './preliminary-review';
  import { count, date } from './format';
  import { readingStopMessages, readingStopReason } from './reading-stop';
  import { scopedUrl } from './workspace';
  import type { WorkSlice } from './work-slice';
  let { data, slice, updatedAt, error, canEdit, api, contextId, pinnedSlice, refreshKey, documents, confirmedStop }: { confirmedStop?: string; documents?: Snippet; api: Api; contextId: string | null; pinnedSlice?: string | null; refreshKey: number; data: TerraReading; slice: WorkSlice; updatedAt?: number; error: string; canEdit: boolean } = $props();
  const receipt = $derived(data.receipt);
  const progress = $derived(data.progress);
  const report = $derived(data.report);
  const deep = $derived(progress?.deep);
  const directed = $derived(progress?.directed);
  const stopReason = $derived(readingStopReason(progress));
  const outstandingWindows = $derived(progress ? progress.totalWindows - progress.completed : 0);
  const total = $derived(report ? Object.values(report.summary).reduce((sum, value) => sum + value, 0) : 0);
  const evaluated = $derived(total - (report?.summary.unassessed ?? 0));
  const results = $derived(report ? [
    { status:'present', n:report.summary.present }, { status:'partial', n:report.summary.partial },
    { status:'not_found', n:report.summary.notFound }, { status:'unassessed', n:report.summary.unassessed },
  ] satisfies {status:PreliminaryStatus; n:number}[] : []);
  const matrix = $derived(scopedUrl(slice.projectId, 'completeness', {scope:slice.scopeId, context:contextId ?? slice.assessment?.contextId}));
  const holdLabels: Record<string, string> = {
    turn_limit: 'Можно продолжить с сохранённого места',
    turn_limit_final: 'Исчерпан лимит шагов по участку',
    repeated_rejected_action: 'Действие модели требует проверки',
    package_structure_pending: 'Готовится карта документа',
    subscription_outcome_unknown: 'Требуется сверить ответ провайдера'
  };
</script>
<div class="outcome-spread">
  {#if receipt}
    <StartDecision {api} projectId={slice.projectId} {contextId} version={slice.assessment?.version} {refreshKey}/>
  {/if}
  {@render documents?.()}
  <section class="card results-sheet" aria-labelledby="terra-title">
    <header><h2 id="terra-title">Комплектность поступления</h2>
      {#if receipt}<a class="receipt-no" href={scopedUrl(slice.projectId, 'receipts', {scope:slice.scopeId}, receipt.receiptId)}>№ {count(receipt.receiptNumber)}</a>{/if}
    </header>
    {#if error}<p role="alert">Не удалось обновить данные. {error}. Показаны последние полученные сведения.</p>{/if}
    {#if report}
      <div class="review-total"><strong>{count(evaluated)} <small>/ {count(total)}</small></strong><span>требований с предварительной оценкой</span></div>
      <div class="distribution" aria-hidden="true">{#each results as item}{#if item.n}<i class={item.status} style:flex={item.n}></i>{/if}{/each}</div>
      <ul class="outcomes" aria-label="Результаты по требованиям">
        {#each results as item}<li><a href={scopedUrl(slice.projectId, 'completeness', {packageReview:report.id, result:item.status, slice:pinnedSlice})}><i class={item.status} aria-hidden="true"></i>{preliminaryStatusLabels[item.status]} <b>{count(item.n)}</b></a></li>{/each}
      </ul>
      <div class="actions"><a class="button primary" href={matrix}>Открыть требования и источники</a>
        {#if report.draftAvailable}<a href={report.hasQuestions === false ? scopedUrl(slice.projectId, 'letters', {scope:slice.scopeId, context:contextId ?? slice.assessment?.contextId, slice:pinnedSlice}) : scopedUrl(slice.projectId, 'letters', {packageReview:report.id, slice:pinnedSlice})}>{report.hasQuestions === false ? 'Проверить состав письма' : 'Открыть черновик письма'}</a>{/if}
      </div>
    {:else if receipt}
      <p>Предварительная оценка пока не готова.</p>
      <a href={matrix}>Открыть требования</a>
    {:else}
      <p>Поступлений пока нет.</p>
      {#if canEdit}<a class="button primary" href={scopedUrl(slice.projectId, 'receipts', {scope:slice.scopeId, upload:1})}>Загрузить первый комплект</a>{/if}
    {/if}
  </section>
</div>
{#if stopReason && confirmedStop !== receipt?.receiptId+'/'+stopReason}
  <p class="reading-note" role="status" data-reading-stop><strong>Чтение остановлено.</strong> <span>{readingStopMessages[stopReason]}</span></p>
{:else if receipt?.primaryRequest?.status === 'unknown'}
  <p class="reading-note" role="status">Ответ системы чтения пока не подтверждён. Сохранённые основания доступны в требованиях.</p>
{/if}
{#if receipt}
  <details class="summary-disclosure reading-detail">
    <summary>Подробное чтение документов</summary>
    {#if report}<p class="meta">Разбор сохранён {date(report.createdAt)}.</p>{/if}
    {#if receipt.primaryRequest?.evidenceFiles !== undefined}<p>В первичном запросе — материалы из {count(receipt.primaryRequest.evidenceFiles)} файлов{receipt.primaryRequest.totalFiles !== undefined ? ' из ' + count(receipt.primaryRequest.totalFiles) : ''}.</p>{/if}
    {#if directed?.callCount != null}<p>Запросов к системе чтения · {count(directed.callCount)}{directed.callLimit != null ? ' из ' + count(directed.callLimit) : ''}.</p>{/if}
    {#if stopReason === 'target_limit' && deep?.limit != null}<p>Выбрано участков · {count(deep.started)} из {count(deep.limit)} разрешённых.</p>{/if}
    {#if stopReason === 'no_useful_change' && directed?.stagnantWindows != null}<p>Участков подряд без таких изменений · {count(directed.stagnantWindows)}.</p>{/if}
    {#if deep && !stopReason}
      <p data-deep-reading>
        {#if deep.reason === 'target_limit'}Адресное чтение остановлено с частичным результатом. Достигнут лимит в {count(deep.limit)} участка на поступление.
        {:else if deep.reason === 'no_new_targets'}Адресное чтение завершено. Для оставшихся вопросов система не нашла новых участков.
        {:else if deep.reason === 'no_readable_windows'}Адресное чтение остановлено. В подготовленном пакете нет доступных участков для уточнения требований.
        {:else if deep.reason === 'enough_evidence'}Адресное чтение завершено. Для автоматической оценки требований собрано достаточно подтверждений.
        {:else if deep.status === 'held'}Ожидается сверка ответа по приостановленному участку. Сохранённые результаты доступны.
        {:else}Начато адресное чтение. Выбрано участков · {count(deep.started)} из {count(deep.limit)} разрешённых.{/if}
      </p>
    {/if}
    {#if directed?.indexPendingVersions && !stopReason}
      <p>Текстовый индекс готов для {count(directed.indexCompleteVersions)} из {count(directed.indexCompleteVersions + directed.indexPendingVersions)} доступных редакций.
        {#if directed.indexPendingUnits} Ожидают индексации {count(directed.indexPendingUnits)} участков.{/if}
        {#if directed.indexUnknownVersions} Для {count(directed.indexUnknownVersions)} редакций объём ещё не определён.{/if}
      </p>
    {/if}
    {#if progress && progress.totalWindows}
      <p data-reading-progress>Результат чтения по <strong>{count(progress.completed)} из {count(progress.totalWindows)}</strong> участков. Сохранено наблюдений <strong>{count(progress.observations)}</strong>.</p>
      {#if progress.reading}
        <p>{stopReason ? 'В работе ещё есть ранее запущенные участки.' : 'Система читает документ.'}</p>
      {:else if !stopReason}
        {#if (progress.queued || directed?.pendingTargets) && (!deep || deep.status === 'running')}<p>Есть адресные участки, ожидающие чтения.</p>
        {:else if directed && !deep}
          {#if directed.mode === 'planning'}<p>Система выбирает адреса для уточнения открытых требований.</p>
          {:else if directed.mode === 'waiting_index'}<p>Новые адреса для чтения будут выбраны после подготовки текстового индекса.</p>
          {:else if directed.mode === 'ordinary' || directed.mode === 'waiting_report'}<p>Выбор участков начнётся по предварительному разбору.</p>
          {:else if directed.mode === 'enough_evidence'}<p>Предварительных опор достаточно для автоматического обзора. Остаток по участкам виден ниже.</p>
          {:else if directed.openRequirements > 0}<p>Для автоматического чтения новых адресов не выбрано. Требований с открытыми вопросами · {count(directed.openRequirements)}.</p>{/if}
        {:else if !deep && progress.unassigned}<p>Есть участки, ожидающие чтения.</p>{/if}
      {/if}
      {#if directed && outstandingWindows > 0}<p>Участков без завершённого чтения · {count(outstandingWindows)}.</p>{/if}
      {#if progress.held}<p>Приостановлено участков · {count(progress.held)}.</p>{/if}
      <a href={scopedUrl(slice.projectId, 'facts', { scope: slice.scopeId })}>Все найденные сведения</a>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex: Keyboard users can scroll the bounded reading excerpt. -->
      <div class="latest-reading" role="region" tabindex="0" aria-label="Последняя запись чтения">
        <h3>Последняя запись</h3>
        {#if data.activity.length}
        {@const item = data.activity[0]}
        {#if item.quote || item.text}<blockquote>{item.quote || item.text}</blockquote>{/if}
        {#if item.value}<p>{item.value}{item.unit ? ' ' + item.unit : ''}</p>{/if}
        {#if item.limitation}<p>{item.limitation}</p>{/if}
        <a href={originalUrl(item.documentId, item.versionId, item.anchor?.locator?.page)} target="_blank" rel="noopener">{item.label}{item.anchor ? ' · ' + renderAddress(item.anchor) : ''}</a>
        {:else}<p>Записей чтения пока нет.</p>{/if}
      </div>
      <details>
        <summary>Ход чтения по участкам</summary>
        <p>С находками · {count(progress.covered)}. Без совпадений · {count(progress.noMatch)}. Чтение завершилось отказом · {count(progress.refused)}.{#if progress.partial !== undefined} Частично прочитано · {count(progress.partial)}.{/if}</p>
        <p>Читается · {count(progress.reading)}. В очереди · {count(progress.queued)}. {#if directed && !deep}Новые адресные участки · {count(directed.pendingTargets)}. Без назначения · {count(progress.unassigned)}.{:else}Без назначения · {count(progress.unassigned)}.{/if}</p>
        {#each progress.heldReasons as item}<p>{holdLabels[item.reason] ?? item.reason} · {count(item.count)}</p>{/each}
      </details>
    {:else if !deep && !stopReason}<p>Карта участков для чтения пока не готова.</p>{/if}
    {#if updatedAt}<p class="meta">Данные обновлены {new Date(updatedAt).toLocaleTimeString('ru-RU')}.</p>{/if}
  </details>
  <details class="summary-disclosure">
    <summary>Что принято и подготовлено к чтению</summary>
    <p>Поступление №{count(receipt.receiptNumber)}. {receipt.inventoryOpen ? 'Опись открыта.' : 'Опись закрыта.'}</p>
    <p>На верхнем уровне архивов · {count(receipt.rootArchives)}, отдельных файлов · {count(receipt.rootFiles)}. Вложений первого уровня · {count(receipt.directChildren)}, более глубоких вложений · {count(receipt.deeperChildren)}.</p>
    {#if receipt.officeParts}<p>При распаковке документа Word в опись попали его служебные части · {count(receipt.officeParts)}. Они входят в общее число принятых версий.</p>{/if}
    {#if slice.files}<p>Файлов проекта с картой страниц, листов или других адресуемых частей · {count(slice.files.prepared)} из {count(slice.files.documents ?? slice.files.accepted)} документов проекта.</p>{/if}
    <a href={scopedUrl(slice.projectId, 'receipts', { scope: slice.scopeId }, receipt.receiptId)}>Открыть опись поступления</a>
  </details>
{/if}
<style>
  .outcome-spread { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.2fr); gap:14px; margin-bottom:14px; align-items:start; }
  .outcome-spread > :global(.decision-sheet) { grid-column:1/-1; }
  .outcome-spread > :global(.card) { margin:0; }
  .results-sheet { margin:0; padding:clamp(20px,2.25vw,32px); }
  .results-sheet:only-child { grid-column:1/-1; }
  header { display:flex; justify-content:space-between; align-items:baseline; gap:.5rem; }
  header h2 { margin:0; }
  .receipt-no { color:var(--muted); font: .85rem var(--font-mono); white-space:nowrap; }
  .review-total { display:flex; align-items:center; gap:16px; margin:1.35rem 0 .85rem; }
  .review-total strong { white-space:nowrap; font-size:clamp(2rem,3.3vw,3.2rem); line-height:1; letter-spacing:-.06em; font-weight:580; }
  .review-total small { font-size:.56em; color:var(--muted); }
  .review-total span { max-width:19ch; color:var(--muted); line-height:1.35; font-size:.88rem; }
  .distribution { display:flex; gap:3px; height:9px; overflow:hidden; border-radius:2px; background:var(--field); }
  .present { background:#288272; } .partial { background:#c08a34; } .not_found { background:#b44c3f; } .unassessed { background:#acb6c3; }
  .outcomes { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:5px 20px; padding:0; margin:.9rem 0 1.3rem; list-style:none; }
  .outcomes a { display:flex; text-decoration:none; color:var(--ink); min-height:32px; border-bottom:1px solid var(--line); gap:8px; align-items:center; font-size:.86rem; }
  .outcomes a:hover { color:var(--accent); border-color:var(--accent); }
  .outcomes li i { width:8px; height:8px; border-radius:2px; }
  .outcomes b { margin-left:auto; font-variant-numeric:tabular-nums; }
  .actions a { font-size:.87rem; }
  .reading-note { margin:14px 0; padding:10px 14px; border-left:3px solid #b88943; background:#fbf4e7; color:#67471e; font-size:.89rem; }
  .latest-reading { max-height:12rem; overflow:auto; }
  @media(max-width:1120px) { .outcome-spread { grid-template-columns:minmax(0,.85fr) minmax(0,1.2fr); } }
  @media(max-width:740px) { .outcome-spread { grid-template-columns:minmax(0,1fr); } }
</style>
