/** QR codes as inline SVG (no script, no inline style, so the strict CSP allows them). */
import { encode } from "uqr";
import { html, type SafeHtml } from "./html.js";

/** A QR code for `text`, with a quiet zone of four modules. */
export function qrSvg(text: string, label: string): SafeHtml {
  const { size, data } = encode(text, { ecc: "M" });
  const quiet = 4;
  const total = size + 2 * quiet;
  let path = "";
  data.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) path += `M${x + quiet},${y + quiet}h1v1h-1z`;
    });
  });
  return html`<svg class="qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
}
