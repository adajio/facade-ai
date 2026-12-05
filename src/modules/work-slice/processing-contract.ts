export type ProcessStage = 'upload' | 'archive' | 'index' | 'reading';
export type ProcessState = 'running' | 'waiting' | 'stopped' | 'failed' | 'done';
export type ProcessStep = {
  stage: ProcessStage; state: ProcessState; reason: string | null; done: number; total: number;
  running: number; changedAt: string | null;
};
export type ReceiptProcess = { receiptId: string; number: number; steps: ProcessStep[]; reviewId?: string };
export type ProcessingStatus = { projectId: string; receipts: ReceiptProcess[] };
export const projectProcessingPageSize = 100;
export type ProjectListProcessing = { projects: Partial<Record<string, (ReceiptProcess & { latest?: ReceiptProcess }) | null>> };
