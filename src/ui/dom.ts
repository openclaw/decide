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
