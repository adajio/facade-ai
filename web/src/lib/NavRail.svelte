<script lang="ts">
  import { available, type Project } from './contracts';
  import { sections, type Section } from './routes';
  import UiIcon from './UiIcon.svelte';
  let { project, section, collapsed, toggle, link, counts }: {
    project: Project; section: Section; collapsed: boolean; toggle: () => void;
    link: (section: Section) => string; counts: Partial<Record<Section, number>>;
  } = $props();
  const countLabels: Partial<Record<Section,string>> = { completeness:'к проверке', receipts:'активных загрузок', letters:'пунктов к письму', members:'участников' };
  const tasks = ['overview','receipts','completeness','letters'] as const;
  const tools = ['fragments','copilot','settings','members'] as const;
  const current = $derived(section === 'facts' || section === 'questions' ? 'completeness' : section);
  let mobile = $state(false);
  function visible(item: Section) {
    return (!project.scopeId || item === 'fragments' || item === 'copilot') &&
      (item !== 'members' || available(project, 'project:manage'));
  }
</script>
{#snippet entry(item: typeof tasks[number] | typeof tools[number])}
  {#if visible(item)}
    {@const title = sections[item] + (counts[item] ? ' · ' + counts[item] + ' ' + countLabels[item] : '')}
    <a href={link(item)} aria-current={item === current ? 'page' : undefined} aria-label={title} title={title} onclick={() => mobile = false}>
      <UiIcon name={item}/><span class="name">{sections[item]}</span>
      {#if counts[item]}<span class="count" aria-hidden="true">{item === 'completeness' ? counts[item] + ' к проверке' : counts[item]}</span>{/if}
    </a>
  {/if}
{/snippet}
<aside class="rail" class:collapsed class:mobile>
  <button class="mobile-toggle" type="button" aria-expanded={mobile} aria-controls="project-sections" onclick={() => mobile = !mobile}>
    <UiIcon name="menu"/> Разделы · {sections[current]}
  </button>
  <nav id="project-sections" aria-label="Разделы проекта">
    {#if tasks.some(visible)}<div class="nav-group">{#each tasks as item}{@render entry(item)}{/each}</div>{/if}
    <div class="nav-group">{#each tools as item}{@render entry(item)}{/each}</div>
  </nav>
  <button class="rail-toggle" type="button" aria-expanded={!collapsed} aria-controls="project-sections"
    aria-label={collapsed ? 'Развернуть меню' : 'Свернуть меню'} title={collapsed ? 'Развернуть меню' : 'Свернуть меню'} onclick={toggle}>
    <UiIcon name="panel"/><span class="name">Свернуть меню</span>
  </button>
</aside>
<style>
  .rail { align-self:start; position:sticky; top:52px; height:calc(100dvh - 52px); display:flex; flex-direction:column; background:var(--rail); color:var(--rail-text); padding:22px 12px 12px; }
  nav { flex:1; min-height:0; overflow:auto; }
  .nav-group { display:grid; gap:3px; }
  .nav-group + .nav-group { margin-top:20px; padding-top:18px; border-top:1px solid #3b4d61; }
  a, button { display:flex; align-items:center; justify-content:start; gap:11px; min-height:42px; padding:8px 12px; border:0; border-radius:5px; color:inherit; text-decoration:none; font-size:.9rem; font-weight:500; background:transparent; }
  a:hover, button:hover { background:#263c54; color:white; }
  a[aria-current] { background:#324d6c; color:white; box-shadow:inset 3px 0 #a5caff; }
  nav a { display:grid; grid-template-columns:18px minmax(0,1fr); column-gap:11px; row-gap:3px; }
  .count { grid-column:2; justify-self:start; padding:0 5px; min-width:20px; text-align:center; white-space:nowrap; color:#eaf3ff; background:#40566e; border-radius:3px; font-size:.77rem; }
  .rail-toggle { margin-top:16px; color:#c1cfdc; }
  .mobile-toggle { display:none; }
  @media(min-width:851px) {
    .collapsed { padding-inline:6px; }
    .collapsed .name,.collapsed .count { display:none; }
    .collapsed a,.collapsed .rail-toggle { display:flex; justify-content:center; padding-inline:0; }
  }
  @media(min-width:851px) and (max-width:1140px) { .rail-toggle { display:none; } }
  @media(max-width:850px) {
    .rail { position:static; height:auto; padding:3px 12px; }
    .mobile-toggle { display:flex; }
    nav,.rail-toggle { display:none; }
    .mobile nav { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); padding-bottom:8px; }
    .nav-group + .nav-group { border:0; padding:0; margin:0; }
  }
</style>
