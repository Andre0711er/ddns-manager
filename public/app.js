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

// Saves the text of an element as a file, e.g. an update script.
document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest("[data-download]") : null;
  if (button === null) return;
  const source = document.getElementById(button.getAttribute("data-download") ?? "");
  if (source === null) return;
  const url = URL.createObjectURL(new Blob([source.textContent ?? ""], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = button.getAttribute("data-filename") ?? "download.txt";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
