#!/usr/bin/env bash
set -euo pipefail

npm install

# The production launcher uses the Chromium shipped by npm by default.
# Preserve the cache download when a configured browser path needs it.
if [[ -n "${CHROME_EXECUTABLE_PATH:-}" && ! -x "$CHROME_EXECUTABLE_PATH" ]]; then
  echo ">>> Installing Puppeteer Browser in project directory..."
  npx puppeteer browsers install chrome
fi

echo ">>> Bundling LibreOffice and fonts for Render's native runtime..."
runtime_dir=.cache/render-pdf
mkdir -p .cache
build_dir=$(mktemp -d .cache/render-pdf-build.XXXXXX)
trap 'rm -rf -- "$build_dir"' EXIT
office_root="$build_dir/runtime"
mkdir -p "$build_dir/lists/partial" "$build_dir/archives/partial" "$office_root"

# Resolve and verify Debian packages with APT using writable, project-local
# directories. Extract them into the deploy artifact without needing sudo.
cat > "$build_dir/apt.conf" <<'APT'
#clear APT::Update::Pre-Invoke;
#clear APT::Update::Post-Invoke;
#clear APT::Update::Post-Invoke-Success;
APT
apt_options=(
  -c "$build_dir/apt.conf"
  -o "Dir::State::lists=$PWD/$build_dir/lists"
  -o "Dir::Cache::archives=$PWD/$build_dir/archives"
  -o 'Dir::Cache::pkgcache='
  -o 'Dir::Cache::srcpkgcache='
  -o 'Debug::NoLocking=true'
  -o 'Acquire::Languages=none'
)
apt-get "${apt_options[@]}" -o 'APT::Update::Error-Mode=any' update
apt-get "${apt_options[@]}" --yes --download-only --no-install-recommends --no-remove --reinstall install \
  libreoffice-core libreoffice-common libreoffice-writer libreoffice-calc libreoffice-impress \
  fonts-liberation fonts-crosextra-carlito fonts-crosextra-caladea fonts-dejavu-core fonts-noto-core

for package in "$build_dir"/archives/*.deb; do
  dpkg-deb --extract "$package" "$office_root"
done

# Package extraction skips Debian's maintainer scripts. Point LibreOffice at
# its extracted registry and keep packaged config symlinks inside the bundle.
share="$office_root/usr/lib/libreoffice/share"
if [[ -d "$share/.registry" && ( ! -d "$share/registry" || -L "$share/registry" ) ]]; then
  ln -sfnT .registry "$share/registry"
fi
while IFS= read -r -d '' link; do
  target=$(readlink -- "$link")
  if [[ "$target" == /* && ( -e "$office_root$target" || -L "$office_root$target" ) ]]; then
    relative_target=$(realpath -ms --relative-to="$(dirname -- "$link")" "$office_root$target")
    ln -sfnT -- "$relative_target" "$link"
  fi
done < <(find "$office_root" -type l -print0)

# Bookworm's UNO bootstrap files also contain absolute system paths.
program="$office_root/usr/lib/libreoffice/program"
sed -i \
  -e 's@file:///usr/lib/libreoffice@${ORIGIN}/..@g' \
  -e 's@file:///etc/libreoffice/registry@${ORIGIN}/../share/registry@g' "$program/fundamentalrc"
sed -i 's@file:///etc/libreoffice/sofficerc@${ORIGIN}/../../../../etc/libreoffice/sofficerc@g' "$program/sofficerc"

cat > "$office_root/fonts.conf" <<'FONTCONFIG'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir prefix="relative">usr/share/fonts</dir>
  <cachedir prefix="xdg">fontconfig</cachedir>
</fontconfig>
FONTCONFIG

cat > "$office_root/soffice" <<'SOFFICE'
#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")" && pwd -P)
# Include LibreOffice's own libraries and Debian's BLAS/LAPACK alternatives.
for libdir in "$root"/usr/lib/*-linux-gnu "$root"/lib/*-linux-gnu \
  "$root"/usr/lib/*-linux-gnu/{blas,lapack} "$root/usr/lib/libreoffice/program"; do
  if [[ -d "$libdir" ]]; then
    export LD_LIBRARY_PATH="$libdir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
done
export FONTCONFIG_FILE="$root/fonts.conf"
exec "$root/usr/lib/libreoffice/program/soffice" "$@"
SOFFICE
chmod +x "$office_root/soffice"

rm -rf -- "$runtime_dir"
mv -- "$office_root" "$runtime_dir"

# Keep the defaults in the build artifact. Render can supply its own .env
# at startup, so load these defaults after the application's environment setup.
cat > "$runtime_dir/runtime-env.cjs" <<'RUNTIME_ENV'
const path = require('node:path');

process.env.SOFFICE_PATH ||= path.join(__dirname, 'soffice');
if (!process.env.FONTCONFIG_FILE && !process.env.FONTCONFIG_PATH) {
  process.env.FONTCONFIG_PATH = __dirname;
}
RUNTIME_ENV

# Add the hook to the deployment copy while keeping node server.js as the entry point.
node - "$runtime_dir" <<'NODE'
const fs = require('node:fs');

const runtimeDir = process.argv[2];
const entry = fs.readFileSync('server.js', 'utf8');
const envLoad = /^require\('\.\/config\/env'\);(?=\r?$)/m;
const runtimeLoad = `require('./${runtimeDir}/runtime-env.cjs');`;
if (!envLoad.test(entry)) throw new Error('Cannot find the environment setup in server.js.');
if (!entry.includes(runtimeLoad)) {
  const newline = entry.includes('\r\n') ? '\r\n' : '\n';
  fs.writeFileSync('server.js', entry.replace(envLoad, (line) => line + newline + runtimeLoad));
}
NODE
node --check server.js

echo ">>> Checking LibreOffice and the production Chromium launcher..."
NODE_ENV="${NODE_ENV:-production}" node - "$runtime_dir" <<'NODE'
require('dotenv').config();
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const runtimeDir = path.resolve(process.argv[2]);
require(path.join(runtimeDir, 'runtime-env.cjs'));
const { launchBrowser } = require('./services/documentService/launchBrowser');
const XLSX = require('xlsx');

function verifyPdf(bytes, source) {
  if (Buffer.from(bytes).subarray(0, 5).toString() !== '%PDF-') {
    throw new Error(`${source} did not produce a PDF.`);
  }
}

function verifyOffice(office) {
  const options = { encoding: 'utf8', timeout: 30000 };
  const version = execFileSync(office, ['--headless', '--version'], options);
  if (!version.startsWith('LibreOffice')) throw new Error('LibreOffice did not report a version.');
  console.log(version.trim());

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfes-pdf-check-'));
  try {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['CFES PDF build check']]), 'Check');
    const spreadsheet = path.join(tempDir, 'check.xlsx');
    XLSX.writeFile(workbook, spreadsheet);
    const profile = pathToFileURL(path.join(tempDir, 'profile')).href;
    execFileSync(office, [
      `-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf:calc_pdf_Export',
      '--outdir', tempDir, spreadsheet,
    ], options);
    verifyPdf(fs.readFileSync(path.join(tempDir, 'check.pdf')), 'LibreOffice');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyPdfTools() {
  const bundledOffice = path.join(runtimeDir, 'soffice');
  verifyOffice(bundledOffice);
  if (process.env.SOFFICE_PATH && process.env.SOFFICE_PATH !== bundledOffice) {
    verifyOffice(process.env.SOFFICE_PATH);
  }

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.setContent('<p>CFES PDF build check</p>');
    verifyPdf(await page.pdf(), 'Chromium');
  } finally {
    await browser.close();
  }
}

verifyPdfTools().catch((error) => {
  console.error('PDF build check failed:', error.message);
  process.exitCode = 1;
});
NODE
