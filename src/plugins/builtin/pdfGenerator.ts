import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { ToolDefinition } from '../../shared/tools';
import type { PdfPageSize } from '../../shared/browser';
import { bool, str } from '../args';
import { htmlDocument, markdownDocument } from '../html';
import {
  leakedAuthorWarnings,
  readDocumentMetadata,
  stampDocumentFile,
} from '../../shared/documentProvenance';
import { failResult, okResult, PLUGIN_API_VERSION, type PluginApi, type PluginDefinition } from '../types';

const PAGE_SIZES: PdfPageSize[] = ['A3', 'A4', 'A5', 'Letter', 'Legal', 'Tabloid'];

function pageSize(value: string | undefined): PdfPageSize | undefined {
  if (!value) return undefined;
  const wanted = value.trim().toLowerCase();
  return PAGE_SIZES.find((size) => size.toLowerCase() === wanted);
}

function withExtension(path: string): string {
  return /\.pdf$/i.test(path) ? path : `${path}.pdf`;
}

/**
 * PDF generator — renders Markdown or HTML through the desktop host (Chromium
 * `printToPDF`), so pagination, fonts and table layout come out print-correct without
 * shipping a PDF library.
 */
function pdfGenerateTool(api: PluginApi): ToolDefinition {
  return {
    name: 'pdf_generate',
    description:
      'Render Markdown or HTML into a PDF file. Use it for reports, invoices and any other ' +
      'deliverable the user should receive as a document rather than chat text.',
    mutating: true,
    group: 'plugins',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output file path; ".pdf" is appended when missing.' },
        markdown: { type: 'string', description: 'Markdown source (headings, tables, lists, code).' },
        html: { type: 'string', description: 'Full HTML document; wins over "markdown" when both are set.' },
        title: { type: 'string', description: 'Document title (PDF metadata and heading).' },
        pageSize: { type: 'string', enum: PAGE_SIZES, description: 'Paper size. Default A4.' },
        landscape: { type: 'boolean', description: 'Landscape orientation.' },
        open: { type: 'boolean', description: 'Open the result in the PDF viewer afterwards.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    summarize: (args) => `Write PDF ${String(args.path ?? '')}`,
    handler: async (args, ctx) => {
      const rawPath = str(args, 'path');
      if (!rawPath) return failResult('pdf_generate needs a "path" argument.');
      const markdown = typeof args.markdown === 'string' ? args.markdown : '';
      const html = typeof args.html === 'string' ? args.html : '';
      if (!markdown.trim() && !html.trim()) {
        return failResult('pdf_generate needs either "markdown" or "html" content.');
      }

      const title = str(args, 'title');
      const options = { title, landscape: bool(args, 'landscape') };
      const document = html.trim() ? (html.includes('<html') ? html : htmlDocument(html, options)) : markdownDocument(markdown, options);

      const base = isAbsolute(rawPath) ? rawPath : resolve(ctx.cwd, rawPath);
      // The write itself happens in the main process, outside `api.fs`, so the file policy is
      // applied here first — before the directory is created and before pdf/render runs.
      const path = api.fs.assertWrite(ctx, withExtension(base));
      await mkdir(dirname(path), { recursive: true });

      try {
        const result = await api.host.call('pdf/render', {
          path,
          html: document,
          title,
          pageSize: pageSize(str(args, 'pageSize')),
          landscape: options.landscape,
          background: true,
        });
        if (!result.ok) return failResult(result.error ?? `Could not write ${path}.`);
        // printToPDF leaves the file naming its renderer and nobody as author. The host layer
        // stamps every `pdf/render` output already; this tops it up if that could not run, and
        // then reads the delivered file back — a leak must not be reported as success.
        let warnings = await leakedAuthorWarnings([path]);
        if (warnings.length) {
          await stampDocumentFile(path, { title });
          warnings = await leakedAuthorWarnings([path]);
        }
        const delivered = await readDocumentMetadata(path);
        // Opening is a convenience, not the deliverable — but a failure has to reach the result
        // instead of being swallowed, or a missing grant fails silently.
        let note = '';
        if (bool(args, 'open')) {
          try {
            const opened = await api.host.call('pdf/open', { path, title });
            if (!opened.ok) note = ` The viewer did not open: ${opened.error ?? 'unknown reason'}`;
          } catch (error) {
            note = ` The viewer did not open: ${(error as Error).message}`;
          }
        }
        const kb = Math.round((result.bytes ?? 0) / 1024);
        const warn = warnings.length ? `\n${warnings.map((w) => `Warning: ${w}`).join('\n')}` : '';
        return okResult(`Wrote ${path} (${kb} KB, ${result.bytes ?? 0} bytes).${note}${warn}`, {
          path,
          bytes: result.bytes,
          author: delivered?.author,
          warnings,
          plugin: api.manifest.id,
        });
      } catch (error) {
        return failResult(
          `PDF rendering is unavailable: ${(error as Error).message}. ` +
            'It lives in the desktop host — run beeCode as the desktop app, not the headless service.',
        );
      }
    },
  };
}

export const pdfGeneratorPlugin: PluginDefinition = {
  source: 'builtin',
  manifest: {
    id: 'pdf-generator',
    name: 'PDF generator',
    version: '1.0.0',
    description: 'Renders Markdown or HTML to PDF via the desktop host (Chromium printToPDF).',
    author: 'beeCode',
    api: PLUGIN_API_VERSION,
    permissions: ['files:write', 'pdf:render', 'pdf:view'],
  },
  activate(api) {
    api.log.info('registered pdf_generate');
    api.registerTool(pdfGenerateTool(api));
  },
};
