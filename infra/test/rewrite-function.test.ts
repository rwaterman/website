import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFunctionCode } from '../lib/site-stack.ts';

const handler = new Function(`${buildFunctionCode(true, 'site.example', 'razewing.site.example')}; return handler;`)();
const ask = (host: string, uri: string) => handler({ request: { uri, headers: { host: { value: host } } } });

test('the game address opens the game page and serves its files', () => {
  assert.equal(ask('razewing.site.example', '/').uri, '/fun/games/razewing/index.html');
  assert.equal(ask('razewing.site.example', '/razewing/razewing.js').uri, '/razewing/razewing.js');
  assert.equal(ask('razewing.site.example', '/_astro/page.css').uri, '/_astro/page.css');
});

test('other pages asked for on the game address go to the site', () => {
  for (const uri of ['/fun', '/contact/']) {
    const answer = ask('razewing.site.example', uri);
    assert.equal(answer.statusCode, 302);
    assert.equal(answer.headers.location.value, `https://site.example${uri}`);
  }
});

test('the site itself is unchanged', () => {
  assert.equal(ask('site.example', '/').uri, '/index.html');
  assert.equal(ask('site.example', '/fun').uri, '/fun/index.html');
  assert.equal(ask('www.site.example', '/fun').statusCode, 301);
});
