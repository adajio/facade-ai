<script lang="ts">
  import { preliminaryQuestions, preliminaryStatusLabels, type PreliminaryReview, type PreliminaryStatus } from './preliminary-review';
  import { date } from './format';
  import { analysisScenarioLabel } from './intake';
  import { denied, describe, id, interrupted, type Api } from './http';
  import { projectV1, scopedUrl } from './workspace';
  import { readingStopMessages, readingStopReason } from './reading-stop';
  import type { FacadeAssessment } from './facade-assessment';
  import Notice from './Notice.svelte';
  import ScenarioOneLetter from './ScenarioOneLetter.svelte';
  import PreliminaryRequirementAnalysis from './PreliminaryRequirementAnalysis.svelte';
  import PreliminaryRowChange from './PreliminaryRowChange.svelte';
  import PreliminarySources from './PreliminarySources.svelte';
  import PreliminaryStatusBadge from './PreliminaryStatusBadge.svelte';
  import ReceiptEvidenceChain from './ReceiptEvidenceChain.svelte';
  import type { TerraReading } from './TerraReadingProgress.svelte';

  type ReadingProgress = { totalWindows: number; mappedVersions: number; acceptedVersions: number;
    completed: number; covered: number; partial?: number; noMatch: number; refused: number; held: number; reading: number };
  let { api, projectId, refreshKey, mode, canEdit = false, pinnedId, statusQuery, requirement, slice }: {
    pinnedId?: string; statusQuery?: string | null; requirement?: string | null; slice?: string | null;
    api: Api; projectId: string; refreshKey: number; canEdit?: boolean; mode: 'review' | 'letter';
  } = $props();
  let reviews = $state<PreliminaryReview[]>([]);
  let selectedId = $state('');
  let manuallySelected = $state(false);
  let error = $state('');
  let copied = $state('');
  let progress = $state<ReadingProgress>();
  let progressError = $state('');
  let textArea = $state<HTMLTextAreaElement>();
  let letterReading = $state<{ project: string; data: Pick<TerraReading, 'enabled' | 'receipt' | 'report' | 'progress'> }>();
  let loaded = $state(false);
  let retry = $state(0);
  let selected = $derived(reviews.find((item) => item.id === (pinnedId ?? selectedId)));
  const pinnedStatus = $derived(statusQuery && Object.hasOwn(preliminaryStatusLabels, statusQuery) ? statusQuery as PreliminaryStatus : undefined);
  const pinnedRows = $derived(selected?.rows.filter(row => !pinnedStatus || row.status === pinnedStatus) ?? []);
  const pinnedRow = $derived(requirement ? pinnedRows.find(row => row.key === requirement) : undefined);
  let pinnedTitle = $state<HTMLHeadingElement>();
  let focusedRequirement: string | undefined;
  $effect(() => {
    const title = pinnedTitle;
    if (pinnedRow?.key === focusedRequirement) return;
    if (!pinnedRow || title) focusedRequirement = pinnedRow?.key;
    if (pinnedRow && title) title.focus();
  });
  let engineerTarget = $state<{ reviewId: string; positionId: string; contextId: string; questionId: string }>();
  $effect(() => {
    const report = selected;
    const positionId = pinnedRow?.key;
    const project = projectId;
    void refreshKey;
    if (mode !== 'review' || !pinnedId || !positionId || !report?.isCurrent) return;
    const controller = new AbortController();
    void api.json<FacadeAssessment>(projectV1(project) + '/facade-assessment', { signal: controller.signal }).then(assessment => {
      if (controller.signal.aborted) return;
      engineerTarget = undefined;
      if (assessment.projectId !== project || assessment.catalogVersionId !== report.catalogVersionId) return;
      const matches = assessment.contexts.filter(area => area.kind === 'common').flatMap(area =>
        area.questions.filter(question => question.requirement.positionId === positionId).map(question => ({
          reviewId: report.id, positionId, contextId: area.assessmentContextId, questionId: question.id,
        })));
      if (matches.length === 1) engineerTarget = matches[0];
    }).catch(() => { if (!controller.signal.aborted) engineerTarget = undefined; });
    return () => controller.abort();
  });
  let scopeNote = $derived(selected?.model === 'gemini-3.8-flash'
    ? selected.scopeNote.replace(/^Сценарий 1\. Проверено по чек-листу после классификации, OCR и извлечения фактов\.\s*/u, '')
    : selected?.scopeNote);
  let progressReviewId = $derived(mode === 'review' && !pinnedId && selected?.isCurrent && selected.model !== 'gemini-3.8-flash' ? selected.id : undefined);
  const letterReviewId = $derived(mode === 'letter' && selected?.isCurrent && selected.model !== 'gemini-3.8-flash' ? selected.id : undefined);
  const letterStop = $derived.by(() => {
    const data = letterReading?.data;
    if (!letterReviewId || letterReading?.project !== projectId || !data?.enabled ||
        data.report?.id !== letterReviewId || data.receipt?.receiptId !== selected?.receiptId) return;
    return readingStopReason(data.progress);
  });
  const questions = $derived.by(() => {
    const all = selected ? preliminaryQuestions(selected.rows) : [];
    return requirement ? [
      ...all.filter(question => question.rowKeys.has(requirement)),
      ...all.filter(question => !question.rowKeys.has(requirement)),
    ] : all;
  });
  let counts = $derived(selected ? (Object.keys(preliminaryStatusLabels) as PreliminaryStatus[]).map((status) => ({
    status, count: selected!.rows.filter((row) => row.status === status).length,
  })) : []);

  $effect(() => {
    const project = projectId;
    void refreshKey; void retry;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(20_000);
    async function load() {
      const items: PreliminaryReview[] = [];
      let cursor: string | null = null;
      do {
        const path = projectV1(project) + '/preliminary-package-reviews' + (cursor ? '?after=' + encodeURIComponent(cursor) : '');
        const page: { items: PreliminaryReview[]; nextCursor?: string | null } = await api.json(path, { signal: AbortSignal.any([controller.signal, deadline]) });
        items.push(...page.items);
        if (page.nextCursor && page.nextCursor === cursor) throw new Error('Курсор истории не продвинулся');
        cursor = page.nextCursor ?? null;
      } while (cursor);
      if (controller.signal.aborted) return;
      reviews = items;
      loaded = true;
      if (!manuallySelected || !items.some((item) => item.id === selectedId)) {
        selectedId = (items.find((item) => item.isCurrent) ?? items[0])?.id ?? '';
        manuallySelected = false;
      }
      error = '';
    }
    void load().catch((failure) => {
      if (!controller.signal.aborted && (deadline.aborted || !interrupted(failure))) {
        if (denied(failure)) { reviews = []; selectedId = ''; }
        error = deadline.aborted ? 'Сервер не ответил вовремя.' : describe(failure);
      }
    });
    return () => controller.abort();
  });

  $effect(() => {
    const reviewId = progressReviewId;
    const project = projectId;
    void refreshKey;
    progress = undefined;
    progressError = '';
    if (!reviewId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function loadProgress() {
      let finished = false;
      try {
        const result = await api.json<ReadingProgress>(projectV1(project) + '/preliminary-package-reviews/' + id(reviewId!) + '/reading-progress', { signal: controller.signal });
        if (controller.signal.aborted) return;
        progress = result;
        progressError = '';
        finished = result.acceptedVersions > 0 && result.mappedVersions >= result.acceptedVersions &&
          result.completed >= result.totalWindows && result.reading === 0 && result.held === 0;
      } catch (failure) {
        if (controller.signal.aborted || interrupted(failure)) return;
        progressError = describe(failure);
      }
      if (!controller.signal.aborted && !finished) timer = setTimeout(loadProgress, 30_000);
    }
    void loadProgress();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  });

  $effect(() => {
    const project = projectId;
    void refreshKey;
    if (!letterReviewId) return;
    const controller = new AbortController();
    void api.json<NonNullable<typeof letterReading>['data']>(projectV1(project) + '/terra-reading', { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) letterReading = { project, data };
      })
      .catch(failure => {
        if (!controller.signal.aborted && denied(failure)) letterReading = undefined;
      });
    return () => controller.abort();
  });

  async function copyDraft() {
    const draft = selected;
    if (!draft || error || !draft.draftText.trim()) return;
    try {
      await navigator.clipboard.writeText(draft.draftText);
      if (selected?.id === draft.id) copied = 'Текст скопирован.';
    } catch {
      if (selected?.id !== draft.id) return;
      textArea?.focus();
      textArea?.select();
      copied = 'Текст выделен. Скопируйте его обычной командой копирования.';
    }
  }

  function pinnedUrl(section: 'completeness' | 'letters', positionId?: string) {
    return scopedUrl(projectId, section, { packageReview: pinnedId, result: pinnedStatus, requirement: positionId, slice });
  }
</script>

{#if error}
  <section class="card"><h2>Предварительный разбор пакета</h2><Notice kind="error" message={'Не удалось загрузить предварительный разбор: ' + error + (selected ? '. Показан последний полученный результат.' : '')} /><button type="button" onclick={() => retry++}>Повторить загрузку разбора</button></section>
{/if}
{#if pinnedId && mode === 'review'}
  {#if selected}
    <section class="card report-rows" aria-labelledby="pinned-review-title">
      <header class="card-header">
        <h2 id="pinned-review-title" bind:this={pinnedTitle} tabindex="-1">{pinnedRow?.title ?? ((pinnedStatus ? preliminaryStatusLabels[pinnedStatus] : 'Все результаты') + ' · ' + pinnedRows.length)}</h2>
        {#if requirement}
          <a href={pinnedUrl('completeness')}>К списку «{pinnedStatus ? preliminaryStatusLabels[pinnedStatus] : 'Все результаты'}»</a>
        {:else}
          <a href={scopedUrl(projectId, 'overview', { slice })}>К обзору проекта</a>
        {/if}
      </header>
      <p class="meta">{selected.isCurrent ? 'Предварительный разбор' : 'Исторический разбор · только чтение'} · {date(selected.createdAt)} · Весь комплект</p>
      {#if pinnedRow}
        <PreliminaryRequirementAnalysis row={pinnedRow} receiptHref={scopedUrl(projectId, 'receipts', {}, selected.receiptId)} />
        <PreliminaryRowChange row={pinnedRow} changes={selected.changes} />
        <div class="actions">
          {#if selected.isCurrent && !error && engineerTarget?.reviewId === selected.id && engineerTarget.positionId === pinnedRow.key}
            <a class="button primary" href={scopedUrl(projectId, 'completeness', {
              context: engineerTarget.contextId, result: pinnedStatus, slice, originReview: selected.id, originRequirement: pinnedRow.key,
            }, engineerTarget.questionId)}>{canEdit ? 'Открыть решение по требованию' : 'Открыть требование в комплектности'}</a>
          {/if}
          <a class="button" href={pinnedUrl('letters', pinnedRow.key)}>Проверить предварительный текст письма</a>
        </div>
        {#if scopeNote}<details><summary>Границы разбора</summary><p>{scopeNote}</p></details>{/if}
      {:else if requirement}
        <p role="status">Это требование недоступно в выбранных результатах.</p>
      {:else}
        {#if scopeNote}<p>{scopeNote}</p>{/if}
        <ul class="plain-list">
          {#each pinnedRows as row (row.key)}
            <li class="report-row"><a href={pinnedUrl('completeness', row.key)}>{row.title}</a></li>
          {:else}<li>В этом состоянии нет требований.</li>{/each}
        </ul>
      {/if}
    </section>
  {/if}
{:else if selected}
  <section class="card preliminary-review" class:letter-sheet={mode === 'letter'} aria-label={mode === 'review' ? 'Предварительный разбор пакета' : 'Черновик письма по результатам проверки'}>
    <h2>{mode === 'review' ? 'Предварительный разбор пакета' : 'Черновик письма по результатам проверки'}</h2>
    {#if pinnedId && requirement}
      <a href={pinnedUrl('completeness', requirement)}>К требованию в этом разборе</a>
    {/if}
    {#if pinnedId}
      <a href={scopedUrl(projectId, 'letters', {})}>К актуальному составу письма</a>
    {:else if reviews.length > 1}
      <label>Разбор
        <select bind:value={selectedId} onchange={() => { manuallySelected = true; copied = ''; }}>
          {#each reviews as item (item.id)}
            <option value={item.id} title={item.receiptId}>{date(item.createdAt)} · {item.isCurrent ? 'Актуальный' : 'Исторический'}</option>
          {/each}
        </select>
      </label>
    {/if}
    <p title={selected.receiptId}><strong>{selected.isCurrent ? 'Актуальный разбор' : 'Исторический разбор'}</strong> · {date(selected.createdAt)}</p>
    {#if mode === 'review'}<p class="meta">{selected.stage} · {analysisScenarioLabel(selected.model === 'gemini-3.8-flash' ? 1 : 2)}</p>{/if}
    {#if scopeNote}<p>{scopeNote}</p>{/if}
    {#if mode === 'review' && selected.isCurrent && selected.model !== 'gemini-3.8-flash'}
      {#if progressError}<p role="alert">Не удалось загрузить состояние постраничного чтения: {progressError}</p>{/if}
      {#if progress && !progressError}
        <p role="status" class="meta">Постраничное чтение:
          {#if progress.mappedVersions < progress.acceptedVersions || progress.acceptedVersions === 0}
            строится карта файлов ({progress.mappedVersions} из {progress.acceptedVersions}).
            {#if progress.totalWindows > 0} Результат по {progress.completed} из {progress.totalWindows} участков.{/if}
          {:else if progress.totalWindows === 0}
            в карте нет участков для чтения.
          {:else}
            результат по {progress.completed} из {progress.totalWindows} участков.
          {/if}
          {#if progress.totalWindows > 0}
            С находками {progress.covered}, без совпадений {progress.noMatch}, с отказом {progress.refused}{#if progress.partial !== undefined}, частично прочитано {progress.partial}{/if}.
          {/if}
          {#if progress.held > 0} Ожидают разбора: {progress.held}.{/if}
          Сейчас читается {progress.reading}.
        </p>
      {/if}
    {/if}
    {#if mode === 'review'}
      <div class="actions" aria-label="Число позиций по состояниям">
        {#each counts as item (item.status)}<PreliminaryStatusBadge status={item.status} count={item.count} />{/each}
      </div>
      <p class="meta">Всего позиций: {selected.rows.length}</p>
      <details><summary>Все выводы и источники</summary>
      <div class="table-wrap"><table>
        <thead><tr><th>Позиция</th><th>Предварительный разбор и источники</th></tr></thead>
        <tbody>
          {#each selected.rows as row (row.key)}
            <tr><td>{row.title}</td><td>
              <PreliminaryRequirementAnalysis {row} />
              <PreliminaryRowChange {row} changes={selected.changes} />
            </td></tr>
          {/each}
        </tbody>
      </table></div></details>
    {:else}
      <p class="notice"><strong>Предварительный текст для внутренней сверки.</strong> Допуск к отправке устанавливается по подтверждённым пунктам письма.</p>
      <details class="letter-sources" open={Boolean(pinnedRow)}>
        <summary>Основания вопросов письма</summary>
        {#if questions.length}
          <ol>
            {#each questions as question (question.key)}
              <li class:requested-ground={requirement && question.rowKeys.has(requirement)}>
                <strong>{[...question.subjects].join(' / ')}</strong>
                <p>{question.text}</p>
                <PreliminarySources sources={question.sources} label={question.subjects.size === 1 ? 'Основания вопроса по свойству «' + question.property + '»' : 'Источники этого вопроса'} />
              </li>
            {/each}
          </ol>
        {:else}
          <p>Для этого разбора нет сохранённых адресных оснований вопросов письма.</p>
        {/if}
      </details>
      {#if letterStop}
        <div class="notice letter-reading-stop">
          <div role="status">
            <p><strong>Черновик по частично прочитанному пакету.</strong></p>
            <p>{readingStopMessages[letterStop]}</p>

          </div>
          <a href={pinnedId ? pinnedUrl('completeness', requirement ?? undefined) : scopedUrl(projectId, 'completeness', {})}>Сверить требования и источники</a>
        </div>
      {/if}
      {#if selected.changes?.baselineId === null}
        <p class="meta">Первоначальный проект письма.</p>
      {:else if selected.changes && !selected.changes.letter.changed}
        <p class="meta">{selected.changes.baselineScope === 'previous_receipt' ? 'Проект письма с предыдущего поступления без изменений.' : 'Проект письма с первоначального разбора без изменений.'}</p>
      {:else if selected.changes}
        {@const changes = selected.changes}
        {@const earlierReceipt = changes.baselineScope === 'previous_receipt'}
        <p title={changes.baselineReceiptId ?? undefined}>
          {earlierReceipt ? 'Проект письма изменился после предыдущего поступления' : 'Проект письма изменился после первоначального разбора'}{changes.baselineAt ? ' от ' + date(changes.baselineAt) : ''}.
        </p>
        {#if changes.letter.removed.length || changes.letter.added.length}
          <details class="letter-changes">
            <summary>Изменения проекта письма</summary>
            <div class="form-row">
              <div>
                <h3>{earlierReceipt ? 'Текст по предыдущему поступлению' : 'Первоначальный текст'}</h3>
                {#each changes.letter.removed as text}<p>{text}</p>{:else}<p>Фрагменты не исключены.</p>{/each}
              </div>
              <div>
                <h3>Текст в этой редакции</h3>
                {#each changes.letter.added as text}<p>{text}</p>{:else}<p>Фрагменты не добавлены.</p>{/each}
              </div>
            </div>
          </details>
        {/if}
      {/if}
      {#if selected.model === 'gemini-3.8-flash' && canEdit}
        {#key selected.id}
          <ScenarioOneLetter {api} {projectId} reviewId={selected.id} isCurrent={selected.isCurrent} />
        {/key}
      {:else}
      <label class="draft-label"><span class="visually-hidden">Текст предварительного черновика</span>
        <textarea class="draft-paper" bind:this={textArea} readonly rows="7" value={selected.draftText}></textarea>
      </label>
      <div class="actions"><button type="button" onclick={copyDraft} disabled={!selected.draftText.trim() || Boolean(error)}>Скопировать предварительный текст</button><span role="status">{copied}</span></div>
      {/if}
    {/if}
  </section>
  {#if mode === 'review'}
    {#key selected.id}
      <ReceiptEvidenceChain {api} {projectId} receiptId={selected.receiptId} reviewId={selected.id} {refreshKey} />
    {/key}
  {/if}
{/if}
{#if pinnedId && !selected && !error}
  <p role="status">{loaded ? 'Этот разбор недоступен.' : 'Загружаем разбор поступления…'}</p>
{/if}

<style>
  .report-row { border-top:1px solid var(--line); }
  .report-row > a { display:block; padding:.85rem 0; }
  .letter-sheet { border-top:3px solid var(--rail); }
  .draft-paper { min-height:11rem; max-height:70dvh; field-sizing:content; border:1px solid var(--line); background:#fdfdfb; padding:clamp(16px,2vw,30px); font-family:Georgia,"Times New Roman",serif; font-size:1.1rem; line-height:1.62; }
  .draft-label { margin:1rem 0; }
  .letter-reading-stop { background:#fbf4e7; border:0; border-left:3px solid #b88943; border-radius:0; }
  .letter-sources > summary { padding:8px 0; }
  .letter-reading-stop p { margin: 0 0 .35rem; }
  .letter-sources { margin-block-start: .85rem; }
  .letter-sources li + li { margin-block-start: .7rem; }
  .requested-ground { border-inline-start: 2px solid var(--rail); padding-inline-start: .65rem; }
  .letter-sources p { margin: .35rem 0; }
  .letter-changes { margin-block-end: .85rem; }
  .letter-changes .form-row { align-items: start; }
  .letter-changes .form-row > div { flex: 1 1 15rem; min-width: 0; margin-block-start: .5rem; }
  .letter-changes p { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
