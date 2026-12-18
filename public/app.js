// Small enhancements that htmx does not cover. No inline scripts (strict CSP).
document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-copy]") : null;
  if (button === null) return;
  const source = document.getElementById(button.getAttribute("data-copy") ?? "");
  if (source === null || navigator.clipboard === undefined) return;
  navigator.clipboard.writeText(source.textContent ?? "").then(() => {
    const label = button.textContent;
    button.textContent = "Copied";
    setTimeout(() => {
      button.textContent = label;
    }, 1500);
  });
});
