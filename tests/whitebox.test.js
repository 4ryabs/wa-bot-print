require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const NLPService = require('../src/services/NLPService');
const PrinterRouter = require('../src/services/PrinterRouter');
const DocumentProcessor = require('../src/services/DocumentProcessor');
const PrintRequest = require('../src/models/PrintRequest');

// Helper membuat file PDF dummy (2 halaman A4) lewat Python untuk bahan uji
function createSamplePdf(filePath) {
  const pyCode = `
import fitz, sys
doc = fitz.open()
for i in range(2):
    p = doc.new_page(width=595, height=842)
    p.insert_text((72, 72), f"LKPD SD Al Irsyad 02 - Halaman {i+1}", fontsize=18)
doc.save(sys.argv[1])
`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  execFileSync(process.env.PYTHON_CMD || 'python', ['-c', pyCode, filePath]);
}

async function runWhiteBoxTests() {
  const nlp = new NLPService();
  const router = new PrinterRouter();
  const docProc = new DocumentProcessor();

  const samplePdf = path.join(process.cwd(), 'storage', 'test_sample_lkpd.pdf');
  createSamplePdf(samplePdf);

  const testCases = [
    {
      id: 'WB-01',
      modul: 'NLPService.extractCopies()',
      jalur: 'Path 1: Pola angka eksplisit (10 salinan)',
      run: async () => {
        const res = nlp.parseInstruction('Print LKPD ini 10 salinan hari ini');
        return {
          pass: res.copies === 10 && res.queueType === 'ACTIVE' && res.priorityScore === 4,
          actual: `copies=${res.copies}, queue=${res.queueType}, P${res.priorityScore}`
        };
      }
    },
    {
      id: 'WB-02',
      modul: 'NLPService.extractCopies()',
      jalur: 'Path 2: Kelas spesifik (2B=28) + segera (P5)',
      run: async () => {
        const res = nlp.parseInstruction('Tolong print untuk kelas 2B segera');
        return {
          pass: res.copies === 28 && res.priorityScore === 5,
          actual: `copies=${res.copies}, priority=P${res.priorityScore}`
        };
      }
    },
    {
      id: 'WB-03',
      modul: 'NLPService.extractCopies()',
      jalur: 'Path 3: Seluruh siswa level 2 (176)',
      run: async () => {
        const res = nlp.parseInstruction('Gandakan sejumlah siswa untuk hari ini');
        return {
          pass: res.copies === 176,
          actual: `copies=${res.copies} (${res.copiesSource})`
        };
      }
    },
    {
      id: 'WB-04',
      modul: 'NLPService.extractCopies()',
      jalur: 'Path 4: Default satu kelas (30)',
      run: async () => {
        const res = nlp.parseInstruction('Print kelasku aja ya pak');
        return {
          pass: res.copies === 30,
          actual: `copies=${res.copies} (${res.copiesSource})`
        };
      }
    },
    {
      id: 'WB-05',
      modul: 'NLPService.extractCopies()',
      jalur: 'Path 5: Return null (picu klarifikasi FSA)',
      run: async () => {
        const res = nlp.parseInstruction('Tolong print file ini ya');
        return {
          pass: res.copies === null,
          actual: `copies=${res.copies} (trigger FSA)`
        };
      }
    },
    {
      id: 'WB-06',
      modul: 'NLPService.extractUrgencyAndSchedule()',
      jalur: 'Branch tenggat "besok" -> ACTIVE (P3)',
      run: async () => {
        const res = nlp.parseInstruction('Print kelas 2A untuk besok');
        return {
          pass: res.queueType === 'ACTIVE' && res.priorityScore === 3,
          actual: `queue=${res.queueType}, priority=P${res.priorityScore}`
        };
      }
    },
    {
      id: 'WB-07',
      modul: 'PrinterRouter.selectPrinter()',
      jalur: 'Branch else -> Printer Monokrom',
      run: async () => {
        const res = nlp.parseInstruction('Print kelas 2C 10 salinan');
        const route = router.selectPrinter(res.colorMode);
        return {
          pass: res.colorMode === 'monochrome' && route.printerName === router.monochromePrinter,
          actual: route.printerName
        };
      }
    },
    {
      id: 'WB-08',
      modul: 'PrinterRouter.selectPrinter()',
      jalur: 'Branch if color -> Printer Warna + A4',
      run: async () => {
        const res = nlp.parseInstruction('Print 5 salinan warna kertas A4');
        const route = router.selectPrinter(res.colorMode);
        return {
          pass: res.colorMode === 'color' && res.paperSize === 'A4' && route.printerName === router.colorPrinter,
          actual: `${route.printerName}, paper=${res.paperSize}`
        };
      }
    },
    {
      id: 'WB-09',
      modul: 'DocumentProcessor.processDocuments()',
      jalur: 'Branch layout "normal" (Scale-to-Fit F4)',
      run: async () => {
        const req = new PrintRequest({
          id: 'TESTF4',
          senderJid: 'test',
          files: [samplePdf],
          copies: 1,
          paperSize: 'F4',
          layoutMode: 'normal'
        });
        const out = await docProc.processDocuments(req);
        return {
          pass: out.success && out.pageCount === 2 && out.paperSize === 'F4',
          actual: `pages=${out.pageCount}, paper=${out.paperSize}`
        };
      }
    },
    {
      id: 'WB-10',
      modul: 'DocumentProcessor.processDocuments()',
      jalur: 'Branch layout "2-in-1" (2 hal -> 1 lbr)',
      run: async () => {
        const req = new PrintRequest({
          id: 'TEST2IN1',
          senderJid: 'test',
          files: [samplePdf],
          copies: 1,
          paperSize: 'F4',
          layoutMode: '2-in-1'
        });
        const out = await docProc.processDocuments(req);
        return {
          pass: out.success && out.pageCount === 1,
          actual: `2 hal -> ${out.pageCount} lbr`
        };
      }
    },
    {
      id: 'WB-11',
      modul: 'DocumentProcessor.processDocuments()',
      jalur: 'Branch layout "split" (2 hal -> 4 hal)',
      run: async () => {
        const req = new PrintRequest({
          id: 'TESTSPLIT',
          senderJid: 'test',
          files: [samplePdf],
          copies: 1,
          paperSize: 'F4',
          layoutMode: 'split'
        });
        const out = await docProc.processDocuments(req);
        return {
          pass: out.success && out.pageCount === 4,
          actual: `2 hal -> ${out.pageCount} hal`
        };
      }
    },
    {
      id: 'WB-12',
      modul: 'NLPService.extractClockTime()',
      jalur: 'Branch jam spesifik (09:30 < 10:00 < besok)',
      run: async () => {
        const fakeNow = new Date('2026-12-28T07:30:00');
        const r10 = nlp.parseInstruction('Print kelas 2C jam 10', fakeNow);
        const r9 = nlp.parseInstruction('Print kelas 2A jam 09:30', fakeNow);
        const rBesok = nlp.parseInstruction('Print kelas 2B besok jam 8', fakeNow);
        const pass =
          r9.copies === 29 &&
          r10.copies === 30 &&
          r9.priorityScore === 4 &&
          r10.priorityScore === 4 &&
          r9.activateAt.getTime() < r10.activateAt.getTime() &&
          r10.priorityScore > rBesok.priorityScore;
        return {
          pass,
          actual: `09:30(P${r9.priorityScore}) < 10:00(P${r10.priorityScore}) < besok(P${rBesok.priorityScore})`
        };
      }
    },
    {
      id: 'WB-13',
      modul: 'NLPService.extractVariantJobs()',
      jalur: 'Branch multi-varian (warna & monokrom)',
      run: async () => {
        const res = nlp.parseInstruction('1x warna dan untuk 2C hitam putih');
        const vj = res.variantJobs || [];
        const pass =
          vj.length === 2 &&
          vj[0].copies === 1 &&
          vj[0].colorMode === 'color' &&
          vj[1].copies === 30 &&
          vj[1].colorMode === 'monochrome';
        return {
          pass,
          actual: `${vj.length} rincian (${vj.map((j) => `${j.copies}x ${j.colorMode}`).join(', ')})`
        };
      }
    }
  ];

  console.log('\n================ HASIL WHITE BOX TESTING (BASIS PATH & BRANCH) ================');
  let passed = 0;
  const rows = [];

  for (const tc of testCases) {
    try {
      const result = await tc.run();
      if (result.pass) passed++;
      rows.push({
        Kode: tc.id,
        'Modul / Fungsi': tc.modul,
        'Jalur Logika Diuji': tc.jalur,
        Hasil: result.actual,
        Status: result.pass ? 'SESUAI (PASS)' : 'TIDAK SESUAI (FAIL)'
      });
    } catch (err) {
      rows.push({
        Kode: tc.id,
        'Modul / Fungsi': tc.modul,
        'Jalur Logika Diuji': tc.jalur,
        Hasil: err.message,
        Status: 'ERROR'
      });
    }
  }

  console.table(rows);
  const pct = ((passed / testCases.length) * 100).toFixed(2);
  console.log(`Ringkasan Path Coverage: ${passed}/${testCases.length} jalur logika berhasil (${pct}%)\n`);
}

runWhiteBoxTests();