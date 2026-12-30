/** @fileoverview scripts/copy-pdf-cmaps.ts — Ship PDF.js character maps and their license with the compiled service. */
import { cp } from 'node:fs/promises';

const maps = new URL('./cmaps/', import.meta.resolve('pdfjs-dist/package.json'));
await cp(maps, new URL('../dist/cmaps/', import.meta.url), { recursive: true });
