import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, Trash2, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { supabase } from '../../lib/supabase';
import { useTranslation } from '../../i18n/useTranslation';
import type { TranslationKey } from '../../i18n/translations';
import { formatDurationMinutes } from '../../utils/formatDurationMinutes';
import { useAuthStore } from '../../store/authStore';
import { useStaffStore } from '../../store/staffStore';

type Template = { id: string; name_ar: string; name_en: string; start_time: string; end_time: string; grace_minutes: number; is_active: boolean };
type Shift = { id: string; cashier_name: string | null; cashier_id: string; scheduled_start_at: string; scheduled_end_at: string | null; opened_at: string; closed_at: string | null; status: string; punctuality_status: 'early' | 'on_time' | 'late'; punctuality_diff_minutes: number; checkout_status: 'overtime' | 'on_time' | 'early_leave' | null; checkout_diff_minutes: number | null; opening_cash_egp: number; expected_cash_egp: number | null; actual_closing_cash_egp: number | null; cash_variance_egp: number | null; notes: string | null };
type StaffAccount = { user_id: string; email: string | null; role: 'owner' | 'cashier'; display_name: string | null; is_active: boolean };
type Accountability = { cashier_id: string; cashier_name: string; total_late_minutes: number; total_overtime_minutes: number };

export function ShiftManagementPage() {
  const { t, lang, dir, formatCurrency } = useTranslation();
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const role = useStaffStore((state) => state.role);
  const accessToken = useAuthStore((state) => state.session?.access_token ?? null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [templateDraft, setTemplateDraft] = useState<Template | null>(null);
  const [deletingTemplateId, setDeletingTemplateId] = useState<string | null>(null);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [accountability, setAccountability] = useState<Accountability[]>([]);
  const [staff, setStaff] = useState<StaffAccount[]>([]);
  const [email, setEmail] = useState('');
  const [staffName, setStaffName] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [deletingStaffId, setDeletingStaffId] = useState<string | null>(null);
  const [forcingShiftId, setForcingShiftId] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [{ data: templateRows, error: templateError }, { data: shiftRows, error: shiftError }, { data: staffRows, error: staffError }, { data: totalsRows, error: totalsError }] = await Promise.all([
        supabase.from('shift_templates').select('*').order('start_time'),
        supabase.from('shifts').select('*').order('opened_at', { ascending: false }).limit(100),
        supabase.from('staff_accounts').select('user_id,email,role,display_name,is_active').order('created_at', { ascending: false }),
        supabase.rpc('get_shift_accountability_summary'),
      ]);
      const queryErrors = { shift_templates: templateError, shifts: shiftError, staff_accounts: staffError, get_shift_accountability_summary: totalsError };
      if (templateError || shiftError || staffError) {
        console.error('Failed to load shift management data:', queryErrors);
        toast.error(t('shiftLoadError'));
        return;
      }
      if (totalsError) console.error('Failed to load shift accountability summary:', totalsError);
      // Empty shifts, templates, or staff_accounts are valid and render their empty states.
      setTemplates((templateRows ?? []) as Template[]);
      setShifts((shiftRows ?? []) as Shift[]);
      setStaff((staffRows ?? []) as StaffAccount[]);
      setAccountability((totalsError ? [] : totalsRows ?? []) as Accountability[]);
    } catch (error) {
      console.error('Unexpected error while loading shift management data:', error);
      toast.error(t('shiftLoadError'));
    }
  }, [t]);
  useEffect(() => { void load(); }, [load]);

  async function saveTemplate() {
    if (!templateDraft) return;
    const startTime = templateDraft.start_time.slice(0, 5);
    const endTime = templateDraft.end_time.slice(0, 5);
    const shiftName = templateDraft.name_ar.trim() || templateDraft.name_en.trim() || `شيفت ${startTime} - ${endTime}`;
    setBusy(true);
    const { error } = await supabase.from('shift_templates').update({ name_ar: shiftName, name_en: shiftName, start_time: templateDraft.start_time, end_time: templateDraft.end_time, grace_minutes: templateDraft.grace_minutes, is_active: templateDraft.is_active }).eq('id', templateDraft.id);
    setBusy(false);
    if (error) { toast.error(t('shiftTemplateError')); return; }
    toast.success(t('shiftTemplateSaved'));
    setTemplateDraft(null);
    await load();
  }
  async function addTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const startTime = String(form.get('start_time'));
    const endTime = String(form.get('end_time'));
    const shiftName = String(form.get('name') ?? '').trim() || `شيفت ${startTime} - ${endTime}`;
    setBusy(true);
    const { error } = await supabase.from('shift_templates').insert({ name_ar: shiftName, name_en: shiftName, start_time: startTime, end_time: endTime, grace_minutes: Number(form.get('grace_minutes')) || 5, is_active: true });
    setBusy(false);
    if (error) { toast.error(t('shiftTemplateError')); return; }
    formElement.reset();
    await load();
  }
  async function deleteTemplate(template: Template) {
    if (!window.confirm(t('shiftTemplateDeleteConfirm'))) return;

    setDeletingTemplateId(template.id);
    try {
      const { data: linkedShift, error: checkError } = await supabase
        .from('shifts')
        .select('id')
        .eq('template_id', template.id)
        .limit(1)
        .maybeSingle();
      if (checkError) {
        console.error('Could not check shift template references:', checkError);
        toast.error(t('shiftTemplateDeleteError'));
        return;
      }
      if (linkedShift) {
        toast.error(t('shiftTemplateLinked'));
        return;
      }

      const { error } = await supabase.from('shift_templates').delete().eq('id', template.id);
      if (error) {
        console.error('Could not delete shift template:', error);
        if (error.code === '23503' || error.message.toLowerCase().includes('foreign key')) {
          toast.error(t('shiftTemplateLinked'));
          return;
        }
        toast.error(t('shiftTemplateDeleteError'));
        return;
      }
      toast.success(t('shiftTemplateDeleted'));
      await load();
    } catch (error) {
      console.error('Unexpected error while deleting shift template:', error);
      toast.error(t('shiftTemplateDeleteError'));
    } finally {
      setDeletingTemplateId(null);
    }
  }
  function staffErrorMessage(message: string) {
    const normalized = message.toLowerCase();
    console.error('Staff account operation failed:', message);
    if (normalized.includes('auth user email not found')) return t('staffAuthUserNotFound');
    if (normalized.includes('invalid staff role')) return t('staffInvalidRole');
    if (normalized.includes('last active owner')) return t('staffLastOwnerBlocked');
    if (normalized.includes('own') && (normalized.includes('owner') || normalized.includes('staff account'))) return t('staffSelfChangeBlocked');
    if (normalized.includes('sales or shift history')) return t('staffDeleteHasHistory');
    return t('staffOperationFailed').replace('{message}', message);
  }
  async function cashierHasOpenShift(account: StaffAccount) {
    if (account.role !== 'cashier') return false;
    const { data, error } = await supabase.from('shifts')
      .select('id,opened_at')
      .eq('cashier_id', account.user_id)
      .eq('status', 'open')
      .maybeSingle();
    if (error) {
      console.error('Could not check cashier open shift:', error);
      toast.error(t('shiftLoadError'));
      return true;
    }
    if (!data) return false;
    const openedAt = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(data.opened_at));
    toast.error(t('staffOpenShiftBlocked').replace('{name}', account.display_name || account.email || account.user_id).replace('{time}', openedAt));
    return true;
  }
  async function forceCloseShift(shift: Shift) {
    if (role !== 'owner' || shift.status !== 'open') return;
    const cashierName = shift.cashier_name || shift.cashier_id;
    if (!window.confirm(t('shiftForceCloseConfirm').replace('{name}', cashierName))) return;
    const closingCashInput = window.prompt(t('shiftForceCloseCashPrompt'), '');
    if (closingCashInput === null) return;
    const normalizedCash = closingCashInput.trim();
    const actualClosingCash = normalizedCash === '' ? null : Number(normalizedCash);
    if (actualClosingCash !== null && (!Number.isFinite(actualClosingCash) || actualClosingCash < 0)) {
      toast.error(t('shiftForceCloseCashInvalid'));
      return;
    }
    const notes = window.prompt(t('shiftForceCloseNotePrompt'), '')?.trim() || null;
    setForcingShiftId(shift.id);
    const { error } = await supabase.rpc('force_close_cashier_shift', {
      p_shift_id: shift.id,
      p_actual_closing_cash: actualClosingCash,
      p_notes: notes ? `[FORCE_CLOSED] ${notes}` : null,
    });
    setForcingShiftId(null);
    if (error) {
      console.error('Could not force close shift:', error);
      toast.error(t('shiftForceCloseError'));
      return;
    }
    toast.success(t('shiftForceClosed'));
    window.dispatchEvent(new Event('different-store-shift-updated'));
    await load();
  }
  async function assignCashier(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      toast.error(t('staffEmailInvalid'));
      return;
    }
    if (staffPassword.length < 6) {
      toast.error(t('staffPasswordTooShort'));
      return;
    }
    if (!accessToken) {
      toast.error(t('staffSessionExpired'));
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/create-cashier', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ name: staffName.trim(), email: normalizedEmail, password: staffPassword }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) {
        const messageKey: Record<string, TranslationKey> = {
          name_required: 'staffNameRequired', invalid_email: 'staffEmailInvalid', weak_password: 'staffPasswordTooShort',
          email_exists: 'staffEmailExists', unauthorized: 'staffSessionExpired', owner_required: 'ownerOnly',
          server_not_configured: 'staffServerNotConfigured', owner_verification_failed: 'staffCreationFailed',
          cashier_creation_failed: 'staffCreationFailed', staff_account_creation_failed: 'staffCreationFailed',
        };
        toast.error(t(messageKey[result.error ?? ''] ?? 'staffCreationFailed'));
        return;
      }
      setEmail('');
      setStaffName('');
      setStaffPassword('');
      toast.success(t('staffAssigned'));
      await load();
    } catch (error) {
      console.error('Cashier creation request failed:', error);
      toast.error(t('staffCreationFailed'));
    } finally {
      setBusy(false);
    }
  }
  async function updateStaff(account: StaffAccount, patch: Partial<Pick<StaffAccount, 'role' | 'is_active'>>) {
    const activeOwnerCount = staff.filter((entry) => entry.role === 'owner' && entry.is_active).length;
    if (account.user_id === currentUserId && account.role === 'owner' && patch.role === 'cashier') {
      toast.error(t('staffSelfChangeBlocked'));
      return;
    }
    if (account.user_id === currentUserId && account.is_active && patch.is_active === false) {
      toast.error(t('staffSelfChangeBlocked'));
      return;
    }
    if (account.role === 'owner' && account.is_active && activeOwnerCount <= 1 && (patch.role === 'cashier' || patch.is_active === false)) {
      toast.error(t('staffLastOwnerBlocked'));
      return;
    }
    if (patch.is_active === false && await cashierHasOpenShift(account)) return;
    if (patch.role) {
      if (!account.email) { toast.error(t('shiftLoadError')); return; }
      const { error } = await supabase.rpc('assign_staff_role', { p_email: account.email, p_role: patch.role, p_display_name: account.display_name });
      if (error) { toast.error(staffErrorMessage(error.message)); return; }
    } else {
      const { error } = await supabase.rpc('set_staff_account_active', { p_user_id: account.user_id, p_is_active: patch.is_active ?? account.is_active });
      if (error) { toast.error(staffErrorMessage(error.message)); return; }
    }
    await load();
  }
  async function deleteStaff(account: StaffAccount) {
    const activeOwnerCount = staff.filter((entry) => entry.role === 'owner' && entry.is_active).length;
    if (account.user_id === currentUserId) { toast.error(t('staffSelfChangeBlocked')); return; }
    if (account.role === 'owner' && account.is_active && activeOwnerCount <= 1) { toast.error(t('staffLastOwnerBlocked')); return; }
    if (!window.confirm(t('staffDeleteConfirm'))) return;

    if (await cashierHasOpenShift(account)) return;

    setDeletingStaffId(account.user_id);
    const [{ count: shiftCount, error: shiftError }, { count: orderCount, error: orderError }] = await Promise.all([
      supabase.from('shifts').select('id', { count: 'exact', head: true }).eq('cashier_id', account.user_id),
      supabase.from('orders').select('id', { count: 'exact', head: true }).or(`cashier_id.eq.${account.user_id},created_by.eq.${account.user_id}`),
    ]);
    if (shiftError || orderError) {
      setDeletingStaffId(null);
      toast.error(t('shiftLoadError'));
      return;
    }
    if ((shiftCount ?? 0) > 0 || (orderCount ?? 0) > 0) {
      setDeletingStaffId(null);
      toast.error(t('staffDeleteHasHistory'));
      return;
    }

    const { error } = await supabase.rpc('delete_staff_account_safe', { p_user_id: account.user_id });
    setDeletingStaffId(null);
    if (error) { toast.error(staffErrorMessage(error.message)); return; }
    toast.success(t('staffDeleted'));
    await load();
  }

  const punctualityBadge = (shift: Shift) => {
    if (shift.punctuality_status === 'late') return { label: t('shiftLateBy').replace('{duration}', formatDurationMinutes(shift.punctuality_diff_minutes, lang)), tone: 'bg-amber-50 text-amber-800' };
    if (shift.punctuality_status === 'early') return { label: t('shiftEarlyBy').replace('{duration}', formatDurationMinutes(Math.abs(shift.punctuality_diff_minutes), lang)), tone: 'bg-stone-100 text-stone-700' };
    return { label: t('shiftOnTime'), tone: 'bg-emerald-50 text-emerald-800' };
  };
  const checkoutBadge = (shift: Shift) => {
    if (!shift.closed_at || !shift.checkout_status || shift.checkout_diff_minutes == null) return shift.status === 'open' ? { label: t('shiftOpenStatus'), tone: 'bg-stone-100 text-stone-700' } : { label: t('shiftCheckoutUnknown'), tone: 'bg-stone-100 text-stone-600' };
    if (shift.checkout_status === 'overtime') return { label: t('shiftCheckoutOvertime').replace('{duration}', formatDurationMinutes(Math.max(0, shift.checkout_diff_minutes), lang)), tone: 'bg-emerald-50 text-emerald-800 ring-1 ring-[#B89650]/40' };
    if (shift.checkout_status === 'early_leave') return { label: t('shiftCheckoutEarlyLeave').replace('{duration}', formatDurationMinutes(Math.abs(shift.checkout_diff_minutes), lang)), tone: 'bg-amber-50 text-amber-800' };
    return { label: t('shiftCheckoutOnTime'), tone: 'bg-stone-100 text-stone-700' };
  };
  const cashierAccounts = staff.filter((account) => account.role === 'cashier');
  return <div dir={dir} className="space-y-6">
    <header><p className="text-xs font-bold uppercase tracking-[0.16em] text-[#9A7A3D]">{t('staffRoleOwner')}</p><h1 className="mt-2 text-2xl font-bold text-stone-900">{t('shifts')}</h1><p className="mt-1 text-sm text-stone-500">{t('shiftAttendance')}</p></header>
    <section className="rounded-lg border border-stone-200 bg-white p-4 sm:p-6"><h2 className="text-lg font-bold text-stone-900">{t('shiftTemplate')}</h2>
      <div className="mt-4 space-y-3">{templates.map((template) => templateDraft?.id === template.id ? <div key={template.id} className="grid gap-3 rounded-md border border-[#B89650]/50 bg-stone-50 p-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-xs font-semibold text-stone-600">{t('shiftName')}<input value={templateDraft.name_ar || templateDraft.name_en} placeholder={t('shiftNameOptionalPlaceholder')} onChange={(event) => setTemplateDraft({ ...templateDraft, name_ar: event.target.value, name_en: event.target.value })} className="mt-1 h-10 w-full rounded-md border border-stone-300 bg-white px-3 text-sm" /></label>
        <label className="text-xs font-semibold text-stone-600">{t('shiftStartTime')}<input type="time" value={templateDraft.start_time.slice(0, 5)} onChange={(event) => setTemplateDraft({ ...templateDraft, start_time: event.target.value })} className="mt-1 h-10 w-full rounded-md border border-stone-300 bg-white px-2 text-sm" /></label>
        <label className="text-xs font-semibold text-stone-600">{t('shiftEndTime')}<input type="time" value={templateDraft.end_time.slice(0, 5)} onChange={(event) => setTemplateDraft({ ...templateDraft, end_time: event.target.value })} className="mt-1 h-10 w-full rounded-md border border-stone-300 bg-white px-2 text-sm" /></label>
        <label className="text-xs font-semibold text-stone-600">{t('shiftGrace')}<input type="number" min="0" value={templateDraft.grace_minutes} onChange={(event) => setTemplateDraft({ ...templateDraft, grace_minutes: Number(event.target.value) })} className="mt-1 h-10 w-full rounded-md border border-stone-300 bg-white px-2 text-sm" /></label>
        <label className="flex items-center gap-2 text-xs font-semibold text-stone-600"><input type="checkbox" checked={templateDraft.is_active} onChange={(event) => setTemplateDraft({ ...templateDraft, is_active: event.target.checked })} />{t('active')}</label>
        <div className="flex items-end gap-2 lg:col-span-2"><button type="button" disabled={busy} onClick={() => void saveTemplate()} className="h-10 rounded-md bg-stone-900 px-4 text-sm font-bold text-white">{busy ? t('saving') : t('shiftTemplateSave')}</button><button type="button" onClick={() => setTemplateDraft(null)} className="h-10 rounded-md border border-stone-300 px-4 text-sm font-semibold text-stone-700">{t('shiftTemplateCancel')}</button></div>
      </div> : <div key={template.id} className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-stone-200 p-4"><div><p className="font-bold text-stone-900">{lang === 'ar' ? template.name_ar : template.name_en} <span className="text-xs font-medium text-stone-500">· {template.start_time.slice(0, 5)}–{template.end_time.slice(0, 5)}</span></p><p className="mt-1 text-xs text-stone-500">{template.name_ar} / {template.name_en} · {t('shiftGrace')}: {new Intl.NumberFormat(lang).format(template.grace_minutes)} · {template.is_active ? t('active') : t('inactive')}</p></div><div className="flex w-full flex-wrap items-center gap-2 sm:w-auto"><button type="button" onClick={() => setTemplateDraft({ ...template })} className="h-10 rounded-md border border-stone-300 px-4 text-sm font-semibold text-stone-700 hover:bg-stone-50">{t('shiftTemplateEdit')}</button><button type="button" onClick={() => void deleteTemplate(template)} disabled={deletingTemplateId === template.id} className="inline-flex h-10 items-center gap-2 rounded-md border border-red-300 px-4 text-sm font-semibold text-red-800 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60">{deletingTemplateId === template.id && <LoaderCircle className="size-4 animate-spin" />}{t('shiftTemplateDelete')}</button></div></div>)}</div>
      <form onSubmit={(event) => void addTemplate(event)} className="mt-4 grid gap-3 rounded-md bg-stone-50 p-3 sm:grid-cols-2 lg:grid-cols-5"><input name="name" placeholder={t('shiftNameOptionalPlaceholder')} aria-label={t('shiftName')} className="h-10 rounded-md border border-stone-300 bg-white px-3 text-sm" /><input required name="start_time" type="time" aria-label={t('shiftStartTime')} className="h-10 rounded-md border border-stone-300 bg-white px-2 text-sm" /><input required name="end_time" type="time" aria-label={t('shiftEndTime')} className="h-10 rounded-md border border-stone-300 bg-white px-2 text-sm" /><input name="grace_minutes" type="number" min="0" defaultValue="5" aria-label={t('shiftGrace')} className="h-10 rounded-md border border-stone-300 bg-white px-2 text-sm" /><button disabled={busy} className="flex h-10 items-center justify-center gap-2 rounded-md bg-stone-900 px-3 text-sm font-bold text-white">{busy && <LoaderCircle className="size-4 animate-spin" />}{t('shiftAddTemplate')}</button></form>
    </section>
    <form onSubmit={(event) => void assignCashier(event)} className="rounded-lg border border-stone-200 bg-white p-4 sm:p-6"><h2 className="text-lg font-bold text-stone-900">{t('staffManagement')}</h2><p className="mt-1 text-sm text-stone-500">{t('staffRoleCashier')} · {t('staffEmail')}</p><div className="mt-4 grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]"><input required value={staffName} onChange={(event) => setStaffName(event.target.value)} placeholder={t('staffName')} className="h-11 rounded-md border border-stone-300 px-3 text-sm" /><input required type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder={t('staffEmail')} className="h-11 rounded-md border border-stone-300 px-3 text-sm" /><input required type="password" autoComplete="new-password" minLength={6} value={staffPassword} onChange={(event) => setStaffPassword(event.target.value)} placeholder={t('staffPassword')} className="h-11 rounded-md border border-stone-300 px-3 text-sm" /><button type="submit" disabled={busy} className="flex h-11 items-center justify-center gap-2 rounded-md bg-stone-900 px-4 text-sm font-bold text-white disabled:opacity-60">{busy ? <LoaderCircle className="size-4 animate-spin" /> : <UserPlus className="size-4" />}{t('assignCashier')}</button></div></form>
    <section className="rounded-lg border border-stone-200 bg-white p-4 sm:p-6"><h2 className="text-lg font-bold text-stone-900">{t('staffManagement')}</h2>{cashierAccounts.length === 0 ? <p className="mt-3 text-sm text-stone-500">{t('staffNoCashiers')}</p> : <div className="mt-3 divide-y divide-stone-100">{cashierAccounts.map((account) => {
      const activeOwnerCount = staff.filter((entry) => entry.role === 'owner' && entry.is_active).length;
      const isCurrentOwner = account.user_id === currentUserId && account.role === 'owner';
      const isLastActiveOwner = account.role === 'owner' && account.is_active && activeOwnerCount <= 1;
      const roleDisabledReason = isCurrentOwner ? t('staffSelfChangeBlocked') : isLastActiveOwner ? t('staffLastOwnerBlocked') : undefined;
      const activeDisabledReason = account.is_active && isCurrentOwner ? t('staffSelfChangeBlocked') : isLastActiveOwner ? t('staffLastOwnerBlocked') : undefined;
      const deleteDisabledReason = isCurrentOwner ? t('staffSelfChangeBlocked') : isLastActiveOwner ? t('staffLastOwnerBlocked') : undefined;
      return <div key={account.user_id} className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="font-semibold text-stone-800">{account.display_name || account.email || account.user_id}</p><p dir="ltr" className="text-xs text-stone-500">{account.email}</p></div><div className="flex w-full flex-wrap items-center gap-2 sm:w-auto"><span title={roleDisabledReason} className="inline-flex"><select value={account.role} onChange={(event) => void updateStaff(account, { role: event.target.value as 'owner' | 'cashier' })} aria-label={t('staffRoleCashier')} title={roleDisabledReason} disabled={Boolean(roleDisabledReason)} className="h-10 rounded-md border border-stone-300 bg-white px-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"><option value="cashier">{t('staffRoleCashier')}</option><option value="owner">{t('staffRoleOwner')}</option></select></span><span title={activeDisabledReason} className="inline-flex"><button type="button" onClick={() => void updateStaff(account, { is_active: !account.is_active })} title={activeDisabledReason} disabled={Boolean(activeDisabledReason)} className={`h-10 rounded-md border px-3 text-xs font-bold disabled:cursor-not-allowed disabled:opacity-50 ${account.is_active ? 'border-emerald-300 text-emerald-800' : 'border-stone-300 text-stone-500'}`}>{account.is_active ? t('active') : t('inactive')}</button></span><span title={deleteDisabledReason} className="inline-flex"><button type="button" onClick={() => void deleteStaff(account)} disabled={Boolean(deleteDisabledReason) || deletingStaffId === account.user_id} title={deleteDisabledReason ?? t('staffDelete')} aria-label={`${t('staffDelete')}: ${account.display_name || account.email || account.user_id}`} className="inline-flex h-10 items-center gap-1 rounded-md border border-red-200 px-3 text-xs font-bold text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50">{deletingStaffId === account.user_id ? <LoaderCircle className="size-4 animate-spin" /> : <Trash2 className="size-4" />}{t('staffDelete')}</button></span></div></div>;
    })}</div>}</section>
    <section className="overflow-hidden rounded-lg border border-stone-200 bg-white">
      <div className="border-b border-stone-200 p-4"><h2 className="text-lg font-bold text-stone-900">{t('shiftAccountability')}</h2></div>
      <div className="max-w-full overflow-x-auto overscroll-x-contain [-webkit-overflow-scrolling:touch]"><table className="w-full min-w-[520px] text-start text-sm"><thead className="bg-stone-50 text-xs text-stone-500"><tr>{[t('staffName'), t('shiftTotalLate'), t('shiftTotalOvertime')].map((label) => <th key={label} className="px-4 py-3 text-start">{label}</th>)}</tr></thead><tbody className="divide-y divide-stone-100">{accountability.map((row) => <tr key={row.cashier_id}><td className="px-4 py-3 font-semibold text-stone-800">{row.cashier_name}</td><td className="px-4 py-3 font-bold tabular-nums text-amber-800">{formatDurationMinutes(Number(row.total_late_minutes), lang)}</td><td className="px-4 py-3 font-bold tabular-nums text-emerald-800">{formatDurationMinutes(Number(row.total_overtime_minutes), lang)}</td></tr>)}</tbody></table>{accountability.length === 0 && <p className="p-5 text-sm text-stone-500">{t('shiftNoAccountability')}</p>}</div>
    </section>
    <section className="overflow-hidden rounded-lg border border-stone-200 bg-white"><div className="border-b border-stone-200 p-4"><h2 className="text-lg font-bold text-stone-900">{t('shiftAttendance')}</h2></div><div className="max-w-full overflow-x-auto overscroll-x-contain [-webkit-overflow-scrolling:touch]"><table className="w-full min-w-[1280px] text-start text-sm"><thead className="bg-stone-50 text-xs text-stone-500"><tr>{[t('staffName'), t('shiftScheduledCheckIn'), t('shiftPunctuality'), t('shiftCheckOutTime'), t('shiftOpeningCash'), t('shiftExpectedCash'), t('shiftClosingCash'), t('shiftVariance'), t('shiftActions')].map((label) => <th key={label} className="px-4 py-3 text-start">{label}</th>)}</tr></thead><tbody className="divide-y divide-stone-100">{shifts.map((shift) => {
        const punctuality = punctualityBadge(shift);
        const checkout = checkoutBadge(shift);
        const noteText = shift.notes?.startsWith('[FORCE_CLOSED] ')
          ? shift.notes.slice('[FORCE_CLOSED] '.length)
          : shift.notes === 'Force closed by owner' ? null : shift.notes;
        const wasForceClosed = shift.notes === 'Force closed by owner' || Boolean(shift.notes?.startsWith('[FORCE_CLOSED] '));
        const formatDateTime = (value: string) => new Intl.DateTimeFormat(lang, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
        return <tr key={shift.id}>
          <td className="max-w-64 px-4 py-3"><p>{shift.cashier_name || shift.cashier_id}</p>{(shift.notes || wasForceClosed) && <div className="mt-2 max-w-64 space-y-1.5 whitespace-normal"><span className={`inline-flex rounded-full px-2 py-1 text-[11px] font-bold ${wasForceClosed ? 'bg-amber-100 text-amber-900' : 'bg-stone-100 text-stone-700'}`}>{wasForceClosed ? t('shiftForceClosedBadge') : t('shiftClosureNote')}</span>{noteText && <p className="break-words text-xs leading-5 text-stone-600">{noteText}</p>}</div>}</td>
          <td className="px-4 py-3 tabular-nums"><p className="text-xs text-stone-500">{t('shiftScheduledCheckIn')}: {formatDateTime(shift.scheduled_start_at)}</p><p className="mt-1">{t('shiftActualCheckIn')}: {formatDateTime(shift.opened_at)}</p></td>
          <td className="px-4 py-3"><span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-bold ${punctuality.tone}`}>{punctuality.label}</span></td>
          <td className="px-4 py-3 tabular-nums"><p>{shift.closed_at ? formatDateTime(shift.closed_at) : '—'}</p>{shift.scheduled_end_at && <p className="mt-1 text-xs text-stone-500">{t('shiftSchedule')}: {formatDateTime(shift.scheduled_end_at)}</p>}<span className={`mt-1 inline-flex rounded-full px-2.5 py-1 text-xs font-bold ${checkout.tone}`}>{checkout.label}</span></td>
          <td className="px-4 py-3 tabular-nums">{formatCurrency(Number(shift.opening_cash_egp))}</td>
          <td className="px-4 py-3 tabular-nums">{shift.expected_cash_egp == null ? '—' : formatCurrency(Number(shift.expected_cash_egp))}</td>
          <td className="px-4 py-3 tabular-nums">{shift.actual_closing_cash_egp == null ? '—' : formatCurrency(Number(shift.actual_closing_cash_egp))}</td>
          <td className="px-4 py-3 tabular-nums">{shift.cash_variance_egp == null ? '—' : formatCurrency(Number(shift.cash_variance_egp))}</td>
          <td className="px-4 py-3">{role === 'owner' && shift.status === 'open' && <button type="button" disabled={forcingShiftId === shift.id} onClick={() => void forceCloseShift(shift)} className="min-h-10 rounded-md border border-amber-700/40 bg-amber-50 px-3 text-xs font-bold text-amber-950 disabled:opacity-50">{forcingShiftId === shift.id ? t('saving') : t('shiftForceClose')}</button>}</td>
        </tr>;
      })}</tbody></table>{shifts.length === 0 && <p className="p-5 text-sm text-stone-500">{t('shiftNoRecords')}</p>}</div></section>
  </div>;
}
