const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const { PDFDocument, PageSizes } = require('pdf-lib');
const JSZip = require('jszip');
const { CFB } = require('xlsx');

const run = promisify(execFile);
const OFFICE_FILTERS = {
  doc: 'writer_pdf_Export', docx: 'writer_pdf_Export',
  ppt: 'impress_pdf_Export', pptx: 'impress_pdf_Export',
  xls: 'calc_pdf_Export', xlsx: 'calc_pdf_Export',
};

const fileError = (message, statusCode = 422) => Object.assign(new Error(message), { statusCode });

const officeExecutable = () => {
  if (process.env.SOFFICE_PATH) return process.env.SOFFICE_PATH;
  if (process.platform !== 'win32') return 'soffice';
  return [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean)
    .map((directory) => path.join(directory, 'LibreOffice', 'program', 'soffice.com'))
    .find(existsSync) || 'soffice.com';
};

const detectFormat = async (bytes) => {
  if (bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) return 'pdf';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';

  if (bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'))) {
    let entries;
    try {
      entries = CFB.read(bytes, { type: 'buffer' }).FileIndex;
    } catch {
      throw fileError('The legacy Office file is corrupt.');
    }
    const names = new Set(entries.map(({ name }) => name));
    const word = entries.find(({ name }) => name === 'WordDocument')?.content;
    const encryptedWord = word?.length > 10 && (word[11] & 1);
    if (names.has('EncryptedPackage') || names.has('EncryptedSummary') || encryptedWord) {
      throw fileError('The Office file is encrypted or password-protected.');
    }
    if (word) return 'doc';
    if (names.has('PowerPoint Document')) return 'ppt';
    if (names.has('Workbook') || names.has('Book')) return 'xls';
  }

  const zipSignature = bytes.subarray(0, 4).toString('hex');
  if (['504b0304', '504b0506', '504b0708'].includes(zipSignature)) {
    let archive;
    try {
      archive = await JSZip.loadAsync(bytes);
    } catch {
      throw fileError('The Office file or ZIP archive is corrupt or encrypted.');
    }
    if (archive.file('[Content_Types].xml')) {
      if (archive.file('word/document.xml')) return 'docx';
      if (archive.file('ppt/presentation.xml')) return 'pptx';
      if (archive.file('xl/workbook.xml')) return 'xlsx';
    }
    throw fileError('ZIP archives and other unrecognized packaged formats are unsupported.');
  }
  throw fileError('Unsupported or unrecognized file format. Supported formats are PDF, Word, PowerPoint, Excel, JPEG, and PNG.');
};

const convertOffice = async (bytes, format, { signal, maxBytes }) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cfes-office-'));
  const profile = path.join(directory, 'profile');
  const input = path.join(directory, `input.${format}`);
  const output = path.join(directory, 'input.pdf');
  try {
    await fs.writeFile(input, bytes);
    await fs.mkdir(path.join(profile, 'user'), { recursive: true });
    await fs.writeFile(path.join(profile, 'user', 'registrymodifications.xcu'),
      `<?xml version="1.0" encoding="UTF-8"?>
      <oor:items xmlns:oor="http://openoffice.org/2001/registry">
        <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
          <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
        </item>
      </oor:items>`);

    let result;
    try {
      result = await run(officeExecutable(), [
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        '--headless', '--norestore', '--convert-to', `pdf:${OFFICE_FILTERS[format]}`,
        '--outdir', directory, input,
      ], { windowsHide: true, signal, timeout: 60_000, maxBuffer: 256 * 1024 });
    } catch (error) {
      if (error.code === 'ENOENT') throw fileError('LibreOffice is unavailable on the server.', 503);
      if (error.killed || signal?.aborted) throw fileError('Office conversion timed out.', 504);
      result = error;
    }

    const diagnostics = `${result.stdout || ''} ${result.stderr || ''}`;
    if (/password|encrypt/i.test(diagnostics)) throw fileError('The Office file is encrypted or password-protected.');
    const outputInfo = await fs.stat(output).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      throw fileError('LibreOffice could not read the file. It may be corrupt, password-protected, or use unsupported features.');
    });
    if (outputInfo.size > maxBytes) throw fileError('The converted PDF exceeds the export size limit.', 413);
    return await fs.readFile(output);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
};

const imageToPDF = async (bytes, format) => {
  // Read PNG dimensions before decoding to bound the memory required for highly compressed images.
  if (format === 'png' && bytes.length >= 24 && bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 25_000_000) {
    throw fileError('The image exceeds the 25 megapixel export limit.', 413);
  }
  const pdf = await PDFDocument.create();
  try {
    const image = await (format === 'png' ? pdf.embedPng(bytes) : pdf.embedJpg(bytes));
    if (!image.width || !image.height) throw new Error('Invalid image dimensions');
    const page = pdf.addPage(PageSizes.Letter);
    const { width, height } = page.getSize();
    const size = image.scaleToFit(width - 48, height - 48);
    page.drawImage(image, { ...size, x: (width - size.width) / 2, y: (height - size.height) / 2 });
    return await pdf.save();
  } catch {
    throw fileError('The image is corrupt or could not be decoded.');
  }
};

const convertCourseFileToPDF = async (bytes, options) => {
  const format = await detectFormat(bytes);
  if (format === 'pdf') return bytes;
  if (format === 'png' || format === 'jpg') return imageToPDF(bytes, format);
  return convertOffice(bytes, format, options);
};

module.exports = { convertCourseFileToPDF };
