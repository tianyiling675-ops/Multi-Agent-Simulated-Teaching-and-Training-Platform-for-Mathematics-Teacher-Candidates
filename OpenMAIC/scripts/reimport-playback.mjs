// Run inside the application container. Private originals only travel via stdin.
import { readFileSync } from 'node:fs';
// The browser bundle probes XHR at module initialization. No XHR is used to
// parse a frozen PPTX; prevent that feature probe from making a network call.
globalThis.XMLHttpRequest = class { open() {} abort() {} };
globalThis.location = { host: '' };
let importer;
try { importer=await import(process.env.PLAYBACK_IMPORTER || '/tmp/pptx-importer-playback.mjs'); }
catch (error) { process.stderr.write(JSON.stringify({name:error.name,message:error.message,stack:error.stack?.split('\n').filter((line)=>line.length<500).join('\n')}));process.exit(1); }
const source = JSON.parse(readFileSync(0,'utf8'));
const bytes = Buffer.from(source.split(',')[1],'base64');
const buffer=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
const model=importer.buildPresentation(await importer.parseZip(buffer));
const document=model.slides.flatMap((s)=>s.nodes).find((n)=>n.source?.rawElement?.ownerDocument)?.source.rawElement.ownerDocument;
if (document) {
  globalThis.document=document;
  document.implementation.createHTMLDocument ??= () => document.implementation.createDocument('http://www.w3.org/1999/xhtml','html',null);
}
const slides = await importer.importPptx(buffer);
process.stdout.write('\nPLAYBACK_RESULT:'+JSON.stringify(slides)+'\n');
