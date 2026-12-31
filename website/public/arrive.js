// Starts a drawing's animation when it comes into view. Without this script everything is simply there.
document.documentElement.classList.add('js');
const seen = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add('seen'); seen.unobserve(e.target); }
}, { threshold: 0.15 });
for (const e of document.querySelectorAll('.water section > *')) seen.observe(e);
