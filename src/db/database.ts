import Database from 'better-sqlite3';
import { config } from '../config.js';

export interface Transaction {
  id: number;
  date: string; // YYYY-MM-DD
  amount: number;
  category: string;
  description: string;
  raw_message?: string;
  created_at: string;
}

export interface NewTransaction {
  date: string;
  amount: number;
  category: string;
  description: string;
  raw_message?: string;
}

export interface CategorySummary {
  category: string;
  total: number;
  count: number;
  percentage: number;
}

export interface DailySummary {
  date: string;
  dayName: string; // Senin, Selasa, dst
  total: number;
}

export interface WeeklyComparison {
  currentWeekTotal: number;
  lastWeekTotal: number;
  diffAmount: number;
  diffPercentage: number;
  isMoreThrifty: boolean;
  budget: number;
  remainingBudget: number;
  budgetPercentage: number;
  currentWeekStart: string;
  currentWeekEnd: string;
  lastWeekStart: string;
  lastWeekEnd: string;
}

export interface SalaryCycleSummary {
  payday: number;
  startDate: string;
  endDate: string;
  label: string;
  total: number;
  transactionCount: number;
  lastCycleTotal: number;
  diffAmount: number;
  diffPercentage: number;
  isMoreThrifty: boolean;
  daysPassed: number;
  totalDays: number;
  averagePerDay: number;
  topCategories: CategorySummary[];
}

// Inisialisasi Database dengan WAL mode
export const db = new Database(config.databasePath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// Inisialisasi Skema
export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      amount INTEGER NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      raw_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(date);
    CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(category);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Default settings jika belum ada
  const setIfMissing = (key: string, value: string) => {
    const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!existing) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value);
    }
  };

  setIfMissing('weekly_budget', config.weeklyBudget.toString());
  setIfMissing('monthly_budget', (config.monthlyBudget > 0 ? config.monthlyBudget : 0).toString());
  setIfMissing('warning_threshold_pct', config.warningThresholdPercent.toString());
  setIfMissing('payday_date', '25');
}

// Helper Tanggal: Dapatkan rentang Senin - Minggu
export function getWeekDateRange(date = new Date()): { start: string; end: string } {
  const d = new Date(date);
  const day = d.getDay(); // 0 is Sunday, 1 is Monday
  // Normalisasi agar Senin = 0, Minggu = 6
  const diffToMonday = (day === 0 ? -6 : 1) - day;
  
  const monday = new Date(d);
  monday.setDate(d.getDate() + diffToMonday);
  
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  const format = (dt: Date) => dt.toISOString().split('T')[0];
  return {
    start: format(monday),
    end: format(sunday)
  };
}

export function getLastWeekDateRange(date = new Date()): { start: string; end: string } {
  const thisWeek = getWeekDateRange(date);
  const lastMonday = new Date(thisWeek.start);
  lastMonday.setDate(lastMonday.getDate() - 7);
  return getWeekDateRange(lastMonday);
}

// Helper Tanggal: Dapatkan rentang siklus gajian bulanan (Cut-off tgl N, default 25)
export function getSalaryCycleDateRange(refDate = new Date(), payday = 25): {
  start: string;
  end: string;
  label: string;
  startDateObj: Date;
  endDateObj: Date;
} {
  const d = new Date(refDate);
  const year = d.getFullYear();
  const month = d.getMonth();
  const date = d.getDate();

  let startYear = year, startMonth = month;
  let endYear = year, endMonth = month;

  // Jika hari ini sudah mencapai / melewati tgl gajian (misal >= 25), siklus baru dimulai (tgl 25 bulan ini s/d tgl 24 bulan depan)
  // Jika belum, siklus masih berjalan dari tgl 25 bulan lalu s/d tgl 24 bulan ini
  if (date >= payday) {
    startMonth = month;
    endMonth = month + 1;
  } else {
    startMonth = month - 1;
    endMonth = month;
  }

  const startDate = new Date(startYear, startMonth, payday);
  const endDate = new Date(endYear, endMonth, payday - 1);

  const formatYMD = (dt: Date) => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const day = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const idMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const label = `${startDate.getDate()} ${idMonths[startDate.getMonth()]} – ${endDate.getDate()} ${idMonths[endDate.getMonth()]}`;

  return {
    start: formatYMD(startDate),
    end: formatYMD(endDate),
    label,
    startDateObj: startDate,
    endDateObj: endDate
  };
}

export function getLastSalaryCycleDateRange(refDate = new Date(), payday = 25): {
  start: string;
  end: string;
  label: string;
  startDateObj: Date;
  endDateObj: Date;
} {
  const current = getSalaryCycleDateRange(refDate, payday);
  const prevRef = new Date(current.startDateObj);
  prevRef.setDate(prevRef.getDate() - 1); // 1 hari sebelum awal siklus saat ini
  return getSalaryCycleDateRange(prevRef, payday);
}

// CRUD Transaksi
export function insertTransactions(items: NewTransaction[]): Transaction[] {
  const insertStmt = db.prepare(`
    INSERT INTO transactions (date, amount, category, description, raw_message)
    VALUES (?, ?, ?, ?, ?)
  `);

  const inserted: Transaction[] = [];
  const insertMany = db.transaction((records: NewTransaction[]) => {
    for (const record of records) {
      const result = insertStmt.run(
        record.date,
        record.amount,
        record.category.toLowerCase().trim(),
        record.description.trim(),
        record.raw_message || ''
      );
      const row = db.prepare('SELECT * FROM transactions WHERE id = ?').get(result.lastInsertRowid) as Transaction;
      inserted.push(row);
    }
  });

  insertMany(items);
  return inserted;
}

export function deleteTransaction(id: number): boolean {
  const info = db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
  return info.changes > 0;
}

export interface TransactionFilterOptions {
  limit?: number;
  offset?: number;
  startDate?: string;
  endDate?: string;
  category?: string;
}

export function getFilteredTransactions(options: TransactionFilterOptions = {}): Transaction[] {
  const { limit = 10, offset = 0, startDate, endDate, category } = options;
  const conditions: string[] = [];
  const params: any[] = [];

  if (startDate) {
    conditions.push('date >= ?');
    params.push(startDate);
  }
  if (endDate) {
    conditions.push('date <= ?');
    params.push(endDate);
  }
  if (category && category !== 'all') {
    conditions.push('category = ?');
    params.push(category.toLowerCase().trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT * FROM transactions ${whereClause} ORDER BY date DESC, id DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return db.prepare(sql).all(...params) as Transaction[];
}

export function getFilteredTransactionsCount(options: Omit<TransactionFilterOptions, 'limit' | 'offset'> = {}): {
  count: number;
  totalAmount: number;
} {
  const { startDate, endDate, category } = options;
  const conditions: string[] = [];
  const params: any[] = [];

  if (startDate) {
    conditions.push('date >= ?');
    params.push(startDate);
  }
  if (endDate) {
    conditions.push('date <= ?');
    params.push(endDate);
  }
  if (category && category !== 'all') {
    conditions.push('category = ?');
    params.push(category.toLowerCase().trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT COUNT(*) as count, COALESCE(SUM(amount), 0) as total_amount FROM transactions ${whereClause}`;

  const row = db.prepare(sql).get(...params) as { count: number; total_amount: number };
  return {
    count: row ? row.count : 0,
    totalAmount: row ? row.total_amount : 0
  };
}

export function getRecentTransactions(limit = 20, offset = 0): Transaction[] {
  return getFilteredTransactions({ limit, offset });
}

export function getTotalTransactionsCount(): number {
  return getFilteredTransactionsCount().count;
}

export function getTransactionsBetween(startDate: string, endDate: string): Transaction[] {
  return db.prepare('SELECT * FROM transactions WHERE date >= ? AND date <= ? ORDER BY date DESC, id DESC').all(startDate, endDate) as Transaction[];
}

// Statistik Mingguan & Komparasi
export function getWeeklyComparison(refDate = new Date()): WeeklyComparison {
  const currentRange = getWeekDateRange(refDate);
  const lastRange = getLastWeekDateRange(refDate);

  const sumStmt = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) as total 
    FROM transactions 
    WHERE date >= ? AND date <= ?
  `);

  const currentTotal = (sumStmt.get(currentRange.start, currentRange.end) as { total: number }).total;
  const lastTotal = (sumStmt.get(lastRange.start, lastRange.end) as { total: number }).total;

  const budgetStr = getSetting('weekly_budget', config.weeklyBudget.toString());
  const budget = parseInt(budgetStr, 10);

  const diffAmount = Math.abs(currentTotal - lastTotal);
  let diffPercentage = 0;
  if (lastTotal > 0) {
    diffPercentage = Math.round((diffAmount / lastTotal) * 100);
  } else if (currentTotal > 0) {
    diffPercentage = 100;
  }

  const isMoreThrifty = currentTotal <= lastTotal;
  const remainingBudget = budget - currentTotal;
  const budgetPercentage = budget > 0 ? Math.round((currentTotal / budget) * 100) : 0;

  return {
    currentWeekTotal: currentTotal,
    lastWeekTotal: lastTotal,
    diffAmount,
    diffPercentage,
    isMoreThrifty,
    budget,
    remainingBudget,
    budgetPercentage,
    currentWeekStart: currentRange.start,
    currentWeekEnd: currentRange.end,
    lastWeekStart: lastRange.start,
    lastWeekEnd: lastRange.end
  };
}

export function getCategoryBreakdown(startDate: string, endDate: string): CategorySummary[] {
  const totalRow = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) as grand_total 
    FROM transactions 
    WHERE date >= ? AND date <= ?
  `).get(startDate, endDate) as { grand_total: number };

  const grandTotal = totalRow.grand_total;

  const rows = db.prepare(`
    SELECT category, SUM(amount) as total, COUNT(*) as count
    FROM transactions
    WHERE date >= ? AND date <= ?
    GROUP BY category
    ORDER BY total DESC
  `).all(startDate, endDate) as { category: string; total: number; count: number }[];

  return rows.map(r => ({
    category: r.category,
    total: r.total,
    count: r.count,
    percentage: grandTotal > 0 ? Math.round((r.total / grandTotal) * 100) : 0
  }));
}

// Rekapan Pengeluaran Siklus Gajian Bulanan
export function getSalaryCycleSummary(refDate = new Date(), customPayday?: number): SalaryCycleSummary {
  const paydaySetting = getSetting('payday_date', '25');
  const payday = customPayday || parseInt(paydaySetting, 10) || 25;

  const currentRange = getSalaryCycleDateRange(refDate, payday);
  const lastRange = getLastSalaryCycleDateRange(refDate, payday);

  // Total pengeluaran siklus ini
  const sumStmt = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) as total, COUNT(*) as count 
    FROM transactions 
    WHERE date >= ? AND date <= ?
  `);

  const currentRes = sumStmt.get(currentRange.start, currentRange.end) as { total: number; count: number };
  const lastRes = sumStmt.get(lastRange.start, lastRange.end) as { total: number; count: number };

  const currentTotal = currentRes.total;
  const count = currentRes.count;
  const lastTotal = lastRes.total;

  const diffAmount = Math.abs(currentTotal - lastTotal);
  let diffPercentage = 0;
  if (lastTotal > 0) {
    diffPercentage = Math.round((diffAmount / lastTotal) * 100);
  } else if (currentTotal > 0) {
    diffPercentage = 100;
  }
  const isMoreThrifty = currentTotal <= lastTotal;

  // Hitung jumlah hari siklus dan hari yang sudah terlewati
  const now = new Date(refDate);
  const startMs = currentRange.startDateObj.getTime();
  const endMs = currentRange.endDateObj.getTime();
  const nowMs = now.getTime();

  const totalDays = Math.max(1, Math.round((endMs - startMs) / (1000 * 60 * 60 * 24)) + 1);
  let daysPassed = 1;
  if (nowMs < startMs) {
    daysPassed = 1;
  } else if (nowMs > endMs) {
    daysPassed = totalDays;
  } else {
    daysPassed = Math.max(1, Math.round((nowMs - startMs) / (1000 * 60 * 60 * 24)) + 1);
  }

  const averagePerDay = Math.round(currentTotal / Math.max(1, daysPassed));
  const topCategories = getCategoryBreakdown(currentRange.start, currentRange.end);

  return {
    payday,
    startDate: currentRange.start,
    endDate: currentRange.end,
    label: currentRange.label,
    total: currentTotal,
    transactionCount: count,
    lastCycleTotal: lastTotal,
    diffAmount,
    diffPercentage,
    isMoreThrifty,
    daysPassed,
    totalDays,
    averagePerDay,
    topCategories
  };
}

export function getDailyComparison(currentWeekStart: string, lastWeekStart: string): {
  days: {
    dayName: string;
    dateThisWeek: string;
    amountThisWeek: number;
    dateLastWeek: string;
    amountLastWeek: number;
  }[];
} {
  const dayNames = ['Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
  const dailyStmt = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE date = ?');

  const curStart = new Date(currentWeekStart);
  const prevStart = new Date(lastWeekStart);

  const days = [];
  for (let i = 0; i < 7; i++) {
    const dCur = new Date(curStart);
    dCur.setDate(curStart.getDate() + i);
    const curStr = dCur.toISOString().split('T')[0];

    const dPrev = new Date(prevStart);
    dPrev.setDate(prevStart.getDate() + i);
    const prevStr = dPrev.toISOString().split('T')[0];

    const curAmount = (dailyStmt.get(curStr) as { total: number }).total;
    const prevAmount = (dailyStmt.get(prevStr) as { total: number }).total;

    days.push({
      dayName: dayNames[i],
      dateThisWeek: curStr,
      amountThisWeek: curAmount,
      dateLastWeek: prevStr,
      amountLastWeek: prevAmount
    });
  }

  return { days };
}

// Settings KV
export function getSetting(key: string, defaultValue = ''): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : defaultValue;
}

export function setSetting(key: string, value: string): void {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

// Budget Bulanan Efektif: gunakan monthly_budget jika > 0, fallback ke 4x weekly_budget
export function getMonthlyBudgetConfig(): {
  monthlyBudget: number;
  isCustom: boolean;
  weeklyBudget: number;
} {
  const weeklyBudget = parseInt(getSetting('weekly_budget', config.weeklyBudget.toString()), 10) || config.weeklyBudget;
  const rawMonthly = parseInt(getSetting('monthly_budget', config.monthlyBudget.toString()), 10) || 0;
  if (rawMonthly > 0) {
    return { monthlyBudget: rawMonthly, isCustom: true, weeklyBudget };
  }
  return { monthlyBudget: weeklyBudget * 4, isCustom: false, weeklyBudget };
}

// Format tanggal kalender YYYY-MM-DD dalam zona waktu Asia/Jakarta (WIB)
export function getJakartaDateString(refDate = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(refDate);
}

// Tren pengeluaran harian N hari terakhir (default 6 hari untuk grafik widget)
export function getRecentDailyExpenseTrend(days = 6, refDate = new Date()): number[] {
  const todayStr = getJakartaDateString(refDate);
  const [y, m, d] = todayStr.split('-').map(Number);
  const stmt = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE date = ?');

  const trend: number[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(Date.UTC(y, m - 1, d - i));
    const dateStr = dt.toISOString().split('T')[0];
    const row = stmt.get(dateStr) as { total: number };
    trend.push(row.total);
  }
  return trend;
}

export interface FinanceWidgetData {
  currency: string;
  period: string;
  income: number;
  expense: number;
  balance: number;
  profit: number;
  budget_limit: number;
  trend: number[];
  updated_at: string;
  dashboard_url?: string;
  weekly: {
    expense: number;
    budget_limit: number;
    remaining: number;
    percentage: number;
    startDate: string;
    endDate: string;
    isMoreThrifty: boolean;
    diffPercentage: number;
  };
  monthly: {
    expense: number;
    budget_limit: number;
    remaining: number;
    percentage: number;
    label: string;
    startDate: string;
    endDate: string;
    transactionCount: number;
    averagePerDay: number;
  };
  meta: {
    mode: 'month' | 'week';
    startDate: string;
    endDate: string;
    transactionCount?: number;
    budgetPercentage: number;
    isMonthlyBudgetCustom: boolean;
  };
}

// Ringkasan data untuk iOS Scriptable Widget (GET /api/finance/widget)
export function getFinanceWidgetData(mode: 'month' | 'week' = 'month', refDate = new Date()): FinanceWidgetData {
  const jakartaDateStr = getJakartaDateString(refDate);
  const [y, m, d] = jakartaDateStr.split('-').map(Number);
  const localRefDate = new Date(y, m - 1, d, 12, 0, 0);

  const trend = getRecentDailyExpenseTrend(6, refDate);
  const { monthlyBudget, isCustom } = getMonthlyBudgetConfig();

  const weekly = getWeeklyComparison(localRefDate);
  const cycle = getSalaryCycleSummary(localRefDate);
  const monthlyRemaining = monthlyBudget - cycle.total;
  const monthlyPercentage = monthlyBudget > 0 ? Math.round((cycle.total / monthlyBudget) * 100) : 0;

  const isWeekMode = mode === 'week';
  const expense = isWeekMode ? weekly.currentWeekTotal : cycle.total;
  const budgetLimit = isWeekMode ? weekly.budget : monthlyBudget;
  const periodLabel = isWeekMode ? 'MINGGU INI' : cycle.label;
  const startDate = isWeekMode ? weekly.currentWeekStart : cycle.startDate;
  const endDate = isWeekMode ? weekly.currentWeekEnd : cycle.endDate;

  const income = 0;
  const balance = budgetLimit - expense;
  const profit = income - expense;
  const budgetPercentage = budgetLimit > 0 ? Math.round((expense / budgetLimit) * 100) : 0;

  return {
    currency: 'IDR',
    period: periodLabel,
    income,
    expense,
    balance,
    profit,
    budget_limit: budgetLimit,
    trend,
    updated_at: new Date().toISOString(),
    ...(config.publicUrl.startsWith('https://') ? { dashboard_url: config.publicUrl } : {}),
    weekly: {
      expense: weekly.currentWeekTotal,
      budget_limit: weekly.budget,
      remaining: weekly.remainingBudget,
      percentage: weekly.budgetPercentage,
      startDate: weekly.currentWeekStart,
      endDate: weekly.currentWeekEnd,
      isMoreThrifty: weekly.isMoreThrifty,
      diffPercentage: weekly.diffPercentage
    },
    monthly: {
      expense: cycle.total,
      budget_limit: monthlyBudget,
      remaining: monthlyRemaining,
      percentage: monthlyPercentage,
      label: cycle.label,
      startDate: cycle.startDate,
      endDate: cycle.endDate,
      transactionCount: cycle.transactionCount,
      averagePerDay: cycle.averagePerDay
    },
    meta: {
      mode,
      startDate,
      endDate,
      ...(!isWeekMode ? { transactionCount: cycle.transactionCount } : {}),
      budgetPercentage,
      isMonthlyBudgetCustom: isCustom
    }
  };
}
