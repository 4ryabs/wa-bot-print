class PrinterRouter {
  constructor() {
    this.monochromePrinter = process.env.PRINTER_MONOCHROME || 'Printer Monokrom';
    this.colorPrinter = process.env.PRINTER_COLOR || 'Printer Warna';
  }

  selectPrinter(colorMode) {
    if (colorMode === 'color') {
      return {
        printerName: this.colorPrinter,
        printerType: 'Printer Warna'
      };
    }
    return {
      printerName: this.monochromePrinter,
      printerType: 'Printer Monokrom (Hitam Putih)'
    };
  }
}

module.exports = PrinterRouter;