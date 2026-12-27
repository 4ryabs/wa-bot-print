require('dotenv').config();
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  console.warn(`⚠️ [Background Warning - diabaikan]: ${msg}`);
});

process.on('uncaughtException', (err) => {
  console.error(`⚠️ [Uncaught Exception]: ${err.message}`);
});

const DatabaseManager = require('./database/db');
const NLPService = require('./services/NLPService');
const DocumentProcessor = require('./services/DocumentProcessor');
const PrinterRouter = require('./services/PrinterRouter.JS');
const PrintExecutor = require('./services/PrintExecutor');
const QueueManager = require('./services/QueueManager');
const ChatbotController = require('./controllers/ChatbotController');

async function bootstrap() {
  console.log('🚀 Memulai Sistem Otomatisasi Antrean Cetak Multi-Printer (Full WhatsApp)...');

  const db = await new DatabaseManager().init();
  const nlpService = new NLPService();
  const documentProcessor = new DocumentProcessor();
  const printerRouter = new PrinterRouter();
  const printExecutor = new PrintExecutor();

  let chatbot = null;

  const queueManager = new QueueManager({
    db,
    printerRouter,
    printExecutor,
    onNotify: async (jid, text) => {
      if (chatbot) await chatbot.sendMessage(jid, text);
    }
  });

  chatbot = new ChatbotController({
    nlpService,
    documentProcessor,
    queueManager,
    db
  });

  queueManager.startScheduler();
  await chatbot.start();
  console.log('📊 Dashboard & Kontrol Staf TU aktif via WhatsApp (ketik !menu dari nomor admin).');
}

bootstrap().catch((err) => {
  console.error('❌ Gagal menjalankan sistem:', err);
  process.exit(1);
});