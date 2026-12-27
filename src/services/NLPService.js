const fs = require('fs');
const path = require('path');

class NLPService {
  constructor(configPath = path.join(process.cwd(), 'config', 'classes.json')) {
    this.classConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    this.totalLevelStudents = Object.values(this.classConfig.classes).reduce((a, b) => a + b, 0);
  }

  cleanText(text = '') {
    return String(text || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .trim();
  }

  hasPrintCommand(text = '') {
    const lower = this.cleanText(text).toLowerCase();
    return /\b(print|gandakan|cetak|ngeprint|fotokopi|copy)\b/i.test(lower);
  }

  hasCanvaOrUrlLink(text = '') {
    return /(https?:\/\/[^\s]+|canva\.com)/i.test(this.cleanText(text));
  }

  hasExplicitColor(text = '') {
    return /\b(hitam\s*putih|bw|b\/w|h\/p|monokrom|monochrome|tidak\s*warna|tanpa\s*warna|grayscale|warna|berwarna|color|colour|full\s*color)\b/i.test(this.cleanText(text));
  }

  hasExplicitPaper(text = '') {
    return /\b(a4|f4|folio)\b/i.test(this.cleanText(text));
  }

  hasExplicitLayout(text = '') {
    return /\b(2[\s-]*in[\s-]*1|2\s*halaman\s*1\s*lembar|dua\s*dalam\s*satu|2in1|split|setengah\s*halaman|potong\s*dua|belah\s*dua|normal|biasa|1[\s-]*in[\s-]*1)\b/i.test(this.cleanText(text));
  }

  extractClockTime(text = '') {
    const lower = this.cleanText(text).toLowerCase();

    // 1. Format "jam setengah 10" / "pukul setengah 2 siang" -> 09:30 / 13:30
    const halfMatch = lower.match(
      /\b(?:jam|pukul|pkl\.?)\s*(?:setengah|stgh|1\/2)\s*(\d{1,2})(?:\s*(pagi|siang|sore|malam|wib))?\b/i
    );
    if (halfMatch) {
      let rawHour = parseInt(halfMatch[1], 10);
      const period = (halfMatch[2] || '').toLowerCase();
      if (rawHour >= 1 && rawHour <= 24) {
        if (period === 'siang' && rawHour >= 1 && rawHour <= 5) rawHour += 12;
        else if (period === 'sore' && rawHour >= 1 && rawHour <= 6) rawHour += 12;
        else if (period === 'malam' && rawHour >= 1 && rawHour <= 11) rawHour += 12;
        else if (!period && rawHour >= 1 && rawHour <= 5) rawHour += 12;

        const hour = (rawHour - 1 + 24) % 24;
        return { hour, minute: 30 };
      }
    }

    // 2. Format "jam 9", "jam 10", "jam 09.30", "jam 9:15", "pukul 10an", "jam 1 siang"
    const exactMatch = lower.match(
      /\b(?:jam|pukul|pkl\.?)\s*(?!ke\b)(\d{1,2})(?:[:.](\d{2}))?(?:-?an)?(?:\s*(pagi|siang|sore|malam|wib))?\b/i
    );
    if (exactMatch) {
      let hour = parseInt(exactMatch[1], 10);
      const minute = exactMatch[2] ? parseInt(exactMatch[2], 10) : 0;
      const period = (exactMatch[3] || '').toLowerCase();

      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        if (period === 'siang' && hour >= 1 && hour <= 5) hour += 12;
        else if (period === 'sore' && hour >= 1 && hour <= 6) hour += 12;
        else if (period === 'malam' && hour >= 1 && hour <= 11) hour += 12;
        else if (!period && hour >= 1 && hour <= 5) hour += 12;

        return { hour, minute };
      }
    }

    return null;
  }

  hasExplicitUrgency(text = '') {
    const cleaned = this.cleanText(text);
    return (
      /\b(segera|urgent|darurat|jam ini|sekarang|cepat|buru-buru|dadakan|asap|hari ini|siang ini|sore ini|nanti siang|besok|lusa|pekan depan|minggu depan)\b/i.test(cleaned) ||
      this.extractClockTime(cleaned) !== null
    );
  }

  hasExplicitSpec(text = '') {
    return (
      this.hasExplicitColor(text) ||
      this.hasExplicitPaper(text) ||
      this.hasExplicitLayout(text) ||
      this.hasExplicitUrgency(text)
    );
  }

  extractCopies(text = '') {
    const lower = this.cleanText(text).toLowerCase();

    // 1. Prioritas Utama: Jumlah eksplisit (termasuk "kali" dan "2x")
    const explicitPatterns = [
      /\b(\d+)\s*(salinan|rangkap|copy|kopi|lembar|pcs|buah|eksemplar|set|kali|x)\b/i,
      /\b(sebanyak|jumlah|sejumlah)\s*(\d+)\b/i,
      /(?:^|[^\d])[:=]\s*(\d+)\b/,
      /^\s*(\d+)\s*$/
    ];

    for (const pattern of explicitPatterns) {
      const match = lower.match(pattern);
      if (match) {
        const rawNum = match[1] && /^\d+$/.test(match[1]) ? match[1] : match[2];
        const num = parseInt(rawNum, 10);
        if (num > 0 && num <= 2000) {
          return { copies: num, source: `eksplisit (${num} salinan)` };
        }
      }
    }

    // 2. Prioritas Kedua: Nama kelas spesifik (mendukung "2C" maupun "2 C")
    const matchedClasses = [];
    let sumClasses = 0;
    for (const [className, studentCount] of Object.entries(this.classConfig.classes)) {
      const flexibleClass = className.toLowerCase().replace(/(\d+)([a-z]+)/g, '$1\\s*$2');
      const regex = new RegExp(`\\b(?:kelas\\s*)?${flexibleClass}\\b`, 'i');
      if (regex.test(lower)) {
        matchedClasses.push(`${className} (${studentCount})`);
        sumClasses += studentCount;
      }
    }
    if (matchedClasses.length > 0) {
      return {
        copies: sumClasses,
        source: `kelas ${matchedClasses.join(' + ')}`
      };
    }

    // 3. Prioritas Ketiga: Seluruh siswa satu level (176 siswa)
    if (/\b(sejumlah siswa|semua siswa|seluruh siswa|seluruh level|semua kelas|level\s*2|satu level|1 level)\b/i.test(lower)) {
      return {
        copies: this.totalLevelStudents,
        source: `seluruh ${this.classConfig.levelName} (${this.totalLevelStudents} siswa)`
      };
    }

    // 4. Prioritas Keempat: Satu kelas tanpa nama -> default 30
    if (/\b(kelasku\s*aja|kelasku|satu kelas|1 kelas|sekelas)\b/i.test(lower)) {
      const def = this.classConfig.defaultSingleClass;
      return {
        copies: def,
        source: `bawaan 1 kelas (${def} salinan)`
      };
    }

    return { copies: null, source: null };
  }

  parseNumberList(rangeStr = '') {
    const nums = [];
    const seen = new Set();
    const normalized = this.cleanText(rangeStr)
      .toLowerCase()
      .replace(/\b(dan)\b|&/g, ',')
      .replace(/\s*(?:sampai(?:\s+dengan)?|s\/?d|–|—)\s*/g, '-');

    const tokens = normalized.split(',').map((t) => t.trim()).filter(Boolean);
    for (const token of tokens) {
      const rangeMatch = token.match(/^(\d+)\s*-\s*(\d+)$/);
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1], 10);
        const end = parseInt(rangeMatch[2], 10);
        if (start >= 1 && end >= start && end - start <= 500) {
          for (let n = start; n <= end; n++) {
            if (!seen.has(n)) {
              seen.add(n);
              nums.push(n);
            }
          }
        }
      } else if (/^\d+$/.test(token)) {
        const n = parseInt(token, 10);
        if (n >= 1 && n <= 2000 && !seen.has(n)) {
          seen.add(n);
          nums.push(n);
        }
      }
    }
    return nums;
  }

  parsePageList(rangeStr = '') {
    return this.parseNumberList(rangeStr);
  }

  hasAnySpec(text = '') {
    const cleaned = this.cleanText(text);
    if (!cleaned) return false;
    return this.extractCopies(cleaned).copies !== null || this.hasExplicitSpec(cleaned);
  }

  computeSplitPoints(text, matches) {
    const splitPoints = [0];
    for (let i = 0; i < matches.length - 1; i++) {
      const prevClauseStart = splitPoints[i];
      const gapStart = matches[i].end;
      const gapEnd = matches[i + 1].start;
      const gap = text.slice(gapStart, gapEnd);

      const sepRegex = /(?:\s*,\s*(?:dan|lalu|terus|kemudian|sedangkan)\s*|\n|;|(?<!\b(?:hal|hlm|pg|dok|no|ke))\.(?=\s|$)|,|\b(?:sedangkan|lalu|terus|kemudian|dan)\b)/gi;
      const seps = [];
      let m;
      while ((m = sepRegex.exec(gap)) !== null) {
        seps.push({ start: m.index, end: m.index + m[0].length });
      }

      if (seps.length === 0) {
        splitPoints.push(gapEnd);
        continue;
      }

      let chosen = gapEnd;
      for (let k = seps.length - 1; k >= 0; k--) {
        const sep = seps[k];
        const rightPart = gap.slice(sep.end).trim();
        const leftFull = (
          text.slice(prevClauseStart, matches[i].start) +
          ' ' +
          gap.slice(0, sep.start)
        ).trim();

        const rightIsOnlyFiller = /^(?:(?:untuk|buat|yang|terus|lalu|dan|sama|sedangkan|juga|tolong|print|cetak|gandakan)\s*)*$/i.test(rightPart);
        if (rightIsOnlyFiller) {
          chosen = gapStart + sep.end;
          break;
        }

        const leftHasCopies = this.extractCopies(leftFull).copies !== null;
        const rightHasSpec = this.hasAnySpec(rightPart);
        if (leftHasCopies && rightHasSpec) {
          chosen = gapStart + sep.end;
          break;
        }
      }

      splitPoints.push(chosen);
    }
    splitPoints.push(text.length);
    return splitPoints;
  }

  // Mendeteksi multi-varian cetak pada SATU berkas tanpa kata "berkas" atau "hal"
  // Contoh: "1x warna dan untuk 2C hitam putih" -> 2 pekerjaan (1x Warna + 2C Hitam Putih)
  // Aman untuk gabungan kelas seperti "Print kelas 2A dan 2B warna" (tetap 1 pekerjaan)
  extractVariantJobs(text = '', now = new Date()) {
    const cleaned = this.cleanText(text).replace(/\b2\s*halaman\s*1\s*lembar\b/gi, '2-in-1');
    const sepRegex = /(?:\s*,\s*(?:dan|lalu|terus|kemudian|sedangkan)\s*|\n|;|(?<!\b(?:hal|hlm|pg|dok|no|ke))\.(?=\s|$)|,|\b(?:sedangkan|lalu|terus|kemudian|dan)\b)/gi;

    const rawParts = cleaned.split(sepRegex).map((p) => p.trim()).filter(Boolean);
    if (rawParts.length < 2) {
      return [];
    }

    const prefixParts = [];
    const groups = [];

    for (const part of rawParts) {
      const copyInfo = this.extractCopies(part);
      if (copyInfo.copies !== null) {
        groups.push({
          rawClause: part,
          copies: copyInfo.copies,
          copiesSource: copyInfo.source
        });
      } else if (groups.length === 0) {
        prefixParts.push(part);
      } else {
        // Potongan tanpa salinan (misal "A4" atau "2in1") menempel ke rincian sebelumnya
        groups[groups.length - 1].rawClause += `, ${part}`;
      }
    }

    if (groups.length < 2) {
      return [];
    }

    // Hanya pecah jika SEMUA rincian memiliki spesifikasi eksplisit sendiri
    // (mencegah salah pecah pada "Print kelas 2A dan 2B warna")
    const allHaveExplicitSpec = groups.every((g) => this.hasExplicitSpec(g.rawClause));
    if (!allHaveExplicitSpec) {
      return [];
    }

    const prefixText = prefixParts.join(' ');
    const defaultColor = this.hasExplicitColor(prefixText) ? this.extractColorMode(prefixText) : 'monochrome';
    const defaultPaper = this.hasExplicitPaper(prefixText) ? this.extractPaperSize(prefixText) : 'F4';
    const defaultLayout = this.hasExplicitLayout(prefixText) ? this.extractLayoutMode(prefixText) : 'normal';
    const defaultSchedule = this.hasExplicitUrgency(prefixText)
      ? this.extractUrgencyAndSchedule(prefixText, now)
      : { urgencyLevel: 'normal', priorityScore: 4, queueType: 'ACTIVE', activateAt: now };

    return groups.map((g) => {
      const schedule = this.hasExplicitUrgency(g.rawClause)
        ? this.extractUrgencyAndSchedule(g.rawClause, now)
        : defaultSchedule;

      return {
        pages: null,
        pageRangeLabel: null,
        copies: g.copies,
        copiesSource: g.copiesSource,
        colorMode: this.hasExplicitColor(g.rawClause)
          ? this.extractColorMode(g.rawClause)
          : defaultColor,
        paperSize: this.hasExplicitPaper(g.rawClause)
          ? this.extractPaperSize(g.rawClause)
          : defaultPaper,
        layoutMode: this.hasExplicitLayout(g.rawClause)
          ? this.extractLayoutMode(g.rawClause)
          : defaultLayout,
        urgencyLevel: schedule.urgencyLevel,
        priorityScore: schedule.priorityScore,
        queueType: schedule.queueType,
        activateAt: schedule.activateAt,
        rawClause: g.rawClause
      };
    });
  }

  extractPageJobs(text = '', globalColorMode = 'monochrome', globalPaperSize = 'F4', globalLayoutMode = 'normal') {
    const sanitized = this.cleanText(text).replace(/\b2\s*halaman\s*1\s*lembar\b/gi, '2-in-1');

    const copyUnitLookahead = '(?!\\s*(?:salinan|rangkap|copy|kopi|lembar|pcs|buah|eksemplar|set|kali|x|kelas)\\b)';
    const singleRange = '\\d+\\b(?:\\s*(?:-|–|—|s\\/?d|sampai(?:\\s+dengan)?)\\s*\\d+\\b)?';
    const pageRegex = new RegExp(
      `\\b(?:halaman|hal\\.?|hlm\\.?|page|pg\\.?)\\s*(${singleRange}(?:\\s*(?:,|\\bdan\\b|&)\\s*${singleRange}${copyUnitLookahead})*)`,
      'gi'
    );

    const matches = [];
    let m;
    while ((m = pageRegex.exec(sanitized)) !== null) {
      matches.push({
        fullMatch: m[0],
        rangeStr: m[1].trim(),
        start: m.index,
        end: m.index + m[0].length
      });
    }

    if (matches.length === 0) {
      return [];
    }

    const prefixBeforeFirstPage = sanitized.slice(0, matches[0].start);
    const defaultClauseColor = this.extractColorMode(prefixBeforeFirstPage);
    const defaultClausePaper = this.extractPaperSize(prefixBeforeFirstPage);
    const defaultClauseLayout = this.extractLayoutMode(prefixBeforeFirstPage);

    const getClauseColorMode = (clause) => {
      if (/\b(hitam\s*putih|bw|b\/w|h\/p|monokrom|monochrome|tidak\s*warna|tanpa\s*warna|grayscale)\b/i.test(clause)) {
        return 'monochrome';
      }
      if (/\b(warna|berwarna|color|colour|full\s*color)\b/i.test(clause)) {
        return 'color';
      }
      return defaultClauseColor;
    };

    const getClausePaperSize = (clause) => {
      if (/\b(a4)\b/i.test(clause)) return 'A4';
      if (/\b(f4|folio)\b/i.test(clause)) return 'F4';
      return defaultClausePaper;
    };

    const getClauseLayoutMode = (clause) => {
      if (/\b(2[\s-]*in[\s-]*1|2\s*halaman\s*1\s*lembar|dua\s*dalam\s*satu|2in1)\b/i.test(clause)) {
        return '2-in-1';
      }
      if (/\b(split|setengah\s*halaman|potong\s*dua|belah\s*dua)\b/i.test(clause)) {
        return 'split';
      }
      if (/\b(normal|biasa|1[\s-]*in[\s-]*1)\b/i.test(clause)) {
        return 'normal';
      }
      return defaultClauseLayout;
    };

    if (matches.length === 1) {
      const pages = this.parsePageList(matches[0].rangeStr);
      if (pages.length === 0) return [];
      const textWithoutPage = (
        sanitized.slice(0, matches[0].start) + ' ' + sanitized.slice(matches[0].end)
      ).trim();
      const { copies, source } = this.extractCopies(textWithoutPage);
      return [
        {
          pages,
          pageRangeLabel: matches[0].rangeStr,
          copies,
          copiesSource: source,
          colorMode: globalColorMode,
          paperSize: globalPaperSize,
          layoutMode: globalLayoutMode
        }
      ];
    }

    const splitPoints = this.computeSplitPoints(sanitized, matches);

    const rawJobs = [];
    for (let i = 0; i < matches.length; i++) {
      const cStart = splitPoints[i];
      const cEnd = splitPoints[i + 1];
      const mStartRel = matches[i].start - cStart;
      const mEndRel = matches[i].end - cStart;
      const clause = sanitized.slice(cStart, cEnd);
      const clauseWithoutPage = (
        clause.slice(0, Math.max(0, mStartRel)) + ' ' + clause.slice(Math.max(0, mEndRel))
      ).trim();

      const pages = this.parsePageList(matches[i].rangeStr);
      if (pages.length === 0) continue;

      const { copies, source } = this.extractCopies(clauseWithoutPage);
      rawJobs.push({
        pages,
        pageRangeLabel: matches[i].rangeStr,
        copies,
        copiesSource: source,
        colorMode: getClauseColorMode(clauseWithoutPage),
        paperSize: getClausePaperSize(clauseWithoutPage),
        layoutMode: getClauseLayoutMode(clauseWithoutPage)
      });
    }

    const hasDistinctStyle =
      new Set(rawJobs.map((j) => `${j.colorMode}|${j.paperSize}|${j.layoutMode}`)).size > 1;
    const jobsWithCopies = rawJobs.filter((j) => j.copies !== null);

    if (jobsWithCopies.length <= 1 && !hasDistinctStyle) {
      const mergedPages = [];
      const seen = new Set();
      for (const j of rawJobs) {
        for (const p of j.pages) {
          if (!seen.has(p)) {
            seen.add(p);
            mergedPages.push(p);
          }
        }
      }
      const label = rawJobs.map((j) => j.pageRangeLabel).join(', ');
      const fallback = jobsWithCopies[0] || { copies: null, copiesSource: null };
      return [
        {
          pages: mergedPages,
          pageRangeLabel: label,
          copies: fallback.copies,
          copiesSource: fallback.copiesSource,
          colorMode: globalColorMode,
          paperSize: globalPaperSize,
          layoutMode: globalLayoutMode
        }
      ];
    }

    if (jobsWithCopies.length === 0) {
      return rawJobs;
    }

    let lastCopies = jobsWithCopies[0].copies;
    let lastSource = jobsWithCopies[0].copiesSource;
    return rawJobs.map((j) => {
      if (j.copies !== null) {
        lastCopies = j.copies;
        lastSource = j.copiesSource;
        return j;
      }
      return { ...j, copies: lastCopies, copiesSource: lastSource };
    });
  }

  extractFileJobs(text = '', now = new Date()) {
    const cleaned = this.cleanText(text);
    const copyUnitLookahead = '(?!\\s*(?:salinan|rangkap|copy|kopi|lembar|pcs|buah|eksemplar|set|kali|x|kelas)\\b)';
    const singleRange = '\\d+\\b(?:\\s*(?:-|–|—|s\\/?d|sampai(?:\\s+dengan)?)\\s*\\d+\\b)?';
    const fileRegex = new RegExp(
      `\\b(?:berkas|file|dokumen|dok\\.?|lampiran)\\s*(?:ke[\\s-]*)?(${singleRange}(?:\\s*(?:,|\\bdan\\b|&)\\s*${singleRange}${copyUnitLookahead})*)`,
      'gi'
    );

    const matches = [];
    let m;
    while ((m = fileRegex.exec(cleaned)) !== null) {
      matches.push({
        fullMatch: m[0],
        rangeStr: m[1].trim(),
        start: m.index,
        end: m.index + m[0].length
      });
    }

    if (matches.length === 0) {
      return [];
    }

    const prefixBeforeFirstFile = cleaned.slice(0, matches[0].start);
    const defaultPaper = this.extractPaperSize(prefixBeforeFirstFile);
    const defaultLayout = this.extractLayoutMode(prefixBeforeFirstFile);
    const globalSchedule = this.extractUrgencyAndSchedule(cleaned, now);

    const buildParsedForClause = (clauseWithoutFile) => {
      const parsed = this.parseInstruction(clauseWithoutFile, now);
      if (!this.hasExplicitPaper(clauseWithoutFile)) {
        parsed.paperSize = defaultPaper;
      }
      if (!this.hasExplicitLayout(clauseWithoutFile)) {
        parsed.layoutMode = defaultLayout;
      }
      if (!this.hasExplicitUrgency(clauseWithoutFile)) {
        parsed.urgencyLevel = globalSchedule.urgencyLevel;
        parsed.priorityScore = globalSchedule.priorityScore;
        parsed.queueType = globalSchedule.queueType;
        parsed.activateAt = globalSchedule.activateAt;
      }
      return parsed;
    };

    if (matches.length === 1) {
      const fileIndices = this.parseNumberList(matches[0].rangeStr);
      if (fileIndices.length === 0) return [];
      const clauseWithoutFile = (
        cleaned.slice(0, matches[0].start) + ' ' + cleaned.slice(matches[0].end)
      ).trim();
      return [
        {
          fileIndices,
          fileRangeLabel: matches[0].rangeStr,
          clauseText: clauseWithoutFile,
          rawClause: cleaned,
          parsed: buildParsedForClause(clauseWithoutFile)
        }
      ];
    }

    const splitPoints = this.computeSplitPoints(cleaned, matches);

    const rawJobs = [];
    for (let i = 0; i < matches.length; i++) {
      const cStart = splitPoints[i];
      const cEnd = splitPoints[i + 1];
      const mStartRel = matches[i].start - cStart;
      const mEndRel = matches[i].end - cStart;
      const clause = cleaned.slice(cStart, cEnd);
      const clauseWithoutFile = (
        clause.slice(0, Math.max(0, mStartRel)) + ' ' + clause.slice(Math.max(0, mEndRel))
      ).trim();

      const fileIndices = this.parseNumberList(matches[i].rangeStr);
      if (fileIndices.length === 0) continue;

      rawJobs.push({
        fileIndices,
        fileRangeLabel: matches[i].rangeStr,
        clauseText: clauseWithoutFile,
        rawClause: clause.trim(),
        parsed: buildParsedForClause(clauseWithoutFile)
      });
    }

    const hasDistinctStyle =
      new Set(rawJobs.map((j) => `${j.parsed.colorMode}|${j.parsed.paperSize}|${j.parsed.layoutMode}`)).size > 1;
    const jobsWithCopies = rawJobs.filter((j) => j.parsed.copies !== null);
    const emptyClausesHaveNoSpec = rawJobs
      .filter((j) => j.parsed.copies === null)
      .every((j) => !this.hasAnySpec(j.clauseText));

    if (jobsWithCopies.length <= 1 && !hasDistinctStyle && emptyClausesHaveNoSpec) {
      const mergedIndices = [];
      const seen = new Set();
      for (const j of rawJobs) {
        for (const idx of j.fileIndices) {
          if (!seen.has(idx)) {
            seen.add(idx);
            mergedIndices.push(idx);
          }
        }
      }
      let strippedAll = cleaned;
      for (let i = matches.length - 1; i >= 0; i--) {
        strippedAll = strippedAll.slice(0, matches[i].start) + ' ' + strippedAll.slice(matches[i].end);
      }
      const cleanText = strippedAll.trim();
      return [
        {
          fileIndices: mergedIndices,
          fileRangeLabel: rawJobs.map((j) => j.fileRangeLabel).join(', '),
          clauseText: cleanText,
          rawClause: cleaned,
          parsed: this.parseInstruction(cleanText, now)
        }
      ];
    }

    return rawJobs;
  }

  extractUrgencyAndSchedule(text = '', now = new Date()) {
    const lower = this.cleanText(text).toLowerCase();
    const clock = this.extractClockTime(lower);

    // 1. Paling mendesak
    if (/\b(segera|urgent|darurat|jam ini|sekarang|cepat|buru-buru|dadakan|asap)\b/i.test(lower)) {
      return { urgencyLevel: 'segera', priorityScore: 5, queueType: 'ACTIVE', activateAt: now };
    }

    // 2. Deteksi keterangan hari eksplisit
    let explicitDay = null;
    if (/\b(pekan depan|minggu depan)\b/i.test(lower)) explicitDay = 'pekan_depan';
    else if (/\b(lusa)\b/i.test(lower)) explicitDay = 'lusa';
    else if (/\b(besok)\b/i.test(lower)) explicitDay = 'besok';
    else if (/\b(hari ini|siang ini|sore ini|nanti siang)\b/i.test(lower)) explicitDay = 'hari_ini';

    // 3. Jika guru menyebutkan jam spesifik (misal "jam 9", "jam 10", "besok jam 8")
    if (clock) {
      const pad = (n) => String(n).padStart(2, '0');
      const hhmm = `${pad(clock.hour)}:${pad(clock.minute)}`;
      let dayTag = explicitDay || 'hari_ini';
      const dayOffset =
        dayTag === 'pekan_depan' ? 7 : dayTag === 'lusa' ? 2 : dayTag === 'besok' ? 1 : 0;

      const target = new Date(now.getTime());
      target.setDate(target.getDate() + dayOffset);
      target.setHours(clock.hour, clock.minute, 0, 0);

      // Tanpa keterangan hari & jam sudah lewat > 60 menit hari ini -> anggap untuk besok
      if (!explicitDay && target.getTime() < now.getTime() - 60 * 60 * 1000) {
        dayTag = 'besok';
        target.setDate(target.getDate() + 1);
      }

      let priorityScore =
        dayTag === 'pekan_depan' ? 1 : dayTag === 'lusa' ? 2 : dayTag === 'besok' ? 3 : 4;

      // Jika jamnya hari ini dan sudah mepet / baru lewat (<= 60 menit) -> naik ke P5
      if (dayTag === 'hari_ini' && target.getTime() <= now.getTime()) {
        priorityScore = 5;
      }

      return {
        urgencyLevel: `jam_${dayTag}_${hhmm}`,
        priorityScore,
        queueType: 'ACTIVE',
        activateAt: target
      };
    }

    // 4. Tanpa jam spesifik -> urut di belakang jam-jam spesifik pada hari yang sama
    const makeDayEnd = (daysAhead, hour = 23, minute = 59) => {
      const d = new Date(now.getTime());
      d.setDate(d.getDate() + daysAhead);
      d.setHours(hour, minute, 0, 0);
      return d;
    };

    if (explicitDay === 'pekan_depan') {
      return { urgencyLevel: 'pekan_depan', priorityScore: 1, queueType: 'ACTIVE', activateAt: makeDayEnd(7) };
    }
    if (explicitDay === 'lusa') {
      return { urgencyLevel: 'lusa', priorityScore: 2, queueType: 'ACTIVE', activateAt: makeDayEnd(2) };
    }
    if (explicitDay === 'besok') {
      return { urgencyLevel: 'besok', priorityScore: 3, queueType: 'ACTIVE', activateAt: makeDayEnd(1) };
    }
    if (/\b(siang ini|nanti siang)\b/i.test(lower)) {
      return { urgencyLevel: 'hari_ini', priorityScore: 4, queueType: 'ACTIVE', activateAt: makeDayEnd(0, 13, 0) };
    }
    if (/\b(sore ini)\b/i.test(lower)) {
      return { urgencyLevel: 'hari_ini', priorityScore: 4, queueType: 'ACTIVE', activateAt: makeDayEnd(0, 15, 30) };
    }
    if (explicitDay === 'hari_ini') {
      return { urgencyLevel: 'hari_ini', priorityScore: 4, queueType: 'ACTIVE', activateAt: makeDayEnd(0) };
    }

    return { urgencyLevel: 'normal', priorityScore: 4, queueType: 'ACTIVE', activateAt: makeDayEnd(0) };
  }

  extractColorMode(text = '') {
    const lower = this.cleanText(text).toLowerCase();
    if (/\b(hitam\s*putih|bw|b\/w|h\/p|monokrom|monochrome|tidak\s*warna|tanpa\s*warna|grayscale)\b/i.test(lower)) {
      return 'monochrome';
    }
    if (/\b(warna|berwarna|color|colour|full\s*color)\b/i.test(lower)) {
      return 'color';
    }
    return 'monochrome';
  }

  extractPaperSize(text = '') {
    const lower = this.cleanText(text).toLowerCase();
    if (/\b(a4)\b/i.test(lower)) return 'A4';
    return 'F4';
  }

  extractLayoutMode(text = '') {
    const lower = this.cleanText(text).toLowerCase();
    if (/\b(2[\s-]*in[\s-]*1|2\s*halaman\s*1\s*lembar|dua\s*dalam\s*satu|2in1)\b/i.test(lower)) {
      return '2-in-1';
    }
    if (/\b(split|setengah\s*halaman|potong\s*dua|belah\s*dua)\b/i.test(lower)) {
      return 'split';
    }
    return 'normal';
  }

  parseInstruction(text = '', now = new Date()) {
    const cleaned = this.cleanText(text);
    const schedule = this.extractUrgencyAndSchedule(cleaned, now);
    const colorMode = this.extractColorMode(cleaned);
    const paperSize = this.extractPaperSize(cleaned);
    const layoutMode = this.extractLayoutMode(cleaned);
    const pageJobs = this.extractPageJobs(cleaned, colorMode, paperSize, layoutMode);
    const variantJobs = pageJobs.length === 0 ? this.extractVariantJobs(cleaned, now) : [];

    let copies = null;
    let copiesSource = null;

    if (pageJobs.length > 0) {
      if (pageJobs.every((j) => j.copies !== null)) {
        copies = pageJobs[0].copies;
        copiesSource = pageJobs[0].copiesSource;
      }
    } else if (variantJobs.length > 0) {
      copies = variantJobs[0].copies;
      copiesSource = variantJobs[0].copiesSource;
    } else {
      const extracted = this.extractCopies(cleaned);
      copies = extracted.copies;
      copiesSource = extracted.source;
    }

    return {
      hasCommand: this.hasPrintCommand(cleaned),
      hasLink: this.hasCanvaOrUrlLink(cleaned),
      copies,
      copiesSource,
      pageJobs,
      variantJobs,
      paperSize,
      colorMode,
      layoutMode,
      ...schedule
    };
  }
}

module.exports = NLPService;