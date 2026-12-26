// Optional filter convenience. Every control also works with JavaScript off.
for (const form of document.querySelectorAll('.uptime-filter')) {
  form.classList.add('enhanced');
  form.addEventListener('change', () => form.requestSubmit());
}
