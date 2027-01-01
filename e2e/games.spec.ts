import { expect, test } from '@playwright/test';
import { trackErrors } from './helpers';

const GAME = '**/razewing/razewing.js';

test.describe('/fun/games', () => {
  test('the Games tab leads to the card, whose clip plays only while hovered', async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto('/fun');
    const tabs = page.getByRole('navigation', { name: 'Fun rooms' });
    await tabs.getByRole('link', { name: 'Games' }).click();
    await expect(page).toHaveURL(/\/fun\/games\/?$/);
    await expect(tabs.locator('[aria-current="page"]')).toContainText('Games');

    const card = page.getByRole('link', { name: /Razewing.*Opens in a new window/ });
    const video = card.locator('video');
    const playing = (): Promise<boolean> => video.evaluate((clip: HTMLVideoElement) => !clip.paused && clip.currentTime > 0);
    await expect(card.locator('img')).toBeVisible();
    expect(await playing()).toBe(false);
    await card.hover();
    await expect.poll(playing).toBe(true);
    await expect(video).toHaveCSS('opacity', '1');
    await page.mouse.move(0, 0);
    await expect.poll(playing).toBe(false);
    await expect(video).toHaveCSS('opacity', '0');
    expect(errors).toEqual([]);
  });

  const stub = (body: string) => ({ contentType: 'text/javascript', body });

  test('the card opens the game itself in a new window', async ({ page, context }) => {
    await context.route(GAME, (route) => route.fulfill(stub("export const play = async () => { document.body.dataset.played = ''; };")));
    await page.goto('/fun/games');
    const opened = context.waitForEvent('page');
    await page.getByRole('link', { name: /Razewing.*Opens in a new window/ }).click();
    const game = await opened;
    await expect(game.locator('body')).toHaveAttribute('data-played', '');
    await expect(page).toHaveURL(/\/fun\/games\/?$/);
  });

  test('leaving a game opened from the address bar goes to the Games room', async ({ page }) => {
    await page.route(GAME, (route) => route.fulfill(stub("export const play = async ({ onExit }) => { addEventListener('keydown', onExit); document.body.dataset.played = ''; };")));
    await page.goto('/fun');
    await page.goto('/fun/games/razewing');
    await expect(page.locator('body')).toHaveAttribute('data-played', '');
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(/\/fun\/games\/?$/);
  });

  test('a game that cannot be loaded says so and offers the way back', async ({ page }) => {
    await page.route(GAME, (route) => route.fulfill({ status: 404, body: '' }));
    await page.goto('/fun/games/razewing');
    await expect(page.getByRole('alert')).toHaveText(/could not be loaded/);
    await expect(page.getByRole('link', { name: 'Back to Games' })).toBeVisible();
  });

  test.describe('with reduced motion', () => {
    test.use({ contextOptions: { reducedMotion: 'reduce' } });

    test('the card keeps its screenshot', async ({ page }) => {
      await page.goto('/fun/games');
      const card = page.getByRole('link', { name: /Razewing/ });
      await card.hover();
      await expect(card.locator('video')).toHaveCSS('opacity', '0');
      expect(await card.locator('video').evaluate((clip: HTMLVideoElement) => clip.paused)).toBe(true);
    });
  });
});
