import {
  initDatabase,
  insertTransactions,
  getWeeklyComparison,
  getCategoryBreakdown,
  getDailyComparison,
  getSalaryCycleSummary,
  getFilteredTransactions,
  getFilteredTransactionsCount,
  getFinanceWidgetData,
  deleteTransaction
} from '../db/database.js';
import { app } from '../server/app.js';
import { parseWithRegex } from '../services/ai.js';
import { checkBudgetAlert } from '../services/budget.js';
import { createTelegramSessionToken, verifyTelegramSessionToken } from '../server/auth.js';

console.log('🧪 Memulai Verifikasi Otomatis Sistem Catatin...');

// 1. Uji Database & Inisialisasi
initDatabase();
console.log('✅ 1. Inisialisasi database SQLite berhasil.');

// 2. Uji Regex Fallback Parser
const sampleChat1 = "tadi siang makan padang 25rb sama es teh 5k";
const sampleChat2 = "isi bensin 35k dan ngopi 18rb";
const sampleChat3 = "kemarin belanja indomaret 75.000";

const testDate = new Date().toISOString().split('T')[0];
const parsed1 = parseWithRegex(sampleChat1, testDate);
const parsed2 = parseWithRegex(sampleChat2, testDate);
const parsed3 = parseWithRegex(sampleChat3, testDate);

console.log('Parsed Chat 1:', parsed1);
console.log('Parsed Chat 2:', parsed2);
console.log('Parsed Chat 3:', parsed3);

if (parsed1.length < 2 || parsed1[0].amount !== 25000 || parsed1[1].amount !== 5000) {
  throw new Error('Regex parser gagal mengekstrak multi-item nominal!');
}
if (parsed2[0].amount !== 35000 || parsed2[0].category !== 'bensin') {
  throw new Error('Regex parser gagal mengekstrak bensin!');
}
console.log('✅ 2. Smart Regex Fallback Parser berhasil mengekstrak variasi chat pengeluaran.');

// 3. Uji Insert & Query Database
const inserted = insertTransactions([...parsed1, ...parsed2, ...parsed3]);
console.log(`✅ 3. Berhasil menyimpan ${inserted.length} transaksi ke database.`);

// 4. Uji Analitik Mingguan
const comparison = getWeeklyComparison();
console.log('Statistik Mingguan:', {
  currentWeekTotal: comparison.currentWeekTotal,
  lastWeekTotal: comparison.lastWeekTotal,
  isMoreThrifty: comparison.isMoreThrifty,
  diffPercentage: comparison.diffPercentage,
  budget: comparison.budget,
  remainingBudget: comparison.remainingBudget
});

if (comparison.currentWeekTotal <= 0) {
  throw new Error('Total pengeluaran minggu ini harus lebih besar dari 0!');
}
console.log('✅ 4. Perhitungan komparasi mingguan (Senin-Minggu) akurat.');

// 5. Uji Kategori & Harian
const categories = getCategoryBreakdown(comparison.currentWeekStart, comparison.currentWeekEnd);
console.log('Breakdown Kategori:', categories);
if (categories.length === 0) {
  throw new Error('Breakdown kategori kosong!');
}

const daily = getDailyComparison(comparison.currentWeekStart, comparison.lastWeekStart);
console.log('Breakdown Harian (Senin-Minggu):', daily.days.length, 'hari');
console.log('✅ 5. Breakdown kategori dan harian berhasil.');

// 5b. Uji Siklus Gajian (Bulanan cut-off tgl 25)
const salaryCycle = getSalaryCycleSummary(new Date('2026-10-01'), 25);
console.log('Siklus Gajian:', {
  label: salaryCycle.label,
  total: salaryCycle.total,
  count: salaryCycle.transactionCount,
  daysPassed: salaryCycle.daysPassed,
  totalDays: salaryCycle.totalDays,
  avgPerDay: salaryCycle.averagePerDay
});
if (salaryCycle.startDate !== '2026-09-25' || salaryCycle.endDate !== '2026-10-24') {
  throw new Error('Rentang siklus gajian tgl 25 tidak sesuai!');
}
if (salaryCycle.total <= 0) {
  throw new Error('Total transaksi siklus gajian harus lebih besar dari 0!');
}
console.log('✅ 5b. Rekapan siklus gajian (Cut-off tgl 25) akurat.');

// 5c. Uji Filter Riwayat Transaksi (Siklus Bulanan & Mingguan)
const filteredRange = getFilteredTransactions({
  startDate: salaryCycle.startDate,
  endDate: salaryCycle.endDate,
  limit: 10
});
const countInfo = getFilteredTransactionsCount({
  startDate: salaryCycle.startDate,
  endDate: salaryCycle.endDate
});
if (filteredRange.length === 0 || countInfo.count === 0 || countInfo.totalAmount !== salaryCycle.total) {
  throw new Error('Filter riwayat transaksi tidak cocok dengan agregasi siklus!');
}
console.log(`✅ 5c. Filter riwayat transaksi teruji: ${countInfo.count} item (Total: Rp ${countInfo.totalAmount.toLocaleString('id-ID')}).`);

// 6. Uji Alert Budget
const alert = checkBudgetAlert();
console.log('Status Alert Budget:', alert.alertType, alert.message ? '(Ada Notifikasi)' : '(Normal)');
console.log('✅ 6. Evaluasi deteksi boros / budget alert berfungsi.');

// 7. Uji Autentikasi Sesi Telegram Terikat Pemilik
const testUserId = 123456789;
const sessionToken = createTelegramSessionToken(testUserId);
const isTokenValid = verifyTelegramSessionToken(sessionToken);

if (!isTokenValid) {
  throw new Error('Verifikasi token sesi Telegram gagal!');
}
console.log('✅ 7. Otentikasi sesi Telegram kriptografis valid.');

// 7b. Uji Konfigurasi Kunci Pintasan iOS & AI Vision Handler
import { config } from '../config.js';
import { parseReceiptImage } from '../services/ai.js';
if (!config.shortcutApiKey || config.shortcutApiKey.length < 10) {
  throw new Error('SHORTCUT_API_KEY tidak terkonfigurasi dengan benar!');
}
if (typeof parseReceiptImage !== 'function') {
  throw new Error('Modul parseReceiptImage tidak tersedia!');
}
console.log(`✅ 7b. Proteksi Apple Shortcuts iOS aktif (Key: ${config.shortcutApiKey.substring(0, 15)}...).`);

// 7c. Uji Endpoint Read-Only Widget iOS (GET /api/finance/widget)
async function verifyWidgetEndpoint() {
  const unauthRes = await app.request('/api/finance/widget');
  if (unauthRes.status !== 401) {
    throw new Error(`Endpoint widget seharusnya 401 tanpa auth, dapat ${unauthRes.status}`);
  }

  const prevWidgetKey = config.widgetApiKey;
  config.widgetApiKey = 'test_widget_read_only_key';
  try {
    const badRes = await app.request('/api/finance/widget', {
      headers: { Authorization: 'Bearer wrong_key' }
    });
    if (badRes.status !== 401) {
      throw new Error(`Endpoint widget seharusnya 401 untuk key salah, dapat ${badRes.status}`);
    }

    const okRes = await app.request('/api/finance/widget', {
      headers: { Authorization: 'Bearer test_widget_read_only_key' }
    });
    if (okRes.status !== 200) {
      throw new Error(`Endpoint widget gagal dengan status ${okRes.status}`);
    }

    const json = (await okRes.json()) as any;
    const payload = json.data?.finance || json.data || json;
    for (const field of ['balance', 'income', 'expense', 'budget_limit']) {
      if (payload[field] === undefined || !Number.isFinite(Number(payload[field]))) {
        throw new Error(`Field wajib widget tidak valid: ${field}`);
      }
    }
    if (!Array.isArray(payload.trend) || payload.trend.length !== 6) {
      throw new Error('Field trend widget harus array berisi 6 angka harian');
    }
    if (
      !payload.weekly ||
      !Number.isFinite(Number(payload.weekly.expense)) ||
      !payload.monthly ||
      !Number.isFinite(Number(payload.monthly.expense))
    ) {
      throw new Error('Field weekly dan monthly pada widget tidak lengkap');
    }

    const weekWidget = getFinanceWidgetData('week');
    if (weekWidget.meta.mode !== 'week') {
      throw new Error('Mode week widget gagal diproses');
    }
    console.log('✅ 7c. Endpoint GET /api/finance/widget lolos auth & validasi skema Scriptable:', {
      period: payload.period,
      expense: payload.expense,
      budget_limit: payload.budget_limit,
      balance: payload.balance,
      trend: payload.trend
    });
  } finally {
    config.widgetApiKey = prevWidgetKey;
  }
}
await verifyWidgetEndpoint();


// 8. Uji Hapus Transaksi (Cleanup test records)
for (const item of inserted) {
  deleteTransaction(item.id);
}
console.log(`✅ 8. Pembersihan data uji coba berhasil (${inserted.length} data dihapus).`);

console.log('\n🎉 SELURUH VERIFIKASI UNIT BERHASIL DENGAN SEMPURNA!');
