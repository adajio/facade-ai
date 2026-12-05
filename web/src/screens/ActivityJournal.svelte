<script lang="ts">
  import { onMount } from 'svelte';
  import { describe, query, type Api } from '../lib/http';
  import { bytes } from '../lib/format';
  import Notice from '../lib/Notice.svelte';

  type Event = {
    id: string; source: string; at: string; actor: string | null;
    projectId: string | null; projectName: string | null; receiptId: string | null;
    receiptNumber: string | null; action: string; status: string; reason: string | null;
    issue: boolean; requestId: string | null; objectId: string | null;
    httpStatus: number | null; history: string | null; part: number | null; size: number | null;
    uploadAttempt?: string | null; readBytes?: number | null; expectedBytes?: number | null;
  };
  type Page = { events: Event[]; nextCursor?: string; from: string; to: string };
  let { api }: { api: Api } = $props();
  let events = $state<Event[]>([]);
  let hours = $state('24');
  let throughDate = $state('');
  let issues = $state(false);
  let project = $state<{ id: string; name: string }>();
  let receipt = $state<{ id: string; number: string }>();
  let cursor = $state<string>();
  let from = $state<string>();
  let to = $state<string>();
  let busy = $state(false);
  let error = $state('');
  let request: AbortController | undefined;

  const time = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const actions: Record<string, string> = {
    project: 'Проект', 'project.create': 'Создание проекта', intake: 'Поступление',
    'intake.create_receipt': 'Создание поступления', 'intake.seal': 'Подтверждение состава',
    'intake.receipt_created': 'Поступление создано', 'intake.receipt_sealed': 'Приём завершён',
    'intake.manifest_declared': 'Состав заявлен', 'intake.upload_declared': 'Загрузка начата',
    upload_part: 'Часть файла принята', 'intake.original_ready': 'Файл сохранён', 'intake.upload_expired': 'Срок загрузки истёк',
    'intake.upload_cancelled': 'Загрузка отменена', 'intake.import_queued': 'Импорт в очереди',
    'intake.import_updated': 'Обновление импорта', 'intake.held': 'Обработка ожидает входные файлы',
    'intake.hold_closed': 'Входные файлы получены', 'intake.complete': 'Подтверждение загрузки',
    archive: 'Распаковка', file_map: 'Подготовка файла', index: 'Индексирование', preparation: 'Опись',
    detailed_reading: 'Подробное чтение', deep_reading: 'Чтение по фрагментам',
    primary_review: 'Первичный обзор', revision: 'Пересмотр', review_saved: 'Комплектность и черновик',
    saved_review: 'Сохранённый разбор', a1_ocr: 'OCR · Сценарий A1',
    a1_classification: 'Классификация · Сценарий A1', a1_facts: 'Извлечение фактов · Сценарий A1',
  };
  const statuses: Record<string, string> = {
    ok: 'Выполнено', created: 'Создан', received: 'Принято', sealed: 'Приём завершён', published: 'Сохранено',
    queued: 'В очереди', ready: 'В очереди', leased: 'Начато', sending: 'Запрос отправляется',
    running: 'В работе', mapped: 'Карта построена', covered: 'Участок проверен', completed: 'Завершено',
    partial: 'Частичный результат', limited: 'Есть ограничение', held: 'Удержано', waiting: 'Ожидание',
    failed: 'Ошибка', unknown: 'Исход не подтверждён', rejected: 'Отклонено',
    final_refusal: 'Работа остановлена', restored: 'Восстановлено', expired: 'Срок истёк',
    paused: 'Приостановлено', cancelled: 'Отменено',
  };
  const reasons: Record<string, string> = {
    reader_resource_wait: 'Ожидает освобождения обработчика.',
    dwg_converter_unavailable: 'Ожидает готовности конвертера DWG.',
    upload_connection_interrupted: 'Соединение прервалось до завершения передачи части файла.',
    part_length_mismatch: 'Размер части не совпал с объявленным размером загрузки.',
    upload_expired: 'Срок загрузки истёк.',
    part_conflict: 'Эта часть уже записана с другой контрольной суммой.',
    provider_timeout_outcome_unknown: 'Поставщик не подтвердил результат до истечения тайм-аута.',
    provider_network_outcome_unknown: 'Соединение прервалось, результат запроса неизвестен.',
    provider_response_invalid: 'Поставщик вернул ответ в неожиданном формате.',
    provider_answer_unusable: 'Ответ не прошёл проверки формата.',
    provider_output_limit: 'Ответ оборвался на лимите токенов.',
    provider_answer_invalid_json: 'Провайдер вернул некорректный JSON.',
    provider_answer_invalid_shape: 'Структура ответа провайдера не соответствует контракту.',
    provider_answer_empty: 'Провайдер вернул пустой текст ответа.',
    provider_answer_refused: 'Провайдер отказался формировать ответ.',
    provider_finish_unexpected: 'Провайдер завершил ответ неожиданным способом.',
    provider_rejected: 'Поставщик отклонил запрос.',
    model_outcome_unknown: 'Система не получила подтверждение результата от модели.',
    operator_stopped: 'Чтение остановлено оператором.',
    scenario_one_provider_unavailable: 'Поставщик Сценария A1 недоступен.',
    scenario_a1_incomplete_coverage: 'Разбор сохранён с неполным охватом документов.',
    reason_not_classified: 'Причина требует технической диагностики.',
  };

  async function load(older = false) {
    if (older && (busy || !cursor)) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    busy = true;
    error = '';
    if (!older) {
      events = [];
      cursor = undefined;
    }
    try {
      const through = throughDate ? Date.parse(throughDate + 'T00:00:00+03:00') + 86_400_000 : undefined;
      const cutoff = through && through < Date.now() ? new Date(through).toISOString() : undefined;
      const page = await api.json<Page>(query('/api/admin/activity-journal', {
        hours, issues: issues ? '1' : undefined, projectId: project?.id, receiptId: receipt?.id,
        cursor: older ? cursor : undefined, to: older ? to : cutoff,
      }), { signal: controller.signal });
      if (controller.signal.aborted) return;
      events = older ? [...events, ...page.events] : page.events;
      from = page.from;
      to = page.to;
      cursor = page.nextCursor;
    } catch (problem) {
      if (!controller.signal.aborted) error = describe(problem);
    } finally {
      if (request === controller) busy = false;
    }
  }

  function scope(event: Event, byReceipt = false) {
    if (!event.projectId || !event.projectName) return;
    project = { id: event.projectId, name: event.projectName };
    receipt = byReceipt && event.receiptId ? { id: event.receiptId, number: event.receiptNumber ?? '—' } : undefined;
    void load();
  }

  onMount(() => {
    void load();
    return () => request?.abort();
  });
</script>

<main class="standalone" id="main">
  <div class="heading">
    <div><a href="/admin">Администрирование</a><h1>Журнал системы</h1></div>
    <button type="button" onclick={() => load()} disabled={busy}>Обновить</button>
  </div>
  <div class="actions filters">
    <label>Период <select bind:value={hours} onchange={() => load()}>
      <option value="24">24 часа</option><option value="72">3 дня</option><option value="168">7 дней</option>
    </select></label>
    <label>По дату включительно <input type="date" bind:value={throughDate} onchange={() => load()} /></label>
    <label><input type="checkbox" bind:checked={issues} onchange={() => load()} /> Только ошибки и ограничения</label>
  </div>
  {#if project}
    <p class="scope">{project.name}{receipt ? ' · Поступление №' + receipt.number : ''}
      <button type="button" onclick={() => { project = undefined; receipt = undefined; void load(); }}>Снять фильтр</button>
    </p>
  {/if}
  <Notice kind="error" message={error} />
  <section class="card table-card" aria-busy={busy}>
    {#if from && to && !busy}<p class="period">{time.format(new Date(from))} — {time.format(new Date(to))} · МСК</p>{/if}
    {#if events.length}
      <div class="table-wrap">
        <table>
          <thead><tr><th>Время</th><th>Проект и поступление</th><th>Действие</th><th>Итог</th></tr></thead>
          <tbody>{#each events as event (event.source + ':' + event.id)}
            <tr>
              <td class="time"><time datetime={event.at}>{time.format(new Date(event.at))}</time></td>
              <td>
                {#if event.projectName}
                  <button class="quiet scope-link" type="button" onclick={() => scope(event)}>{event.projectName}</button>
                {:else}—{/if}
                {#if event.receiptId}
                  <button class="quiet scope-link" type="button" onclick={() => scope(event, true)}>Поступление №{event.receiptNumber ?? '—'}</button>
                {/if}
              </td>
              <td>
                {actions[event.action] ?? event.action}
                <small>{event.actor ?? 'Система'}</small>
              </td>
              <td>
                <strong class:attention={event.issue}>{statuses[event.status] ?? event.status}</strong>
                {#if event.part !== null}<small>Часть №{event.part}{event.size !== null ? ' · ' + bytes(event.size) : ''}</small>{/if}
                {#if event.reason}<small>{reasons[event.reason] ?? event.reason}</small>{/if}
                {#if event.httpStatus || event.requestId || event.uploadAttempt || event.objectId || (event.reason && reasons[event.reason]) || event.history}
                  <details><summary>Подробности</summary>
                    {#if event.reason}<small>Код · {event.reason}</small>{/if}
                    {#if event.httpStatus}<small>HTTP {event.httpStatus}</small>{/if}
                    {#if event.requestId}<small>Запрос · {event.requestId}</small>{/if}
                    {#if event.uploadAttempt}<small>Попытка загрузки · {event.uploadAttempt}</small>{/if}
                    {#if event.readBytes != null}<small>Прочитано {bytes(event.readBytes)}{event.expectedBytes != null ? ' из ' + bytes(event.expectedBytes) : ''}</small>
                    {:else if event.expectedBytes != null}<small>Ожидалось {bytes(event.expectedBytes)}</small>{/if}
                    {#if event.objectId}<small>Объект · {event.objectId}</small>{/if}
                    {#if event.history}<small>Восстановлено из сохранённых записей</small>{/if}
                  </details>
                {/if}
              </td>
            </tr>
          {/each}</tbody>
        </table>
      </div>
    {:else if busy}
      <p class="period" role="status">Загружаем события…</p>
    {:else if !error}
      <p class="period">За выбранный период событий нет.</p>
    {/if}
    {#if cursor}<div class="period"><button type="button" disabled={busy} onclick={() => load(true)}>Показать более ранние события</button></div>{/if}
  </section>
</main>

<style>
  .filters { align-items: center; margin-bottom: 1rem; gap: 1rem; }
  .filters label, .scope { display: flex; align-items: center; gap: .5rem; }
  .period { padding: .75rem 1rem; }
  .table-wrap { overflow: auto; }
  .time { white-space: nowrap; }
  .scope-link { display: block; text-align: left; padding: 0; text-decoration: underline; }
  small { display: block; overflow-wrap: anywhere; }
  td { vertical-align: top; }
  .attention { color: var(--danger, #9e3328); }
  details { margin-top: .25rem; }
  summary { cursor: pointer; }
</style>
