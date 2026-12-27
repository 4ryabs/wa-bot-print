const { execFile, exec } = require('child_process');
const fs = require('fs');

class PrintExecutor {
  constructor() {
    this.dryRun = (process.env.DRY_RUN || 'true').toLowerCase() === 'true';
    this.sumatraPath = process.env.SUMATRA_PATH || 'SumatraPDF.exe';
  }

  checkWindowsSpoolerHealth() {
    if (this.dryRun || process.platform !== 'win32') {
      return Promise.resolve({ healthy: true, status: 'Running (Simulated)' });
    }
    return new Promise((resolve) => {
      exec('powershell -Command "(Get-Service -Name Spooler).Status"', (err, stdout) => {
        const status = (stdout || '').trim();
        resolve({ healthy: !err && status === 'Running', status: status || 'Unknown' });
      });
    });
  }

  executeBatch({ pdfPath, printerName, copies, paperSize }) {
    return new Promise(async (resolve, reject) => {
      if (!fs.existsSync(pdfPath)) {
        return reject(new Error(`File PDF hasil olahan tidak ditemukan: ${pdfPath}`));
      }

      const spooler = await this.checkWindowsSpoolerHealth();
      if (!spooler.healthy) {
        return reject(new Error(`Windows Print Spooler tidak aktif (Status: ${spooler.status})`));
      }

      if (this.dryRun) {
        // Simulasi waktu cetak ringan (150ms) untuk pengujian tanpa kertas fisik
        console.log(`[DRY-RUN PRINT] -> Printer: "${printerName}" | File: ${pdfPath} | Salinan: ${copies} | Kertas: ${paperSize}`);
        setTimeout(() => resolve({ simulated: true, copiesPrinted: copies }), 150);
        return;
      }

      // Eksekusi SumatraPDF secara silent ke Windows Print Spooler
      const args = [
        '-print-to', printerName,
        '-print-settings', `${copies}x,fit`,
        '-silent',
        pdfPath
      ];

      execFile(this.sumatraPath, args, { timeout: 120000 }, (error, stdout, stderr) => {
        if (error) {
          return reject(new Error(`Gagal mengirim ke printer "${printerName}": ${stderr || error.message}`));
        }
        resolve({ simulated: false, copiesPrinted: copies });
      });
    });
  }
}

module.exports = PrintExecutor;