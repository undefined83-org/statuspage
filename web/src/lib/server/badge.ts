import width from "anafanafo";

// Our states, and the public API's names for them. White text on each of these reaches a contrast of at least 4.5:1. An image can't read the page's own colours.
const colors: Record<string, string> = {
  operational: "#187a42",
  maintenance: "#2a63c4", under_maintenance: "#2a63c4",
  degraded: "#8a6300", degraded_performance: "#8a6300",
  partial_outage: "#b04a12",
  major_outage: "#c03030",
  unknown: "#5f6673",
};

export function xml_escape(value: string): string {
  return value.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** An SVG that says one name and its status, in the size and shape READMEs are used to. */
export function status_badge(label: string, message: string, status: string): string {
  const text = [label, message].map((value) => ({ value: xml_escape(value), width: Math.ceil(width(value, { font: "11px Verdana" })) }));
  const [left, right] = text.map((t) => t.width + 12);
  // textLength holds the text to the measured width where Verdana is missing.
  const words = text.map((t, i) => `<text x="${i ? left + 6 : 6}" y="14" textLength="${t.width}">${t.value}</text>`).join("");
  const title = `${text[0].value}: ${text[1].value}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${left + right}" height="20" role="img" aria-label="${title}">`
    + `<title>${title}</title><clipPath id="r"><rect width="${left + right}" height="20" rx="3"/></clipPath>`
    + `<g clip-path="url(#r)"><path fill="#444b55" d="M0 0h${left}v20H0z"/><path fill="${colors[status] ?? colors.unknown}" d="M${left} 0h${right}v20H${left}z"/></g>`
    + `<g fill="#fff" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">${words}</g></svg>`;
}
