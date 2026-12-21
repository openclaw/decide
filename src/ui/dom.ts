import { linkSegments } from "../view-model/links.js";

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, text?: string) {
  const node = document.createElement(tag);
  node.className = `decide-${name}`;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label: string, click: () => void, name = "button") {
  const node = el("button", name, label);
  node.type = "button";
  node.onclick = click;
  return node;
}

/** Like el(), but http(s) URLs and Markdown links in the text become links that open in a new tab. */
export function linked<K extends keyof HTMLElementTagNameMap>(tag: K, name: string, text: string) {
  const node = el(tag, name);
  for (const segment of linkSegments(text)) {
    if (!segment.href) {
      node.append(segment.text);
      continue;
    }
    const link = el("a", "url", segment.text);
    link.href = segment.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.onclick = (event) => event.stopPropagation();
    node.append(link);
  }
  return node;
}
