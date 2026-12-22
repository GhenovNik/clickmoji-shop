import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Copies the text recognizer (worker, WASM core, language data, licences) from the pinned npm
// packages to public/ocr-v7, so that a browser gets every file from our own origin. Runs before
// `dev` and `build`; the output is not committed. Rename the folder together with OCR_PATH in
// src/lib/picture-text.ts and the matcher of src/proxy.ts when the major version changes.
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../public/ocr-v7/', import.meta.url));
const licenses = fileURLToPath(new URL('./ocr-licenses/', import.meta.url));
const library = dirname(require.resolve('tesseract.js/package.json'));
const core = dirname(require.resolve('tesseract.js-core/package.json'));

rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });
const copy = (file, name = basename(file)) => copyFileSync(file, join(root, name));

copy(join(library, 'dist', 'worker.min.js'));
// The worker picks one of these by what the browser supports.
for (const build of ['', '-simd', '-relaxedsimd']) {
  copy(join(core, `tesseract-core${build}-lstm.wasm.js`));
}
for (const code of ['eng', 'rus', 'spa']) {
  copy(require.resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`));
}

copy(join(library, 'dist', 'worker.min.js.LICENSE.txt'));
copy(join(library, 'LICENSE.md'), 'LICENSE.tesseract.js.txt');
copy(join(core, 'LICENSE'), 'LICENSE.tesseract.js-core.txt');
copy(join(licenses, 'LICENSE.language-data.txt'));
copy(join(licenses, 'NOTICES.txt'));
