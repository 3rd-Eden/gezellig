import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { gfmHeadingId } from 'marked-gfm-heading-id';

const site = dirname(fileURLToPath(import.meta.url));
const root = resolve(site, '..');
const dist = join(site, 'dist');
const [major, minor] = process.versions.node.split('.').map(Number);

if (major < 22 || (major === 22 && minor < 13)) {
  throw new Error('The preview requires Node.js 22.13 or newer.');
}

await rm(dist, { recursive: true, force: true });

const files = [
  'LICENSE',
  'docs/site.css',
  'docs/site.js',
  'docs/house.svg',
  'docs/assets/wordmark.webp',
  'docs/assets/gabber.webp',
  'docs/assets/preview.png',
  'docs/assets/fonts/anton-LICENSE.txt',
  'docs/assets/fonts/anton.woff2',
  'docs/assets/fonts/ibm-plex-mono-LICENSE.txt',
  'docs/assets/fonts/ibm-plex-mono.woff2',
  'docs/assets/fonts/space-grotesk-LICENSE.txt',
  'docs/assets/fonts/space-grotesk.woff2',
  'docs/assets/sleeves/codex.png',
  'docs/assets/sleeves/grok.png',
  'docs/assets/sleeves/openai.png',
  'docs/assets/sounds/codex.mp3',
  'docs/assets/sounds/grok.mp3',
  'docs/assets/sounds/openai.mp3',
  'assets/gezellig.png',
  'assets/route.gif',
  'assets/editors.webp',
  'examples/gezellig.config.js',
  'examples/litellm-key.mjs',
  'src/providers/retail/bots.js'
];
const destinations = files.map(file => join(dist, file.replace(/^docs\//, '')));
await Promise.all([...new Set(destinations.map(dirname))].map(directory => mkdir(directory, { recursive: true })));
await Promise.all(files.map((file, index) => copyFile(join(root, file), destinations[index])));

const guides = new Map([
  ['README.md', 'Project README'],
  ['USAGE.md', 'Operator guide'],
  ['CONTRIBUTING.md', 'Contributor guide']
]);

// GitHub Pages serves docs/ directly. The offline preview includes the guides and artwork.
const index = await readFile(join(site, 'index.html'), 'utf8');
let preview = index.replaceAll('https://raw.githubusercontent.com/3rd-Eden/gezellig/main/assets/', './assets/');

const renderer = new Marked(gfmHeadingId(), {
  walkTokens(token) {
    if (token.type === 'link' && guides.has(token.href.split('#', 1)[0])) {
      token.href = token.href.replace('.md', '.html');
    }
  }
});

for (const [source, title] of guides) {
  const pageName = source.replace('.md', '.html');
  preview = preview.replaceAll(`https://github.com/3rd-Eden/gezellig/blob/main/${source}`, `./${pageName}`);
  const markdown = await readFile(join(root, source), 'utf8');
  const html = renderer.parse(markdown);
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Gezellig</title>
  <link rel="icon" href="./house.svg" type="image/svg+xml">
  <link rel="stylesheet" href="./site.css">
</head>
<body>
  <header class="masthead wrap"><a class="brand" href="./index.html"><img src="./house.svg" width="36" height="36" alt="">Gezellig</a><nav aria-label="Reference navigation"><a href="./index.html#reference">Return to reference</a></nav></header>
  <main class="guide wrap">${html}</main>
  <footer class="wrap"><a href="./index.html">Return to preview</a></footer>
</body>
</html>
`;
  await writeFile(join(dist, pageName), page);
}

await writeFile(join(dist, 'index.html'), preview);
console.log('Portable preview built in docs/dist/');
