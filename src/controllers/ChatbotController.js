const fs = require('fs');
const path = require('path');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const PrintRequest = require('../models/PrintRequest');

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.jpg', '.jpeg', '.png'];

class ChatbotController {
  constructor({ nlpService, documentProcessor, queueManager, db }) {
    this.nlpService = nlpService;
    this.documentProcessor = documentProcessor;
    this.queueManager = queueManager;
    this.db = db;

    this.sock = null;
    this.silentLogger = pino({ level: 'silent' });
    this.burstTimeoutMs = parseInt(process.env.BURST_TIMEOUT_MS || '60000', 10);
    this.lastFileTtlMs = parseInt(process.env.LAST_FILE_TTL_MS || '1800000', 10); // Default 30 menit
    this.adminNumbers = (process.env.ADMIN_NUMBERS || '').split(',').map((s) => s.trim()).filter(Boolean);
    this.selfLid = (process.env.SELF_LID || '').trim();
    this.incomingDir = path.join(process.cwd(), 'storage', 'incoming');
    if (!fs.existsSync(this.incomingDir)) fs.mkdirSync(this.incomingDir, { recursive: true });

    this.sessions = new Map();
    this.lastFileContexts = new Map();
    this.userLocks = new Map();
    this.fileSeq = 0;
    this.sentMessageIds = new Set();
    this.processedMessageIds = new Set();
    this.botStartedAtSec = Math.floor(Date.now() / 1000);
    this.retryStore = new Map();
    this.msgRetryCounterCache = {
      get: (key) => this.retryStore.get(key),
      set: (key, value) => this.retryStore.set(key, value),
      del: (key) => this.retryStore.delete(key),
      flushAll: () => this.retryStore.clear()
    };
  }

  enqueueUserMessage(jid, taskFn) {
    const prev = this.userLocks.get(jid) || Promise.resolve();
    const next = prev
      .then(() => taskFn())
      .catch((err) => {
        console.error(`[ERROR handleIncomingMessage ${jid}]:`, err);
      });
    this.userLocks.set(jid, next);
    next.finally(() => {
      if (this.userLocks.get(jid) === next) {
        this.userLocks.delete(jid);
      }
    });
    return next;
  }

  saveLastFileContext(jid, fileItems) {
    if (!Array.isArray(fileItems) || fileItems.length === 0) return;
    const normalized = fileItems
      .filter((f) => f && f.filePath && fs.existsSync(f.filePath))
      .map((f, idx) => ({
        index: f.index || idx + 1,
        filePath: f.filePath,
        originalName: f.originalName || path.basename(f.filePath)
      }));
    if (normalized.length === 0) return;
    this.lastFileContexts.set(jid, {
      files: normalized,
      updatedAt: Date.now()
    });
  }

  getValidLastFileContext(jid) {
    const ctx = this.lastFileContexts.get(jid);
    if (!ctx) return null;
    if (Date.now() - ctx.updatedAt > this.lastFileTtlMs) {
      this.lastFileContexts.delete(jid);
      return null;
    }
    const existingFiles = ctx.files.filter((f) => fs.existsSync(f.filePath));
    if (existingFiles.length === 0) {
      this.lastFileContexts.delete(jid);
      return null;
    }
    return { ...ctx, files: existingFiles };
  }

  async start() {
    const authDir = path.join(process.cwd(), 'storage', 'baileys_auth');
    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
      console.log(`ℹ️ Menggunakan WA Web versi: ${version.join('.')} (latest: ${latest.isLatest})`);
    } catch (e) {
      console.log('⚠️ Gagal mengambil versi WA terbaru, memakai versi bawaan:', e.message);
    }

    const socketConfig = {
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore
          ? makeCacheableSignalKeyStore(state.keys, this.silentLogger)
          : state.keys
      },
      logger: this.silentLogger,
      browser: Browsers.windows('Chrome'),
      connectTimeoutMs: 60000,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      msgRetryCounterCache: this.msgRetryCounterCache,
      getMessage: async () => undefined
    };
    if (version) socketConfig.version = version;

    this.sock = makeWASocket(socketConfig);

    this.sock.ev.on('creds.update', saveCreds);

    this.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n📱 Scan QR Code berikut dengan WhatsApp Bot Ruang TU:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'close') {
        const error = lastDisconnect?.error;
        const statusCode = error?.output?.statusCode;
        const reason = error?.message || 'Tidak diketahui';
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(`⚠️ Koneksi terputus | Status: ${statusCode} | Alasan: ${reason}`);

        if (shouldReconnect) {
          console.log('🔄 Mencoba menyambung ulang dalam 5 detik...');
          setTimeout(() => this.start(), 5000);
        } else {
          console.log('🛑 Sesi keluar (Logged Out). Hapus folder storage/baileys_auth lalu jalankan ulang.');
        }
      } else if (connection === 'open') {
        console.log('✅ WhatsApp Gateway (Baileys) TERHUBUNG dan siap menerima dokumen!');
      }
    });

    this.sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const msg of messages) {
        this.processIncomingRawMessage(msg, type);
      }
    });

    this.sock.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        if (!update?.message) continue;
        this.processIncomingRawMessage(
          {
            key,
            message: update.message,
            messageTimestamp: update.messageTimestamp || Math.floor(Date.now() / 1000),
            pushName: update.pushName
          },
          'update'
        );
      }
    });
  }

  getMessageTimestampSec(msg) {
    const ts = msg?.messageTimestamp;
    if (!ts) return 0;
    if (typeof ts === 'number') return ts;
    if (typeof ts === 'string') return parseInt(ts, 10) || 0;
    if (typeof ts.toNumber === 'function') return ts.toNumber();
    if (typeof ts.low === 'number') return ts.low;
    return 0;
  }

  markMessageProcessed(msgId) {
    if (!msgId) return;
    this.processedMessageIds.add(msgId);
    if (this.processedMessageIds.size > 500) {
      const oldest = this.processedMessageIds.values().next().value;
      this.processedMessageIds.delete(oldest);
    }
  }

  scheduleBasketAck(jid) {
    const session = this.sessions.get(jid);
    if (!session) return;
    if (session.ackTimer) clearTimeout(session.ackTimer);

    session.ackTimer = setTimeout(async () => {
      try {
        const current = this.sessions.get(jid);
        if (!current || current.state !== 'COLLECTING_FILES' || current.files.length === 0) return;
        current.ackTimer = null;

        const remaining = this.getRemainingFiles(current);
        if (remaining.length === 0) return;

        const listLines = remaining
          .map((f) => `${f.index}. *${f.originalName}*`)
          .join('\n');

        await this.sendMessage(
          jid,
          `📥 *${remaining.length} berkas* masuk keranjang antrean:\n${listLines}\n\n` +
          `Silakan kirim berkas lain jika ada, atau ketik perintah cetak:\n` +
          `• Semua berkas sama: _"Print kelas 2B hitam putih"_\n` +
          `• Per berkas beda: _"Print berkas 1 2 kali warna, berkas 2 kelas 2C"_\n` +
          `_(Otomatis diproses dalam 1 menit jika tidak ada tambahan)_`
        );
      } catch (err) {
        console.error('[ERROR scheduleBasketAck]:', err);
      }
    }, 2500);
  }

  processIncomingRawMessage(msg, sourceType) {
    if (!msg || !msg.key) return;
    const remoteJid = msg.key.remoteJid || '';
    if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return;

    const msgId = msg.key.id;
    if (!msg.message) {
      if (msg.messageStubType) {
        console.log(`[WA STUB] src=${sourceType} | id=${msgId} | jid=${remoteJid} | stub=${msg.messageStubType}`);
      }
      return;
    }

    const unwrapped = this.unwrapMessage(msg.message);
    if (!unwrapped) return;

    const msgTypes = Object.keys(unwrapped).join(',');
    const rawText = this.extractTextFromMessage(msg);
    const myNumber = (this.sock.user?.id || '').split(':')[0].split('@')[0];
    const myLid = (
      this.sock.user?.lid ||
      this.sock.authState?.creds?.me?.lid ||
      this.selfLid ||
      ''
    ).split(':')[0].split('@')[0];
    const remoteNumber = remoteJid.split(':')[0].split('@')[0];
    const isSelfChat = Boolean(
      (myNumber && remoteNumber === myNumber) ||
      (myLid && remoteNumber === myLid)
    );

    console.log(
      `[WA IN] src=${sourceType} | id=${msgId} | fromMe=${msg.key.fromMe} | self=${isSelfChat} | jid=${remoteJid} | jenis=[${msgTypes}] | teks="${rawText.slice(0, 40)}"`
    );

    if (msg.key.fromMe && !isSelfChat) return;
    if (this.sentMessageIds.has(msgId) || rawText.startsWith('\u200B')) return;
    if (msgId && this.processedMessageIds.has(msgId)) return;

    if (sourceType !== 'notify' && sourceType !== 'update') {
      const msgTs = this.getMessageTimestampSec(msg);
      const nowSec = Math.floor(Date.now() / 1000);
      const isFresh = msgTs >= this.botStartedAtSec - 5 && Math.abs(nowSec - msgTs) <= 120;
      if (!isFresh) return;
    }

    const hasPayload = Boolean(rawText || unwrapped.documentMessage || unwrapped.imageMessage);
    if (!hasPayload) return;

    this.markMessageProcessed(msgId);
    this.enqueueUserMessage(remoteJid, () => this.handleIncomingMessage(msg));
  }

  async sendMessage(jid, text) {
    if (!this.sock) {
      console.log(`[MOCK WA -> ${jid}]: ${text}`);
      return;
    }
    const taggedText = text.startsWith('\u200B') ? text : `\u200B${text}`;
    const sent = await this.sock.sendMessage(jid, { text: taggedText });
    if (sent?.key?.id) {
      this.sentMessageIds.add(sent.key.id);
      setTimeout(() => this.sentMessageIds.delete(sent.key.id), 60000);
    }
  }

  isAdmin(jid) {
    const number = (jid || '').split(':')[0].split('@')[0];
    const myNumber = (this.sock?.user?.id || '').split(':')[0].split('@')[0];
    const myLid = (
      this.sock?.user?.lid ||
      this.sock?.authState?.creds?.me?.lid ||
      this.selfLid ||
      ''
    ).split(':')[0].split('@')[0];
    if ((myNumber && number === myNumber) || (myLid && number === myLid)) {
      return true;
    }
    return this.adminNumbers.includes(number);
  }

  unwrapMessage(rawMessage) {
    let m = rawMessage;
    while (m) {
      if (m.deviceSentMessage?.message) {
        m = m.deviceSentMessage.message;
      } else if (m.ephemeralMessage?.message) {
        m = m.ephemeralMessage.message;
      } else if (m.viewOnceMessage?.message) {
        m = m.viewOnceMessage.message;
      } else if (m.viewOnceMessageV2?.message) {
        m = m.viewOnceMessageV2.message;
      } else if (m.documentWithCaptionMessage?.message) {
        m = m.documentWithCaptionMessage.message;
      } else if (m.editedMessage?.message) {
        m = m.editedMessage.message;
        } else if (m.viewOnceMessageV2Extension?.message) {
        m = m.viewOnceMessageV2Extension.message;
      } else if (m.associatedChildMessage?.message) {
        m = m.associatedChildMessage.message;
      } else if (m.groupStatusMessage?.message) {
        m = m.groupStatusMessage.message;
      } else {
        break;
      }
    }
    return m;
  }

  extractTextFromMessage(msg) {
    const m = this.unwrapMessage(msg.message);
    if (!m) return '';
    return (
      m.conversation ||
      m.extendedTextMessage?.text ||
      m.documentMessage?.caption ||
      m.imageMessage?.caption ||
      ''
    ).trim();
  }

  async downloadWithRetry(msg, unwrappedMsg, maxAttempts = 3) {
    const targetMsg = { ...msg, message: unwrappedMsg };
    const ctx = this.sock
      ? { logger: this.silentLogger, reuploadRequest: this.sock.updateMediaMessage }
      : { logger: this.silentLogger };

    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await downloadMediaMessage(targetMsg, 'buffer', {}, ctx);
      } catch (err) {
        lastErr = err;
        console.warn(`[MEDIA RETRY ${attempt}/${maxAttempts}] Gagal unduh media: ${err.message}`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
    }
    throw lastErr;
  }

  async saveAttachedFile(msg) {
    const m = this.unwrapMessage(msg.message);
    if (!m) return null;

    let fileName = null;
    if (m.documentMessage) {
      fileName = m.documentMessage.fileName || `doc_${Date.now()}_${++this.fileSeq}.pdf`;
    } else if (m.imageMessage) {
      const mime = m.imageMessage.mimetype || 'image/jpeg';
      const ext = mime.includes('png') ? '.png' : '.jpg';
      fileName = `img_${Date.now()}_${++this.fileSeq}${ext}`;
    } else {
      return null;
    }

    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      return { unsupported: true, ext };
    }

    try {
      const buffer = await this.downloadWithRetry(msg, m, 3);
      const safeName = `${Date.now()}_${++this.fileSeq}_${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const savedPath = path.join(this.incomingDir, safeName);
      fs.writeFileSync(savedPath, buffer);

      return { unsupported: false, filePath: savedPath, originalName: fileName };
    } catch (err) {
      console.error(`[ERROR DOWNLOAD] Berkas "${fileName}" gagal diunduh:`, err.message);
      return { downloadError: true, originalName: fileName, message: err.message };
    }
  }

  getRemainingFiles(session) {
    if (!session || !Array.isArray(session.files)) return [];
    return session.files.filter((f) => !f.processed);
  }

  async notifyRemainingOrClear(jid, session) {
    const remaining = this.getRemainingFiles(session);
    if (remaining.length === 0) {
      this.clearSession(jid);
      return;
    }

    session.state = 'COLLECTING_FILES';
    session.pendingFileJob = null;
    if (session.timer) clearTimeout(session.timer);
    if (session?.ackTimer) clearTimeout(session.ackTimer);
    session.timer = setTimeout(() => this.evaluateSession(jid), this.burstTimeoutMs);
    this.sessions.set(jid, session);

    const listText = remaining
      .map((f) => `• Berkas ke-${f.index} (*${f.originalName}*)`)
      .join('\n');

    await this.sendMessage(
      jid,
      `📌 *Sisa ${remaining.length} berkas di keranjang:*\n${listText}\n\n` +
      `Silakan kirim instruksi cetak berikutnya (contoh: _"Print berkas ${remaining[0].index} kelas 2C hitam putih"_), atau ketik *batal* untuk membatalkan sisanya.`
    );
  }

  async handleIncomingMessage(msg) {
    const jid = msg.key.remoteJid;
    const senderName = msg.pushName || 'Guru';
    const text = this.extractTextFromMessage(msg);

    if (text.startsWith('!')) {
      return this.handleAdminCommand(jid, text);
    }

    const fileInfo = await this.saveAttachedFile(msg);
    if (fileInfo?.downloadError) {
      return this.sendMessage(
        jid,
        `⚠️ Maaf, berkas *${fileInfo.originalName}* gagal diunduh dari server WhatsApp. Silakan kirim ulang berkas tersebut ya.`
      );
    }
    if (fileInfo?.unsupported) {
      return this.sendMessage(
        jid,
        `⚠️ Maaf Bapak/Ibu, format file *${fileInfo.ext}* belum didukung.\nFormat yang didukung: *.pdf, .docx, .jpg, .png*.`
      );
    }

    const isCanvaLink = /canva\.com/i.test(text);
    if (
      !fileInfo &&
      this.nlpService.hasCanvaOrUrlLink(text) &&
      (isCanvaLink || this.nlpService.hasPrintCommand(text))
    ) {
      return this.sendMessage(
        jid,
        `ℹ️ Mohon maaf Bapak/Ibu, bot belum dapat mengunduh tautan langsung (seperti link Canva).\nSilakan *unduh/ekspor ke format PDF* terlebih dahulu, lalu kirimkan filenya ke sini ya.`
      );
    }

    const existingSession = this.sessions.get(jid);

    // Pembatalan cepat untuk keranjang aktif
    if (!fileInfo && existingSession && /^(batal|cancel)$/i.test(text)) {
      this.clearSession(jid);
      return this.sendMessage(jid, '❌ Permintaan cetak / sisa berkas di keranjang dibatalkan.');
    }

    // Jika sedang ada berkas di keranjang dan user menyebut nomor berkas spesifik
    if (!fileInfo && existingSession && this.getRemainingFiles(existingSession).length > 0 && text) {
      const fileJobs = this.nlpService.extractFileJobs(text);
      if (fileJobs.length > 0) {
        if (existingSession.ackTimer) clearTimeout(existingSession.ackTimer);
        return this.processTargetedFileJobs(jid, existingSession, senderName, fileJobs);
      }
    }

    // STATE A: Menunggu klarifikasi jumlah salinan (FSA)
    if (existingSession && existingSession.state === 'AWAITING_COPIES' && text && !fileInfo) {
      if (existingSession.pendingFileJob) {
        const pfj = existingSession.pendingFileJob;
        const combinedText = `${pfj.clauseText} ${text}`.trim();
        const reParsed = this.nlpService.parseInstruction(combinedText);
        if (!reParsed.copies) {
          return this.sendMessage(
            jid,
            `🙏 Maaf, jumlah salinan untuk *Berkas ke-${pfj.fileIndices.join(', ')}* masih belum terbaca.\nSilakan balas contohnya: *2 kali*, *20 salinan*, *kelas 2B*, atau *kelasku aja*.`
          );
        }

        const targets = pfj.fileIndices
          .map((idx) => existingSession.files.find((f) => f.index === idx))
          .filter(Boolean);
        targets.forEach((f) => { f.processed = true; });
        existingSession.pendingFileJob = null;

        this.saveLastFileContext(jid, existingSession.files);

        await this.executeParsedJob(jid, {
          senderName: existingSession.senderName,
          files: targets.map((f) => f.filePath),
          fileLabel: `Berkas ke-${pfj.fileIndices.join(', ')}`,
          texts: [combinedText],
          parsed: reParsed
        });

        if (existingSession.isReuse) {
          this.clearSession(jid);
          return;
        }
        return this.notifyRemainingOrClear(jid, existingSession);
      }

      const combinedText = `${existingSession.texts.join(' ')} ${text}`;
      const reParsed = this.nlpService.parseInstruction(combinedText);
      if (!reParsed.copies) {
        return this.sendMessage(
          jid,
          `🙏 Maaf, jumlah salinan masih belum terbaca.\nSilakan balas contohnya:\n• *2 kali* / *20 salinan*\n• *kelas 2B*\n• *sejumlah siswa* (176)\n• *kelasku aja* (30)\nAtau ketik *batal* untuk membatalkan.`
        );
      }
      const remaining = this.getRemainingFiles(existingSession);
      this.saveLastFileContext(jid, existingSession.files);
      const fileLabel =
        remaining.length === 1 ? remaining[0].originalName : `${remaining.length} berkas`;
      const snapshot = {
        senderName: existingSession.senderName,
        files: remaining.map((f) => f.filePath),
        fileLabel,
        texts: [...existingSession.texts, text],
        parsed: reParsed
      };
      this.clearSession(jid);
      return this.executeParsedJob(jid, snapshot);
    }

    // STATE B: Menerima file
    if (fileInfo) {
      const captionParsed = text ? this.nlpService.parseInstruction(text) : null;
      const hasDirectInstruction = Boolean(
        text && (this.nlpService.hasPrintCommand(text) || captionParsed?.copies !== null)
      );

      if (hasDirectInstruction) {
        const remainingWaiting = existingSession ? this.getRemainingFiles(existingSession) : [];
        const hasWaitingUninstructedFiles =
          existingSession &&
          existingSession.state === 'COLLECTING_FILES' &&
          remainingWaiting.length > 0 &&
          existingSession.texts.length === 0 &&
          this.nlpService.extractFileJobs(text).length === 0;

        if (hasWaitingUninstructedFiles) {
          existingSession.files.push({
            index: existingSession.files.length + 1,
            filePath: fileInfo.filePath,
            originalName: fileInfo.originalName,
            processed: false
          });
          existingSession.texts.push(text);
          if (existingSession.timer) clearTimeout(existingSession.timer);
          if (existingSession.ackTimer) clearTimeout(existingSession.ackTimer);
          await this.sendMessage(
            jid,
            `📥 Dokumen diterima (*${this.getRemainingFiles(existingSession).length} berkas*). Memproses instruksi cetak...`
          );
          return this.evaluateSession(jid);
        }

        await this.sendMessage(
          jid,
          `📥 Berkas (*${fileInfo.originalName}*) diterima. Memproses instruksi cetak...`
        );
        return this.evaluateStandalone(jid, senderName, fileInfo, [text]);
      }

      const session = existingSession || {
        state: 'IDLE',
        senderName,
        files: [],
        texts: [],
        timer: null,
        parsed: null,
        pendingFileJob: null
      };
      session.senderName = senderName;
      session.state = 'COLLECTING_FILES';
      const newIndex = session.files.length + 1;
      session.files.push({
        index: newIndex,
        filePath: fileInfo.filePath,
        originalName: fileInfo.originalName,
        processed: false
      });
      if (text) session.texts.push(text);

      if (session.timer) clearTimeout(session.timer);
      this.sessions.set(jid, session);

      session.timer = setTimeout(() => this.evaluateSession(jid), this.burstTimeoutMs);
      this.scheduleBasketAck(jid);
      return;
    }

    // STATE C: Perintah teks setelah kirim file tanpa caption
    if (existingSession && existingSession.state === 'COLLECTING_FILES' && text) {
      existingSession.texts.push(text);
      const textParsed = this.nlpService.parseInstruction(text);
      if (this.nlpService.hasPrintCommand(text) || textParsed.copies !== null) {
        if (existingSession.timer) clearTimeout(existingSession.timer);
        if (existingSession.ackTimer) clearTimeout(existingSession.ackTimer);
        return this.evaluateSession(jid);
      }
      return;
    }

    // STATE C2 (BARU): Perintah cetak lanjutan memakai berkas terakhir tanpa kirim dokumen ulang
    if (!existingSession && text) {
      if (/^(selesai|reset)$/i.test(text) && this.lastFileContexts.has(jid)) {
        this.lastFileContexts.delete(jid);
        return this.sendMessage(
          jid,
          '✅ Memori berkas terakhir ditutup. Silakan kirim dokumen baru jika ingin mencetak lagi.'
        );
      }

      const lastCtx = this.getValidLastFileContext(jid);
      if (lastCtx && this.nlpService.hasPrintCommand(text)) {
        // Perpanjang masa aktif memori 30 menit lagi
        this.saveLastFileContext(jid, lastCtx.files);

        const fileJobs = this.nlpService.extractFileJobs(text);
        if (fileJobs.length > 0) {
          return this.processReusedFileJobs(jid, lastCtx, senderName, fileJobs);
        }

        return this.evaluateReuseLastFiles(jid, senderName, lastCtx.files, [text]);
      }
    }

    // STATE D: Saat IDLE, bot HANYA merespons jika ada kata perintah cetak
    if (text && this.nlpService.hasPrintCommand(text)) {
      return this.sendMessage(
        jid,
        `Halo Bapak/Ibu ${senderName}! 👋\nIni adalah *Bot Layanan Cetak Otomatis TU SD Al Irsyad 02*.\n\n*Cara menggunakan:*\n1. Kirim file (*.pdf / .docx / .jpg / .png*)\n2. Sertakan instruksi cetak, contoh:\n   • _"Print untuk kelas 2B segera"_\n   • _"Print hal 3-5 sebanyak 10 salinan warna"_\n   • _"Print hal 2 2x warna, hal 3 4x warna 2in1"_\n   • _"Print berkas 1 2 kali warna, berkas 2 kelas 2C"_\n3. Ingin cetak berkas yang sama lagi? Langsung ketik perintah berikutnya tanpa perlu kirim ulang file!`
      );
    }

    return;
  }

  async evaluateReuseLastFiles(jid, senderName, fileItems, texts) {
    try {
      const combinedText = texts.join(' ').trim();
      const label =
        fileItems.length === 1
          ? fileItems[0].originalName
          : `${fileItems.length} berkas terakhir (${fileItems.map((f) => f.originalName).join(', ')})`;

      console.log(`[REUSE BERKAS] ${jid} | files=${fileItems.length} | teks="${combinedText}"`);
      await this.sendMessage(
        jid,
        `🔄 Menggunakan berkas terakhir (*${label}*). Memproses instruksi cetak tambahan...`
      );

      const parsed = this.nlpService.parseInstruction(combinedText);
      if (!parsed.copies) {
        this.sessions.set(jid, {
          state: 'AWAITING_COPIES',
          isReuse: true,
          senderName,
          files: fileItems.map((f) => ({ ...f, processed: false })),
          texts,
          timer: null,
          parsed,
          pendingFileJob: null
        });
        return this.sendMessage(
          jid,
          `❓ *Konfirmasi Jumlah Salinan*\nBerkas: *${label}*\nJumlah salinan belum terdeteksi.\n\nMau dicetak berapa rangkap? Balas salah satu contoh:\n• *2 kali* / *10 salinan*\n• *kelas 2B* (28 salinan)\n• *seluruh siswa* (176 salinan)\n• *kelasku aja* (30 salinan)`
        );
      }

      await this.executeParsedJob(jid, {
        senderName,
        files: fileItems.map((f) => f.filePath),
        fileLabel: label,
        texts,
        parsed
      });
    } catch (err) {
      console.error('[ERROR evaluateReuseLastFiles]:', err);
      await this.sendMessage(jid, `❌ Terjadi kendala saat memproses perintah ulang:\n_${err.message}_`);
    }
  }

  async processReusedFileJobs(jid, lastCtx, senderName, fileJobs) {
    try {
      const totalFiles = lastCtx.files.length;
      for (const fj of fileJobs) {
        const invalid = fj.fileIndices.filter((idx) => idx < 1 || idx > totalFiles);
        if (invalid.length > 0) {
          return this.sendMessage(
            jid,
            `⚠️ Berkas ke-${invalid.join(', ')} tidak ditemukan pada sesi terakhir (hanya ada *${totalFiles} berkas*).`
          );
        }
      }

      for (const fj of fileJobs) {
        const targetItems = fj.fileIndices
          .map((idx) => lastCtx.files.find((f) => f.index === idx))
          .filter(Boolean);
        if (targetItems.length === 0) continue;

        const label = `Berkas ke-${fj.fileIndices.join(', ')} (${targetItems.map((f) => f.originalName).join(', ')})`;
        console.log(`[REUSE BERKAS TARGET] ${jid} | berkas=${fj.fileIndices.join(',')} | teks="${fj.clauseText}"`);

        await this.sendMessage(
          jid,
          `🔄 Menggunakan berkas terakhir: *${label}*. Memproses instruksi cetak tambahan...`
        );

        if (!fj.parsed.copies) {
          this.sessions.set(jid, {
            state: 'AWAITING_COPIES',
            isReuse: true,
            senderName,
            files: lastCtx.files.map((f) => ({ ...f, processed: false })),
            texts: [fj.rawClause],
            timer: null,
            parsed: fj.parsed,
            pendingFileJob: {
              fileIndices: fj.fileIndices,
              clauseText: fj.clauseText
            }
          });
          return this.sendMessage(
            jid,
            `❓ *Konfirmasi Jumlah Salinan — ${label}*\n\nMau dicetak berapa rangkap? Balas contohnya:\n• *2 kali* / *10 salinan*\n• *kelas 2B* (28 salinan)\n• *seluruh siswa* (176 salinan)`
          );
        }

        await this.executeParsedJob(jid, {
          senderName,
          files: targetItems.map((f) => f.filePath),
          fileLabel: label,
          texts: [fj.rawClause],
          parsed: fj.parsed
        });
      }
    } catch (err) {
      console.error('[ERROR processReusedFileJobs]:', err);
      await this.sendMessage(jid, `❌ Terjadi kendala memproses perintah ulang berkas:\n_${err.message}_`);
    }
  }

  async processTargetedFileJobs(jid, session, senderName, fileJobs) {
    try {
      if (session.timer) clearTimeout(session.timer);
      if (session?.ackTimer) clearTimeout(session.ackTimer);
      session.senderName = senderName;

      const totalFiles = session.files.length;
      for (const fj of fileJobs) {
        const invalid = fj.fileIndices.filter((idx) => idx < 1 || idx > totalFiles);
        if (invalid.length > 0) {
          session.timer = setTimeout(() => this.evaluateSession(jid), this.burstTimeoutMs);
          return this.sendMessage(
            jid,
            `⚠️ Berkas ke-${invalid.join(', ')} tidak ditemukan (hanya ada *${totalFiles} berkas* di keranjang).`
          );
        }
      }

      this.saveLastFileContext(jid, session.files);

      for (const fj of fileJobs) {
        const targetItems = fj.fileIndices
          .map((idx) => session.files.find((f) => f.index === idx))
          .filter(Boolean);

        if (targetItems.length === 0) continue;

        console.log(
          `[PROSES BERKAS] ${jid} | berkas=${fj.fileIndices.join(',')} | teks="${fj.clauseText}"`
        );

        if (!fj.parsed.copies) {
          session.state = 'AWAITING_COPIES';
          session.pendingFileJob = {
            fileIndices: fj.fileIndices,
            clauseText: fj.clauseText
          };
          this.sessions.set(jid, session);
          return this.sendMessage(
            jid,
            `❓ *Konfirmasi Jumlah Salinan — Berkas ke-${fj.fileIndices.join(', ')}*\n` +
            `(${targetItems.map((f) => f.originalName).join(', ')})\n\n` +
            `Mau dicetak berapa rangkap? Balas contohnya:\n• *2 kali* / *10 salinan*\n• *kelas 2B* (28 salinan)\n• *sejumlah siswa* (176 salinan)\n• *kelasku aja* (30 salinan)`
          );
        }

        targetItems.forEach((f) => { f.processed = true; });
        await this.executeParsedJob(jid, {
          senderName,
          files: targetItems.map((f) => f.filePath),
          fileLabel: `Berkas ke-${fj.fileIndices.join(', ')} (${targetItems.map((f) => f.originalName).join(', ')})`,
          texts: [fj.rawClause],
          parsed: fj.parsed
        });
      }

      await this.notifyRemainingOrClear(jid, session);
    } catch (err) {
      console.error('[ERROR processTargetedFileJobs]:', err);
      await this.sendMessage(jid, `❌ Terjadi kendala memproses perintah berkas:\n_${err.message}_`);
    }
  }

  async evaluateStandalone(jid, senderName, fileInfo, texts) {
    try {
      const combinedText = texts.join(' ').trim();
      console.log(`[PROSES MANDIRI] ${jid} | file=${fileInfo.originalName} | teks="${combinedText}"`);

      const fileItem = {
        index: 1,
        filePath: fileInfo.filePath,
        originalName: fileInfo.originalName,
        processed: false
      };
      this.saveLastFileContext(jid, [fileItem]);

      const parsed = this.nlpService.parseInstruction(combinedText);
      if (!parsed.copies) {
        this.sessions.set(jid, {
          state: 'AWAITING_COPIES',
          senderName,
          files: [fileItem],
          texts,
          timer: null,
          parsed,
          pendingFileJob: null
        });
        return this.sendMessage(
          jid,
          `❓ *Konfirmasi Jumlah Salinan*\nSaya sudah menerima berkas *${fileInfo.originalName}*, tetapi jumlah salinan belum terdeteksi.\n\nMau dicetak berapa rangkap? Balas salah satu contoh:\n• *2 kali* / *10 salinan*\n• *kelas 2B* (28 salinan)\n• *sejumlah siswa* (176 salinan)\n• *kelasku aja* (30 salinan)\n_(Tambahkan kata "warna" atau "A4" jika perlu)_`
        );
      }

      await this.executeParsedJob(jid, {
        senderName,
        files: [fileInfo.filePath],
        fileLabel: fileInfo.originalName,
        texts,
        parsed
      });
    } catch (err) {
      console.error('[ERROR evaluateStandalone]:', err);
      await this.sendMessage(jid, `❌ Terjadi error saat membaca instruksi:\n_${err.message}_`);
    }
  }

  async evaluateSession(jid) {
    try {
      const session = this.sessions.get(jid);
      const remaining = this.getRemainingFiles(session);
      if (!session || remaining.length === 0) return;
      if (session.timer) clearTimeout(session.timer);
      if (session?.ackTimer) clearTimeout(session.ackTimer);

      const combinedText = session.texts.join(' ').trim();
      console.log(`[PROSES KERANJANG] ${jid} | files=${remaining.length} | teks="${combinedText}"`);

      const parsed = this.nlpService.parseInstruction(combinedText);
      session.parsed = parsed;

      if (!parsed.copies) {
        session.state = 'AWAITING_COPIES';
        session.pendingFileJob = null;
        this.sessions.set(jid, session);
        return this.sendMessage(
          jid,
          `❓ *Konfirmasi Jumlah Salinan*\nSaya sudah menerima *${remaining.length} berkas*, tetapi jumlah salinan belum terdeteksi.\n\nMau dicetak berapa rangkap? Balas salah satu contoh:\n• *2 kali* / *10 salinan*\n• *kelas 2B* (28 salinan)\n• *sejumlah siswa* (176 salinan)\n• *kelasku aja* (30 salinan)\n_(Atau atur per berkas: "Print berkas 1 2 kali warna")_`
        );
      }

      this.saveLastFileContext(jid, session.files);
      const fileLabel =
        remaining.length === 1 ? remaining[0].originalName : `${remaining.length} berkas`;

      const snapshot = {
        senderName: session.senderName,
        files: remaining.map((f) => f.filePath),
        fileLabel,
        texts: [...session.texts],
        parsed
      };
      this.clearSession(jid);
      await this.executeParsedJob(jid, snapshot);
    } catch (err) {
      console.error('[ERROR evaluateSession]:', err);
      await this.sendMessage(jid, `❌ Terjadi error saat membaca instruksi:\n_${err.message}_`);
    }
  }

  async executeParsedJob(jid, { senderName, files, fileLabel = null, texts, parsed }) {
    try {
      const instructionText = texts.join(' ');
      const specs =
        parsed.pageJobs && parsed.pageJobs.length > 0
          ? parsed.pageJobs
          : parsed.variantJobs && parsed.variantJobs.length > 0
            ? parsed.variantJobs
            : [
              {
                pages: null,
                pageRangeLabel: null,
                copies: parsed.copies,
                copiesSource: parsed.copiesSource,
                colorMode: parsed.colorMode,
                paperSize: parsed.paperSize,
                layoutMode: parsed.layoutMode
              }
            ];

      const formatDeadline = (urgencyLevel) => {
        const m = String(urgencyLevel || '').match(/^jam_(hari_ini|besok|lusa|pekan_depan)_(\d{2}):(\d{2})$/);
        if (m) {
          const dayNames = {
            hari_ini: 'Hari ini',
            besok: 'Besok',
            lusa: 'Lusa',
            pekan_depan: 'Pekan depan'
          };
          return `${dayNames[m[1]]} jam ${m[2]}.${m[3]}`;
        }
        return null;
      };

      const queueLabelFor = (req) => {
        if (req.queueType === 'STANDBY') {
          return 'Antrean Tunda (Standby - otomatis aktif H-1)';
        }
        const clockLabel = formatDeadline(req.urgencyLevel);
        if (clockLabel) {
          return req.priorityScore >= 5
            ? `Antrean Aktif — PRIORITAS TINGGI (Tenggat ${clockLabel})`
            : `Antrean Aktif — Tenggat ${clockLabel} (P${req.priorityScore})`;
        }
        const labels = {
          5: 'Antrean Aktif — Prioritas Tertinggi (Segera/Sekarang)',
          4: 'Antrean Aktif — Prioritas Normal (Hari Ini)',
          3: 'Antrean Aktif — Prioritas Sedang (Besok)',
          2: 'Antrean Aktif — Prioritas Rendah (Lusa)',
          1: 'Antrean Aktif — Prioritas Paling Rendah (Pekan Depan)'
        };
        return labels[req.priorityScore] || 'Antrean Aktif (Normal)';
      };

      const results = [];

      for (const spec of specs) {
        const req = new PrintRequest({
          senderJid: jid,
          senderName,
          files: [...files],
          instructionText: spec.pageRangeLabel
            ? `[Hal ${spec.pageRangeLabel}] ${instructionText}`
            : spec.rawClause || instructionText,
          copies: spec.copies,
          copiesSource: spec.copiesSource,
          pageNumbers: spec.pages,
          pageRangeLabel: spec.pageRangeLabel,
          paperSize: spec.paperSize || parsed.paperSize,
          colorMode: spec.colorMode || parsed.colorMode,
          layoutMode: spec.layoutMode || parsed.layoutMode,
          urgencyLevel: spec.urgencyLevel || parsed.urgencyLevel,
          priorityScore: spec.priorityScore !== undefined ? spec.priorityScore : parsed.priorityScore,
          queueType: spec.queueType || parsed.queueType,
          activateAt: spec.activateAt || parsed.activateAt
        });

        console.log(`[PROSES] Job ${req.id} -> Mulai pra-pemrosesan Python...`);
        const processed = await this.documentProcessor.processDocuments(req);
        req.processedPdf = processed.outputPath;
        req.pageCount = processed.pageCount;

        console.log(`[PROSES] Job ${req.id} -> Masukkan ke QueueManager (${req.queueType})...`);
        const routing = await this.queueManager.enqueue(req, { autoStart: false });
        results.push({ req, routing });
      }

      if (results.length === 1) {
        const { req, routing } = results[0];
        const fileLine = fileLabel ? `• Berkas: *${fileLabel}*\n` : '';
        const pageLine = req.pageRangeLabel
          ? `• Halaman Dicetak: *Hal. ${req.pageRangeLabel}*\n`
          : '';

        await this.sendMessage(
          jid,
          `✅ *Permintaan Cetak Diterima!*\n` +
          `• ID Pekerjaan: *${req.id}*\n` +
          fileLine +
          `• Jumlah Berkas: ${req.files.length} file (${req.pageCount} hal/set)\n` +
          pageLine +
          `• Jumlah Salinan: *${req.copies} salinan* _(${req.copiesSource})_\n` +
          `• Total Lembar: *${req.getTotalSheets()} lembar*\n` +
          `• Kertas & Tata Letak: *${req.paperSize}* | *${req.layoutMode}*\n` +
          `• Mesin Tujuan: *${routing.printerType}* (${routing.printerName})\n` +
          `• Status Antrean: *${queueLabelFor(req)}*\n\n` +
          `Kami akan mengabari kembali setelah selesai dicetak.`
        );
      } else {
        const isPageSplit = results.some(({ req }) => Boolean(req.pageRangeLabel));
        const hasMixedQueues =
          new Set(results.map(({ req }) => `${req.queueType}|${req.priorityScore}`)).size > 1;
        const headerTitle = isPageSplit
          ? `Permintaan Cetak Diterima (${results.length} Rincian Halaman)!`
          : `Permintaan Cetak Diterima (${results.length} Rincian Cetak)!`;

        let grandTotalSheets = 0;
        const detailLines = results
          .map(({ req, routing }, idx) => {
            const sheets = req.getTotalSheets();
            grandTotalSheets += sheets;
            const modeLabel = req.colorMode === 'color' ? 'Warna' : 'Hitam Putih';
            const titleSuffix = req.pageRangeLabel
              ? `Hal. *${req.pageRangeLabel}* (${req.pageCount} hal/set)`
              : `*${modeLabel}* (${req.pageCount} hal/set)`;
            const queueLine = hasMixedQueues ? `\n    • Antrean: *${queueLabelFor(req)}*` : '';
            return (
              `${idx + 1}. *ID: ${req.id}* — ${titleSuffix}\n` +
              `    • *${req.copies} salinan* _(${req.copiesSource})_ = *${sheets} lembar*\n` +
              `    • Kertas & Tata Letak: *${req.paperSize}* | *${req.layoutMode}*\n` +
              `    • Mesin: *${routing.printerType}* (${routing.printerName})` +
              queueLine
            );
          })
          .join('\n\n');

        await this.sendMessage(
          jid,
          `✅ *${headerTitle}*\n` +
          (fileLabel ? `• Berkas: *${fileLabel}*\n` : '') +
          (hasMixedQueues ? '' : `• Status Antrean: *${queueLabelFor(results[0].req)}*\n`) +
          `\n${detailLines}\n\n` +
          `• Total Keseluruhan: *${grandTotalSheets} lembar*\n` +
          `Kami akan mengabari kembali setelah setiap rincian selesai dicetak.`
        );
      }

      if (results.some(({ req }) => req.queueType === 'ACTIVE')) {
        this.queueManager.triggerProcessing();
      }
    } catch (err) {
      console.error('[ERROR executeParsedJob]:', err);
      await this.sendMessage(
        jid,
        `❌ Maaf, terjadi kendala saat menyiapkan dokumen Anda:\n_${err.message}_`
      );
    }
  }

  clearSession(jid) {
    const session = this.sessions.get(jid);
    if (session?.timer) clearTimeout(session.timer);
    if (session?.ackTimer) clearTimeout(session.ackTimer);
    this.sessions.delete(jid);
  }

  async handleAdminCommand(jid, text) {
    if (this.adminNumbers.length > 0 && !this.isAdmin(jid)) {
      return this.sendMessage(jid, '⛔ Perintah ini hanya untuk Staf Tata Usaha.');
    }

    const parts = text.trim().split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts[1];

    if (cmd === '!status' || cmd === '!dashboard') {
      const s = this.queueManager.getRuntimeState();
      const machineStatus = s.isCoolingDown
        ? '🧊 COOLING-DOWN (Jeda 5 Menit)'
        : s.isPaused
          ? '⏸️ DIJEDA (Pause)'
          : s.isProcessing
            ? '⚡ SEDANG MENCETAK'
            : '✅ SIAGA';

      const activeTop = this.db.getActiveJobs(3);
      const previewText =
        activeTop.length > 0
          ? activeTop
            .map(
              (j, i) =>
                `${i + 1}. *${j.id}* — ${j.sender_name} (${j.copies}x, ${j.color_mode === 'color' ? 'Warna' : 'BW'
                }, ${j.paper_size}) [${j.status}]`
            )
            .join('\n')
          : '_Tidak ada antrean aktif saat ini._';

      return this.sendMessage(
        jid,
        `📊 *DASHBOARD CETAK TU (via WA)*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• Status Mesin: *${machineStatus}*\n` +
        `• Beban Cooldown: *${s.accumulatedSheets}/${s.cooldownSheetLimit} lembar*\n` +
        `• Antrean Aktif: *${s.summary.QUEUED + s.summary.PRINTING}*\n` +
        `• Antrean Tunda (Standby): *${s.summary.STANDBY}*\n` +
        `• Selesai: *${s.summary.COMPLETED}* | Gagal: *${s.summary.FAILED}* | Batal: *${s.summary.CANCELLED}*\n\n` +
        `*📌 3 Urutan Teratas:*\n${previewText}\n\n` +
        `_Ketik *!menu* untuk melihat semua kontrol admin._`
      );
    }

    if (cmd === '!antrean' || cmd === '!queue') {
      const jobs = this.db.getActiveJobs(15);
      if (jobs.length === 0) {
        return this.sendMessage(jid, '✅ Antrean Aktif sedang kosong.');
      }
      const list = jobs
        .map((j, i) => {
          const icon =
            j.status === 'PRINTING'
              ? '🖨️'
              : j.priority_score >= 5
                ? '🔴'
                : j.priority_score === 4
                  ? '🟠'
                  : j.priority_score === 3
                    ? '🟡'
                    : '🔵';
          const mode = j.color_mode === 'color' ? 'Warna' : 'BW';
          return `${icon} *${i + 1}. [${j.id}]* ${j.sender_name}\n    ${j.copies}x (${j.total_sheets} lbr) | ${mode} | ${j.paper_size}/${j.layout_mode} | P${j.priority_score}`;
        })
        .join('\n');

      return this.sendMessage(
        jid,
        `📋 *DAFTAR ANTREAN AKTIF (${jobs.length})*\n` +
        `_(🔴 = Segera/P5, 🟠 = Hari Ini/P4, 🟡 = Besok/P3, 🔵 = Lusa/Pekan Depan/P1–P2)_\n\n${list}\n\n` +
        `_Untuk membatalkan: *!batal <ID>*_`
      );
    }

    if (cmd === '!standby') {
      const jobs = this.db.getStandbyJobs(15);
      if (jobs.length === 0) {
        return this.sendMessage(jid, '📭 Tidak ada dokumen di Antrean Tunda (Standby).');
      }
      const list = jobs
        .map((j, i) => {
          const aktifPada = j.activate_at ? new Date(j.activate_at).toLocaleString('id-ID') : '-';
          return `${i + 1}. *[${j.id}]* ${j.sender_name} (${j.copies}x, ${j.color_mode === 'color' ? 'Warna' : 'BW'
            })\n    Aktif H-1: ${aktifPada}`;
        })
        .join('\n');

      return this.sendMessage(
        jid,
        `⏳ *DAFTAR ANTREAN TUNDA (${jobs.length})*\n\n${list}\n\n` +
        `_Ketik *!promote* untuk mengecek jadwal H-1 sekarang._`
      );
    }

    if (cmd === '!riwayat' || cmd === '!history') {
      const jobs = this.db.getRecentJobs(10);
      if (jobs.length === 0) {
        return this.sendMessage(jid, '📭 Belum ada riwayat pekerjaan cetak.');
      }
      const list = jobs
        .map((j) => {
          const badge = j.status === 'COMPLETED' ? '✅' : j.status === 'FAILED' ? '❌' : '🚫';
          const waktu = new Date(j.updated_at).toLocaleTimeString('id-ID', {
            hour: '2-digit',
            minute: '2-digit'
          });
          return `${badge} *[${j.id}]* ${j.sender_name} — ${j.copies}x (${j.total_sheets} lbr) • ${waktu}`;
        })
        .join('\n');

      return this.sendMessage(jid, `🗂️ *10 RIWAYAT CETAK TERAKHIR*\n\n${list}`);
    }

    if (cmd === '!batal') {
      if (!arg) {
        return this.sendMessage(jid, '⚠️ Sertakan ID pekerjaan. Contoh: *!batal A1B2C3D4*');
      }
      const job = this.db.getJobById(arg);
      if (!job) {
        return this.sendMessage(jid, `❌ ID pekerjaan *${arg.toUpperCase()}* tidak ditemukan.`);
      }
      if (!['QUEUED', 'STANDBY'].includes(job.status)) {
        return this.sendMessage(
          jid,
          `⚠️ Pekerjaan *${job.id}* tidak bisa dibatalkan karena berstatus *${job.status}*.`
        );
      }
      this.db.updateJobStatus(job.id, 'CANCELLED');
      await this.sendMessage(
        job.sender_jid,
        `🚫 Permintaan cetak Anda (ID: *${job.id}*) telah dibatalkan oleh Staf TU.`
      );
      return this.sendMessage(jid, `✅ Pekerjaan *${job.id}* (${job.sender_name}) berhasil dibatalkan.`);
    }

    if (cmd === '!pause') {
      this.queueManager.isPaused = true;
      return this.sendMessage(jid, '⏸️ Antrean cetak dijeda sementara oleh Staf TU.');
    }
    if (cmd === '!resume') {
      this.queueManager.isPaused = false;
      this.queueManager.processNext();
      return this.sendMessage(jid, '▶️ Antrean cetak dilanjutkan kembali.');
    }
    if (cmd === '!promote') {
      const moved = await this.queueManager.promoteDueStandbyJobs();
      return this.sendMessage(
        jid,
        `🔄 Cek Standby Queue selesai: *${moved}* pekerjaan dipindahkan ke Active Queue.`
      );
    }
    if (cmd === '!resetcooldown') {
      if (this.queueManager.isCoolingDown) {
        return this.sendMessage(
          jid,
          '⏳ Mesin sedang dalam jeda cooling-down otomatis. Tunggu hingga selesai agar printer aman.'
        );
      }
      this.queueManager.accumulatedSheets = 0;
      return this.sendMessage(
        jid,
        '🔄 Penghitung akumulasi cooling-down di-reset ke *0/' +
        this.queueManager.cooldownSheetLimit +
        ' lembar*.'
      );
    }

    return this.sendMessage(
      jid,
      `🛠️ *PANEL DASHBOARD ADMIN TU (via WA)*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *!status* / *!dashboard* — Ringkasan mesin & 3 antrean teratas\n` +
      `• *!antrean* — Lihat semua antrean aktif\n` +
      `• *!standby* — Lihat antrean tunda (H-1)\n` +
      `• *!riwayat* — 10 riwayat selesai/gagal/batal\n` +
      `• *!batal <ID>* — Batalkan dokumen di antrean\n` +
      `• *!pause* / *!resume* — Jeda / lanjutkan cetak\n` +
      `• *!promote* — Cek manual jadwal Standby → Aktif\n` +
      `• *!resetcooldown* — Reset hitungan lembar (0/50)`
    );
  }
}

module.exports = ChatbotController;