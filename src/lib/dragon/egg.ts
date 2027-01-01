/**
 * Wakes the dragon from any trigger on the page: the footer glyph ([data-dragon-egg]) and the
 * hover-only tag in the header ([data-dragon-tag]), and the Fly button on the game's own page
 * ([data-dragon-play]). Each of them imports this module, which
 * runs once and binds every trigger it finds. Everything sits behind __DRAGON_ENABLED__, so a
 * build without the dragon drops it all.
 *
 * The game is not part of this repository: its own pipeline uploads the built files under
 * /razewing/ on the same bucket. Without them (local development) a click leaves the page alone.
 */
interface Razewing {
  /** Burns the page away and flies; puts the page back when the flight ends or fails to start. */
  play(options: { origin: { x: number; y: number }; trigger: HTMLElement }): Promise<void>;
}

const GAME_URL = '/razewing/razewing.js';

if (__DRAGON_ENABLED__) {
  const load = (): Promise<Razewing> => import(/* @vite-ignore */ GAME_URL);

  const launch = async (origin: { x: number; y: number }, trigger: HTMLElement): Promise<void> => {
    try {
      const { play } = await load();
      document.dispatchEvent(new CustomEvent('tracker:pause'));
      await play({ origin, trigger });
    } catch (error) {
      console.error('The dragon easter egg failed to start; the page is unchanged.', error);
      // Only the game's own page promises a flight, so only it has somewhere to say this.
      const errorOut = document.querySelector('[data-dragon-error]');
      if (errorOut) errorOut.textContent = 'The game could not be loaded. Please try again in a moment.';
    }
  };

  // Warm the chunk as soon as a trigger is found, so the click itself feels instant.
  const warm = async (): Promise<void> => {
    try {
      await load();
    } catch (error) {
      console.warn('Dragon easter egg chunk failed to preload; it will load on click.', error);
    }
  };

  for (const trigger of document.querySelectorAll<HTMLElement>('[data-dragon-egg], [data-dragon-tag], [data-dragon-play]')) {
    trigger.addEventListener('pointerenter', () => void warm(), { once: true });
    trigger.addEventListener('focus', () => void warm(), { once: true });
    trigger.addEventListener('click', (event) => {
      // A keyboard click has no pointer position: start the fire at the trigger itself.
      const box = trigger.getBoundingClientRect();
      const keyboard = event.detail === 0;
      void launch(
        {
          x: keyboard ? box.left + box.width / 2 : event.clientX,
          y: keyboard ? box.top + box.height / 2 : event.clientY,
        },
        trigger,
      );
    });
  }
}
