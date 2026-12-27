const { v4: uuidv4 } = require('uuid');

class PrintRequest {
  constructor({
    id = uuidv4().slice(0, 8).toUpperCase(),
    senderJid,
    senderName = 'Guru',
    files = [],
    instructionText = '',
    copies = null,
    copiesSource = null,
    pageNumbers = null,
    pageRangeLabel = null,
    pageCount = 1,
    paperSize = 'F4',
    colorMode = 'monochrome',
    layoutMode = 'normal',
    urgencyLevel = 'hari_ini',
    priorityScore = 2,
    queueType = 'ACTIVE',
    activateAt = null,
    targetPrinter = null,
    status = 'PENDING'
  } = {}) {
    this.id = id;
    this.senderJid = senderJid;
    this.senderName = senderName;
    this.files = files;
    this.instructionText = instructionText;
    this.copies = copies;
    this.copiesSource = copiesSource;
    this.pageNumbers = pageNumbers;
    this.pageRangeLabel = pageRangeLabel;
    this.pageCount = pageCount;
    this.paperSize = paperSize;
    this.colorMode = colorMode;
    this.layoutMode = layoutMode;
    this.urgencyLevel = urgencyLevel;
    this.priorityScore = priorityScore;
    this.queueType = queueType;
    this.activateAt = activateAt;
    this.targetPrinter = targetPrinter;
    this.processedPdf = null;
    this.status = status;
    this.errorMessage = null;
  }

  getTotalSheets() {
    return (this.copies || 1) * (this.pageCount || 1);
  }
}

module.exports = PrintRequest;