import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import pkg from 'gezellig/package.json' with { type: 'json' };

const allowed = [
  '@clack/prompts',
  '@cursor/sdk',
  '@heyputer/puter.js',
  '@microsoft/copilot-sdk',
  '@modelcontextprotocol/server',
  '@openai/codex',
  'ai-sdk-cost-calculator',
  'cli-storage',
  'diagnostics',
  'discover-ai',
  'eventsource-encoder',
  'fastify',
  'openai',
  'semver',
  'send-help',
  'shrubbery',
  'strip-bom-stream',
  'yeast',
  'zod'
];

test('dependencies are only the named packages', async function dependencies() {
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), allowed);
  assert.equal(pkg.dependencies['@clack/prompts'], '1.9.0');
  assert.equal(pkg.dependencies['eventsource-encoder'], '2.0.0');
  assert.equal(pkg.dependencies.semver, '7.8.6');
  assert.equal(pkg.dependencies['strip-bom-stream'], '5.0.0');
  assert.equal(pkg.dependencies.zod, '4.6.7');
  assert.equal(pkg.dependencies['cli-storage'], '1.0.0');
  assert.equal(pkg.dependencies['openai'], '7.82.1');
  assert.equal(pkg.dependencies['ai-sdk-cost-calculator'], '7.3.2');
  assert.equal(pkg.dependencies['@modelcontextprotocol/server'], '2.6.0');
  assert.equal(pkg.dependencies['@heyputer/puter.js'], '2.6.3');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.bin.gezellig, 'src/bin.js');
  assert.equal(pkg.engines.node, '>=22.13');
});

test('source does not import a second stack', async function sources() {
  const entries = await readdir(new URL('../src/', import.meta.url), { recursive: true, withFileTypes: true });
  const forbidden = [
    'supply',
    'dotenv',
    'cors',
    'helmet',
    'winston',
    'dotfig',
    'portless',
    '@godaddy/hostfile',
    'close-with-grace',
    '@fastify'
  ];
  for (const file of entries) {
    if (!file.isFile() || !file.name.endsWith('.js')) continue;
    const path = join(file.parentPath, file.name);
    const tree = parse(await readFile(path, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    const imports = new Set();
    function moduleSource({ source }) {
      if (source?.type === 'Literal') imports.add(source.value);
      if (source?.type === 'TemplateLiteral') imports.add(source.quasis[0].value.cooked);
    }

    simple(tree, {
      ImportDeclaration: moduleSource,
      ImportExpression: moduleSource,
      ExportNamedDeclaration: moduleSource,
      ExportAllDeclaration: moduleSource,
      CallExpression({ callee, arguments: args }) {
        if (callee.name === 'require' || callee.property?.name === 'resolve') moduleSource({ source: args[0] });
      }
    });

    let importsSdk = false;
    for (const id of imports) {
      if (typeof id !== 'string') continue;
      const blocked = forbidden.some(name => id === name || id.startsWith(name + '/'));
      assert.equal(blocked, false, `${path} imports ${id}`);
      if (id === '@cursor/sdk' || id.startsWith('@cursor/sdk/')) importsSdk = true;
    }

    assert.equal(importsSdk, path.endsWith(join('providers', 'registry.js')), path);
  }
});

test('the installed package does not need a sibling checkout', async function standalone() {
  for (const spec of Object.values(pkg.dependencies)) assert.doesNotMatch(spec, /^(file:|link:|workspace:)/);
});
