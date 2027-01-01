// Starts a drawing's animation when it comes into view, and copies the command. Without this script everything is simply there.
document.documentElement.classList.add('js');
const seen = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add('seen'); seen.unobserve(e.target); }
}, { threshold: 0.15 });
for (const e of document.querySelectorAll('.water section > *')) seen.observe(e);
for (const b of document.querySelectorAll('.brew button')) {
  b.hidden = false;
  b.addEventListener('click', async () => {
    const done = await navigator.clipboard.writeText(b.previousElementSibling.textContent).then(() => 'Copied', () => 'Select it');
    b.textContent = done;
    setTimeout(() => { b.textContent = 'Copy'; }, 1500);
  });
}
