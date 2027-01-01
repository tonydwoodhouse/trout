// Copy buttons for the install commands. The page reads fine without this.
const status = document.getElementById('copy-status');
for (const button of document.querySelectorAll('[data-copy]')) {
  const source = document.getElementById(button.dataset.copy);
  const label = button.querySelector('.copy-label');
  if (!source || !label || !navigator.clipboard) continue;
  button.hidden = false;
  button.addEventListener('click', async () => {
    let message = 'Copied';
    try {
      await navigator.clipboard.writeText(source.textContent.trim());
    } catch {
      message = 'Copy failed';
    }
    label.textContent = message;
    if (status) status.textContent = `${message}: ${source.textContent.trim()}`;
    setTimeout(() => { label.textContent = 'Copy'; }, 2000);
  });
}
