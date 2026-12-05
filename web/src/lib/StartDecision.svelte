<script lang="ts">
  import { denied, describe, type Api } from './http';
  import type { FacadeAssessment } from './facade-assessment';
  import { projectV1, scopedUrl } from './workspace';
  import { label } from './format';
  import { requirementTitle } from './triage';
  let { api, projectId, contextId, version, refreshKey }: {
    api: Api; projectId: string; contextId?: string | null; version?: number; refreshKey: number;
  } = $props();
  let report = $state<FacadeAssessment>();
  let error = $state('');
  let retry = $state(0);
  let reportProject = '';
  const area = $derived(contextId ? report?.contexts.find(a => a.assessmentContextId === contextId)
    : report?.contexts.find(a => a.kind === 'common') ?? (report?.contexts.length === 1 ? report.contexts[0] : undefined));
  const critical = $derived(area?.questions.filter(q => area?.conclusion?.criticalQuestionIds
    ? area.conclusion.criticalQuestionIds.includes(q.id)
    : q.decision?.startWorkCritical && q.decision.action !== 'revoke') ?? []);
  const parallel = $derived(area?.conclusion && area.questions.filter(q => q.letterEligible && q.decision?.requestExternal &&
    q.decision.startWorkCritical === false && !critical.some(blocker => blocker.id === q.id)) || []);
  const link = $derived(scopedUrl(projectId, 'completeness', {context: area?.assessmentContextId, panel:'conclusion'}));
  $effect(() => {
    const project = projectId;
    void version; void refreshKey; void retry;
    const controller = new AbortController();
    error = '';
    if (reportProject !== project) { report = undefined; reportProject = project; }
    const deadline = AbortSignal.timeout(15_000);
    void api.json<FacadeAssessment>(projectV1(project) + '/facade-assessment', {signal:AbortSignal.any([controller.signal, deadline])}).then(value => {
      if (controller.signal.aborted) return;
      if (value.projectId !== project || !Array.isArray(value.contexts)) { report = undefined; error = 'Сведения относятся к другому проекту.'; return; }
      report = value;
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (denied(failure)) report = undefined;
      error = deadline.aborted ? 'Сервер не ответил вовремя.' : describe(failure);
    });
    return () => controller.abort();
  });
</script>

<section class="decision-sheet" aria-label="Заключение инженера">
  <p class="sheet-label">Начало работ{#if area && area.kind !== 'common'} · {area.name}{/if}</p>
  {#if error}
    <p role="alert">{report ? 'Показано последнее полученное заключение.' : 'Заключение недоступно.'} {error}</p>
    <button onclick={() => retry++}>Повторить</button>
  {/if}
  {#if !report && !error}
    <h2 role="status">Загружаем заключение…</h2>
  {:else if report && !area}
    <h2>{contextId ? 'Область недоступна' : 'Выберите область проверки'}</h2>
    <a href={scopedUrl(projectId, 'completeness', {})}>К требованиям →</a>
  {:else if area}
    <h2>{area.conclusion ? label(area.conclusion.startWork) : area.previousConclusion ? 'Нужен пересмотр' : 'Ожидает решения инженера'}</h2>
    {#if area.conclusion || area.previousConclusion}<p>{area.conclusion?.reason ?? area.previousConclusion?.reason}</p>{/if}
    {#if critical.length}
      <h3>Критично для начала работ</h3>
      <ul>{#each critical as q (q.id)}<li><a href={scopedUrl(projectId, 'completeness', {context:area.assessmentContextId}, q.id)}>{requirementTitle(q.requirement)}</a></li>{/each}</ul>
    {/if}
    {#if parallel.length}
      <h3>Можно уточнить параллельно</h3>
      <ul>{#each parallel as q (q.id)}<li><a href={scopedUrl(projectId, 'completeness', {context:area.assessmentContextId}, q.id)}>{requirementTitle(q.requirement)}</a></li>{/each}</ul>
    {/if}
    <a class="decision-action" href={link}>Открыть заключение <span aria-hidden="true">→</span></a>
  {/if}
</section>
<style>
  .decision-sheet { background:var(--rail); color:white; padding:16px 22px; border-radius:7px; display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; column-gap:16px; min-width:0; }
  .sheet-label { color:#c6d5e5; font-size:.9rem; font-weight:550; margin:0 0 3px; }
  .decision-sheet > :not(.decision-action) { grid-column:1; }
  h2 { font-size:clamp(1.12rem,1.8vw,1.5rem); line-height:1.15; font-weight:580; letter-spacing:-.04em; margin:0; text-wrap:balance; }
  h3 { font-size:.94rem; margin:0; }
  a { color:#fff; }
  .decision-action { grid-column:2; grid-row:1 / 3; padding-block:.55rem; text-decoration:none; border-bottom:1px solid #8499ad; font-size:.9rem; }
  .decision-action span { margin-left:.6rem; }
  ul { margin:.3rem 0 1rem; padding-left:1.1rem; }
  p,li { overflow-wrap:anywhere; }
  @media(max-width:550px){.decision-sheet{padding:12px 15px;grid-template-columns:minmax(0,1fr)} .decision-action{grid-column:1;grid-row:auto;justify-self:start}}
</style>
