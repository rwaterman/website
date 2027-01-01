import { expect, test } from '@playwright/test';
import { trackErrors } from './helpers';

// The game lives in its own repository and is uploaded to /razewing/. These tests cover the door to it.
const GAME = '**/razewing/razewing.js';
const FAKE_GAME = `export const play = async ({ origin, trigger }) => {
  window.played = { x: origin.x, y: origin.y, trigger: trigger.matches('[data-dragon-egg]') ? 'egg' : 'tag' };
};`;

declare global {
  interface Window {
    played?: { x: number; y: number; trigger: string };
  }
}

test.describe('dragon easter egg', () => {
  test('the footer glyph starts the game where it was clicked', async ({ page }) => {
    const errors = trackErrors(page);
    await page.route(GAME, (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_GAME }));
    await page.goto('/legal');
    const glyph = page.locator('[data-dragon-egg]');
    await glyph.scrollIntoViewIfNeeded();
    const box = await glyph.boundingBox();
    if (!box) throw new Error('The glyph has no box');
    await glyph.click();
    await expect.poll(() => page.evaluate(() => window.played?.trigger)).toBe('egg');
    const played = await page.evaluate(() => window.played);
    expect(Math.abs((played?.x ?? 0) - box.x - box.width / 2)).toBeLessThan(2);
    expect(Math.abs((played?.y ?? 0) - box.y - box.height / 2)).toBeLessThan(2);
    expect(errors).toEqual([]);
  });

  test('the header tag stays invisible until hovered, then starts the game like the glyph', async ({ page }) => {
    const errors = trackErrors(page);
    await page.route(GAME, (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_GAME }));
    await page.goto('/legal');
    const tag = page.locator('[data-dragon-tag]');
    await expect(tag).toHaveCSS('opacity', '0');
    await tag.hover();
    await expect(tag).toHaveCSS('opacity', '1');
    await tag.click();
    await expect.poll(() => page.evaluate(() => window.played?.trigger)).toBe('tag');
    expect(errors).toEqual([]);
  });

  test('a game that cannot be loaded leaves the page alone', async ({ page }) => {
    await page.route(GAME, (route) => route.fulfill({ status: 404, body: '' }));
    await page.goto('/legal');
    const failed = page.waitForEvent('console', (message) => message.text().includes('the page is unchanged'));
    await page.locator('[data-dragon-egg]').click();
    await failed;
    await expect(page.locator('h1').first()).toBeVisible();
    expect(await page.evaluate(() => document.body.getAttribute('style') ?? '')).toBe('');
  });
});
