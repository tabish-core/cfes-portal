import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const enabled = process.env.RUN_OBE_BROWSER_TEST === '1';
const entry = '/obe-isolation-fixture.jsx';
const workspacePath = (offering) => `/faculty/offering/${offering}/obe?step=students`;
const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
  import OBEWorkspace from '/src/pages/faculty/OBEWorkspace.jsx';
  import { ToastProvider } from '/src/context/ToastContext.jsx';
  createRoot(document.getElementById('root')).render(
    <BrowserRouter>
      <Link id="next-offering" to="${workspacePath('second')}" state={{ courseId: 'course-first' }}>Second offering</Link>
      <ToastProvider>
        <Routes>
          <Route path="/faculty/offering/:offeringId/obe" element={<OBEWorkspace />} />
        </Routes>
      </ToastProvider>
    </BrowserRouter>
  );
`;

test('switching offerings discards a delayed roster and saves to the new offering',
  { skip: !enabled, timeout: 30000 }, async (t) => {
    const { launchBrowser } = require('../../../server/services/documentService/launchBrowser');
    const requests = [];
    let sendFirstRoster;
    const firstRosterRequested = new Promise((resolve) => {
      sendFirstRoster = resolve;
    });
    const server = await createServer({
      configFile: false,
      root: fileURLToPath(new URL('../../', import.meta.url)),
      define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('/api') },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'obe-isolation-fixture',
          resolveId(id) { if (id === entry) return id; },
          load(id) { if (id === entry) return fixture; },
          configureServer(vite) {
            vite.middlewares.use((req, res, next) => {
              const url = new URL(req.url, 'http://localhost');
              if (url.pathname.startsWith('/faculty/')) {
                res.setHeader('Content-Type', 'text/html');
                res.end(`<div id="root"></div><script type="module" src="${entry}"></script>`);
                return;
              }
              if (!url.pathname.startsWith('/api/')) return next();
              const send = (data, status = 200) => {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data }));
              };
              const name = url.pathname.split('/').at(-1);
              if (url.pathname.startsWith('/api/offerings/')) {
                send({ offering: { _id: name, course: { _id: `course-${name}`, courseName: name } } });
                return;
              }
              requests.push([req.method, url.pathname, url.searchParams.get('offeringId')]);
              const student = (course) => ({ _id: course, registrationNo: '001', studentName: `${course} roster` });
              if (url.pathname === '/api/obe/course-first/students') {
                sendFirstRoster(() => send([student('First')]));
              } else if (url.pathname === '/api/obe/course-second/students') {
                if (req.method === 'POST') {
                  let body = '';
                  req.on('data', (chunk) => { body += chunk; });
                  req.on('end', () => send({ _id: 'added', ...JSON.parse(body) }, 201));
                } else {
                  send([student('Second')]);
                }
              } else {
                send(null, 404);
              }
            });
          },
        },
        react(),
      ],
    });
    t.after(() => server.close());
    await server.listen();

    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${workspacePath('first')}`);
    const releaseFirstRoster = await firstRosterRequested;
    await page.click('#next-offering');
    await page.waitForFunction(() => document.body.textContent.includes('Second roster'));

    const delayedResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/obe/course-first/students');
    releaseFirstRoster();
    await delayedResponse;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const content = await page.$eval('.obe-content-area', (element) => element.textContent);
    assert.match(content, /Second roster/);
    assert.doesNotMatch(content, /First roster/);

    await page.type('[aria-label="Student Registration Number"]', '002');
    await page.type('[aria-label="Student Full Name"]', 'Second student added');
    await page.click('.obe-add-student-form button[type="submit"]');
    await page.waitForFunction(() => document.body.textContent.includes('Second student added'));
    assert.deepEqual(requests, [
      ['GET', '/api/obe/course-first/students', 'first'],
      ['GET', '/api/obe/course-second/students', 'second'],
      ['POST', '/api/obe/course-second/students', 'second'],
    ]);
  });
