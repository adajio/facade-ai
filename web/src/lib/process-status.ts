import type { ProcessStage, ProcessState, ProcessStep, ReceiptProcess } from '../../../src/modules/work-slice/processing-contract';
import { readingStopMessages, type ReadingStopReason } from './reading-stop';
import { bytes } from './format';
import type { TransferStatus } from './intake-transfers';

export const stageNames: Record<ProcessStage,string> = { upload:'Приём файлов', archive:'Распаковка', index:'Индексация', reading:'Распознавание' };
export const stateNames: Record<ProcessState,string> = { running:'В работе', waiting:'Ожидание', stopped:'Приостановлено', failed:'Требует внимания', done:'Завершено' };
const titles: Record<ProcessStage,Record<ProcessState,string>> = {
  upload:{ running:'Идёт загрузка',waiting:'Ожидается передача файлов',stopped:'Загрузка приостановлена',failed:'Не удалось принять файлы',done:'Файлы приняты' },
  archive:{ running:'Идёт распаковка архива',waiting:'Архив в очереди на распаковку',stopped:'Распаковка приостановлена',failed:'Не удалось полностью распаковать архив',done:'Распаковка завершена' },
  index:{ running:'Идёт индексация',waiting:'Ожидается индексация',stopped:'Индексация приостановлена',failed:'Ошибка индексации',done:'Индексация завершена' },
  reading:{ running:'Идёт распознавание',waiting:'Распознавание в очереди',stopped:'Распознавание приостановлено',failed:'Распознавание требует внимания',done:'Чтение завершено' },
};
const priority: Record<ProcessState, number> = {failed:0,stopped:1,running:2,waiting:3,done:4};
const order: ProcessStage[] = ['upload','archive','index','reading'];
export function mainStep(steps: ProcessStep[]) {
  return [...steps].sort((a,b) => priority[a.state]-priority[b.state] ||
    (a.state==='done' ? -1 : 1)*(order.indexOf(a.stage)-order.indexOf(b.stage)))[0];
}
export function receiptPriority(receipt: ReceiptProcess) {
  const step=mainStep(receipt.steps);
  return step ? priority[step.state] : priority.waiting;
}
export function processTitle(step?: ProcessStep) {
  if (!step) return 'Состояние обработки пока не подтверждено';
  if (step.reason==='index_limited') return 'Часть файлов не вошла в индекс';
  if (step.reason==='published' && step.state==='done') return 'Предварительный разбор готов';
  if (step.reason==='archive_recovery') return 'Распаковка ожидает продолжения';
  if (step.reason==='lease_expired') return 'Распознавание ожидает исполнителя';
  if (step.reason==='next_part') return 'Ожидается следующая часть файла';
  if (step.reason==='finalizing') return 'Файлы ожидают подтверждения';
  if (step.reason==='awaiting_response') return 'Распознавание · ожидается ответ';
  if (step.reason==='preparing_result') return 'Ожидается сохранение результата';
  return titles[step.stage][step.state];
}
export function processDetail(step?: ProcessStep, steps: ProcessStep[] = []) {
  if (!step) return '';
  const working = steps.reduce((sum,s)=>sum+(s.running || 0),0);
  const parallel = working && (step.state==='failed' || step.state==='stopped') ? ' Другие задания продолжаются.' : '';
  if (step.reason==='archive_encrypted') return 'Архив защищён паролем. Нужна распакованная копия.'+parallel;
  if (step.reason==='archive_corrupt') return 'Архив повреждён. Проверьте оригинал или передайте копию.'+parallel;
  if (step.reason==='archive_timeout') return 'Распаковка не завершилась за отведённое время.'+parallel;
  if (step.reason==='upload_expired') return 'Срок передачи истёк. Откройте поступление для продолжения.';
  if (step.reason==='lease_expired' || step.reason==='archive_recovery') return 'Исполнитель больше не подтверждает работу.'+parallel;
  if (step.reason==='awaiting_response' && step.changedAt) return 'Последнее сообщение в '+new Date(step.changedAt).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'})+'.';
  if (step.reason==='window_unknown') return 'Нужно проверить исход запроса.'+parallel;
  if (step.reason==='window_refused') return 'Не все участки удалось прочитать.'+parallel;
  if (step.reason==='index_limited') return 'Проверьте доступность оригинала в описи.'+parallel;
  if (step.reason==='no_useful_change' || step.reason==='no_new_targets') return 'Дальнейшее чтение не дало новых оснований. Можно сверить уже полученные результаты.'+parallel;
  if (step.reason==='no_addressed_goal') return 'Сохранённый разбор доступен для сверки требований.'+parallel;
  if (step.reason && Object.hasOwn(readingStopMessages,step.reason)) return readingStopMessages[step.reason as ReadingStopReason]+parallel;
  if (step.reason==='unknown_response') return 'Ответ на отправленный запрос не подтверждён.'+parallel;
  if (step.reason==='request_rejected') return 'Запрос на распознавание отклонён.'+parallel;
  if (step.reason==='index_retry') return 'Система запланировала повторную попытку.'+parallel;
  if (step.state==='failed' || step.state==='stopped') return 'Откройте поступление, чтобы проверить причину и доступные действия.'+parallel;
  const queue=steps.find(s=>s.stage!==step.stage && s.state==='waiting' && order.indexOf(s.stage)>order.indexOf(step.stage));
  const count=step.total && step.state!=='done' ? (step.stage==='reading'?'Готово заданий':'Готово файлов')+' · '+step.done+' из '+step.total : '';
  if (queue) return (count?count+'. ':'')+'В очереди · '+stageNames[queue.stage].toLocaleLowerCase('ru');
  if (count) return count;
  if (step.state==='done' && step.stage!=='reading' && !steps.some(s=>s.stage==='reading')) return 'Начало распознавания пока не подтверждено.';
  return '';
}
export function uploadDisplay(t: TransferStatus) {
  if (t.error) return {state:'stopped' as const,title:'Загрузка приостановлена',detail:t.error};
  const progress=t.progress;
  const titles={hashing:'Подготовка файлов',transfer:'Идёт загрузка',retrying:'Повторная передача',waiting:'Загрузка ожидает соединения',finalizing:'Подтверждение файла'};
  return {state: progress?.phase==='waiting'?'waiting' as const:'running' as const,title:progress?titles[progress.phase]:'Подготовка загрузки',
    detail:progress?.phase==='transfer' && progress.total ? bytes(progress.bytes)+' из '+bytes(progress.total)+(t.file?' · '+t.file:'') : t.file ?? ''};
}
