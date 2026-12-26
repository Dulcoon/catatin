import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serveStatic } from '@hono/node-server/serve-static';
import fs from 'fs';
import path from 'path';
import {
  getWeeklyComparison,
  getCategoryBreakdown,
  getDailyComparison,
  getRecentTransactions,
  getTotalTransactionsCount,
  getFilteredTransactions,
  getFilteredTransactionsCount,
  getWeekDateRange,
  getSalaryCycleSummary,
  getMonthlyBudgetConfig,
  getFinanceWidgetData,
  insertTransactions,
  deleteTransaction,
  getSetting,
  setSetting
} from '../db/database.js';
import {
  verifyTelegramWebAppData,
  createTelegramSessionToken,
  verifyTelegramSessionToken,
  verifySecretKey
} from './auth.js';
import { runWeeklyRecapJob } from '../services/cron.js';
import { config } from '../config.js';
import { parseReceiptImage } from '../services/ai.js';
import { sendReceiptNotificationToAdmin } from '../bot/bot.js';

export const app = new Hono();

// Enable CORS
app.use('*', cors());

// Strict Auth Middleware: Wajib memiliki identitas Telegram yang valid dan cocok dengan pemilik
const requireAuth = async (c: any, next: any) => {
  // 1. Cek header initData Telegram WebApp
  const tgInitData = c.req.header('x-telegram-init-data');
  if (tgInitData) {
    const { isValid } = verifyTelegramWebAppData(tgInitData);
    if (isValid) {
      return await next();
    }
  }

  // 2. Cek Bearer Session Token yang dihasilkan dari login Telegram sebelumnya
  const authHeader = c.req.header('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    if (verifyTelegramSessionToken(token)) {
      return await next();
    }
  }

  return c.json({ error: 'Akses Ditolak. Dashboard ini hanya dapat diakses secara privat melalui Bot Telegram pemilik.' }, 403);
};

// -------------------------------------------------------------
// Endpoint Publik / Otentikasi Telegram Saja
// -------------------------------------------------------------

// Verifikasi Telegram WebApp secara Kriptografis
app.post('/api/auth/telegram', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { initData } = body;

  const result = verifyTelegramWebAppData(initData);
  if (!result.isValid || !result.userId) {
    return c.json({ success: false, error: result.error || 'Verifikasi Telegram gagal.' }, 403);
  }

  const token = createTelegramSessionToken(result.userId);
  return c.json({ success: true, token, userId: result.userId, username: result.username });
});

// Cek status sesi
app.get('/api/auth/me', requireAuth, (c) => {
  return c.json({ authenticated: true });
});

// -------------------------------------------------------------
// Endpoint Read-Only iOS Scriptable Widget
// -------------------------------------------------------------
app.get('/api/finance/widget', (c) => {
  const apiKey = c.req.header('x-api-key');
  const authHeader = c.req.header('authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader?.trim();
  const candidateKey = apiKey?.trim() || bearerToken;

  const tgInitData = c.req.header('x-telegram-init-data');
  const isWidgetKeyValid = verifySecretKey(candidateKey, config.widgetApiKey);
  const isSessionValid = !!(bearerToken && verifyTelegramSessionToken(bearerToken));
  const isInitDataValid = !!(tgInitData && verifyTelegramWebAppData(tgInitData).isValid);

  if (!isWidgetKeyValid && !isSessionValid && !isInitDataValid) {
    return c.json({
      success: false,
      error: 'Unauthorized. Provide a valid read-only API key via Authorization: Bearer <WIDGET_API_KEY>.'
    }, 401);
  }

  const periodParam = c.req.query('period');
  const mode: 'month' | 'week' = periodParam === 'week' ? 'week' : 'month';
  const financeData = getFinanceWidgetData(mode);

  return c.json({
    success: true,
    data: financeData
  });
});

// -------------------------------------------------------------
// Endpoint Analitik Keuangan (Protected)
// -------------------------------------------------------------

// Statistik Mingguan Lengkap
app.get('/api/analytics/weekly', requireAuth, (c) => {
  const dateParam = c.req.query('date');
  const refDate = dateParam ? new Date(dateParam) : new Date();

  const comparison = getWeeklyComparison(refDate);
  const categories = getCategoryBreakdown(comparison.currentWeekStart, comparison.currentWeekEnd);
  const daily = getDailyComparison(comparison.currentWeekStart, comparison.lastWeekStart);

  return c.json({
    comparison,
    categories,
    daily: daily.days
  });
});

// Analitik Bulanan / Siklus Gajian (Cut-off tanggal 25)
app.get('/api/analytics/monthly', requireAuth, (c) => {
  const dateParam = c.req.query('date');
  const refDate = dateParam ? new Date(dateParam) : new Date();
  const salaryCycle = getSalaryCycleSummary(refDate);

  return c.json({
    salaryCycle
  });
});

// Daftar Transaksi dengan Filter & Pagination
app.get('/api/transactions', requireAuth, (c) => {
  const page = Math.max(1, parseInt(c.req.query('page') || '1', 10));
  const limit = Math.max(1, Math.min(100, parseInt(c.req.query('limit') || '10', 10)));
  const offset = (page - 1) * limit;
  const filter = (c.req.query('filter') || 'all') as 'all' | 'week' | 'month';
  const category = c.req.query('category') || undefined;

  let startDate: string | undefined = undefined;
  let endDate: string | undefined = undefined;
  let filterLabel = 'Semua Transaksi';

  if (filter === 'week') {
    const week = getWeekDateRange();
    startDate = week.start;
    endDate = week.end;
    filterLabel = `Minggu Ini (${week.start} s/d ${week.end})`;
  } else if (filter === 'month') {
    const cycle = getSalaryCycleSummary();
    startDate = cycle.startDate;
    endDate = cycle.endDate;
    filterLabel = `Bulan Ini (${cycle.label})`;
  } else if (c.req.query('startDate') && c.req.query('endDate')) {
    startDate = c.req.query('startDate');
    endDate = c.req.query('endDate');
    filterLabel = `${startDate} s/d ${endDate}`;
  }

  const transactions = getFilteredTransactions({ limit, offset, startDate, endDate, category });
  const { count: total, totalAmount } = getFilteredTransactionsCount({ startDate, endDate, category });
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return c.json({
    transactions,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      filter,
      totalAmount,
      filterLabel,
      startDate,
      endDate
    }
  });
});

// Tambah Transaksi Manual via Web
app.post('/api/transactions', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { date, amount, category, description } = body;

  if (!date || !amount || !category || !description) {
    return c.json({ error: 'Field date, amount, category, dan description wajib diisi.' }, 400);
  }

  const inserted = insertTransactions([
    {
      date,
      amount: parseInt(amount, 10),
      category,
      description,
      raw_message: 'Input via Web Dashboard'
    }
  ]);

  return c.json({ success: true, transaction: inserted[0] });
});

// Scan & Catat Transaksi dari Foto Bukti Pembayaran (Khusus Apple Shortcuts iOS & Multimodal Vision)
app.post('/api/transactions/scan-receipt', async (c) => {
  // Verifikasi Kunci Rahasia / Auth
  const apiKey = c.req.header('x-api-key');
  const authHeader = c.req.header('authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : authHeader;
  const candidateKey = apiKey || bearerToken;

  const isShortcutValid = candidateKey && candidateKey === config.shortcutApiKey;
  const isSessionValid = bearerToken && verifyTelegramSessionToken(bearerToken);

  if (!isShortcutValid && !isSessionValid) {
    return c.json({
      success: false,
      error: 'Akses Ditolak. Header X-API-Key atau Authorization tidak valid.'
    }, 401);
  }

  try {
    const contentType = c.req.header('content-type') || '';
    let imageBuffer: Buffer | null = null;
    let mimeType = 'image/jpeg';

    if (contentType.includes('multipart/form-data') || contentType.includes('application/x-www-form-urlencoded')) {
      const body = await c.req.parseBody();
      const fileOrBlob = body['image'] || body['file'] || body['photo'];

      if (fileOrBlob && typeof fileOrBlob === 'object' && 'arrayBuffer' in fileOrBlob) {
        const arrayBuf = await (fileOrBlob as any).arrayBuffer();
        imageBuffer = Buffer.from(arrayBuf);
        if ((fileOrBlob as any).type) {
          mimeType = (fileOrBlob as any).type;
        }
      } else if (typeof fileOrBlob === 'string') {
        const cleanBase64 = fileOrBlob.replace(/^data:image\/[a-z]+;base64,/, '');
        imageBuffer = Buffer.from(cleanBase64, 'base64');
      }
    } else if (contentType.includes('application/json')) {
      const json = await c.req.json().catch(() => ({}));
      const base64Str = json.image || json.photo || json.data;
      if (base64Str) {
        const cleanBase64 = base64Str.replace(/^data:image\/[a-z]+;base64,/, '');
        imageBuffer = Buffer.from(cleanBase64, 'base64');
        if (json.mimeType) mimeType = json.mimeType;
      }
    } else {
      // Jika dikirim raw binary stream
      const arrayBuf = await c.req.arrayBuffer();
      if (arrayBuf && arrayBuf.byteLength > 0) {
        imageBuffer = Buffer.from(arrayBuf);
        if (contentType.startsWith('image/')) {
          mimeType = contentType;
        }
      }
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return c.json({
        success: false,
        error: 'Tidak ada data gambar yang valid diterima. Sertakan field "image" di form.'
      }, 400);
    }

    // Analisis gambar menggunakan AI Vision
    const { items, engineUsed } = await parseReceiptImage(imageBuffer, mimeType, new Date());

    if (items.length === 0) {
      return c.json({
        success: false,
        message: 'Nominal transaksi atau struk pembayaran tidak terdeteksi dari foto.',
        error: 'Unrecognized receipt'
      }, 422);
    }

    // Simpan ke database SQLite
    const savedItems = insertTransactions(items);
    const comparison = getWeeklyComparison();
    const totalAmount = savedItems.reduce((acc, curr) => acc + curr.amount, 0);
    const primaryItem = savedItems[0];

    // Kirim notifikasi foto + tombol undo ke Telegram secara background (tidak memblokir respon iOS)
    sendReceiptNotificationToAdmin(imageBuffer, savedItems, comparison, engineUsed).catch(err => {
      console.warn('[Scan-Receipt] Gagal mengirim pesan notifikasi Telegram:', err);
    });

    const summaryMessage = `Rp ${totalAmount.toLocaleString('id-ID')} (${primaryItem.category}) berhasil dicatat!`;

    return c.json({
      success: true,
      message: summaryMessage,
      data: {
        totalAmount,
        category: primaryItem.category,
        description: primaryItem.description,
        date: primaryItem.date,
        items: savedItems,
        engineUsed,
        remainingBudget: comparison.remainingBudget
      }
    });
  } catch (err: any) {
    console.error('[Scan-Receipt Error] Gagal memproses receipt:', err);
    return c.json({
      success: false,
      error: `Gagal memproses struk: ${err.message}`
    }, 500);
  }
});


// Hapus Transaksi
app.delete('/api/transactions/:id', requireAuth, (c) => {
  const id = parseInt(c.req.param('id'), 10);
  const success = deleteTransaction(id);
  if (!success) {
    return c.json({ error: 'Transaksi tidak ditemukan.' }, 404);
  }
  return c.json({ success: true });
});

// Pengaturan
app.get('/api/settings', requireAuth, (c) => {
  const { monthlyBudget, isCustom, weeklyBudget } = getMonthlyBudgetConfig();
  return c.json({
    weeklyBudget,
    monthlyBudget,
    isMonthlyBudgetCustom: isCustom,
    rawMonthlyBudget: isCustom ? monthlyBudget : 0,
    warningThresholdPercent: parseInt(getSetting('warning_threshold_pct', '80'), 10),
    paydayDate: parseInt(getSetting('payday_date', '25'), 10)
  });
});

app.post('/api/settings', requireAuth, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.weeklyBudget !== undefined) {
    const val = parseInt(body.weeklyBudget, 10);
    if (!Number.isFinite(val) || val < 1000) {
      return c.json({ error: 'Target budget mingguan minimal Rp 1.000.' }, 400);
    }
    setSetting('weekly_budget', val.toString());
  }
  if (body.monthlyBudget !== undefined) {
    const val = parseInt(body.monthlyBudget, 10);
    if (!Number.isFinite(val) || val < 0) {
      return c.json({ error: 'Target budget bulanan tidak valid.' }, 400);
    }
    setSetting('monthly_budget', val.toString());
  }
  if (body.warningThresholdPercent !== undefined) {
    const val = parseInt(body.warningThresholdPercent, 10);
    if (!Number.isFinite(val) || val < 10 || val > 100) {
      return c.json({ error: 'Batas persentase peringatan harus antara 10 - 100.' }, 400);
    }
    setSetting('warning_threshold_pct', val.toString());
  }
  if (body.paydayDate !== undefined) {
    const val = parseInt(body.paydayDate, 10);
    if (!Number.isFinite(val) || val < 1 || val > 31) {
      return c.json({ error: 'Tanggal gajian harus antara 1 - 31.' }, 400);
    }
    setSetting('payday_date', val.toString());
  }
  return c.json({ success: true });
});

// Trigger Manual Rekap Mingguan ke Telegram (untuk testing & verifikasi)
app.post('/api/cron/trigger-recap', requireAuth, async (c) => {
  const sent = await runWeeklyRecapJob();
  return c.json({ success: sent });
});

// -------------------------------------------------------------
// Static Asset Serving (Frontend Web Dashboard)
// -------------------------------------------------------------
const distWebPath = path.resolve(process.cwd(), 'dist-web');

if (fs.existsSync(distWebPath)) {
  app.use('/*', serveStatic({ root: './dist-web' }));
  // Fallback untuk SPA router
  app.get('*', (c) => {
    const indexPath = path.join(distWebPath, 'index.html');
    if (fs.existsSync(indexPath)) {
      return c.html(fs.readFileSync(indexPath, 'utf-8'));
    }
    return c.text('Frontend belum dibuild. Jalankan npm run build:web terlebih dahulu.');
  });
} else {
  app.get('/', (c) => {
    return c.html(`
      <!DOCTYPE html>
      <html lang="id">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Catatin Server Aktif</title>
        <style>
          body { font-family: system-ui, sans-serif; background: #0B0F19; color: #F1F5F9; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 20px; text-align: center; }
          .card { background: #151E2E; border: 1px solid rgba(255,255,255,0.08); padding: 32px; border-radius: 12px; max-width: 440px; }
          h1 { font-size: 20px; color: #0D9488; margin-top: 0; }
          p { color: #94A3B8; font-size: 14px; line-height: 1.6; }
          code { background: #0B0F19; padding: 4px 8px; border-radius: 6px; font-size: 13px; color: #38BDF8; }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>Catatin Server Berjalan</h1>
          <p>API & Bot Telegram aktif pada port <code>${process.env.PORT || 7878}</code>.</p>
          <p>Frontend web dashboard sedang disiapkan atau jalankan <code>npm run build:web</code>.</p>
        </div>
      </body>
      </html>
    `);
  });
}
