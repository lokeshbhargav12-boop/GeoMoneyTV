// Renders selected pages of a PDF to PNG using PDFKit via the JXA ObjC bridge.
// Usage: osascript -l JavaScript render_pdf.js <pdf-path> <page> [page...]
function run(argv) {
    ObjC.import('AppKit');
    ObjC.import('PDFKit');

    const path = argv[0];
    const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
    if (doc.isNil()) return 'FAILED to open ' + path;

    const out = ['pages total: ' + doc.pageCount];
    for (let i = 1; i < argv.length; i++) {
        const n = parseInt(argv[i], 10);
        const page = doc.pageAtIndex(n - 1);
        if (page.isNil()) { out.push('page ' + n + ': missing'); continue; }
        const img = page.thumbnailOfSizeForBox($.NSMakeSize(1240, 1754), $.kPDFDisplayBoxMediaBox);
        const tiff = img.TIFFRepresentation;
        const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
        const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
        const file = '/tmp/pdfpage-' + n + '.png';
        const ok = png.writeToFileAtomically(file, true);
        out.push('page ' + n + ' -> ' + file + ' ok=' + ok);
    }
    return out.join('\n');
}
