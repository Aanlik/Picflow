import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import { RefreshCw, Save } from 'lucide-react';
import { PermissionGate } from './PermissionGate';
import { WorkflowRecoveryDialog } from './WorkflowRecoveryDialog';
import { api } from '../../config/api';
import { Card, Button } from '../common';
import { countWorkflowPhotos, matchesWorkflowPhotoFilter, type WorkflowPhotoFilter } from '../../utils/workflowPhotoFilter';

type PhotoState = {
  photo_id: number;
  source_filename: string;
  selected: boolean;
  added_during_editing: boolean;
  cancelled: boolean;
  withdraw_pending?: boolean;
  raw_matched: boolean;
  source_kind?: 'RAW' | 'UPLOAD' | null;
  source_referenced?: boolean;
  ready_for_editing: boolean;
  current_version: number;
  current_revision?: number;
  sync_state?: 'detected' | 'replacing' | 'syncing' | 'complete' | 'paused' | 'failed' | 'unknown' | 'local' | null;
  next_version_folder?: string;
  delivered: boolean;
  error: boolean;
  error_message?: string | null;
  delivery_state?: string | null;
};
type RequestItem = {
  id: number;
  photo_id: number;
  filename: string;
  original_filename?: string | null;
  source_filename?: string | null;
  guest_name?: string | null;
  request_type: 'revision' | 'additional';
  base_version: number | null;
  target_version?: number | null;
  delivery_folder?: string | null;
  customer_message: string;
  status: string;
  photographer_reply: string | null;
  created_at: string;
};
type Workflow = {
  configured?: boolean;
  project_archived?: boolean;
  auto_bind_available?: boolean;
  auto_bind_mount_missing?: boolean;
  suggested_raw_subdir?: string | null;
  raw_subdirs?: string[];
  project_name?: string;
  event_id?: number;
  name?: string;
  stage?: string;
  connected?: boolean;
  connection_state?: 'connected' | 'syncing' | 'not_synced' | 'disconnected';
  summary?: Record<string, number>;
  photos?: PhotoState[];
  delivery_path?: string | null;
  errors?: { message: string; created_at: string | null }[];
};

const stageValues = ['SELECTING', 'EDITING', 'DELIVERED', 'ARCHIVED'] as const;
const requestStatuses = ['open', 'in_progress', 'waiting_customer', 'completed', 'closed', 'cancelled'] as const;
const photoFilters: WorkflowPhotoFilter[] = ['all', 'proof', 'selected', 'editing', 'delivered', 'additional', 'requests', 'cancelled', 'errors'];
type PhotoFilter = WorkflowPhotoFilter;
const metricNames: Record<string, string> = {
  '客户已选': 'selected', '追加选片': 'additionalSelections', 'RAW已匹配': 'matched',
  '用户上传原图': 'uploadedSource',
  '待精修': 'readyForEditing', '已精修': 'delivered', '已同步': 'synced',
  '返修': 'revisions', '取消待确认': 'cancelled', '异常': 'errors',
};

function translatedWorkflowError(cause: any, t: (key: string, options?: any) => string, fallbackKey: string) {
  const code = cause?.response?.data?.code;
  if (typeof code === 'string') {
    const translated = t(`photographyWorkflow.errors.${code}`, { defaultValue: '' });
    if (translated) return translated;
  }
  return typeof cause?.response?.data?.error === 'string' ? cause.response.data.error : t(fallbackKey);
}

export function PhotographyWorkflowCard({ eventId, isArchived = false }: { eventId: number; isArchived?: boolean }) {
  const { t } = useTranslation();
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [requests, setRequests] = useState<RequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [repairPhoto, setRepairPhoto] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [replies, setReplies] = useState<Record<number, string>>({});
  const [photoFilter, setPhotoFilter] = useState<PhotoFilter>('all');
  const [photoListOpen, setPhotoListOpen] = useState(false);
  const replyDrafts = useRef<Record<number, string>>({});
  const activeEvent = useRef(eventId);
  activeEvent.current = eventId;

  const refresh = useCallback(async () => {
    try {
      // The progress summary and customer requests are independent parts of
      // this card. A missing/forbidden requests endpoint must not make the
      // whole project progress panel disappear.
      const statusResult = await api.get<Workflow>(`/admin/photography-workflow/${eventId}`);
      if (activeEvent.current !== eventId) return;
      setWorkflow(statusResult.data);
      setError('');
      try {
        const requestResult = await api.get<{ requests: RequestItem[] }>(`/admin/photography-workflow/${eventId}/requests`);
        if (activeEvent.current !== eventId) return;
        const nextRequests = requestResult.data.requests || [];
        setRequests(nextRequests);
        setReplies(Object.fromEntries(nextRequests.map((item) => [item.id, replyDrafts.current[item.id] ?? item.photographer_reply ?? ''])));
      } catch {
        if (activeEvent.current !== eventId) return;
        setRequests([]);
        setError(t('photographyWorkflow.requestsLoadError'));
      }
    } catch (cause: any) {
      setError(translatedWorkflowError(cause, t, 'photographyWorkflow.loadError'));
    } finally {
      setLoading(false);
    }
  }, [eventId, t]);

  useEffect(() => {
    replyDrafts.current = {};
    setReplies({});
    setPhotoListOpen(false);
  }, [eventId]);

  useEffect(() => {
    void refresh();
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || document.hidden) return;
      busy = true;
      try { await refresh(); } finally { busy = false; }
    }, photoListOpen ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [refresh, photoListOpen]);

  const saveReply = async (id: number, status: string) => {
    const submitted = replyDrafts.current[id] ?? replies[id] ?? '';
    await api.patch(`/admin/photography-workflow/${eventId}/requests/${id}`, { status, photographer_reply: submitted });
    if (replyDrafts.current[id] === submitted) delete replyDrafts.current[id];
  };

  const perform = async (action: () => Promise<unknown>, successKey?: 'photographyWorkflow.syncComplete' | 'photographyWorkflow.rescanComplete') => {
    setBusy(true);
    try {
      const response = await action() as any;
      await refresh();
      if (successKey) {
        const result = response?.data || {};
        const errorDetails = Array.isArray(result.errors)
          ? result.errors.filter((entry: unknown): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          : [];
        if (result.success !== true || Number(result.error_count) > 0 || result.blocked === true) {
          const reason = typeof result.error === 'string'
            ? result.error
            : errorDetails[0] || t('photographyWorkflow.operationNotCompleted');
          const message = t('photographyWorkflow.operationFailed', { reason });
          toast.warning(message);
          if (typeof result.error === 'string' || errorDetails.length > 0) {
            setError(typeof result.error === 'string' ? result.error : errorDetails.slice(0, 3).join('；'));
          }
        } else {
          toast.success(t(successKey, {
            photos: result.photos_processed ?? 0,
            errors: result.error_count ?? 0,
          }));
          setError('');
        }
      }
    } catch (cause: any) {
      setError(translatedWorkflowError(cause, t, 'photographyWorkflow.actionError'));
    } finally {
      setBusy(false);
    }
  };

  const autoBind = () => void perform(() => api.post(`/admin/photography-workflow/${eventId}/auto-bind`, {}));

  const isBound = Boolean(workflow?.configured);
  const photos = useMemo(() => workflow?.photos || [], [workflow?.photos]);
  const activeRequestPhotoIds = useMemo(() => new Set(requests
    .filter((request) => !['cancelled', 'completed', 'closed'].includes(request.status))
    .map((request) => request.photo_id)), [requests]);
  const stage = workflow?.stage || 'SELECTING';
  const projectArchived = isArchived || workflow?.project_archived === true;
  const stageArchived = stage === 'ARCHIVED';
  const syncBlocked = projectArchived || stageArchived;
  const photoFilterCounts = useMemo(
    () => countWorkflowPhotos(photos, stage, activeRequestPhotoIds),
    [photos, stage, activeRequestPhotoIds],
  );
  const filteredPhotos = useMemo(
    () => photos.filter((photo) => matchesWorkflowPhotoFilter(
      photo,
      photoFilter,
      stage,
      activeRequestPhotoIds.has(photo.photo_id),
    )),
    [photos, photoFilter, stage, activeRequestPhotoIds],
  );
  const summaryEntries = Object.entries(workflow?.summary || {});
  const primaryMetricKeys = ['客户已选', '待精修', '已精修', '异常'];
  const primaryMetrics = primaryMetricKeys
    .map((key) => summaryEntries.find(([summaryKey]) => summaryKey === key))
    .filter((entry): entry is [string, number] => Boolean(entry));
  const additionalMetrics = summaryEntries.filter(([key]) => !primaryMetricKeys.includes(key));
  return <Card><div className="p-6 space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 className="text-lg font-semibold">{t('photographyWorkflow.title')}</h3>
        {isBound && <p className="mt-1 text-sm text-neutral-500">{workflow?.name} · {workflow?.connection_state === 'syncing'
          ? t('photographyWorkflow.initialSyncing')
          : workflow?.connection_state === 'not_synced'
            ? t('photographyWorkflow.notSynced')
            : workflow?.connected
              ? t('photographyWorkflow.connected')
              : t('photographyWorkflow.disconnected')}</p>}
      </div>
      {isBound && <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t('photographyWorkflow.projectStage')} value={workflow?.stage || 'SELECTING'} disabled={busy || projectArchived} onChange={(event) => void perform(() => api.post(`/admin/photography-workflow/${eventId}/stage`, { stage: event.target.value }))} className="h-9 min-w-[132px] shrink-0 rounded-md border border-neutral-300 bg-white px-3 text-sm leading-none dark:border-neutral-700 dark:bg-neutral-900">
          {stageValues.map((stage) => <option key={stage} value={stage}>{t(`photographyWorkflow.stage.${stage}`)}</option>)}
        </select>
        <Button variant="outline" size="sm" disabled={busy || syncBlocked} onClick={() => void perform(() => api.post(`/admin/photography-workflow/${eventId}/sync`, {}), 'photographyWorkflow.syncComplete')}>
          <RefreshCw className="mr-2 h-4 w-4" />{t('photographyWorkflow.syncNow')}
        </Button>
        <Button variant="outline" size="sm" disabled={busy || syncBlocked} onClick={() => void perform(() => api.post(`/admin/photography-workflow/${eventId}/rescan`, {}), 'photographyWorkflow.rescanComplete')}>
          {t('photographyWorkflow.rescan')}
        </Button>
        {(workflow?.summary?.['异常'] || 0) > 0 && <Button variant="outline" size="sm" disabled={busy || syncBlocked} onClick={() => {
          void perform(async () => {
            try {
              const result = await api.post(`/admin/photography-workflow/${eventId}/retry`, { confirm_unknown: false });
              const count = Number(result.data?.total_requeued) || 0;
              if (count === 0) toast.info(t('photographyWorkflow.retryNone'));
              else toast.success(t('photographyWorkflow.retryQueued', { count }));
            } catch (cause: any) {
              if (cause?.response?.status !== 409 || cause?.response?.data?.code !== 'UNKNOWN_CONFIRMATION_REQUIRED') throw cause;
              if (!window.confirm(t('photographyWorkflow.confirmUnknownRetry', { count: cause.response.data.count || 1 }))) return;
              const result = await api.post(`/admin/photography-workflow/${eventId}/retry`, { confirm_unknown: true });
              const count = Number(result.data?.total_requeued) || 0;
              if (count === 0) toast.info(t('photographyWorkflow.retryNone'));
              else toast.success(t('photographyWorkflow.retryQueued', { count }));
            }
          });
        }}>{t('photographyWorkflow.retryFailed')}</Button>}
      </div>}
    </div>
    {projectArchived && <p role="status" className="rounded-md bg-neutral-100 px-3 py-2 text-sm text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
      {t('photographyWorkflow.archivedReadOnly', '项目已归档；恢复项目后才能同步或修改流程。')}
    </p>}
    {!projectArchived && stageArchived && <p role="status" className="rounded-md bg-neutral-100 px-3 py-2 text-sm text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
      {t('photographyWorkflow.stageArchivedReadOnly', '项目流程已归档，当前不会执行同步或扫描。可将阶段改回后继续处理。')}
    </p>}

    {loading ? <p className="text-sm text-neutral-500">{t('photographyWorkflow.loading')}</p> : null}
    {error && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p>}
    {workflow?.configured === false && !loading && <div className="space-y-3">
      <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('photographyWorkflow.notBound')}</p>
      {workflow.auto_bind_available && <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-900 dark:bg-emerald-950/30">
        <p className="text-sm text-emerald-950 dark:text-emerald-100">{t('photographyWorkflow.autoMountDescription', { path: (workflow.raw_subdirs?.length ? workflow.raw_subdirs : [workflow.suggested_raw_subdir]).filter(Boolean).join('、') })}</p>
        <Button className="mt-3" disabled={busy || syncBlocked} onClick={autoBind}>{t('photographyWorkflow.autoMount')}</Button>
      </div>}
      {workflow.auto_bind_mount_missing && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-100">{t('photographyWorkflow.autoMountNotReady', { path: workflow.suggested_raw_subdir })}</p>}
    </div>}

    {isBound && <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {primaryMetrics.map(([key, count]) => <div key={key} className={`rounded-lg px-3 py-2.5 ${key === '异常' && count > 0 ? 'bg-red-50 dark:bg-red-950/30' : 'bg-neutral-50 dark:bg-neutral-800'}`}>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">{t(`photographyWorkflow.metric.${metricNames[key] || key}`, { defaultValue: key })}</span>
          <strong className={`mt-0.5 block text-xl leading-6 ${key === '异常' && count > 0 ? 'text-red-700 dark:text-red-300' : 'text-neutral-900 dark:text-neutral-100'}`}>{count}</strong>
        </div>)}
      </div>
      {additionalMetrics.length > 0 && <details className="rounded-lg border border-neutral-200 px-3 py-2 dark:border-neutral-700">
        <summary className="cursor-pointer text-sm font-medium text-neutral-700 dark:text-neutral-200">{t('photographyWorkflow.moreProgress', '更多进度指标')}</summary>
        <div className="mt-3 flex flex-wrap gap-2">
          {additionalMetrics.map(([key, count]) => <span key={key} className="inline-flex items-center gap-1.5 rounded-full bg-neutral-100 px-3 py-1.5 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
            <span className="text-neutral-500 dark:text-neutral-400">{t(`photographyWorkflow.metric.${metricNames[key] || key}`, { defaultValue: key })}</span>
            <strong>{count}</strong>
          </span>)}
        </div>
      </details>}
      <details className="rounded-lg border border-neutral-200 px-3 py-2 dark:border-neutral-700">
        <summary className="cursor-pointer text-sm font-medium text-neutral-700 dark:text-neutral-200">{t('photographyWorkflow.photographerStepsTitle')}</summary>
        <div className="mt-3 text-sm">
          <ol className="list-decimal space-y-1 pl-5 text-neutral-600 dark:text-neutral-300">
            <li>{t('photographyWorkflow.stepImport')}</li>
            <li>{t('photographyWorkflow.stepExport')}</li>
          </ol>
          {workflow?.delivery_path && <p className="mt-2 break-all"><span className="font-medium">{t('photographyWorkflow.deliveryFolder')}：</span>{workflow.delivery_path}</p>}
        </div>
      </details>
      {!!workflow?.errors?.length && <details className="rounded-lg border border-red-200 px-3 py-2 dark:border-red-900">
        <summary className="cursor-pointer text-sm font-medium text-red-700 dark:text-red-300">{t('photographyWorkflow.errorTitle')}（{workflow.errors.length}）</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-700 dark:text-red-300">{workflow.errors.map((item, index) => <li key={`${item.created_at || 'error'}-${index}`}>{item.message}</li>)}</ul>
      </details>}
      <details
        open={photoListOpen}
        onToggle={(event) => setPhotoListOpen(event.currentTarget.open)}
        className="rounded-lg border border-neutral-200 dark:border-neutral-700"
      >
        <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium text-neutral-800 dark:text-neutral-100">
          {t('photographyWorkflow.photoList')}（{photos.length}）
        </summary>
        {photoListOpen && <section className="space-y-3 border-t border-neutral-200 p-3 dark:border-neutral-700">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('photographyWorkflow.quickFilterTitle')}>
          {photoFilters.map((filter) => <button
            key={filter}
            type="button"
            aria-pressed={photoFilter === filter}
            onClick={() => setPhotoFilter(filter)}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${photoFilter === filter
              ? 'border-emerald-700 bg-emerald-700 text-white dark:border-emerald-500 dark:bg-emerald-600'
              : 'border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800'}`}
          >{t(`photographyWorkflow.quickFilter.${filter}`)} ({photoFilterCounts[filter]})</button>)}
        </div>
        <div className="max-h-64 overflow-auto rounded-lg border border-neutral-200 dark:border-neutral-700">
          <table className="w-full min-w-[960px] table-fixed text-left text-sm">
            <thead className="sticky top-0 bg-neutral-50 dark:bg-neutral-900"><tr><th className="p-2">{t('photographyWorkflow.filename')}</th><th className="p-2">{t('photographyWorkflow.photoStatus')}</th><th className="p-2">{t('photographyWorkflow.version')}</th><th className="p-2">{t('photographyWorkflow.sync.title')}</th><th className="p-2">{t('photographyWorkflow.nextExportFolder')}</th></tr></thead>
            <tbody>{filteredPhotos.map((photo) => <tr key={photo.photo_id} className="border-t border-neutral-200 dark:border-neutral-700">
              <td className="w-[28%] truncate p-2" title={photo.error_message || photo.source_filename}>{photo.source_filename}{photo.source_kind === 'UPLOAD' && photo.source_referenced && <span className="ml-2 inline-block rounded bg-indigo-100 px-1.5 py-0.5 text-xs text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-200">{t('photographyWorkflow.uploadedSource')}</span>}{photo.error && !syncBlocked && <PermissionGate permission="events.edit"><button type="button" onClick={() => setRepairPhoto(photo.photo_id)} className="ml-2 text-blue-600 underline">{t('photographyWorkflow.recovery.title')}</button></PermissionGate>}{photo.error_message && <span className="block truncate text-xs text-red-600" title={photo.error_message}>{photo.error_message}</span>}</td>
              <td className="p-2"><span>{photo.error ? t('photographyWorkflow.status.error') : photo.withdraw_pending ? t('photographyWorkflow.withdrawProcessing') : photo.cancelled ? t('photographyWorkflow.status.cancelled') : photo.delivered ? t('photographyWorkflow.status.delivered') : photo.ready_for_editing && ['EDITING', 'DELIVERED'].includes(workflow?.stage || '') ? t('photographyWorkflow.status.editing') : photo.selected ? t('photographyWorkflow.status.selected') : t('photographyWorkflow.status.proof')}</span>{photo.added_during_editing && <span className="ml-2 inline-block rounded bg-sky-100 px-1.5 py-0.5 text-xs text-sky-800 dark:bg-sky-900/40 dark:text-sky-200">{t('photographyWorkflow.status.additionalSelection')}</span>}</td>
              <td className="p-2">{photo.current_version ? `V${photo.current_version}` : '—'}</td>
              <td className="p-2 text-xs">{photo.sync_state && !photo.cancelled
                ? <span className={photo.sync_state === 'complete' ? 'text-emerald-600 dark:text-emerald-400' : ['failed', 'unknown'].includes(photo.sync_state) ? 'text-red-600 dark:text-red-400' : ''}>{t(`photographyWorkflow.sync.${photo.sync_state}`)}</span>
                : '—'}</td>
              <td className="w-[34%] truncate p-2 text-xs text-neutral-500" title={photo.next_version_folder}>{photo.next_version_folder || '—'}</td>
            </tr>)}
              {!filteredPhotos.length && <tr><td colSpan={5} className="p-4 text-center text-neutral-500">{photos.length ? t('photographyWorkflow.noPhotosForFilter') : t('photographyWorkflow.noPhotos')}</td></tr>}
            </tbody>
          </table>
        </div>
        </section>}
      </details>
      {requests.length > 0 && <section className="space-y-3">
        <h4 className="font-medium">{t('photographyWorkflow.requestsTitle')} <span className="text-sm text-neutral-500">({requests.length})</span></h4>
        {requests.map((request) => {
          const currentPhoto = photos.find((photo) => photo.photo_id === request.photo_id);
          const photoName = request.source_filename || request.original_filename || request.filename;
          const thumbnail = `/api/admin/photos/${eventId}/thumbnail/${request.photo_id}?retouch_v=${currentPhoto?.current_version || 0}&retouch_r=${currentPhoto?.current_revision || 0}`;
          return <div key={request.id} className="space-y-2 rounded-lg border border-neutral-200 p-3 dark:border-neutral-700">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-3">
              <img src={thumbnail} alt={t('photographyWorkflow.requestPhotoAlt', { name: photoName })} className="h-14 w-14 shrink-0 rounded object-cover" loading="lazy" />
              <div className="min-w-0">
                <div className="truncate text-sm font-medium" title={photoName}>{photoName}</div>
                <div className="text-xs text-neutral-500">{request.guest_name ? `${request.guest_name} · ` : ''}{t('photographyWorkflow.photoNumber', { id: request.photo_id })} · {t(`photographyWorkflow.requestType.${request.request_type}`)}{request.base_version ? ` V${request.base_version}` : ''}</div>
                {request.target_version && <div className="mt-1 max-w-[32rem] truncate text-xs text-emerald-700 dark:text-emerald-300" title={request.delivery_folder || undefined}>
                  {request.delivery_folder
                    ? `${t('photographyWorkflow.exportToVersion', { version: request.target_version })}：${request.delivery_folder}`
                    : t('photographyWorkflow.exportToVersionUnavailable', { version: request.target_version })}
                </div>}
              </div>
            </div>
            <select aria-label={t('photographyWorkflow.requestStatus')} value={request.status} onChange={(event) => void perform(() => api.patch(`/admin/photography-workflow/${eventId}/requests/${request.id}`, { status: event.target.value, photographer_reply: replies[request.id] || '' }))} className="rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs dark:border-neutral-700 dark:bg-neutral-900">
              {requestStatuses.map((status) => <option key={status} value={status}>{t(`photographyWorkflow.requestState.${status}`)}</option>)}
            </select>
          </div>
          <p className="whitespace-pre-wrap text-sm text-neutral-700 dark:text-neutral-300">{request.customer_message}</p>
          <div className="flex gap-2">
            <input value={replies[request.id] || ''} onChange={(event) => { replyDrafts.current[request.id] = event.target.value; setReplies((old) => ({ ...old, [request.id]: event.target.value })); }} maxLength={1000} placeholder={t('photographyWorkflow.replyPlaceholder')} className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-900" />
            <Button variant="outline" size="sm" disabled={busy || (replies[request.id] || '').trim() === (request.photographer_reply || '').trim()} aria-label={t('photographyWorkflow.saveReply')} onClick={() => void perform(() => saveReply(request.id, request.status))}><Save className="h-4 w-4" /></Button>
          </div>
        </div>;
        })}
      </section>}
    </>}
    {repairPhoto !== null && <WorkflowRecoveryDialog eventId={eventId} photoId={repairPhoto} onClose={() => setRepairPhoto(null)} onSaved={refresh} />}
  </div></Card>;
}
