jest.mock('../services/documentService/launchBrowser', () => ({ launchBrowser: jest.fn() }));
jest.mock('node:child_process', () => ({ execFile: jest.fn() }));

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Document, Packer, Paragraph } = require('docx');
const { PDFDocument } = require('pdf-lib');
const { launchBrowser } = require('../services/documentService/launchBrowser');
const { generateCourseChecklistPDF } = require('../services/documentService/generateCourseChecklistPDF');
const { convertCourseFileToPDF } = require('../services/documentService/convertCourseFileToPDF');
const { buildManifest } = require('../services/combinedCourseFileManifest');

test('renders the reference checklist structure, dynamic fields, Y/N cells and blank signatures', async () => {
  const page = { setContent: jest.fn(), pdf: jest.fn().mockResolvedValue(Buffer.from('rendered PDF')) };
  const browser = { newPage: jest.fn().mockResolvedValue(page), close: jest.fn() };
  launchBrowser.mockResolvedValue(browser);
  const manifest = buildManifest([{ documentType: 'CIS', status: 'synced', googleDriveFileId: 'cis' }], [], []);
  await generateCourseChecklistPDF({
    courseTitle: 'Algorithms & Data Structures', courseCode: 'CMC251', department: 'Computer Science Department', semester: 'Fall 2024',
  }, manifest);
  const html = page.setContent.mock.calls[0][0];
  expect(html).toContain('Algorithms &amp; Data Structures');
  expect(html).toContain('CMC251');
  expect(html).toContain('Computer Science Department');
  expect(html).toContain('(Fall 2024)');
  expect(html).toContain('src="data:image/png;base64,');
  expect(html.match(/Attach Page Separator here/g)).toHaveLength(3);
  expect(html).toMatch(/Course Information Sheet<\/td><td class="status">\[Y\]/);
  expect(html).toMatch(/Weekly Plan<\/td><td class="status">\[Y\]/);
  expect(html).toMatch(/Course Control Report<\/td><td class="status">\[N\]/);
  expect(html.match(/Signature: <span><\/span>/g)).toHaveLength(2);
  expect(page.pdf).toHaveBeenCalledWith(expect.objectContaining({ format: 'Letter', printBackground: true }));
  expect(browser.close).toHaveBeenCalled();
});

test('converts an uploaded DOCX by detected content using the LibreOffice Writer PDF filter', async () => {
  const word = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Test course file')] }] }));
  let temporaryDirectory;
  execFile.mockImplementation((command, args, options, callback) => {
    (async () => {
      temporaryDirectory = args[args.indexOf('--outdir') + 1];
      expect(args).toContain('pdf:writer_pdf_Export');
      expect(args).toContain('--headless');
      expect(await fs.readFile(path.join(temporaryDirectory, 'input.docx'))).toEqual(word);
      const pdf = await PDFDocument.create();
      pdf.addPage();
      await fs.writeFile(path.join(temporaryDirectory, 'input.pdf'), await pdf.save());
    })().then(() => callback(null, { stdout: '', stderr: '' }), callback);
  });
  const bytes = await convertCourseFileToPDF(word, { maxBytes: 25 * 1024 * 1024 });
  expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  await expect(fs.stat(temporaryDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['logo.png', 'obelogo.jpg'])('converts the %s image to one PDF page without an Office subprocess', async (filename) => {
  execFile.mockClear();
  const bytes = await fs.readFile(path.join(__dirname, '../services/documentService/assets', filename));
  const result = await PDFDocument.load(await convertCourseFileToPDF(bytes));
  expect(result.getPageCount()).toBe(1);
  expect(result.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  expect(execFile).not.toHaveBeenCalled();
});
