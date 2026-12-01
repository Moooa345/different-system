import { supabase } from '../lib/supabase';

type Row = Record<string, unknown>;
type PageResult<T> = { data: T[] | null; error: { message: string } | null };
type Lang = 'ar' | 'en';
type ExportWarning = { section: string; message: string };

async function fetchAll<T>(section: string, loadPage: (from: number, to: number) => PromiseLike<PageResult<T>>, warnings: ExportWarning[], onSuccess: () => void): Promise<T[]> {
  const pageSize = 1000;
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    try {
      const { data, error } = await loadPage(from, from + pageSize - 1);
      if (error) throw error;
      onSuccess();
      const page = data ?? [];
      rows.push(...page);
      if (page.length < pageSize) return rows;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[audit export] Could not fetch ${section}, starting at row ${from}:`, error);
      warnings.push({ section, message });
      return rows;
    }
  }
}

const value = (row: Row, key: string): unknown => row[key] ?? null;
const number = (row: Row, key: string): number => Number(row[key] ?? 0) || 0;
const text = (input: unknown): string => input == null || input === '' ? '—' : String(input);
const dateText = (input: unknown, lang: Lang): string => {
  if (!input) return '—';
  const date = new Date(String(input));
  return Number.isNaN(date.getTime()) ? text(input) : new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
const dayKey = (input: unknown): string => {
  if (!input) return '';
  const date = new Date(String(input));
  return Number.isNaN(date.getTime()) ? String(input).slice(0, 10) : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const isCancelled = (order: Row) => order.status === 'cancelled';
const sumBy = (rows: Row[], predicate: (row: Row) => boolean, key: string) => rows.reduce((sum, row) => sum + (predicate(row) ? number(row, key) : 0), 0);

export async function exportFullAudit(lang: Lang): Promise<number> {
  const warnings: ExportWarning[] = [];
  let successfulSections = 0;
  const loadSection = <T,>(section: string, query: (from: number, to: number) => PromiseLike<PageResult<T>>) =>
    fetchAll(section, query, warnings, () => { successfulSections += 1; });
  const [products, variants, orders, orderItems, returns, stockLogs, zones, shifts, templates, expenses, heldOrders, staffAccounts, variantCosts] = await Promise.all([
    loadSection('products', (from, to) => supabase.from('products').select('*').order('created_at').range(from, to)),
    // Cost price has column-level restrictions; fetch only catalog-safe columns here.
    loadSection('product_variants', (from, to) => supabase.from('product_variants').select('id,product_id,sku,color,size,image_url,unit_sell_price,stock_qty,is_active,created_at,updated_at').order('created_at').range(from, to)),
    loadSection('orders', (from, to) => supabase.from('orders').select('*').order('created_at').range(from, to)),
    loadSection('order_items', (from, to) => supabase.from('order_items').select('*').order('created_at').range(from, to)),
    loadSection('product_returns', (from, to) => supabase.from('product_returns').select('*').order('created_at').range(from, to)),
    loadSection('stock_logs', (from, to) => supabase.from('stock_logs').select('*').order('created_at').range(from, to)),
    loadSection('shipping_zones', (from, to) => supabase.from('shipping_zones').select('*').order('name').range(from, to)),
    loadSection('shifts', (from, to) => supabase.from('shifts').select('*').order('opened_at').range(from, to)),
    loadSection('shift_templates', (from, to) => supabase.from('shift_templates').select('*').order('start_time').range(from, to)),
    loadSection('expenses', (from, to) => supabase.from('expenses').select('*').order('expense_date').range(from, to)),
    loadSection('held_orders', (from, to) => supabase.from('held_orders').select('*').order('created_at').range(from, to)),
    loadSection('staff_accounts', (from, to) => supabase.from('staff_accounts').select('user_id,display_name,email,role').order('created_at').range(from, to)),
    loadSection('get_owner_variant_costs RPC', async () => {
      const { data, error } = await supabase.rpc('get_owner_variant_costs');
      return { data: data as unknown as Row[] | null, error };
    }),
  ]) as [Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[], Row[]];
  if (successfulSections === 0) throw new Error('No audit data sections could be queried.');
  const costByVariantId = new Map(variantCosts.map((row) => [String(row.variant_id), number(row, 'unit_cost_price')]));
  const variantsWithCost: Row[] = variants.map((variant: Row): Row => ({ ...variant, unit_cost_price: costByVariantId.get(String(variant.id)) ?? null }));

  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  wb.Workbook = { ...(wb.Workbook ?? {}), Views: [{ RTL: lang === 'ar' }] };
  const labels = lang === 'ar' ? {
    sheets: ['الملخص التنفيذي', 'المخزون الكامل', 'الخلصان', 'اللي قرب يخلص', 'الطلبات والمبيعات', 'تفاصيل الأصناف', 'اليومية', 'آخر أسبوع', 'الشهر الحالي', 'الشيفتات والحضور', 'ملخص الالتزام', 'المصاريف والنثريات', 'الفواتير المعلقة', 'المرتجعات', 'حركة المخزون', 'مناطق الشحن', 'الموظفون', 'قوالب الشيفتات', 'ملاحظات التصدير'],
    summary: ['الفترة', 'إجمالي المبيعات', 'استردادات', 'صافي الإيراد', 'مبيعات نقدية صافية', 'عدد الطلبات', 'المصاريف التشغيلية', 'النثريات والتوالف', 'صافي الفرق بعد المصروفات', 'عدد أصناف الخلصان', 'عدد أصناف قرب النفاد', 'قيمة المخزون بالتكلفة'],
    inventory: ['المنتج', 'الفئة', 'العلامة التجارية', 'SKU', 'اللون', 'المقاس', 'الكمية الحالية', 'حد التنبيه', 'الحالة', 'سعر التكلفة', 'سعر البيع', 'قيمة المخزون بالتكلفة', 'المنتج نشط', 'الصنف نشط'],
    status: ['نفد / خلصان', 'قارب على النفاذ', 'متوفر'],
    orders: ['رقم الطلب', 'تاريخ الطلب', 'العميل', 'الهاتف', 'المصدر', 'الحالة', 'طريقة الدفع', 'الإجمالي', 'الخصم', 'الشحن', 'رسوم COD', 'الشيفت', 'ملاحظات'],
    items: ['رقم الطلب', 'المنتج', 'SKU', 'الكمية', 'تكلفة الوحدة', 'سعر الوحدة', 'الإجمالي'],
    daily: ['التاريخ', 'عدد الطلبات', 'إجمالي المبيعات', 'مبيعات نقدية', 'الاستردادات', 'صافي الإيراد'],
    shifts: ['الموظف', 'الشيفت / القالب', 'الحالة', 'وقت الفتح', 'وقت الإغلاق', 'النقدية الافتتاحية', 'النقدية المتوقعة', 'النقدية الفعلية', 'العجز / الزيادة', 'دقائق التأخير', 'مدة التأخير', 'دقائق إضافية', 'مدة الأوفر تايم', 'إغلاق إجباري', 'الملاحظات'],
    attendance: ['الموظف', 'عدد الشيفتات', 'إجمالي التأخير بالدقائق', 'مدة التأخير', 'إجمالي الأوفر تايم بالدقائق', 'مدة الأوفر تايم'],
    expenses: ['التاريخ', 'النوع', 'التصنيف', 'البند', 'المبلغ', 'الملاحظات', 'سجله الموظف', 'تاريخ التسجيل'],
    held: ['العميل', 'الهاتف', 'ملخص الأصناف', 'الإجمالي الفرعي', 'خصم', 'سجله الموظف', 'وقت التعليق', 'الملاحظة', 'الشيفت'],
    returns: ['رقم الطلب', 'المنتج', 'الصنف', 'الكمية', 'المبلغ المسترد', 'طريقة الاسترداد', 'السبب', 'الشيفت', 'سجله الموظف', 'التاريخ'],
    stockLogs: ['المنتج', 'SKU', 'رقم الطلب', 'كمية التغيير', 'السبب', 'الملاحظة', 'سجله الموظف', 'التاريخ'],
    zones: ['المنطقة', 'رسوم الشحن', 'رسوم COD', 'نشطة'], staff: ['الموظف', 'البريد الإلكتروني', 'الدور'], templates: ['اسم الشيفت', 'البداية', 'النهاية', 'فترة السماح بالدقائق', 'نشط'],
    salesSummary: ['إجمالي المبيعات', 'عدد الطلبات', 'صافي الإيراد', 'مبيعات نقدية صافية', 'الاستردادات', 'المصاريف', 'النثريات', 'صافي الفرق'],
    returnLabel: 'استرداد', cash: 'نقدي', empty: 'لا توجد بيانات', operational: 'تشغيلي', petty: 'نثريات / توالف', yes: 'نعم', no: 'لا', notes: ['القسم', 'الملاحظة'],
  } : {
    sheets: ['Executive Summary', 'Full Inventory', 'Out of Stock', 'Low Stock', 'Orders & Sales', 'Order Items', 'Daily Sales', 'Last 7 Days', 'Current Month', 'Shifts & Attendance', 'Attendance Summary', 'Expenses & Petty Cash', 'Held Invoices', 'Returns', 'Stock Movements', 'Shipping Zones', 'Staff', 'Shift Templates', 'Export Notes'],
    summary: ['Period', 'Gross sales', 'Refunds', 'Net revenue', 'Net cash sales', 'Orders count', 'Operational expenses', 'Petty cash & damages', 'Net after expenses', 'Out-of-stock variants', 'Low-stock variants', 'Inventory cost value'],
    inventory: ['Product', 'Category', 'Brand', 'SKU', 'Color', 'Size', 'Current stock', 'Alert threshold', 'Status', 'Unit cost', 'Unit sell price', 'Stock cost value', 'Product active', 'Variant active'],
    status: ['Out of stock', 'Low stock', 'Available'],
    orders: ['Order number', 'Created at', 'Customer', 'Phone', 'Source', 'Status', 'Payment method', 'Total', 'Discount', 'Shipping', 'COD fee', 'Shift ID', 'Notes'],
    items: ['Order number', 'Product', 'SKU', 'Quantity', 'Unit cost', 'Unit price', 'Line total'],
    daily: ['Date', 'Orders count', 'Gross sales', 'Cash sales', 'Refunds', 'Net revenue'],
    shifts: ['Staff member', 'Shift / template', 'Status', 'Opened at', 'Closed at', 'Opening cash', 'Expected cash', 'Actual closing cash', 'Cash variance', 'Late minutes', 'Late duration', 'Overtime minutes', 'Overtime duration', 'Force closed', 'Closing notes'],
    attendance: ['Staff member', 'Shift count', 'Total late minutes', 'Late duration', 'Total overtime minutes', 'Overtime duration'],
    expenses: ['Date', 'Type', 'Category', 'Title', 'Amount', 'Notes', 'Recorded by', 'Created at'],
    held: ['Customer', 'Phone', 'Items summary', 'Subtotal', 'Discount', 'Held by', 'Held at', 'Note', 'Shift ID'],
    returns: ['Order number', 'Product', 'Variant', 'Quantity', 'Refund amount', 'Refund method', 'Reason', 'Shift ID', 'Processed by', 'Created at'],
    stockLogs: ['Product', 'SKU', 'Order number', 'Quantity delta', 'Reason', 'Note', 'Recorded by', 'Created at'],
    zones: ['Zone', 'Shipping fee', 'COD fee', 'Active'], staff: ['Staff member', 'Email', 'Role'], templates: ['Shift template', 'Start time', 'End time', 'Grace minutes', 'Active'],
    salesSummary: ['Gross sales', 'Orders count', 'Net revenue', 'Net cash sales', 'Refunds', 'Expenses', 'Petty cash', 'Net difference'],
    returnLabel: 'Refund', cash: 'Cash', empty: 'No data', operational: 'Operational', petty: 'Petty / damages', yes: 'Yes', no: 'No', notes: ['Section', 'Note'],
  };
  const addSheet = (name: string, headers: string[], rows: unknown[][]) => {
    const ws = XLSX.utils.aoa_to_sheet([headers, ...(rows.length ? rows : [[labels.empty]])]);
    ws['!cols'] = headers.map((header, index) => ({ wch: Math.min(34, Math.max(12, String(header).length + 3, ...rows.slice(0, 80).map((row) => String(row[index] ?? '').length + 2))) }));
    ws['!autofilter'] = { ref: `A1:${XLSX.utils.encode_col(Math.max(headers.length - 1, 0))}${Math.max(rows.length + 1, 2)}` };
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  };

  const staffById = new Map(staffAccounts.map((staff) => [String(staff.user_id), text(value(staff, 'display_name') ?? value(staff, 'email'))]));
  const productById = new Map(products.map((product) => [String(product.id), product]));
  const templateById = new Map(templates.map((template) => [String(template.id), template]));
  const threshold = 3;
  const inventoryRows: unknown[][] = variantsWithCost.map((variant) => {
    const product = productById.get(String(variant.product_id)) ?? {};
    const stock = number(variant, 'stock_qty');
    const status = stock === 0 ? labels.status[0] : stock <= threshold ? labels.status[1] : labels.status[2];
    const cost = value(variant, 'unit_cost_price');
    return [text(value(product, 'name')), text(value(product, 'category')), text(value(product, 'brand')), text(value(variant, 'sku')), text(value(variant, 'color')), text(value(variant, 'size')), stock, threshold, status, cost == null ? '—' : number(variant, 'unit_cost_price'), number(variant, 'unit_sell_price'), cost == null ? '—' : stock * number(variant, 'unit_cost_price'), value(product, 'is_active') ? labels.yes : labels.no, value(variant, 'is_active') ? labels.yes : labels.no];
  });
  const outRows = inventoryRows.filter((row) => row[6] === 0);
  const lowRows = inventoryRows.filter((row) => Number(row[6]) > 0 && Number(row[6]) <= threshold);

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(todayStart); weekStart.setDate(weekStart.getDate() - 6);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const endToday = new Date(todayStart); endToday.setDate(endToday.getDate() + 1);
  const endWeek = new Date(endToday);
  const endMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const periods = [
    { name: lang === 'ar' ? 'اليوم' : 'Today', start: todayStart, end: endToday },
    { name: lang === 'ar' ? 'آخر ٧ أيام' : 'Last 7 days', start: weekStart, end: endToday },
    { name: lang === 'ar' ? 'الشهر الحالي' : 'Current month', start: monthStart, end: endMonth },
  ];
  const salesRowsForDays = (start: Date, end: Date) => {
    const byDay = new Map<string, { count: number; gross: number; cash: number; refund: number }>();
    for (const order of orders) {
      if (isCancelled(order)) continue;
      const day = dayKey(order.created_at);
      const orderDate = new Date(String(order.created_at));
      if (Number.isNaN(orderDate.getTime()) || orderDate < start || orderDate >= end) continue;
      const data = byDay.get(day) ?? { count: 0, gross: 0, cash: 0, refund: 0 };
      data.count += 1; data.gross += number(order, 'total_egp');
      if (order.payment_method === 'cash' || order.payment_method === 'cod') data.cash += number(order, 'total_egp');
      byDay.set(day, data);
    }
    for (const refund of returns) {
      const day = dayKey(refund.created_at);
      const d = new Date(String(refund.created_at));
      if (Number.isNaN(d.getTime()) || d < start || d >= end) continue;
      const data = byDay.get(day) ?? { count: 0, gross: 0, cash: 0, refund: 0 };
      data.refund += number(refund, 'refund_amount'); byDay.set(day, data);
    }
    for (let date = new Date(start.getFullYear(), start.getMonth(), start.getDate()); date < end; date.setDate(date.getDate() + 1)) {
      const day = dayKey(date);
      if (!byDay.has(day)) byDay.set(day, { count: 0, gross: 0, cash: 0, refund: 0 });
    }
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, data]) => [day, data.count, data.gross, data.cash, data.refund, data.gross - data.refund]);
  };
  const summaryRows = periods.map((period) => {
    const inPeriod = (value: unknown) => inDateRange(value, period.start, period.end);
    const periodOrders = orders.filter((order) => !isCancelled(order) && inPeriod(order.created_at));
    const gross = periodOrders.reduce((sum, order) => sum + number(order, 'total_egp'), 0);
    const refundsInPeriod = sumBy(returns, (row) => inPeriod(row.created_at), 'refund_amount');
    const cashGross = periodOrders.reduce((sum, order) => sum + (order.payment_method === 'cash' || order.payment_method === 'cod' ? number(order, 'total_egp') : 0), 0);
    const cashRefunds = sumBy(returns, (row) => inPeriod(row.created_at) && row.refund_method === 'cash', 'refund_amount');
    const periodExpenses = expenses.filter((expense) => String(expense.expense_date ?? '').slice(0, 10) >= dayKey(period.start) && String(expense.expense_date ?? '').slice(0, 10) < dayKey(period.end));
    const expenseSum = sumBy(periodExpenses, (row) => row.category_group === 'operational', 'amount');
    const pettySum = sumBy(periodExpenses, (row) => row.category_group === 'petty_damages', 'amount');
    return [period.name, gross, refundsInPeriod, gross - refundsInPeriod, cashGross - cashRefunds, periodOrders.length, expenseSum, pettySum, gross - refundsInPeriod - expenseSum - pettySum, outRows.length, lowRows.length, variants.reduce((sum, variant) => sum + number(variant, 'stock_qty') * number(variant, 'unit_cost_price'), 0)];
  });
  addSheet(labels.sheets[0], labels.summary, summaryRows);
  addSheet(labels.sheets[1], labels.inventory, inventoryRows);
  addSheet(labels.sheets[2], labels.inventory, outRows);
  addSheet(labels.sheets[3], labels.inventory, lowRows);

  const orderNumberById = new Map(orders.map((order) => [String(order.id), value(order, 'order_number')]));
  const ordersHeaders = labels.orders;
  addSheet(labels.sheets[4], ordersHeaders, orders.map((order) => [value(order, 'order_number'), dateText(order.created_at, lang), text(value(order, 'customer_name')), text(value(order, 'customer_phone')), text(value(order, 'channel')), text(value(order, 'status')), text(value(order, 'payment_method')), number(order, 'total_egp'), number(order, 'discount_amount'), number(order, 'shipping_fee_egp'), number(order, 'cod_fee_egp'), text(value(order, 'shift_id')), text(value(order, 'notes'))]));
  addSheet(labels.sheets[5], labels.items, orderItems.map((item) => [orderNumberById.get(String(item.order_id)) ?? text(value(item, 'order_id')), text(value(item, 'product_name')), text(value(item, 'variant_sku')), number(item, 'quantity'), number(item, 'unit_cost_price'), number(item, 'unit_sell_price'), number(item, 'line_total_egp')]));

  const overallSales = (start: Date, end: Date) => {
    const periodOrders = orders.filter((order) => !isCancelled(order) && inDateRange(order.created_at, start, end));
    const gross = periodOrders.reduce((sum, order) => sum + number(order, 'total_egp'), 0);
    const refund = sumBy(returns, (row) => inDateRange(row.created_at, start, end), 'refund_amount');
    const cash = periodOrders.reduce((sum, order) => sum + (order.payment_method === 'cash' || order.payment_method === 'cod' ? number(order, 'total_egp') : 0), 0) - sumBy(returns, (row) => inDateRange(row.created_at, start, end) && row.refund_method === 'cash', 'refund_amount');
    const periodExpenses = expenses.filter((expense) => String(expense.expense_date ?? '').slice(0, 10) >= dayKey(start) && String(expense.expense_date ?? '').slice(0, 10) <= dayKey(new Date(end.getTime() - 1)));
    const op = sumBy(periodExpenses, (row) => row.category_group === 'operational', 'amount');
    const petty = sumBy(periodExpenses, (row) => row.category_group === 'petty_damages', 'amount');
    return [gross, periodOrders.length, gross - refund, cash, refund, op, petty, gross - refund - op - petty];
  };
  function inDateRange(input: unknown, start: Date, end: Date) {
    const date = new Date(String(input ?? ''));
    return !Number.isNaN(date.getTime()) && date >= start && date < end;
  }
  addSheet(labels.sheets[6], labels.daily, salesRowsForDays(todayStart, endToday));
  addSheet(labels.sheets[7], [...labels.daily, ...labels.salesSummary], salesRowsForDays(weekStart, endWeek).map((row) => [...row, ...overallSales(new Date(`${row[0]}T00:00:00`), new Date(new Date(`${row[0]}T00:00:00`).getTime() + 86400000))]));
  addSheet(labels.sheets[8], [...labels.daily, ...labels.salesSummary], salesRowsForDays(monthStart, endMonth).map((row) => [...row, ...overallSales(new Date(`${row[0]}T00:00:00`), new Date(new Date(`${row[0]}T00:00:00`).getTime() + 86400000))]));

  const attendance = new Map<string, { name: string; shifts: number; late: number; overtime: number }>();
  const shiftRows = shifts.map((shift) => {
    const staffId = String(shift.cashier_id ?? '');
    const cashier = text(value(shift, 'cashier_name') ?? staffById.get(staffId));
    const template = templateById.get(String(shift.template_id ?? ''));
    const templateName = template ? text(lang === 'ar' ? value(template, 'name_ar') : value(template, 'name_en')) : '—';
    const late = shift.punctuality_status === 'late' ? Math.max(0, number(shift, 'punctuality_diff_minutes') - number(template ?? {}, 'grace_minutes')) : 0;
    const overtime = shift.checkout_status === 'overtime' ? Math.max(0, number(shift, 'checkout_diff_minutes')) : 0;
    const acc = attendance.get(staffId) ?? { name: cashier, shifts: 0, late: 0, overtime: 0 };
    acc.shifts += 1; acc.late += late; acc.overtime += overtime; attendance.set(staffId, acc);
    const notes = text(value(shift, 'notes'));
    const forceClosed = notes === 'Force closed by owner' || notes.startsWith('[FORCE_CLOSED] ');
    return [cashier, templateName, text(value(shift, 'status')), dateText(shift.opened_at, lang), dateText(shift.closed_at, lang), number(shift, 'opening_cash_egp'), number(shift, 'expected_cash_egp'), number(shift, 'actual_closing_cash_egp'), number(shift, 'cash_variance_egp'), late, duration(late, lang), overtime, duration(overtime, lang), forceClosed ? labels.yes : labels.no, forceClosed ? notes.replace('[FORCE_CLOSED] ', '') : notes];
  });
  addSheet(labels.sheets[9], labels.shifts, shiftRows);
  addSheet(labels.sheets[10], labels.attendance, [...attendance.values()].map((row) => [row.name, row.shifts, row.late, duration(row.late, lang), row.overtime, duration(row.overtime, lang)]));
  addSheet(labels.sheets[11], labels.expenses, expenses.map((expense) => [text(value(expense, 'expense_date')), text(expense.category_group === 'operational' ? labels.operational : labels.petty), text(value(expense, 'sub_category')), text(value(expense, 'title')), number(expense, 'amount'), text(value(expense, 'notes')), staffById.get(String(expense.created_by ?? '')) ?? text(value(expense, 'created_by')), dateText(expense.created_at, lang)]));
  const heldRows = heldOrders.map((held) => {
    const rawItems = Array.isArray(held.items) ? held.items as Row[] : [];
    const summary = rawItems.map((item) => `${text(item.productName ?? item.product_name)} (${text(item.sku)}; ${text(item.color)} / ${text(item.size)}) × ${number(item, 'qty')}`).join('، ');
    return [text(value(held, 'customer_name')), text(value(held, 'customer_phone')), summary || '—', number(held, 'subtotal'), text(value(held, 'discount_input')), text(value(held, 'created_by_name')), dateText(held.created_at, lang), text(value(held, 'note')), text(value(held, 'shift_id'))];
  });
  addSheet(labels.sheets[12], labels.held, heldRows);
  addSheet(labels.sheets[13], labels.returns, returns.map((refund) => [orderNumberById.get(String(refund.order_id ?? '')) ?? (refund.order_id ? text(refund.order_id) : (lang === 'ar' ? 'مرتجع مباشر' : 'Walk-in return')), text(value(refund, 'product_name_snapshot')), text(value(refund, 'variant_label_snapshot')), number(refund, 'quantity'), number(refund, 'refund_amount'), text(value(refund, 'refund_method')), text(value(refund, 'reason')), text(value(refund, 'shift_id')), text(value(refund, 'processed_by_name') ?? staffById.get(String(refund.processed_by ?? ''))), dateText(refund.created_at, lang)]));
  addSheet(labels.sheets[14], labels.stockLogs, stockLogs.map((log) => {
    const variant = variants.find((item) => String(item.id) === String(log.variant_id ?? ''));
    const product = variant ? productById.get(String(variant.product_id)) : null;
    return [text(value(product ?? {}, 'name')), text(value(variant ?? {}, 'sku')), orderNumberById.get(String(log.order_id ?? '')) ?? text(value(log, 'order_id')), number(log, 'quantity_delta'), text(value(log, 'reason')), text(value(log, 'note')), staffById.get(String(log.created_by ?? '')) ?? text(value(log, 'created_by')), dateText(log.created_at, lang)];
  }));
  addSheet(labels.sheets[15], labels.zones, zones.map((zone) => [text(value(zone, 'name')), number(zone, 'fee_egp'), number(zone, 'cod_fee_egp'), value(zone, 'is_active') ? labels.yes : labels.no]));
  addSheet(labels.sheets[16], labels.staff, staffAccounts.map((staff) => [text(value(staff, 'display_name') ?? value(staff, 'email')), text(value(staff, 'email')), text(value(staff, 'role'))]));
  addSheet(labels.sheets[17], labels.templates, templates.map((template) => [text(lang === 'ar' ? value(template, 'name_ar') : value(template, 'name_en')), text(value(template, 'start_time')), text(value(template, 'end_time')), number(template, 'grace_minutes'), value(template, 'is_active') ? labels.yes : labels.no]));
  const sectionNames: Record<string, string> = lang === 'ar' ? {
    products: 'المنتجات', product_variants: 'الأصناف والمخزون', orders: 'الطلبات', order_items: 'تفاصيل الطلبات', product_returns: 'المرتجعات', stock_logs: 'حركة المخزون', shipping_zones: 'مناطق الشحن', shifts: 'الشيفتات', shift_templates: 'قوالب الشيفتات', expenses: 'المصاريف والنثريات', held_orders: 'الفواتير المعلقة', staff_accounts: 'حسابات الموظفين', 'get_owner_variant_costs RPC': 'تكلفة الأصناف',
  } : {
    products: 'Products', product_variants: 'Product variants', orders: 'Orders', order_items: 'Order items', product_returns: 'Returns', stock_logs: 'Stock movements', shipping_zones: 'Shipping zones', shifts: 'Shifts', shift_templates: 'Shift templates', expenses: 'Expenses', held_orders: 'Held invoices', staff_accounts: 'Staff accounts', 'get_owner_variant_costs RPC': 'Variant cost prices',
  };
  addSheet(labels.sheets[18], labels.notes, warnings.map((warning) => [sectionNames[warning.section] ?? warning.section, warning.message]));
  XLSX.writeFile(wb, `different-store-full-audit-${dayKey(now)}.xlsx`, { compression: true });
  return warnings.length;
}

function duration(minutes: number, lang: Lang): string {
  if (lang === 'en') return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  const hours = Math.floor(minutes / 60); const mins = minutes % 60;
  const hourLabel = hours === 1 ? 'ساعة' : hours === 2 ? 'ساعتان' : hours > 2 ? `${hours} ساعات` : '';
  const minuteLabel = mins ? `${mins} دقيقة` : '';
  return [hourLabel, minuteLabel].filter(Boolean).join(' و ') || '0 دقيقة';
}
