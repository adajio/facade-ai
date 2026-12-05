<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { available, type Project, type Session } from '../lib/contracts';
  import { ApiError, denied, describe, interrupted, query, type Api } from '../lib/http';
  import { Commands } from '../lib/commands';
  import { sections, type Route, type Section } from '../lib/routes';
  import { isEngineer, projectApi, scopedUrl, type Citation, type EventPage, type Projection } from '../lib/workspace';
  import Notice from '../lib/Notice.svelte';
  import PreliminaryPackageReview from '../lib/PreliminaryPackageReview.svelte';
  import EvidenceViewer from '../lib/EvidenceViewer.svelte';
  import DualEvidenceViewer from '../lib/DualEvidenceViewer.svelte';
  import UiIcon from '../lib/UiIcon.svelte';
  import { projectStageLabel } from '../lib/project-stages';
  import ProcessingStrip from '../lib/ProcessingStrip.svelte';
  import NavRail from '../lib/NavRail.svelte';
  import SplitHandle from '../lib/SplitHandle.svelte';
  import { copy } from '../lib/copy';
  import type { CopilotBudget } from '../lib/copilot';
  import type { EvidenceActions } from '../lib/workspace';
  import { triageOptions, type Triage } from '../lib/triage';
  import ProjectSettings from './ProjectSettings.svelte';
  import Overview from './Overview.svelte';
  import Receipts from './Receipts.svelte';
  import Completeness from './Completeness.svelte';
  import FacadeAssessment from './FacadeAssessment.svelte';
  import Questions from './Questions.svelte';
  import Letters from './Letters.svelte';
  import Members from './Members.svelte';
  import Fragments from './Fragments.svelte';
  import Copilot from './Copilot.svelte';

  let { api, project, route, masked, session, signOut, navigate, refresh, onDenied, followSavedAssessment, setDocumentPage, setDocumentCad }: {
    api: Api; project: Project; route: Route; masked: boolean; refresh: (foreground?: boolean) => Promise<void>;
    session: Session; signOut: () => void; navigate: (path: string) => boolean;
    onDenied: () => void; followSavedAssessment: (submittedUrl: string) => void; setDocumentPage: (page?: number) => void; setDocumentCad: (part?: string, entity?: string) => void;
  } = $props();

  let section = $derived(route.section ?? 'overview');
  let isolatedSection = $derived(section === 'fragments' || section === 'copilot');
  let projectId = $derived(project.id);
  let scopes = $derived(project.scopes ?? []);
  let requestedScope = $derived(route.params.get('scope') ?? '');
  let missingScope = $derived(Boolean(requestedScope && !scopes.some((scope) => scope.id === requestedScope)));
  let scopeId = $derived(requestedScope || scopes[0]?.id || '');
  let filter = $derived(route.params.get('filter') ?? '');
  let pinnedSlice = $derived(route.params.get('slice') ?? undefined);
  let revision = $derived(route.params.get('revision') ?? undefined);
  let objectId = $derived(route.objectId);
  let showPreliminary = $derived(project.intakeMode && !project.scopeId && !requestedScope &&
    !masked && !revision && !objectId && !route.params.has('sent') && !route.params.has('response') &&
    !(section === 'completeness' && route.params.has('seen')));
  let evidenceId = $derived(route.params.get('evidence'));
  let observationId = $derived(route.params.get('observation') ?? undefined);
  let evidenceComponent = $derived(route.params.get('component'));
  let evidenceLine = $derived(route.params.get('line'));
  let projection = $state<Projection>();
  let copilotBudget = $state<CopilotBudget>();
  let synchronizedAt = $state<number>();
  let subscriptionError = $state('');
  let refreshKey = $state(0);
  let confirmedStop = $state<string>();
  let refs = $state<Citation[]>([]);
  let comparison = $state<{ actions?: EvidenceActions }>();
  let selected = $state(0);
  let componentIndex = $state<number>();
  let trigger: HTMLElement | undefined;
  let scopeName = $state('');
  let stage = $state('');
  let scopeForm = $state(false);
  let scopeBusy = $state(false);
  let scopeError = $state('');
  let loopRevision = $state(0);
  let collapsed = $state(localStorage.getItem('ui.railCollapsed') === 'true');
  let autoCollapsed = $state(false);
  let layoutWidth = $state<55 | 56>(55);
  let compact = $state(false);
  let splitWidth = $state<number>();
  let drawer = $state(false);
  let drawerWidth = $state(62);
  let bottomHeight = $state(62.5);
  let triage = $state<Triage>();
  let lastMatrix = $state<string>();
  let reviewSection = $derived(section === 'completeness' || section === 'facts' || section === 'questions');
  let evidenceOpen = $derived(refs.length > 0 && !masked);
  let effectiveCollapsed = $derived(compact || autoCollapsed || collapsed);
  let width = $derived(splitWidth ?? layoutWidth);
  let navCounts = $derived({
    receipts: projection?.navCounts?.activeUploads,
    completeness: projection?.navCounts?.needsReview,
    letters: projection?.navCounts?.readyForLetter,
    members: projection?.navCounts?.members,
  });
  const commands = new Commands(() => api);

  function resize() {
    compact = matchMedia('(min-width: 851px) and (max-width: 1140px)').matches;
    layoutWidth = matchMedia('(max-width: 1366px)').matches ? 56 : 55;
  }
  resize();

  $effect(() => {
    const copilotSource = section === 'copilot' && route.params.has('source');
    autoCollapsed = (evidenceOpen || copilotSource) && layoutWidth === 56 && !compact;
    if (!evidenceOpen) drawer = false;
  });

  $effect(() => {
    const id = projectId;
    if (masked || section !== 'copilot' || !isEngineer(project)) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refreshBudget() {
      try {
        copilotBudget = await api.json<CopilotBudget>(projectApi(id) + '/copilot/budget', { signal: stop.signal });
      } catch {
        if (!stop.signal.aborted) copilotBudget = { state: 'unavailable' };
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(refreshBudget, 15_000);
      }
    }
    void refreshBudget();
    return () => { stop.abort(); clearTimeout(timer); copilotBudget = undefined; };
  });

  $effect(() => {
    void scopeId;
    triage = undefined;
    lastMatrix = undefined;
  });

  $effect(() => {
    if (section === 'completeness' && !route.params.has('packageReview')) {
      const link = scopedUrl(project.id, section, {
        scope: scopeId, context: route.params.get('context'), filter, revision, slice: pinnedSlice, result:route.params.get('result'), seen:route.params.get('seen'),
      }, objectId);
      lastMatrix = link;
    }
  });

  function chooseTriage(value: Triage) {
    triage = value;
    const url = new URL(window.location.href);
    url.searchParams.set('filter', value);
    navigate(url.pathname + url.search);
  }

  function toggleRail() {
    collapsed = !effectiveCollapsed;
    autoCollapsed = false;
    localStorage.setItem('ui.railCollapsed', String(collapsed));
  }

  function resizeViewer(value: number) {
    splitWidth = Math.max(35, Math.min(68, value));
  }

  function resizeDrawer(value: number) {
    drawerWidth = Math.max(35, Math.min(68, value));
  }

  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.isComposing ||
        (event.target instanceof HTMLElement && event.target.closest('input:not([type="radio"]), textarea, select, [contenteditable]'))) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b' && !compact) {
      event.preventDefault();
      toggleRail();
    } else if (reviewSection && !event.metaKey && !event.ctrlKey) {
      const tab = triageOptions[Number(event.key) - 1];
      if (tab && section === 'completeness' && !evidenceOpen && event.target instanceof HTMLElement && event.target.closest('.triage-actions')) {
        event.preventDefault();
        chooseTriage(tab);
      } else if (!evidenceOpen && ['j', 'k', 'ArrowDown', 'ArrowUp'].includes(event.key) &&
          (event.target instanceof HTMLElement && event.target.closest('.table-wrap'))) {
        const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-triage-row]'));
        if (!rows.length) return;
        const selected = rows.indexOf(document.activeElement as HTMLElement);
        if (event.key.startsWith('Arrow') && selected < 0) return;
        const direction = ['j', 'ArrowDown'].includes(event.key) ? 1 : -1;
        event.preventDefault();
        rows[selected < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, selected + direction))]?.focus();
      }
    }
  }

  function scopeLink(next: Section = section, replacement = scopeId, sameContext = true) {
    return scopedUrl(project.id, next, {
      scope: replacement || undefined,
      ...(sameContext && next === section ? { filter, slice: pinnedSlice } : {}),
      ...(sameContext && project.intakeMode && (!scopeId || route.params.has('context')) && !project.scopeId && (reviewSection || section === 'letters' || section === 'overview') && ['overview','facts','questions','letters','completeness'].includes(next)
        ? { context: route.params.get('context') } : {}),
      ...(next === 'fragments' && section === 'fragments' && isEngineer(project) ? {
        document: route.params.get('document'), version: route.params.get('version'), page: route.params.get('page'),
      } : {}),
    });
  }

  function renew() {
    refreshKey += 1;
    loopRevision += 1;
  }

  $effect(() => {
    const base = projectApi(projectId);
    const activeScope = scopeId;
    if (masked || isolatedSection || missingScope) return;
    void loopRevision;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let cursor: string | undefined;
    const signal = controller.signal;

    async function watch() {
      let events: EventPage['events'] = [];
      try {
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
        if (cursor !== undefined) {
          let position = cursor;
          for (;;) {
            const eventPath = query(base + '/events', { after: position, scopeId: activeScope, limit: 100 });
            const page = await api.json<EventPage>(eventPath, { signal: requestSignal });
            events = [...events, ...page.events].slice(-10);
            if (page.hasMore && page.cursor === position) throw new Error('Курсор не продвинулся');
            position = page.cursor;
            if (!page.hasMore) break;
          }
          if (!events.length) {
            subscriptionError = '';
            synchronizedAt = Date.now();
            return;
          }
        }
        const before = cursor;
        const fresh = await api.json<Projection>(query(base + '/snapshot', { scopeId: activeScope }), {
          signal: requestSignal,
        });
        cursor = events.at(-1)?.cursor ?? fresh.cursor;
        const known = new Map((projection?.changes ?? []).map((item) => [item.cursor, item]));
        for (const item of events) known.set(item.cursor, item);
        projection = { ...fresh, changes: Array.from(known.values()).slice(-10).reverse() };
        subscriptionError = '';
        synchronizedAt = Date.now();
        if (before !== cursor || before === undefined) refreshKey += 1;
      } catch (error) {
        if (signal.aborted || interrupted(error)) return;
        if (denied(error)) {
          // A missing route and a hidden project both return 404. Verify the
          // project itself before making either inference.
          if (error instanceof ApiError && error.status === 403) onDenied();
          else void refresh();
        }
        if (error instanceof ApiError && error.code === 'snapshot_required') {
          cursor = undefined;
          subscriptionError = copy.snapshotRequired;
        } else {
          cursor = undefined;
          subscriptionError = describe(error);
        }
      } finally {
        if (!signal.aborted) timer = setTimeout(watch, 2500);
      }
    }
    void watch();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  });

  $effect(() => {
    void projectId;
    void scopeId;
    projection = undefined;
    subscriptionError = '';
    synchronizedAt = undefined;
  });

  $effect(() => {
    void section;
    void scopeId;
    void objectId;
    const evidence = isolatedSection || missingScope ? null : evidenceId;
    const lineId = evidenceLine || undefined;
    const observation = lineId ? undefined : observationId;
    const component = evidenceComponent;
    untrack(() => {
      refs = evidence ? [{ evidenceId: evidence, observationId: observation, lineId }] : [];
      comparison = undefined;
      selected = 0;
      componentIndex = component && /^\d{1,2}$/u.test(component) ? Number(component) : undefined;
      trigger = undefined;
    });
  });

  function address(index?: number) {
    const url = new URL(window.location.href);
    const ref = index === undefined ? undefined : refs[index];
    if (ref) {
      url.searchParams.set('evidence', ref.evidenceId);
      if (ref.lineId) url.searchParams.set('line', ref.lineId);
      else url.searchParams.delete('line');
      if (ref.observationId) url.searchParams.set('observation', ref.observationId);
      else url.searchParams.delete('observation');
      if (ref.observationId && componentIndex !== undefined) url.searchParams.set('component', String(componentIndex));
      else url.searchParams.delete('component');
    } else {
      url.searchParams.delete('evidence');
      url.searchParams.delete('line');
      url.searchParams.delete('observation');
      url.searchParams.delete('component');
    }
    history.replaceState(history.state, '', url);
  }

  let sourcePosition: {element: HTMLElement; top: number} | undefined;

  function openEvidence(entries: Citation[], index: number, source: HTMLElement, options?: { actions?: EvidenceActions }) {
    if (!evidenceOpen) sourcePosition = source.closest('.requirement-detail')
      ? {element:source, top:source.getBoundingClientRect().top} : undefined;
    refs = entries;
    comparison = options;
    selected = index;
    componentIndex = undefined;
    trigger = source;
    address(index);
    void tick().then(() => {
      const pane = source.closest('.section-content');
      if (!pane || !matchMedia('(min-width: 851px)').matches) return;
      if (sourcePosition?.element.isConnected) {
        const bounds = pane.getBoundingClientRect();
        const targetTop = Math.max(bounds.top + 4, Math.min(bounds.bottom - sourcePosition.element.offsetHeight - 4, sourcePosition.top));
        pane.scrollTop += sourcePosition.element.getBoundingClientRect().top - targetTop;
        return;
      }
      window.scrollTo(0, 0);
      const row = pane.querySelector('[data-triage-row][aria-current="true"], [data-triage-row][aria-pressed="true"]') ?? source;
      pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - 24;
    });
  }

  function openEvidenceLine(ref: Citation, source: HTMLElement) {
    openEvidence([ref], 0, trigger ?? source);
  }

  function closeEvidence() {
    refs = [];
    comparison = undefined;
    componentIndex = undefined;
    address();
    const anchor = sourcePosition;
    sourcePosition = undefined;
    void tick().then(() => {
      if (anchor?.element.isConnected) {
        anchor.element.focus({preventScroll:true});
        window.scrollBy(0, anchor.element.getBoundingClientRect().top - anchor.top);
      } else (trigger?.isConnected ? trigger : document.getElementById('main'))?.focus();
    });
  }

  async function addScope(event: SubmitEvent) {
    event.preventDefault();
    if (scopeBusy) return;
    scopeError = '';
    scopeBusy = true;
    try {
      const created = await commands.send<{ id: string }>(projectApi(project.id) + '/scopes', 'POST', { name: scopeName, stage });
      await refresh();
      scopeForm = false;
      const link = scopeLink(section, created.id, false);
      if (created.id) navigate(link);
      else renew();
    } catch (error) {
      scopeError = describe(error);
    } finally {
      scopeBusy = false;
    }
  }

  function chooseScope(event: Event) {
    const select = event.currentTarget as HTMLSelectElement;
    const url = scopeLink(section, select.value, false);
    if (!navigate(url)) select.value = scopeId;
  }

  let context = $derived({
    project, scopeId, sliceId: pinnedSlice ?? projection?.sliceId, filter, revision,
    params: route.params, cursor: projection?.cursor, objectId, canEdit: isEngineer(project), masked, refreshKey, setDocumentPage, setDocumentCad,
  });
</script>

<svelte:window onresize={resize} onkeydown={keyboard} />

<header class="topbar">
  <nav aria-label="Путь к проекту" class="crumbs">
    <a class="brand" href="/projects"><span class="brand-mark" aria-hidden="true"></span> Facade AI</a>
    <a class="projects-crumb" href="/projects">Все проекты</a>
    <span class="crumb-separator" aria-hidden="true">/</span>
    <span class="project-name" title={project.name}>{project.name}</span>
  </nav>
  {#if section !== 'members' && scopes.length}
    <select class="scope-select" aria-label="Стадия и область" value={scopeId} onchange={chooseScope}>
      {#if missingScope}<option value={requestedScope} disabled>Область недоступна</option>{/if}
      {#each scopes as scope (scope.id)}<option value={scope.id}>{scope.name} · {scope.stage}</option>{/each}
    </select>
  {/if}
  <div class="topbar-actions">
    {#if !isolatedSection}
      {#if pinnedSlice && projection && pinnedSlice !== projection.sliceId}
        {@const currentQuery = Object.fromEntries([...route.params].filter(([key]) => key !== 'slice'))}
        <a class="sync pending-data" title={copy.newData} href={scopedUrl(project.id, section, currentQuery, route.objectId)}>Есть новые данные</a>
      {:else if subscriptionError}
        <button class="sync-error" onclick={renew} title={subscriptionError}>Нет связи · Повторить</button>
      {/if}
    {/if}
    <details class="sync-menu"><summary class="account-toggle" aria-label="Меню пользователя">
      <UiIcon name="user" size={17}/><span>{session.user.displayName ?? session.user.name ?? session.user.login}</span>
    </summary>
    <div class="account-menu">
      {#if !isolatedSection}
        {#if projection}<small>Проверка №{projection.projectionVersion}</small>{/if}
        {#if synchronizedAt}<small>Обновлено {new Date(synchronizedAt).toLocaleTimeString('ru-RU')}</small>{/if}
        <button type="button" onclick={renew}>Обновить сейчас</button>
      {/if}
      {#if session.actions?.includes('organization:admin')}<a href="/admin">Администрирование</a>{/if}
      {#if session.actions?.includes('operator:diagnose')}<a href="/operator">Операции</a>{/if}
      <button type="button" onclick={signOut}>Выйти</button>
    </div></details>
  </div>
</header>
<div class="workspace" class:collapsed={effectiveCollapsed}>
  <NavRail {project} {section} collapsed={effectiveCollapsed} toggle={toggleRail} link={scopeLink} counts={navCounts} />
  <main id="main" class="work-main" tabindex="-1">
    <div class="heading">
      <div>
        {#if section === 'overview' && project.stage}<p class="stage-name">{projectStageLabel(project.stage)}</p>{/if}
        <h1>{section === 'overview' ? project.name : reviewSection ? 'Комплектность' : sections[section]}</h1>
      </div>
      {#if section !== 'members' && available(project, 'project:manage') && (!project.intakeMode || scopes.length)}
        <button type="button" onclick={() => scopeForm = !scopeForm}>Добавить область</button>
      {/if}
    </div>
    {#if !masked && !project.scopeId && !missingScope && !isolatedSection}
      {#key project.id}<ProcessingStrip {api} {projectId} {scopeId} {refreshKey} canEdit={context.canEdit} packageReviews={!!project.intakeMode} bind:confirmedStop />{/key}
    {/if}
    {#if section !== 'members'}
      {#if scopeForm}
        <form class="card" onsubmit={addScope}>
          <div class="form-row">
            <label>Название области<input bind:value={scopeName} required /></label>
            <label>Стадия<input bind:value={stage} required /></label>
          </div>
          <Notice kind="error" message={scopeError} />
          <div class="actions"><button class="primary" disabled={scopeBusy}>Сохранить область</button></div>
        </form>
      {/if}
    {/if}
    {#if reviewSection}
      <nav class="review-nav actions" aria-label="Представление проверки">
        <a class="button quiet" aria-current={section === 'completeness' ? 'page' : undefined}
          href={lastMatrix ?? scopeLink('completeness')}>Требования</a>
        <a class="button quiet" aria-current={section === 'facts' ? 'page' : undefined}
          href={scopeLink('facts')}>Найденные сведения</a>
        <a class="button quiet" aria-current={section === 'questions' ? 'page' : undefined}
          href={scopeLink('questions')}>Внутренние вопросы</a>
      </nav>
    {/if}
    <div class:with-evidence={evidenceOpen} class:drawer class="project-content"
      style:--evidence-share={width / (100 - width) + 'fr'} style:--drawer-width={drawerWidth + '%'} style:--bottom-share={bottomHeight / (100 - bottomHeight) + 'fr'}>
      <div class="section-content">
        {#key section + '/' + scopeId}
          {#if missingScope}
            <Notice message="Указанная область недоступна. Выберите доступную область или вернитесь к проекту." />
            <a href={scopedUrl(project.id, 'overview', {})}>К обзору проекта</a>
          {:else if section === 'overview'}
            <Overview {confirmedStop} {api} {context} {projection} {renew} open={openEvidence} />
          {:else if section === 'receipts'}
            <Receipts {api} {context} {projection} {renew} open={openEvidence} />
          {:else if section === 'completeness' && showPreliminary && route.params.get('packageReview')}
            {#key route.params.get('packageReview')}
              <PreliminaryPackageReview {api} projectId={project.id} {refreshKey} mode="review"
                pinnedId={route.params.get('packageReview')!} statusQuery={route.params.get('result')}
                requirement={route.params.get('requirement')} slice={pinnedSlice} canEdit={context.canEdit} />
            {/key}
          {:else if section === 'completeness'}
            {#if project.intakeMode && (!scopeId || route.params.has('context')) && !project.scopeId}
              <FacadeAssessment {api} {context} {renew} {followSavedAssessment} {triage} {chooseTriage}
                refreshProject={() => refresh()} open={openEvidence} />
            {:else}
              <Completeness {api} {context} {renew} {triage} {chooseTriage} open={openEvidence} />
            {/if}
            {#if showPreliminary}
              <details class="summary-disclosure">
                <summary>История разборов поступления</summary>
                {#key project.id}<PreliminaryPackageReview {api} projectId={project.id} {refreshKey} mode="review" />{/key}
              </details>
            {/if}
          {:else if section === 'questions' || section === 'facts'}
            {#if project.intakeMode && (!scopeId || route.params.has('context')) && !project.scopeId}
              <FacadeAssessment {api} {context} {renew} {followSavedAssessment} mode={section} refreshProject={() => refresh()} open={openEvidence} />
            {:else}
              <Questions {api} {context} mode={section} {renew} open={openEvidence} />
            {/if}
          {:else if section === 'fragments'}
            <Fragments {api} {context} />
          {:else if section === 'copilot'}
            <Copilot {api} {context} {navigate} budget={copilotBudget} />
          {:else if section === 'letters'}
            {#if showPreliminary && route.params.get('packageReview')}
              {#key route.params.get('packageReview')}
                <PreliminaryPackageReview {api} projectId={project.id} {refreshKey} mode="letter" canEdit={context.canEdit}
                  pinnedId={route.params.get('packageReview')!} statusQuery={route.params.get('result')}
                  requirement={route.params.get('requirement')} slice={pinnedSlice} />
              {/key}
            {:else}
              <Letters {api} {context} {renew} open={openEvidence}>
                {#if showPreliminary}
                  {#key project.id}<PreliminaryPackageReview {api} projectId={project.id} {refreshKey} mode="letter" canEdit={context.canEdit} />{/key}
                {/if}
              </Letters>
            {/if}
          {:else if section === 'settings' && !project.scopeId}
            <ProjectSettings {project} />
          {:else if section === 'members' && available(project, 'project:manage')}
            <Members {api} {project} {refresh} />
          {:else}
            <Notice kind="error" message="Ресурс недоступен." />
          {/if}
        {/key}
      </div>
      {#if evidenceOpen}
        {#if !compact}<SplitHandle value={width} change={resizeViewer} />
        {:else if !drawer}<SplitHandle value={bottomHeight} change={(value) => bottomHeight = Math.max(35, Math.min(68, value))} stacked />{/if}
        <div class="evidence-dock" id="workspace-evidence">
          {#if compact}
            {#if drawer}<SplitHandle value={drawerWidth} change={resizeDrawer} drawer />{/if}
            <button class="quiet layout-toggle" type="button" onclick={() => drawer = !drawer}>
              {drawer ? 'Показать снизу' : 'Показать сбоку'}
            </button>
          {/if}
          {#if comparison}
            <DualEvidenceViewer {api} projectId={project.id} {refs} close={closeEvidence} verify={() => refresh()} openLine={openEvidenceLine} actions={comparison.actions} />
          {:else}
            <EvidenceViewer {api} projectId={project.id} {refs} index={selected} {componentIndex} close={closeEvidence} verify={() => refresh()}
              select={(index) => { selected = index; componentIndex = undefined; address(index); }}
              selectComponent={(index) => { componentIndex = index; address(selected); }} openLine={openEvidenceLine} />
          {/if}
        </div>
      {/if}
    </div>
  </main>
</div>

<style>
  .topbar { position:sticky; top:0; z-index:4; display:flex; align-items:center; gap:14px; min-height:52px; padding:4px 20px; background:var(--surface); border-bottom:1px solid var(--line); }
  .crumbs,.topbar-actions { display:flex; align-items:center; gap:14px; min-width:0; }
  .crumbs a { text-decoration:none; }
  .crumbs .brand { margin-right:16px; }
  .projects-crumb { white-space:nowrap; color:var(--muted); }
  .crumb-separator { color:var(--muted); }
  .project-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:.88rem; }
  .topbar-actions { margin-inline-start:auto; }
  .scope-select { width:auto; max-width:min(30vw,38ch); }
  .pending-data,.sync-error { color:var(--warn-text); }
  .sync-menu { position:relative; }
  .account-toggle { display:flex; align-items:center; padding:8px; min-height:40px; cursor:pointer; background:transparent; border:0; gap:7px; font-size:.83rem; }
  .account-menu { position:absolute; inset:100% 0 auto auto; display:grid; background:white; z-index:5; margin:0; min-width:185px; border:1px solid var(--line); padding:8px; border-radius:8px; color:var(--ink); box-shadow:0 8px 28px #142a401c; }
  .account-toggle::-webkit-details-marker { display:none; }
  .account-menu :is(a,button,small) { padding:9px 10px; }
  .account-menu :is(a,button) { text-align:start; justify-content:start; color:var(--ink); background:transparent; text-decoration:none; border:0; }
  .account-menu :is(a,button):hover { background:var(--field); }
  .stage-name { font-size:.83rem; margin:0 0 .48rem; color:var(--muted); }
  .workspace { min-height: calc(100dvh - 52px); }
  .workspace.collapsed { grid-template-columns: 56px minmax(0, 1fr); }
  .work-main { max-width: 1440px; }
  .work-main:has(.with-evidence) { max-width: none; padding-inline: 12px; }
  .projects-crumb { flex:none; font-size:.88rem; }
  .project-content { --split-target: 40px; --split-rule: 6px; }
  .section-content { min-width: 0; }
  .review-nav { margin-block: 0 12px; border-bottom: 1px solid var(--line); }
  .review-nav [aria-current] { color: var(--accent-text); border-bottom-color: var(--accent); background: var(--tint); }
  .evidence-dock { min-width: 0; }
  .evidence-dock :global(:is(button, .button, summary)) { min-inline-size: 40px; min-block-size: 40px; }
  .evidence-dock :global(summary) { padding-block: 8px; }
  @media (min-width: 851px) {
    .work-main:has(.with-evidence) { display: flex; flex-direction: column; height: calc(100dvh - 52px); padding-block: 12px; }
    .with-evidence { flex: 1; min-height: 0; }
    .with-evidence .section-content { min-height: 0; overflow: auto; padding: 4px; }
    .with-evidence .section-content :global(.split) { grid-template-columns: minmax(0, 1fr); }
    .evidence-dock { display: flex; flex-direction: column; min-height: 0; align-self: stretch; }
    .evidence-dock > :global(.evidence-panel:not(.full)), .evidence-dock > :global(.comparison:not(.full)) { flex: 1; min-height: 0; max-height: 100%; }
  }
  @media (min-width: 1141px) {
    .with-evidence { display: grid; grid-template-columns: minmax(0, 1fr) var(--split-target) minmax(0, var(--evidence-share)); }
    .with-evidence > :global(.handle) { align-self: stretch; }
  }
  @media (min-width: 851px) and (max-width: 1140px) {
    .with-evidence { display: grid; grid-template-rows: minmax(0, 1fr) var(--split-target) minmax(0, var(--bottom-share)); }
    .with-evidence.drawer { display: block; position: relative; }
    .drawer .evidence-dock { position: absolute; inset: 0 0 0 auto; width: var(--drawer-width); }
    .drawer .section-content { height: 100%; margin-right: calc(var(--drawer-width) + var(--split-target)); }
    .evidence-dock { position: relative; }
    .layout-toggle { align-self: start; background: var(--surface); flex: none; }
  }
  .evidence-dock:has(:global(.full)) { z-index: 12; }
  @media(max-width:1050px) { .crumbs .brand { margin-right:0; } }
  @media(max-width:850px) {
    .topbar { position:static; padding:4px 12px; flex-wrap:wrap; gap:4px 10px; }
    .crumbs { flex:1; gap:7px; }
    .crumbs .brand { display:none; }
    .account-toggle span { display:none; }
    .scope-select { order:3; max-width:100%; }
  }
</style>
