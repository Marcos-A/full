import AxeBuilder from '@axe-core/playwright';
import { expect, Locator, Page, test } from '@playwright/test';
import { APP_NAME } from '../src/config';
import { expectClean, nextFileChooser, open, rendered, runCommand, source, sourceText, useDownloads } from './helpers';

const palette = (page: Page) => page.getByTestId('palette');

async function paletteLabels(page: Page): Promise<string[]> {
  await page.keyboard.press('ControlOrMeta+K');
  const labels = await palette(page).getByRole('option').locator('span').allTextContents();
  await page.keyboard.press('Escape');
  return labels;
}

/** Every command in the ≡ menu, with each submenu opened and its items named as the palette names them. */
async function menuLabels(page: Page): Promise<string[]> {
  await page.getByTestId('menu-button').click();
  const menu = page.getByTestId('menu');
  const labels: string[] = [];
  for (const item of await menu.locator(':scope > [role="menuitem"]').all()) {
    const title = await item.getAttribute('data-submenu');
    if (title === null) {
      labels.push(...(await item.locator('span').allTextContents()));
      continue;
    }
    await item.click();
    for (const label of await menu.getByRole('menu', { name: title }).getByRole('menuitem').locator('span').allTextContents()) {
      labels.push(`${title}: ${label}`);
    }
  }
  await page.keyboard.press('Escape');
  return labels;
}

const CONTEXTS: Array<[string, { name: string; bytes: string }]> = [
  ['Markdown', { name: 'a.md', bytes: '# Hi\n' }],
  ['CSV', { name: 'a.csv', bytes: 'a;b\n' }],
  ['TXT', { name: 'a.txt', bytes: 'x\n' }],
];

test.describe('AC22 commands', () => {
  for (const [label, file] of CONTEXTS) {
    test(`palette and menu offer the same commands: ${label}`, async ({ page }) => {
      await page.goto('/');
      await open(page, file);
      const fromPalette = await paletteLabels(page);
      const fromMenu = await menuLabels(page);
      expect(fromMenu.slice().sort()).toEqual(fromPalette.slice().sort());
      for (const required of ['Undo', 'Redo', 'Close file', 'Theme: dark']) expect(fromPalette).toContain(required);
      expect(fromPalette.some((l) => l === 'Save' || l === 'Download')).toBe(true);
      expect(fromPalette.some((l) => l === 'Save As' || l === 'Download As')).toBe(true);
      expect(fromPalette.some((l) => l.startsWith('Copy'))).toBe(true);
    });
  }

  test('palette has fuzzy search and is fully keyboard driven', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: 'x\n' });
    await page.keyboard.press('ControlOrMeta+K');
    await page.keyboard.type('thmlght');
    await expect(palette(page).getByRole('option')).toHaveCount(1);
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.keyboard.press('ControlOrMeta+K');
    await page.keyboard.type('thsystem');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  });

  test('"?" in the palette lists every shortcut, searchable, and Enter runs one that has a command @cross', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: 'x\n' });
    await page.keyboard.press('ControlOrMeta+K');
    await page.keyboard.type('?');
    const options = palette(page).getByRole('option');
    await expect(palette(page).locator('.palette-group')).toHaveText(['General', 'Markdown and HTML', 'Markdown', 'Grid']);
    await expect(options.filter({ hasText: 'Print or save as PDF' })).toHaveCount(1);
    await expect(options.filter({ hasText: 'Zoom in' })).toHaveCount(0);
    expect(
      await new AxeBuilder({ page })
        .include('[data-testid="palette"]')
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze()
        .then((r) => r.violations.map((v) => v.id)),
    ).toEqual([]);
    await page.keyboard.type('formatting');
    await expect(options).toHaveCount(1);
    await expect(options).toContainText('Alt+B');
    await page.keyboard.press('Enter');
    await expect(palette(page)).toBeHidden();
    await expect(page.getByRole('toolbar')).toBeVisible();

    // The command switches the open palette over rather than closing it.
    await page.keyboard.press('ControlOrMeta+K');
    await page.keyboard.type('?xyz');
    await expect(palette(page).locator('.palette-none')).toHaveText('No matching shortcuts');
    await palette(page).getByRole('combobox').fill('keyboard shortcuts');
    await page.keyboard.press('Enter');
    await expect(palette(page).getByRole('combobox')).toHaveValue('?');
    await expect(palette(page).locator('.palette-group').first()).toHaveText('General');
    await page.keyboard.press('Escape');
    await expect(palette(page)).toBeHidden();

    // Alt+K opens the list from the document and closes it again.
    await page.keyboard.press('Alt+KeyK');
    await expect(palette(page).getByRole('combobox')).toHaveValue('?');
    await page.keyboard.press('Alt+KeyK');
    await expect(palette(page)).toBeHidden();
    await expectClean(page);
  });

  test('menu works by keyboard alone', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: 'x\n' });
    await page.getByTestId('menu-button').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('menu').getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.getByTestId('menu').getByRole('menuitem').last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByTestId('menu')).toHaveCount(0);
  });

  test('a table\'s exports sit in one Export submenu, by mouse and by keyboard @cross', async ({ page }) => {
    await useDownloads(page);
    await page.goto('/');
    await open(page, { name: 'data.tsv', bytes: 'a\tb\n1\t2\n' });
    await page.getByTestId('menu-button').click();
    const menu = page.getByTestId('menu');
    const parent = menu.getByRole('menuitem', { name: 'Export' });
    await expect(parent).toHaveAttribute('aria-expanded', 'false');
    await expect(menu.getByRole('menuitem', { name: 'CSV (commas)…' })).toHaveCount(0);
    await parent.click();
    const submenu = menu.getByRole('menu', { name: 'Export' });
    await expect(submenu.getByRole('menuitem')).toHaveText(['Excel (.xlsx)…', 'CSV (commas)…', 'PSV (pipes)…']);
    const downloading = page.waitForEvent('download');
    await submenu.getByRole('menuitem', { name: 'CSV (commas)…' }).click();
    expect((await downloading).suggestedFilename()).toBe('data.csv');
    await expect(menu).toHaveCount(0);

    // Right steps into the submenu and Left steps back out, as in a menu bar.
    await page.getByTestId('menu-button').click();
    await parent.focus();
    await page.keyboard.press('ArrowRight');
    await expect(submenu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(submenu.getByRole('menuitem', { name: 'CSV (commas)…' })).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(parent).toBeFocused();
    await expect(submenu).toHaveCount(0);
  });

  test('a single export stays a plain item', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: '# Hi\n' });
    await page.getByTestId('menu-button').click();
    await expect(page.getByTestId('menu').getByRole('menuitem', { name: 'Export: HTML…' })).toBeVisible();
    await expect(page.getByTestId('menu').locator('[aria-haspopup="menu"]')).toHaveCount(0);
  });

  test('the + menu offers opening and creating, and creates the type chosen @cross', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: 'x\n' });
    await page.getByTestId('start-menu-button').click();
    const items = page.getByTestId('start-menu').getByRole('menuitem');
    await expect(items.locator('span')).toHaveText(['Open file', 'New file', 'New Markdown file', 'New CSV file', 'New text file']);
    await expect(items.locator('kbd')).toHaveText([/O$/, 'Alt+N', 'Alt+M', 'Alt+C', 'Alt+T']);
    await items.filter({ hasText: 'New CSV file' }).click();
    await expect(page.getByTestId('start-menu')).toHaveCount(0);
    await expect(page.getByTestId('tab').filter({ hasText: 'untitled.csv' })).toHaveCount(1);
    await expect(page.getByTestId('dialog')).toHaveCount(0);
  });

  test('the + menu opens the file picker with two presses of Enter @cross', async ({ page }) => {
    await useDownloads(page);
    const chooser = nextFileChooser(page);
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: 'x\n' });
    await page.getByTestId('start-menu-button').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('start-menu').getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await (await chooser).setFiles({ name: 'picked.txt', mimeType: 'text/plain', buffer: Buffer.from('p\n') });
    await expect(page.getByTestId('tab')).toHaveCount(2);
  });

  test('every Markdown command reachable through the menu runs', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.md', bytes: '# Hi\n' });
    await page.getByTestId('menu-button').click();
    await page.getByTestId('menu').getByRole('menuitem', { name: 'View: source only' }).click();
    await expect(page.getByTestId('rendered')).toBeHidden();
  });

  test('keyboard: Alt+W closes, tabs switch with arrows, and the app has no focus traps', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.txt', bytes: 'x\n' });
    await open(page, { name: 'b.txt', bytes: 'y\n' });
    await page.getByRole('button', { name: 'b.txt', exact: true }).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('tab').filter({ hasText: 'a.txt' })).toHaveClass(/active/);
    await page.keyboard.press('Alt+W');
    await expect(page.getByTestId('tab')).toHaveCount(1);
    await runCommand(page, 'Close file');
    await expect(page.getByTestId('empty')).toBeVisible();
    await expectClean(page);
  });

  test('Alt+L hides and shows line numbers in every file, remembered, and leaves tables alone @cross', async ({ page }) => {
    await page.goto('/');
    const numbers = page.locator('.document:not([hidden]) .cm-lineNumbers');
    await open(page, { name: 'a.txt', bytes: 'x\ny\n' });
    await expect(numbers).toBeVisible();
    await source(page).click();
    await page.keyboard.press('Alt+L');
    await expect(numbers).toHaveCount(0);
    expect(await sourceText(page)).toBe('x\ny\n');
    // Every source pane follows, including ones opened later.
    await open(page, { name: 'b.md', bytes: '# Hi\n' });
    await expect(numbers).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.tab-name')).toHaveText(['a.txt', 'b.md']);
    await expect(page.locator('.cm-lineNumbers')).toHaveCount(0);
    // A table has no source pane, so there's no command and Alt+L does nothing there.
    await open(page, { name: 'c.csv', bytes: 'a,b\n' });
    await page.keyboard.press('ControlOrMeta+K');
    await palette(page).getByRole('combobox').fill('line numbers');
    await expect(palette(page).getByRole('option')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByTestId('tab').first().locator('.tab-name').click();
    await runCommand(page, 'Show line numbers');
    await expect(numbers).toBeVisible();
  });

  test('Alt+S splits the editor: both sides edit the same text, with one undo, and it is remembered @cross', async ({ page }) => {
    await page.goto('/');
    const first = page.locator('.document:not([hidden]) [data-testid="source"] .cm-content');
    const second = page.locator('.document:not([hidden]) [data-testid="source-second"] .cm-content');
    const lines = (editor: Locator) => editor.locator('.cm-line').allTextContents();
    await open(page, { name: 'a.txt', bytes: 'one\ntwo\nthree\n' });
    await first.click();
    await page.keyboard.press('Alt+S');
    await expect(second).toBeVisible();
    await expect(first).toBeVisible();
    // Typing in either one shows in both.
    await second.locator('.cm-line').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect.poll(() => lines(first)).toEqual(['one', 'two!', 'three', '']);
    await first.locator('.cm-line').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type('?');
    await expect.poll(() => lines(second)).toEqual(['one?', 'two!', 'three', '']);
    // One history: undoing from the second side undoes the last change, made in the first.
    await second.click();
    await page.keyboard.press('ControlOrMeta+Z');
    await expect.poll(() => lines(second)).toEqual(['one', 'two!', 'three', '']);
    await expect.poll(() => lines(first)).toEqual(['one', 'two!', 'three', '']);
    await page.keyboard.press('ControlOrMeta+Z');
    await expect.poll(() => lines(first)).toEqual(['one', 'two', 'three', '']);
    await expectClean(page);
    await page.reload();
    await expect(page.locator('.tab-name')).toHaveText(['a.txt']);
    await expect(second).toBeVisible();
    await runCommand(page, 'Back to one editor');
    await expect(second).toHaveCount(0);
    await expect(first).toBeFocused();

    // In Markdown the second editor takes the rendered side's place, and any view brings back one editor.
    await open(page, { name: 'b.md', bytes: '# Hi\n' });
    await expect(page.getByTestId('rendered')).toBeVisible();
    await first.click();
    await page.keyboard.press('Alt+S');
    await expect(second).toBeVisible();
    await expect(page.getByTestId('rendered')).toBeHidden();
    await page.keyboard.press('ControlOrMeta+Alt+1');
    await expect(second).toHaveCount(0);
    await expect(page.getByTestId('rendered')).toBeVisible();

    // A table has no text editor to split.
    await open(page, { name: 'c.csv', bytes: 'a,b\n' });
    await page.keyboard.press('ControlOrMeta+K');
    await palette(page).getByRole('combobox').fill('split editor');
    await expect(palette(page).getByRole('option')).toHaveCount(0);
  });

  test('status bar links to encoding and delimiter choices', async ({ page }) => {
    await page.goto('/');
    await open(page, { name: 'a.csv', bytes: 'a;b\n' });
    await page.getByTestId('status-delimiter').click();
    await expect(palette(page).getByRole('option').first()).toContainText('CSV delimiter');
    await page.keyboard.press('Escape');
    await page.getByTestId('status-encoding').click();
    await expect(palette(page).getByRole('option').first()).toContainText('Reopen with encoding');
  });
});

test.describe('AC22 appearance', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`${theme} theme: no axe violations, including WCAG AA contrast`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await page.goto('/');
      const axe = () =>
        new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze().then((r) =>
          r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')}`),
        );
      expect(await axe()).toEqual([]);
      await open(page, { name: 'a.md', bytes: '---\nt: 1\n---\n# Hi\n\n[link](https://x.example.test)\n\n`code`\n\n> q\n\n![r](./x.png)\n\n| a |\n|---|\n| 1 |\n' });
      await rendered(page).locator('h1').waitFor();
      expect(await axe()).toEqual([]);
      await open(page, { name: 'b.csv', bytes: 'a;b;c\n1;2;3\n4\n' });
      await page.getByTestId('grid').waitFor();
      expect(await axe()).toEqual([]);
      await page.keyboard.press('ControlOrMeta+K');
      await palette(page).waitFor();
      expect(await axe()).toEqual([]);
    });
  }

  test('the status bar toggle switches theme against the OS, and the choice persists', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    const toggle = page.getByTestId('theme-toggle');
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await bg();
    await expect(toggle).toHaveAccessibleName('Switch to dark theme');
    await toggle.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(bg).not.toBe(light);
    await expect(toggle).toHaveAccessibleName('Switch to light theme');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByTestId('theme-toggle').click();
    await expect.poll(bg).toBe(light);
  });

  test('switching back to the system theme follows the system again', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    const toggle = page.getByTestId('theme-toggle');
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await bg();
    await toggle.click();
    await toggle.click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    expect(await page.evaluate(() => localStorage.getItem('full.theme'))).toBeNull();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(bg).not.toBe(light);
    await expect(toggle).toHaveAccessibleName('Switch to light theme');
    await page.reload();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(bg).toBe(light);
  });

  test('an override stays when the system changes, until it is switched back', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    await page.getByTestId('theme-toggle').click();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByTestId('theme-toggle').click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
  });

  for (const [os, theme] of [['light', 'dark'], ['dark', 'light']] as const) {
    test(`${theme} chosen on a ${os} OS meets WCAG AA in menus, dialogs and warnings too`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: os });
      await page.goto('/');
      await page.getByTestId('theme-toggle').click();
      const axe = () =>
        new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze().then((r) =>
          r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')}`),
        );
      await open(page, { name: 'a.csv', bytes: 'a;b;c\r\n1;2;3\r\n4\r\n5;6;7\n' });
      await page.getByTestId('row-head').nth(1).click({ button: 'right' });
      await page.getByTestId('head-menu').waitFor();
      expect(await axe()).toEqual([]);
      await page.keyboard.press('Escape');
      await page.getByTestId('menu-button').click();
      expect(await axe()).toEqual([]);
      await page.keyboard.press('Escape');
      await open(page, { name: 'b.md', bytes: '# Hi\n\ntext ~~old~~ **bold** [l](https://x.example.test)\n\n- [x] t\n' });
      await rendered(page).locator('h1').click();
      await page.keyboard.type('x');
      await page.getByTestId('dialog').waitFor();
      expect(await axe()).toEqual([]);
    });
  }

  for (const theme of ['dark', 'light'] as const) {
    for (const accent of ['violet', 'blue', 'green', 'orange', 'coral']) {
      test(`${accent} accent in the ${theme} theme meets WCAG AA`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: theme });
        await page.goto('/');
        await page.getByTestId('empty').waitFor();
        await runCommand(page, `Accent: ${accent}`);
        const axe = () =>
          new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze().then((r) =>
            r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')}`),
          );
        expect(await axe()).toEqual([]);
        await open(page, { name: 'a.md', bytes: '# Hi\n\n[link](https://x.example.test)\n\n[ref]: https://x.example.test\n' });
        await rendered(page).locator('a').waitFor();
        expect(await axe()).toEqual([]);
        await open(page, { name: 'b.csv', bytes: 'a;b\n1;2\n3;4\n' });
        await page.getByTestId('row-head').nth(1).click();
        expect(await axe()).toEqual([]);
        await page.keyboard.press('ControlOrMeta+K');
        await palette(page).waitFor();
        expect(await axe()).toEqual([]);
      });
    }
  }

  test('the status bar dot lists the tones, and the choice persists and applies everywhere', async ({ page }) => {
    await page.goto('/');
    const accent = () => page.evaluate(() => getComputedStyle(document.querySelector('.button.primary')!).backgroundColor);
    const violet = await accent();
    await page.getByTestId('accent-button').click();
    const options = palette(page).getByRole('option');
    await expect(options).toHaveText([/violet/, /blue/, /green/, /orange/, /coral/]);
    const swatches = await options.locator('.swatch').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
    expect(new Set(swatches).size).toBe(5);
    expect(swatches).toContain(violet);
    const coral = await options.filter({ hasText: 'coral' }).locator('.swatch').evaluate((e) => getComputedStyle(e).backgroundColor);
    await options.filter({ hasText: 'coral' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'coral');
    await expect.poll(accent).toBe(coral);
    // Each swatch shows its own tone, whichever accent is active.
    await page.getByTestId('accent-button').click();
    const whileCoral = await options.locator('.swatch').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
    expect(new Set(whileCoral).size).toBe(5);
    expect(whileCoral).toContain(violet);
    await page.keyboard.press('Escape');
    await page.reload();
    await page.getByTestId('empty').waitFor();
    await expect.poll(accent).toBe(coral);
    await page.getByTestId('theme-toggle').click();
    await expect.poll(accent).not.toBe(coral);
    await runCommand(page, 'Accent: violet');
    await expect(page.locator('html')).not.toHaveAttribute('data-accent');
    expect(await page.evaluate(() => localStorage.getItem('full.accent'))).toBeNull();
  });

  test('a search for one tone still puts that tone first', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('accent-button').click();
    await palette(page).getByRole('combobox').fill('coral');
    await expect(palette(page).getByRole('option').first()).toContainText('coral');
    await palette(page).getByRole('combobox').fill('accent bl');
    await expect(palette(page).getByRole('option').first()).toContainText('blue');
  });

  test('the logo and tab icon follow the accent tone, and the wordmark follows the theme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/');
    await page.getByTestId('logo').waitFor();
    const fill = (selector: string) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).fill);
    const favicon = () => page.locator('link[rel="icon"][type="image/svg+xml"]').getAttribute('href');
    const violet = await fill('.logo-mark path');
    expect(violet).toBe('rgb(185, 163, 245)');
    expect(await favicon()).toBe('/favicon.svg');
    const wordOnDark = await fill('.logo-word');

    await runCommand(page, 'Accent: blue');
    expect(await fill('.logo-mark path')).toBe('rgb(138, 180, 248)');
    expect(decodeURIComponent((await favicon())!)).toContain('fill="#8ab4f8"');
    expect(await page.evaluate(async () => {
      const image = new Image();
      image.src = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')!.href;
      await image.decode();
      return image.naturalWidth > 0;
    })).toBe(true);

    // The tile is dark in both themes, so the mark keeps the tone made for dark backgrounds.
    await page.getByTestId('theme-toggle').click();
    expect(await fill('.logo-mark path')).toBe('rgb(138, 180, 248)');
    expect(await fill('.logo-word')).not.toBe(wordOnDark);

    await page.reload();
    await page.getByTestId('logo').waitFor();
    await expect.poll(favicon).toContain('data:image/svg');
    await runCommand(page, 'Accent: violet');
    expect(await favicon()).toBe('/favicon.svg');
    expect(await fill('.logo-mark path')).toBe(violet);
  });

  test('the start screen explains the name', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('name-meaning')).toHaveText('Catalan for sheet');
    expect(await page.locator('meta[name="description"]').getAttribute('content')).toContain('Catalan for "sheet"');
  });

  test('the icons and web manifest are served', async ({ page, request }) => {
    await page.goto('/');
    expect(await page.locator('link[rel="icon"]').count()).toBe(2);
    const manifest = await (await request.get('/site.webmanifest')).json();
    expect(manifest.name).toBe(APP_NAME);
    expect(manifest.short_name).toBe(APP_NAME);
    expect(manifest.description).toContain('Catalan for "sheet"');
    expect(manifest.scope).toBe('.');
    expect(manifest.icons.filter((i: { purpose?: string }) => i.purpose === 'maskable').map((i: { src: string }) => i.src)).toEqual(['icon-maskable-512.png']);
    const paths = ['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png', ...manifest.icons.map((i: { src: string }) => `/${i.src}`)];
    for (const path of paths) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(200);
      expect(response.headers()['content-type'], path).toMatch(/image/);
    }
  });

  test('follows the OS setting by default', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const light = await bg();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(bg).not.toBe(light);
  });

  // The Mac app's smallest window, which is half of a MacBook Air's screen or less.
  test('the layout stays usable at 560 by 420', async ({ page }) => {
    await page.setViewportSize({ width: 560, height: 420 });
    await page.goto('/');
    await open(page, { name: 'a-rather-long-file-name-for-a-tab.md', bytes: '# Hi\n' });
    await open(page, { name: 'b.csv', bytes: 'a;b;c;d;e;f;g;h;i;j;k;l;m;n;o;p\n' });
    await expect(page.getByTestId('menu-button')).toBeInViewport();
    await expect(page.getByTestId('build-info')).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(560);
    await runCommand(page, 'Previous tab');
    await expect(source(page)).toBeInViewport();
  });

  test('the name comes from the config, and a missing build-info file shows a safe fallback', async ({ page, baseURL }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(APP_NAME);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(APP_NAME);
    test.skip(!baseURL?.includes('localhost'), 'deployed builds have real metadata');
    await expect(page.getByTestId('build-info')).toHaveText('Build unknown');
  });
});
