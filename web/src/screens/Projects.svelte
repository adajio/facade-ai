<script lang="ts">
  import { onMount } from 'svelte';
  import { ApiError, describe, query, type Api } from '../lib/http';
  import { Commands } from '../lib/commands';
  import type { Project, ProjectListProcessing, Session } from '../lib/contracts';
  import { projectProcessingPageSize } from '../../../src/modules/work-slice/processing-contract';
  import { projectStageLabel } from '../lib/project-stages';
  import { projectUrl } from '../lib/routes';
  import { scopedUrl } from '../lib/workspace';
  import { mainStep, processDetail, processTitle } from '../lib/process-status';
  import { date, label } from '../lib/format';
  import UiIcon from '../lib/UiIcon.svelte';
  import Notice from '../lib/Notice.svelte';

  let { api, session, refresh }: { api: Api; session: Session; refresh: () => Promise<void> } = $props();
  const commands = new Commands(() => api);
  let name = $state('');
  let filter = $state(new URLSearchParams(location.search).get('search') ?? '');
  let results = $state<Session>();
  let refreshSearch = $state(0);
  let extra = $state<Project[]>([]);
  let next = $state<string | null>();
  let paging = $state(false);
  let firstPage = $derived(filter.trim() ? results : session);
  let pageKey = $derived(next === undefined ? (firstPage?.nextCursor ?? null) : next);
  let creating = $state(false);
  let pending = $state(false);
  let error = $state('');
  let projects = $derived([...new Map([...(firstPage?.projects ?? session.projects), ...extra].map((project) => [project.id, project])).values()].filter((project) =>
    project.name.toLocaleLowerCase('ru').includes(filter.trim().toLocaleLowerCase('ru'))
  ));
  let canCreate = $derived(session.actions?.includes('organization:create-project') ?? false);
  let processing = $state<ProjectListProcessing['projects']>({});
  let checkedProjects = $state(new Set<string>());
  let processingStale = $state(false);
  let refreshProcessing = $state<() => void>();
  let processingIds = $derived(projects.filter(project => !project.scopeId).map(project => project.id).sort().join(','));

  $effect(() => {
    if (!processingIds) return;
    const ids = processingIds.split(',');
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += projectProcessingPageSize) {
      batches.push(ids.slice(i, i + projectProcessingPageSize));
    }
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let busy = false;
    let queued = false;
    async function load() {
      if (lifetime.signal.aborted || document.hidden) return;
      if (busy) {
        queued = true;
        return;
      }
      busy = true;
      clearTimeout(timer);
      let delay = 30_000;
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(12_000)]);
        const responses = await Promise.all(batches.map(batch =>
          api.json<ProjectListProcessing>(query('/api/me/project-processing', { projectIds: batch.join(',') }), { signal })));
        if (lifetime.signal.aborted) return;
        const current = Object.fromEntries(responses.flatMap(response => Object.entries(response.projects)));
        processing = current;
        checkedProjects = new Set(ids);
        processingStale = false;
        if (Object.values(current).some(receipt => receipt?.steps.some(step => step.state !== 'done'))) delay = 12_000;
      } catch (problem) {
        if (lifetime.signal.aborted) return;
        if (problem instanceof ApiError && [401, 403, 404].includes(problem.status)) {
          processing = {};
          if (problem.status !== 404 || checkedProjects.size) checkedProjects = new Set(ids);
        }
        processingStale = true;
      } finally {
        busy = false;
        if (!lifetime.signal.aborted && !document.hidden) timer = setTimeout(load, queued ? 0 : delay);
        queued = false;
      }
    }
    const reload = () => { void load(); };
    refreshProcessing = reload;
    reload();
    window.addEventListener('online', reload);
    document.addEventListener('visibilitychange', reload);
    return () => {
      lifetime.abort();
      clearTimeout(timer);
      window.removeEventListener('online', reload);
      document.removeEventListener('visibilitychange', reload);
    };
  });

  $effect(() => {
    const search = filter.trim();
    void refreshSearch;
    extra = [];
    results = undefined;
    next = undefined;
    error = '';
    if (!search) return;
    const cancel = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const found = await api.json<Session>(query('/api/me', { search }), { signal: cancel.signal });
        if (!cancel.signal.aborted) results = found;
      } catch (problem) {
        if (!cancel.signal.aborted) error = describe(problem);
      }
    }, 150);
    return () => { clearTimeout(timer); cancel.abort(); };
  });

  function updateFilter(value: string) {
    filter = value;
    const url = new URL(location.href);
    if (value.trim()) url.searchParams.set('search', value.trim());
    else url.searchParams.delete('search');
    history.replaceState(history.state, '', url);
  }

  async function more() {
    if (!pageKey || paging) return;
    const search = filter.trim();
    paging = true;
    error = '';
    try {
      const value = await api.json<Session>(query('/api/me', { cursor: pageKey, search: search || undefined }));
      if (filter.trim() !== search) return;
      extra = [...extra, ...value.projects];
      next = value.nextCursor ?? null;
    } catch (problem) {
      error = describe(problem);
    } finally {
      paging = false;
    }
  }

  function show() {
    creating = true;
    error = '';
  }

  function refreshList() {
    refreshSearch++;
    refreshProcessing?.();
    void refresh();
  }

  onMount(() => {
    if (canCreate && !session.projects.length) show();
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (pending) return;
    pending = true;
    error = '';
    try {
      const result = await commands.send<Project | { project: Project }>('/api/projects', 'POST', {
        name: name.trim(), mode: 'intake',
      });
      const project = 'project' in result ? result.project : result;
      window.location.assign(projectUrl(project.id));
    } catch (problem) {
      error = describe(problem);
    } finally {
      pending = false;
    }
  }
</script>

<main id="main" class="standalone projects">
  <div class="heading">
    <h1>Проекты</h1>
    {#if canCreate}<button type="button" class="primary" onclick={show}>Создать проект</button>{/if}
  </div>

  {#if creating && canCreate}
    <section class="card">
      <h2>Новый проект</h2>
      <form onsubmit={submit}>
        <div class="form-row">
          <label>Название проекта <input name="project-name" maxlength="200" required bind:value={name} /></label>
        </div>
        <Notice kind="error" message={error} />
        <div class="actions">
          <button class="primary" disabled={pending || !name.trim()}>Сохранить проект</button>
          <button type="button" class="quiet" onclick={() => creating = false}>Отмена</button>
        </div>
      </form>
    </section>
  {/if}

  {#if !creating}<Notice kind="error" message={error} />{/if}
  <section class="register" aria-label="Доступные проекты">
    <div class="register-tools">
      <label class="search">Поиск<input type="search" maxlength="200" value={filter} oninput={(e) => updateFilter(e.currentTarget.value)} placeholder="Название проекта" /></label>
      <button type="button" class="quiet" onclick={refreshList}>Обновить</button>
    </div>
    {#if projects.length}
      <ul class="project-list">
        {#each projects as project (project.id)}
          {@const receipt = processing[project.id]}
          {@const step = receipt && mainStep(receipt.steps)}
          <li>
            <div class="project-title">
              <div class="project-icon"><UiIcon name="building" size={25}/></div>
              <div>
                <a class="row-link" href={project.scopeId ? scopedUrl(project.id, 'fragments', {scope:project.scopeId}) : projectUrl(project.id)}>{project.name}</a>
                <p>{project.scopeId ? 'Опубликованный фрагмент' : project.stage ? projectStageLabel(project.stage) : 'Стадия уточняется'}</p>
              </div>
            </div>
            <div class="receipt-state">
              {#if !project.scopeId && (!checkedProjects.has(project.id) || Object.hasOwn(processing, project.id))}
                {#if receipt}
                  <a href={projectUrl(project.id, 'receipts', receipt.receiptId)}>Поступление №{receipt.number}</a>
                  <strong class:attention={step?.state === 'failed' || step?.state === 'stopped'}>
                    {processTitle(step ?? undefined)}
                  </strong>
                  {#if processingStale}<small>Статус не обновлён</small>
                  {:else if step}
                    {@const detail = processDetail(step, receipt.steps)}
                    {#if detail}<small>{detail}</small>{/if}
                  {:else if receipt.number === project.receiptNumber && project.receiptState}
                    <small>{project.receiptState === 'inventory_open' ? 'Опись открыта' : 'Опись закрыта'}</small>
                  {/if}
                  {#if receipt.latest}
                    <small class="latest-receipt"><a href={projectUrl(project.id, 'receipts', receipt.latest.receiptId)}>Последнее поступление №{receipt.latest.number}</a>
                      · {processTitle(mainStep(receipt.latest.steps))}</small>
                  {/if}
                {:else if receipt === null || project.receiptState === 'awaiting_receipt'}
                  Ожидается первый комплект
                {:else if project.receiptState}
                  Поступление №{project.receiptNumber} · {project.receiptState === 'inventory_open' ? 'Опись открыта' : 'Опись закрыта'}
                {:else}
                  Нет сведений о поступлении
                {/if}
                {#if !receipt && project.lastActivityAt}<small>{date(project.lastActivityAt)}</small>{/if}
              {/if}
            </div>
            <details><summary aria-label={'Сведения о проекте ' + project.name}>Сведения</summary>
              <dl><dt>Роль</dt><dd>{label(project.role)}</dd><dt>Перечень требований</dt><dd>{project.catalog ? project.catalog.name + ' · ' + project.catalog.revision : 'Не указан'}</dd></dl>
            </details>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="empty">{filter.trim() && !results && !error ? 'Выполняется поиск…' : filter.trim() ? 'По этому названию проекты не найдены.' : 'Список проектов пока пуст.'}</p>
    {/if}
    {#if pageKey}<div class="card-header"><button type="button" onclick={more} disabled={paging}>Ещё проекты</button></div>{/if}
  </section>
</main>

<style>
  .projects { max-width:1080px; margin-block:clamp(1.5rem,5vw,5rem); }
  .register { background:var(--paper); border:1px solid var(--line); border-radius:9px; }
  .register-tools { display:flex; justify-content:space-between; align-items:center; gap:14px; padding:15px 20px; border-bottom:1px solid var(--line); }
  .search { display:flex; align-items:center; gap:12px; }
  .project-list { list-style:none; margin:0; padding:0; }
  .project-list li { display:grid; grid-template-columns:minmax(0,1.55fr) minmax(0,1fr) minmax(0,.7fr); gap:20px; align-items:start; padding:22px; }
  .project-list li + li { border-top:1px solid var(--line); }
  .project-title { display:flex; align-items:start; gap:14px; }
  .project-title > div { min-width:0; }
  .project-icon { flex:none; width:43px; height:48px; display:grid; place-items:center; background:var(--tint); color:var(--accent-text); border-radius:4px; }
  .row-link { color:var(--ink); font-size:1.05rem; overflow-wrap:anywhere; }
  p,small { display:block; margin:.25rem 0 0; color:var(--muted); font-size:.84rem; }
  .receipt-state,details { font-size:.9rem; }
  .receipt-state strong { display:block; margin-top:.2rem; font-weight:600; }
  .receipt-state .attention { color:var(--danger); }
  .receipt-state .latest-receipt { margin-top:.65rem; }
  details summary { color:var(--accent-text); }
  dl { margin:.5rem 0 0; } dt { color:var(--muted); } dd { margin:0 0 .4rem; }
  @media(max-width:720px) { .project-list li { grid-template-columns:minmax(0,1fr); gap:9px; } .receipt-state:empty { display:none; } }
</style>
