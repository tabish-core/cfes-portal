const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');
const { launchBrowser } = require('./launchBrowser');

const template = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, 'templates', 'courseChecklistTemplate.hbs'), 'utf8'
));
const logo = fs.readFileSync(path.join(__dirname, 'assets', 'logo.png')).toString('base64');

const generateCourseChecklistPDF = async (courseDetails, manifest) => {
  const html = template({ ...courseDetails, ...manifest, logo });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 15_000 });
    return await page.pdf({ format: 'Letter', preferCSSPageSize: true, printBackground: true, timeout: 15_000 });
  } finally {
    await browser.close();
  }
};

module.exports = { generateCourseChecklistPDF };
