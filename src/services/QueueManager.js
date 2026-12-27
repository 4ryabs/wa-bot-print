const cron = require('node-cron');

class QueueManager {
  constructor({ db, printerRouter, printExecutor, onNotify }) {
    this.db = db;
    this.printerRouter = printerRouter;
    this.printExecutor = printExecutor;
    this.onNotify = onNotify || (async () => {});

    this.cooldownSheetLimit = parseInt(process.env.COOLDOWN_SHEET_LIMIT || '50', 10);
    this.cooldownDurationMs = parseInt(process.env.COOLDOWN_DURATION_MS || '300000', 10);

    this.accumulatedSheets = 0;
    this.isProcessing = false;
    this.isCoolingDown = false;
    this.cooldownEndsAt = null;
    this.isPaused = false;
    this.cronTask = null;
  }

  startScheduler() {
    // Cek Standby Queue setiap 1 menit apakah ada dokumen H-1 yang waktunya pindah ke Active Queue
    this.cronTask = cron.schedule('* * * * *', async () => {
      await this.promoteDueStandbyJobs();
    });
  }

  stopScheduler() {
    if (this.cronTask) this.cronTask.stop();
  }

  async enqueue(printRequest, { autoStart = true } = {}) {
    const routing = this.printerRouter.selectPrinter(printRequest.colorMode);
    printRequest.targetPrinter = routing.printerName;
    printRequest.status = printRequest.queueType === 'STANDBY' ? 'STANDBY' : 'QUEUED';

    this.db.insertJob(printRequest);

    if (autoStart && printRequest.queueType === 'ACTIVE') {
      setImmediate(() => this.processNext());
    }

    return routing;
  }

  triggerProcessing() {
    setImmediate(() => this.processNext());
  }

  async promoteDueStandbyJobs() {
    const dueJobs = this.db.getDueStandbyJobs(new Date().toISOString());
    if (dueJobs.length === 0) return 0;

    for (const job of dueJobs) {
      this.db.updateJobStatus(job.id, 'QUEUED', { queueType: 'ACTIVE' });
      await this.onNotify(
        job.sender_jid,
        `⏰ *Pengingat Antrean Terjadwal*\nDokumen Anda (ID: *${job.id}*) telah memasuki waktu H-1 dan dipindahkan ke *Antrean Aktif* untuk segera dicetak.`
      );
    }

    setImmediate(() => this.processNext());
    return dueJobs.length;
  }

  async triggerCooldown() {
    this.isCoolingDown = true;
    this.cooldownEndsAt = new Date(Date.now() + this.cooldownDurationMs);
    const menit = (this.cooldownDurationMs / 60000).toFixed(1);
    console.log(`[COOLDOWN] Mencapai ${this.accumulatedSheets} lembar. Mesin istirahat ${menit} menit...`);

    await new Promise((resolve) => setTimeout(resolve, this.cooldownDurationMs));

    this.accumulatedSheets = 0;
    this.isCoolingDown = false;
    this.cooldownEndsAt = null;
    console.log('[COOLDOWN] Jeda selesai. Melanjutkan antrean cetak.');
  }

  async processNext() {
    if (this.isProcessing || this.isPaused || this.isCoolingDown) return;

    const job = this.db.getNextActiveJob();
    if (!job) return;

    this.isProcessing = true;
    try {
      this.db.updateJobStatus(job.id, 'PRINTING');
      await this.onNotify(
        job.sender_jid,
        `🖨️ *Sedang Mencetak* (ID: *${job.id}*)\nPrinter: ${job.target_printer}\nJumlah: ${job.copies} salinan (${job.total_sheets} lembar total)`
      );

      // Batching cerdas agar menghormati batas 50 lembar berturut-turut
      const pageCount = Math.max(1, job.page_count || 1);
      let remainingCopies = job.copies;

      while (remainingCopies > 0) {
        if (this.accumulatedSheets >= this.cooldownSheetLimit) {
          await this.triggerCooldown();
        }

        const remainingSheetQuota = Math.max(pageCount, this.cooldownSheetLimit - this.accumulatedSheets);
        const maxCopiesThisBatch = Math.max(1, Math.floor(remainingSheetQuota / pageCount));
        const batchCopies = Math.min(remainingCopies, maxCopiesThisBatch);

        await this.printExecutor.executeBatch({
          pdfPath: job.processed_pdf,
          printerName: job.target_printer,
          copies: batchCopies,
          paperSize: job.paper_size
        });

        this.accumulatedSheets += batchCopies * pageCount;
        remainingCopies -= batchCopies;

        // Jika masih ada sisa salinan pada job yang sama dan sudah mencapai batas lembar
        if (remainingCopies > 0 && this.accumulatedSheets >= this.cooldownSheetLimit) {
          await this.triggerCooldown();
        }
      }

      this.db.updateJobStatus(job.id, 'COMPLETED');
      await this.onNotify(
        job.sender_jid,
        `✅ *Cetak Selesai!* (ID: *${job.id}*)\nDokumen sebanyak *${job.copies} salinan* (${job.paper_size}, ${job.color_mode === 'color' ? 'Warna' : 'Hitam Putih'}) sudah selesai dicetak di *${job.target_printer}*. Silakan diambil di ruang TU.`
      );
    } catch (err) {
      console.error(`[QUEUE ERROR] Job ${job.id}:`, err.message);
      this.db.updateJobStatus(job.id, 'FAILED', { errorMessage: err.message });
      await this.onNotify(
        job.sender_jid,
        `❌ *Pencetakan Gagal* (ID: *${job.id}*)\nAlasan: ${err.message}\nStaf TU akan segera memeriksa mesin.`
      );
    } finally {
      this.isProcessing = false;
      // Cek lagi apakah masih ada antrean berikutnya
      setImmediate(() => this.processNext());
    }
  }

  getRuntimeState() {
    return {
      isProcessing: this.isProcessing,
      isCoolingDown: this.isCoolingDown,
      cooldownEndsAt: this.cooldownEndsAt,
      isPaused: this.isPaused,
      accumulatedSheets: this.accumulatedSheets,
      cooldownSheetLimit: this.cooldownSheetLimit,
      summary: this.db.getSummaryCounts()
    };
  }
}

module.exports = QueueManager;