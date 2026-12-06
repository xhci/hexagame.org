// Light or dark colors.
//
// Loaded as a plain script in <head>, before the stylesheet's colors are drawn,
// so a dark page never flashes light. The player's choice is kept in this
// browser; "system" follows the operating system and changes with it. Either
// way <html> gets data-theme="light" or "dark", and style.css keys off that.

type Choice = 'system' | 'light' | 'dark';

const KEY = 'hexagame:theme';
const systemDark = matchMedia('(prefers-color-scheme: dark)');

function stored(): Choice {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

function keep(choice: Choice): void {
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    /* private mode: the choice lasts until the page closes */
  }
}

let choice = stored();
let picker: HTMLSelectElement | null = null;

function apply(): void {
  const dark = choice === 'dark' || (choice === 'system' && systemDark.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  if (picker) picker.value = choice;
}

apply();
systemDark.addEventListener('change', apply);
// A choice made in another tab applies here too.
addEventListener('storage', (event) => {
  if (event.key !== KEY && event.key !== null) return;
  choice = stored();
  apply();
});

document.addEventListener('DOMContentLoaded', () => {
  picker = document.querySelector<HTMLSelectElement>('#theme');
  if (!picker) return;
  picker.value = choice;
  picker.addEventListener('change', () => {
    const value = picker!.value;
    choice = value === 'light' || value === 'dark' ? value : 'system';
    keep(choice);
    apply();
  });
});
