// Applies the stored or preferred theme before first paint. External (not inline) so the CSP needs no script hash.
try {
  const theme = localStorage.getItem("theme");
  if (theme === "light" || (!theme && matchMedia("(prefers-color-scheme: light)").matches)) {
    document.documentElement.classList.remove("dark");
  }
} catch {}
