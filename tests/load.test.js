process.env.DRY_RUN = 'true';
process.env.COOLDOWN_SHEET_LIMIT = '50';
process.env.COOLDOWN_DURATION_MS = '1000'; // Dipercepat jadi 1 detik khusus saat simulasi Load Test

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const DatabaseManager = require('../src/database/db');
const NLPService = require('../src/services/NLPService');
const PrinterRouter = require('../src/services/PrinterRouter');
const PrintExecutor = require('../src/services/PrintExecutor');
const QueueManager = require('../src/services/QueueManager');
const PrintRequest = require('../src/models/PrintRequest');

async function runLoadTest() {
  const testDbPath = path.join(process.cwd(), 'storage', 'load_test.sqlite');
  if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath);

  const dummyPdf = path.join(process.cwd(), 'storage', 'dummy_load.pdf');
  fs.mkdirSync(path.dirname(dummyPdf), { recursive: true });
  fs.writeFileSync(dummyPdf, '%PDF-1.4 dummy');

  const db = await new DatabaseManager(testDbPath).init();
  const nlp = new NLPService();
  const router = new PrinterRouter();
  const executor = new PrintExecutor();

  const executedOrder = [];
  const queue = new QueueManager({
    db,
    printerRouter: router,
    printExecutor: executor,
    onNotify: async (_jid, text) => {
      const m = String(text).match(/Sedang Mencetak.*?\(ID:\s*\*([A-Z0-9]+)\*\)/i);
      if (m) {
        const row = db.queryAll(
          'SELECT id, priority_score, urgency_level, activate_at, created_at FROM print_jobs WHERE id = ?',
          [m[1]]
        )[0];
        if (row) executedOrder.push(row);
      }
    }
  });

  // Hitung berapa kali mekanisme cooling-down 50 lembar aktif
  let cooldownCount = 0;
  const origTriggerCooldown = queue.triggerCooldown.bind(queue);
  queue.triggerCooldown = async () => {
    cooldownCount++;
    return origTriggerCooldown();
  };

  // Simulasi waktu pagi (07:30) agar pengujian tenggat jam 09:30 & 10:00 konsisten kapan pun dijalankan
  const simulatedNow = new Date('2026-12-28T07:30:00');
  const totalRequests = 20;
  const samplePrompts = [
    'Print kelas 2B segera hitam putih',         // P5 (Segera)
    'Gandakan 10 salinan warna jam 10',          // P4 (10:00)
    'Print kelasku aja untuk besok',             // P3 (Besok)
    'Print 15 salinan sekarang',                 // P5 (Sekarang)
    'Gandakan kelas 2A jam 09:30'                // P4 (09:30)
  ];

  console.log(`\n🚀 Memulai Stress & Load Testing (${totalRequests} permintaan paralel)...`);
  const responseTimes = [];
  let errorCount = 0;

  // Tahan eksekusi cetak selama seluruh 20 permintaan masuk serentak agar urutan Priority Queue teruji penuh
  queue.isPaused = true;

  const tasks = Array.from({ length: totalRequests }, (_, idx) => {
    return (async () => {
      const start = performance.now();
      try {
        const text = samplePrompts[idx % samplePrompts.length];
        const parsed = nlp.parseInstruction(text, simulatedNow);
        const req = new PrintRequest({
          id: `LD${String(idx + 1).padStart(2, '0')}`,
          senderJid: `62812000000${idx}@s.whatsapp.net`,
          senderName: `Guru_${(idx % 12) + 1}`,
          files: [dummyPdf],
          instructionText: text,
          copies: parsed.copies,
          pageCount: 1,
          paperSize: parsed.paperSize,
          colorMode: parsed.colorMode,
          layoutMode: parsed.layoutMode,
          urgencyLevel: parsed.urgencyLevel,
          priorityScore: parsed.priorityScore,
          queueType: parsed.queueType,
          activateAt: parsed.activateAt
        });
        req.processedPdf = dummyPdf;
        await queue.enqueue(req);
        const elapsed = performance.now() - start;
        responseTimes.push(elapsed);
      } catch (e) {
        errorCount++;
      }
    })();
  });

  await Promise.all(tasks);

  // Mulai pemrosesan antrean prioritas
  queue.isPaused = false;
  queue.processNext();

  // Tunggu sampai seluruh antrean selesai dieksekusi (termasuk siklus cooling-down)
  while (true) {
    const summary = db.getSummaryCounts();
    if (summary.QUEUED === 0 && summary.PRINTING === 0 && !queue.isProcessing && !queue.isCoolingDown) {
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  // Validasi apakah urutan eksekusi sesuai Priority Queue (P5 -> P4 09:30 -> P4 10:00 -> P3 Besok)
  let isPriorityOrdered = executedOrder.length === totalRequests;
  for (let i = 1; i < executedOrder.length; i++) {
    const prev = executedOrder[i - 1];
    const curr = executedOrder[i];
    const prevTime = new Date(prev.activate_at || prev.created_at).getTime();
    const currTime = new Date(curr.activate_at || curr.created_at).getTime();
    if (
      prev.priority_score < curr.priority_score ||
      (prev.priority_score === curr.priority_score && prevTime > currTime)
    ) {
      isPriorityOrdered = false;
      break;
    }
  }

  const finalSummary = db.getSummaryCounts();
  const avgMs = responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length;
  const maxMs = Math.max(...responseTimes);
  const minMs = Math.min(...responseTimes);
  const errorRate = (((errorCount + finalSummary.FAILED) / totalRequests) * 100).toFixed(2);

  console.log('\n================ HASIL STRESS & LOAD TESTING ================');
  console.table([
    { Metrik: 'Total Permintaan Paralel', Nilai: `${totalRequests} jobs`, Target: 'Paralel Multi-Guru' },
    { Metrik: 'Response Time Rata-rata', Nilai: `${avgMs.toFixed(2)} ms`, Target: '< 2000 ms (2 detik)' },
    { Metrik: 'Response Time Maksimum', Nilai: `${maxMs.toFixed(2)} ms`, Target: '< 2000 ms (2 detik)' },
    { Metrik: 'Response Time Minimum', Nilai: `${minMs.toFixed(2)} ms`, Target: '< 2000 ms (2 detik)' },
    { Metrik: 'Selesai Dicetak (Priority Queue)', Nilai: `${finalSummary.COMPLETED}/${totalRequests} jobs`, Target: '100% Selesai Berurutan' },
    { Metrik: 'Urutan Eksekusi Prioritas', Nilai: isPriorityOrdered ? 'SESUAI (P5 -> P4 -> P3)' : 'TIDAK SESUAI', Target: 'Tenggat Terdekat Duluan' },
    { Metrik: 'Siklus Cooling-Down (50 lbr)', Nilai: `${cooldownCount} kali`, Target: 'Aktif Otomatis' },
    { Metrik: 'Error Rate / Spooler Crash', Nilai: `${errorRate}%`, Target: '0.00%' }
  ]);
}

runLoadTest();