const { execFile } = require('child_process');
const path = require('path');

class DocumentProcessor {
  constructor() {
    this.pythonCmd = process.env.PYTHON_CMD || 'python';
    this.scriptPath = path.join(process.cwd(), 'python', 'document_processor.py');
    this.libreofficePath = process.env.LIBREOFFICE_PATH || 'soffice';
    this.processedDir = path.join(process.cwd(), 'storage', 'processed');
    this.tempDir = path.join(process.cwd(), 'storage', 'temp');
  }

  processDocuments(printRequest) {
    return new Promise((resolve, reject) => {
      const outputPdf = path.join(this.processedDir, `JOB_${printRequest.id}.pdf`);
      const payload = JSON.stringify({
        inputFiles: printRequest.files,
        outputPdf,
        tempDir: path.join(this.tempDir, printRequest.id),
        paperSize: printRequest.paperSize,
        layoutMode: printRequest.layoutMode,
        pageNumbers: printRequest.pageNumbers || null,
        libreofficePath: this.libreofficePath
      });

      const pageTag = printRequest.pageRangeLabel ? `, hal ${printRequest.pageRangeLabel}` : '';
      console.log(`[PYTHON RUN] Job ${printRequest.id} -> ${printRequest.files.length} file (${printRequest.paperSize}, ${printRequest.layoutMode}${pageTag})`);

      execFile(this.pythonCmd, [this.scriptPath, payload], { timeout: 120000 }, (error, stdout, stderr) => {
        if (error) {
          let detail = stderr || error.message;
          try {
            const parsed = JSON.parse((stdout || '').trim());
            if (parsed.error) detail = parsed.error;
          } catch (_) {}
          console.error(`[PYTHON ERR] Job ${printRequest.id}:`, detail);
          return reject(new Error(`Pra-pemrosesan gagal: ${detail}`));
        }

        try {
          const result = JSON.parse((stdout || '').trim());
          if (!result.success) {
            return reject(new Error(result.error || 'Gagal memproses dokumen di Python'));
          }
          console.log(`[PYTHON OK] Job ${printRequest.id} -> ${result.pageCount} halaman -> ${result.outputPath}`);
          return resolve(result);
        } catch (parseErr) {
          return reject(new Error(`Output Python tidak valid: ${stdout}`));
        }
      });
    });
  }
}

module.exports = DocumentProcessor;