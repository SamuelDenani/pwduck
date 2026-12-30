export const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** A row of a list, with an optional remark and button. */
export function item(text: string, button?: { label: string; run: () => void }, note?: string) {
  const li = document.createElement("li");
  li.textContent = text;
  if (note) {
    const small = document.createElement("small");
    small.textContent = ` (${note})`;
    li.append(small);
  }
  if (button) {
    const node = document.createElement("button");
    node.type = "button";
    node.textContent = button.label;
    node.addEventListener("click", button.run);
    li.append(" ", node);
  }
  return li;
}
