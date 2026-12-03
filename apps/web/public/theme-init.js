// Applies the stored theme before first paint (light is the default). External (not inline) so the CSP needs no script hash.
try {
  if (localStorage.getItem("theme") === "dark") document.documentElement.classList.add("dark");
} catch {}
